// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/deepgram/flux/tts_base.py

/**
 * Deepgram Flux TTS base class shared across transports (WebSocket,
 * SageMaker, etc.).
 *
 * Porting note: query values are written with JS number formatting, so a
 * float with an integral value (`speed=1.0` upstream) is written `speed=1`.
 */

import { monotonic, rethrowIfCancelled, sleep, type Task } from "@pipedog/asyncio";
import {
  type CancelFrame,
  type EndFrame,
  ErrorFrame,
  type Frame,
  type InterruptionFrame,
  LLMMessagesTransformFrame,
  PipelineFlushFrame,
  TTSAudioRawFrame,
  TTSStoppedFrame,
  TTSTextFrame,
} from "@pipedog/core/frames/frames";
import type { LLMContextMessage } from "@pipedog/core/processors/aggregators/llm_context";
import { FrameDirection, type FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { TTSSettings, type TTSSettingsOptions } from "@pipedog/core/services/settings";
import {
  TextAggregationMode,
  TTSService,
  type TTSServiceOptions,
} from "@pipedog/core/services/tts_service";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps } from "@pipedog/core/utils/py_json";
import { installTracedTts } from "@pipedog/core/utils/tracing/service_decorators";
import { NOT_GIVEN, type NotGiven } from "@pipedog/core/utils/types";

type Dict = Record<string, any>;

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Python's `urlencode({key: value})` for a single pair. */
function urlencode(key: string, value: unknown): string {
  return new URLSearchParams([[key, String(value)]]).toString();
}

/** Python's `str()` of a value that may be None. */
function pyStr(value: unknown): string {
  return value === null || value === undefined ? "None" : String(value);
}

/** Python's `repr()` of a value that is a string or None. */
function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  return typeof value === "string" ? `'${value}'` : String(value);
}

/** Expressive range values Flux accepts. */
export type DeepgramFluxExpressivity = -2 | -1 | 0 | 1 | 2;

export interface DeepgramFluxTTSSettingsOptions extends TTSSettingsOptions {
  /** Speech-rate multiplier, from 0.5 to 1.5 in steps of 0.05. */
  speed?: number | null | NotGiven;
  /** Expressive range on a calm-to-animated axis. */
  expressivity?: DeepgramFluxExpressivity | null | NotGiven;
  /** Whether Flux levels the loudness of the generated speech. */
  normalizeVolume?: boolean | null | NotGiven;
}

/**
 * Settings for Deepgram Flux TTS services.
 *
 * The Flux voice is a single `flux-{voice}-{language}` identifier (e.g.
 * `flux-alexis-en`), carried by `voice`. Deepgram's API passes it as its
 * `model` query parameter, so `model` is kept in sync with `voice` and is not
 * directly settable.
 *
 * - `speed`: speech-rate multiplier, from 0.5 to 1.5 in steps of 0.05.
 *   `null` leaves Flux at its default rate. Applied to the open connection,
 *   so a speed change keeps the cross-turn acoustic state.
 * - `expressivity`: expressive range on a calm-to-animated axis. `null`
 *   leaves Flux at its default range. Flux fixes expressivity when the
 *   connection opens, so a change reconnects.
 * - `normalizeVolume`: whether Flux levels the loudness of the generated
 *   speech across voices and turns. `null` leaves Flux at its default, which
 *   normalizes. Fixed when the connection opens, so a change reconnects.
 */
export class DeepgramFluxTTSSettings extends TTSSettings {
  speed: number | null | NotGiven = NOT_GIVEN;
  expressivity: DeepgramFluxExpressivity | null | NotGiven = NOT_GIVEN;
  normalizeVolume: boolean | null | NotGiven = NOT_GIVEN;

  constructor(options: DeepgramFluxTTSSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

/** Warnings for an Interrupt the server ignored, so no SpeechInterrupted answers it. */
const _IGNORED_INTERRUPT_WARNINGS: readonly string[] = [
  "NO_ACTIVE_SPEECH",
  "NO_AUDIO_GENERATED",
  "INTERRUPT_IN_PROGRESS",
  "INVALID_INTERRUPT_OFFSET",
];

/**
 * How long a pipeline flush waits for Flux to say which words of an interrupted
 * turn were played. Flux answers in about a network round trip.
 */
const _FLUSH_HOLD_TIMEOUT_S = 0.5;

/** The audio context whose audio or text was pushed downstream last. */
class _PlayedContext {
  /** The context's ID. */
  contextId: string;
  /** Whether an interruption may discard the context. */
  interruptible: boolean;
  /**
   * The first words of the context's text, when that text goes into the
   * conversation context; they identify the message to correct.
   */
  prefix: string | null;

  constructor(contextId: string, interruptible: boolean, prefix: string | null = null) {
    this.contextId = contextId;
    this.interruptible = interruptible;
    this.prefix = prefix;
  }
}

export interface DeepgramFluxTTSBaseOptions extends TTSServiceOptions {
  /**
   * Opt out of the Deepgram Model Improvement Program. See
   * https://dpgr.am/deepgram-mip for pricing impacts before setting to true.
   */
  mipOptOut?: boolean | null;
  /** Tags to label requests for identification during usage reporting. */
  tag?: string[] | null;
  /**
   * How to aggregate incoming text before synthesis. Defaults to
   * `TextAggregationMode.TOKEN`, streaming LLM tokens straight to Flux for
   * the lowest latency.
   */
  textAggregationMode?: TextAggregationMode;
  /** Fully resolved settings instance (built by concrete subclass). */
  settings: DeepgramFluxTTSSettings;
}

/**
 * Base class for Deepgram Flux TTS services across transports.
 *
 * Contains all shared Flux protocol logic (message handling, turn lifecycle,
 * metrics, settings). Concrete subclasses implement the transport layer by
 * providing `_transportSendJson`, `_transportIsActive`, `_connect` and
 * `_disconnect`.
 *
 * Flux keeps acoustic state across turns on a single connection, so prosody
 * and pacing stay consistent throughout a conversation.
 *
 * Flux's inline pronunciation markup is Early Access and is rejected with a
 * fatal `DATA-0002` on any connection whose `speed` is not 1.0, so
 * `formatPronunciation` is left at the base implementation and
 * `TTSService.pronunciationTransformIpa` speaks the words as written. The
 * Aura-2 services take inline pronunciations; see
 * https://developers.deepgram.com/docs/tts-voice-controls for which controls
 * each model supports.
 *
 * Event handlers:
 *
 * - on_connected: Called when the connection is established.
 * - on_disconnected: Called when the connection is closed.
 * - on_connection_error: Called when a connection error occurs.
 */
export abstract class DeepgramFluxTTSBase extends TTSService {
  static Settings: typeof DeepgramFluxTTSSettings = DeepgramFluxTTSSettings;
  declare protected _settings: DeepgramFluxTTSSettings;

  /**
   * Audio is always requested as linear16 (raw PCM), the format Pipecat
   * pipelines use internally.
   */
  static readonly SUPPORTED_SAMPLE_RATES: readonly number[] = [
    8000, 16000, 24000, 32000, 44100, 48000,
  ];

  /**
   * Settings Flux can change on an open connection, via `Configure`. Every
   * other setting is a query parameter, fixed for the life of the connection.
   */
  static readonly _CONFIGURE_FIELDS: ReadonlySet<string> = new Set(["speed"]);

  static {
    installTracedTts(DeepgramFluxTTSBase.prototype, "runTts");
  }

  protected _mipOptOut: boolean | null;
  protected _tag: string[];
  protected _interruptSent = false;
  protected _pendingInterrupts: (string | null)[] = [];
  protected _heldFlushProbes: PipelineFlushFrame[] = [];
  protected _flushHoldTask: Task<unknown> | null = null;
  protected _audioPushedS = 0.0;
  protected _playoutEndsAt = 0.0;
  protected _lastInterruptOffsetMs = 0;
  protected _played: _PlayedContext | null = null;

  /**
   * Initialize the Deepgram Flux TTS base service.
   *
   * @param options.mipOptOut Opt out of the Deepgram Model Improvement
   *   Program. See https://dpgr.am/deepgram-mip for pricing impacts before
   *   setting to true.
   * @param options.tag Tags to label requests for identification during
   *   usage reporting.
   * @param options.textAggregationMode How to aggregate incoming text before
   *   synthesis. Defaults to `TextAggregationMode.TOKEN`, streaming LLM
   *   tokens straight to Flux for the lowest latency.
   * @param options.settings Fully resolved settings instance (built by
   *   concrete subclass).
   *   Other options are passed to the parent TTSService (e.g. `sampleRate`).
   */
  constructor(options: DeepgramFluxTTSBaseOptions) {
    const settings = options.settings;
    // Deepgram passes the voice identifier as its `model` query parameter, so
    // keep `model` in sync with `voice` for metrics.
    settings.model = settings.voice;

    super({
      ...options,
      pauseFrameProcessing: true,
      pushStopFrames: false,
      pushStartFrame: true,
      textAggregationMode: options.textAggregationMode ?? TextAggregationMode.TOKEN,
      // Flux never inserts or strips whitespace between Speak messages, so
      // consecutive sentences would otherwise glue together. Applies in
      // sentence mode only; when streaming tokens, the LLM's own whitespace
      // is used as-is.
      appendTrailingSpace: true,
      settings,
    });

    this._mipOptOut = options.mipOptOut ?? null;
    this._tag = options.tag ?? [];
    this._resetPlaybackState();
  }

  /** Forget the audio played and the interrupts sent on the connection. */
  protected _resetPlaybackState(): void {
    this._audioPushedS = 0.0;
    this._playoutEndsAt = 0.0;
    this._lastInterruptOffsetMs = 0;
    this._played = null;
    this._pendingInterrupts.length = 0;
  }

  /** The class of this instance, for its class-level configuration. */
  protected get _cls(): typeof DeepgramFluxTTSBase {
    return this.constructor as typeof DeepgramFluxTTSBase;
  }

  /**
   * Check if the service can generate metrics.
   *
   * @returns True, as Deepgram Flux TTS supports metrics generation.
   */
  override canGenerateMetrics(): boolean {
    return true;
  }

  /**
   * Whether this service has a meaningful processing-time metric.
   *
   * False: `runTts` sends the text and returns, and audio arrives later on
   * the receive task, so there is no synthesis inside the measured window.
   */
  override get supportsProcessingMetrics(): boolean {
    return false;
  }

  // ------------------------------------------------------------------
  // Abstract transport interface — implemented by each concrete subclass
  // ------------------------------------------------------------------

  /** Serialize and send a JSON control message over the transport. */
  abstract _transportSendJson(message: Dict): Promise<void>;

  /** Return true if the transport connection is currently active. */
  abstract _transportIsActive(): boolean;

  /** Establish the transport connection. */
  abstract _connect(): Promise<void>;

  /** Tear down the transport connection. */
  abstract _disconnect(): Promise<void>;

  // ------------------------------------------------------------------
  // Service lifecycle
  // ------------------------------------------------------------------

  /**
   * Set up the service and connect.
   *
   * @param setup Configuration object containing setup parameters.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    await this._connect();
  }

  /**
   * Stop the service on a graceful end.
   *
   * @param frame The end frame.
   */
  override async stop(frame: EndFrame): Promise<void> {
    await super.stop(frame);
    await this._disconnect();
  }

  /**
   * Cancel the service immediately.
   *
   * Disconnecting here is the prompt teardown: the receive loop runs
   * independently of the audio-context task, so it keeps reading from Flux
   * until the connection is closed.
   *
   * @param frame The cancel frame.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    await super.cancel(frame);
    await this._disconnect();
  }

  /** Release the connection at teardown. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this._disconnect();
  }

  // ------------------------------------------------------------------
  // Connection helpers
  // ------------------------------------------------------------------

  /** Warn if the pipeline sample rate is one Flux doesn't synthesize. */
  protected _validateSampleRate(): void {
    const supported = this._cls.SUPPORTED_SAMPLE_RATES;
    if (!supported.includes(this.sampleRate)) {
      logger.warning(
        `${this}: sample rate ${this.sampleRate} is not supported. ` +
          `Supported rates: (${supported.join(", ")}).`,
      );
    }
  }

  /** Build query string from current settings and init-only connection config. */
  protected _buildQueryString(): string {
    const params = [
      `model=${this._settings.voice}`,
      "encoding=linear16",
      `sample_rate=${this.sampleRate}`,
    ];

    if (this._settings.speed !== null) {
      params.push(`speed=${this._settings.speed}`);
    }

    if (this._settings.expressivity !== null) {
      params.push(`expressivity=${this._settings.expressivity}`);
    }

    if (this._settings.normalizeVolume !== null) {
      params.push(`normalize_volume=${String(this._settings.normalizeVolume)}`);
    }

    if (this._mipOptOut !== null) {
      params.push(`mip_opt_out=${String(this._mipOptOut)}`);
    }

    // Add tag parameters (can have multiple)
    for (const tagValue of this._tag) {
      params.push(urlencode("tag", tagValue));
    }

    return params.join("&");
  }

  // ------------------------------------------------------------------
  // Settings
  // ------------------------------------------------------------------

  /**
   * Apply a settings delta.
   *
   * A speed change is sent to Flux with a `Configure` message. Every other
   * setting is a query parameter, so a change reconnects.
   *
   * @param delta A TTSSettings (or `Settings`) delta.
   * @returns Record mapping changed field names to their previous values.
   */
  protected override async _updateSettings(delta: TTSSettings): Promise<Record<string, unknown>> {
    const changed = await super._updateSettings(delta);

    // Deepgram uses voice as the model, so keep them in sync for metrics
    if ("voice" in changed) {
      this._settings.model = this._settings.voice as string | null;
      this._syncModelNameToMetrics();
    }

    const changedKeys = Object.keys(changed);
    if (changedKeys.some((k) => !this._cls._CONFIGURE_FIELDS.has(k))) {
      await this._disconnect();
      await this._connect();
    } else if (changedKeys.length > 0) {
      await this._sendConfigure();
    }

    return changed;
  }

  /** Apply the current speed to the open connection with a Configure message. */
  protected async _sendConfigure(): Promise<void> {
    if (!this._transportIsActive()) {
      return;
    }

    // Flux's own default is 1.0, so clearing the setting restores that rate
    // explicitly — there is no way to ask Flux to forget a configured speed.
    const speed = this._settings.speed !== null ? this._settings.speed : 1.0;

    try {
      await this._transportSendJson({ type: "Configure", speed });
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`${this} error sending Configure message: ${errorMessage(e)}`);
    }
  }

  // ------------------------------------------------------------------
  // Turn lifecycle
  // ------------------------------------------------------------------

  /**
   * Track the audio and assistant text sent downstream for barge-in.
   *
   * A pipeline flush started after an interruption is held here until Flux
   * says which words were played and the context is corrected, so whoever
   * flushes before running the LLM (e.g. RTVI's `send-text`) sees only the
   * words the user heard.
   *
   * @param frame The frame to push.
   * @param direction The direction of frame flow in the pipeline.
   */
  override async pushFrame(
    frame: Frame,
    direction: FrameDirection = FrameDirection.DOWNSTREAM,
  ): Promise<void> {
    if (direction === FrameDirection.DOWNSTREAM) {
      if ((frame instanceof TTSAudioRawFrame || frame instanceof TTSTextFrame) && frame.contextId) {
        if (!this._played || this._played.contextId !== frame.contextId) {
          const context = this._ttsContexts.get(frame.contextId);
          const interruptible = context ? context.interruptible : true;
          this._played = new _PlayedContext(frame.contextId, interruptible);
        }
      }
      if (frame instanceof TTSAudioRawFrame) {
        const duration = frame.numFrames / frame.sampleRate;
        this._audioPushedS += duration;
        this._playoutEndsAt = Math.max(monotonic(), this._playoutEndsAt) + duration;
      } else if (frame instanceof TTSTextFrame && this._played && frame.appendToContext) {
        const prefix = frame.text.split(/\s+/).filter(Boolean).join(" ");
        if (prefix && !this._played.prefix) {
          this._played.prefix = prefix;
        }
      } else if (
        frame instanceof PipelineFlushFrame &&
        !frame.returning &&
        this._pendingInterrupts.some(Boolean)
      ) {
        this._holdFlushProbe(frame);
        return;
      }
    }
    await super.pushFrame(frame, direction);
  }

  /**
   * Hold a flush probe until Flux's correction is on its way to the context.
   *
   * Why: Flux reports no word timestamps, so each sentence reaches the
   * context whole, when its audio starts playing. After a barge-in the
   * context still holds the words the user never heard, until Flux says
   * which were played, about a network round trip later. (Services with word
   * timestamps don't need this: their words reach the context only as they
   * play, so it is right as soon as the interruption happens.)
   *
   * A voice barge-in gives Flux that time: the LLM runs only once the user
   * stops talking. Text typed by the user does not. When a client sends RTVI
   * `send-text` while the bot is speaking, `RTVIProcessor`:
   *
   * 1. interrupts the bot,
   * 2. calls `PipelineWorker.flushPipeline()`, which sends a
   *    `PipelineFlushFrame` through the pipeline and returns once it comes
   *    out the end,
   * 3. adds the user's text to the context and runs the LLM.
   *
   * Without the hold, step 3 runs on the unheard words before Flux answers.
   *
   * Holding that frame here until Flux answers, and pushing it right after
   * the correction, makes the flush return only once the context holds just
   * the words that were played. Only its first trip down is held; by its trip
   * back there is nothing left to wait for.
   */
  protected _holdFlushProbe(probe: PipelineFlushFrame): void {
    this._heldFlushProbes.push(probe);
    if (!this._flushHoldTask) {
      this._flushHoldTask = this.createTask(
        () => this._releaseFlushProbesOnTimeout(),
        `${this}::flush_hold`,
      );
    }
  }

  /** Let held probes go if Flux hasn't answered in time. */
  protected async _releaseFlushProbesOnTimeout(): Promise<void> {
    await sleep(_FLUSH_HOLD_TIMEOUT_S);
    this._flushHoldTask = null;
    // A correction this late would land after the turn that needed it.
    this._pendingInterrupts = this._pendingInterrupts.map(() => null);
    await this._releaseFlushProbes();
  }

  protected async _releaseFlushProbes(): Promise<void> {
    // Taken before awaiting, so a probe held meanwhile waits for its own release.
    const probes = this._heldFlushProbes;
    this._heldFlushProbes = [];
    const task = this._flushHoldTask;
    this._flushHoldTask = null;
    if (task) {
      await this.cancelTask(task);
    }
    for (const probe of probes) {
      await super.pushFrame(probe);
    }
  }

  /** Let held probes go once Flux has answered every Interrupt that owed a correction. */
  protected async _releaseSettledFlushProbes(): Promise<void> {
    if (this._heldFlushProbes.length > 0 && !this._pendingInterrupts.some(Boolean)) {
      await this._releaseFlushProbes();
    }
  }

  /**
   * Cancel the turn on the Flux connection when the user barges in.
   *
   * Flux's `Interrupt` message ends the active turn without closing the
   * connection, so the cross-turn acoustic state survives a barge-in.
   *
   * @param contextId The ID of the audio context that was interrupted.
   */
  override async onAudioContextInterrupted(contextId: string): Promise<void> {
    const played = this._played;
    await this._sendInterrupt(played && played.contextId === contextId ? played.prefix : null);
    await super.onAudioContextInterrupted(contextId);
  }

  protected override async _handleInterruption(
    frame: InterruptionFrame,
    direction: FrameDirection,
  ): Promise<void> {
    this._interruptSent = false;
    await super._handleInterruption(frame, direction);
    // Flux generates faster than real time, so a turn it has finished can
    // still be playing; it still reports which of its words were played.
    // Speech that must not be interrupted is left to play out.
    const played = this._played;
    if (!this._interruptSent && played && played.interruptible && this._playbackBacklogS() > 0) {
      await this._sendInterrupt(played.prefix);
    }
  }

  protected _playbackBacklogS(): number {
    return Math.max(0.0, this._playoutEndsAt - monotonic());
  }

  /** Send Interrupt with how much audio has played, to learn which words were heard. */
  protected async _sendInterrupt(spokenPrefix: string | null): Promise<void> {
    this._interruptSent = true;
    if (!this._transportIsActive()) {
      return;
    }
    const offsetMs = Math.trunc((this._audioPushedS - this._playbackBacklogS()) * 1000);
    const message: Dict = { type: "Interrupt" };
    // Flux ignores a non-advancing offset, but a bare Interrupt still cancels speech.
    const advances = offsetMs > this._lastInterruptOffsetMs;
    if (advances) {
      message.playback_offset = { type: "time_ms", value: offsetMs };
      logger.debug(`${this}: interrupt with playback offset ${offsetMs}ms`);
    }
    this._pendingInterrupts.push(advances ? spokenPrefix : null);
    try {
      await this._transportSendJson(message);
      if (advances) {
        this._lastInterruptOffsetMs = offsetMs;
      }
    } catch (e) {
      rethrowIfCancelled(e);
      this._pendingInterrupts.pop();
      logger.error(`${this} error sending Interrupt message: ${errorMessage(e)}`);
    }
  }

  /**
   * Flush any pending audio synthesis by sending a Flush message.
   *
   * This ends the active turn: the server generates any remaining audio and
   * reports the turn's `SpeechMetadata`.
   */
  override async flushAudio(_contextId: string | null = null): Promise<void> {
    if (this._transportIsActive()) {
      try {
        await this._transportSendJson({ type: "Flush" });
      } catch (e) {
        rethrowIfCancelled(e);
        logger.error(`${this} error sending Flush message: ${errorMessage(e)}`);
      }
    }
  }

  /**
   * Generate speech from text using Deepgram Flux.
   *
   * @param text The text to synthesize into speech.
   * @param _contextId The context ID for tracking audio frames.
   * @returns Audio frames are delivered by the receive task; yields null, or
   *   an ErrorFrame on failure.
   */
  override async *runTts(text: string, _contextId: string): AsyncGenerator<Frame | null, void> {
    try {
      if (!this._transportIsActive()) {
        // Full disconnect/connect cycle: after a server-initiated close (e.g.
        // Flux's one-hour session cap) the transport's receive task has
        // completed but is still set, so a plain _connect() would not restart
        // the receive loop.
        await this._disconnect();
        await this._connect();

        if (!this._transportIsActive()) {
          yield new ErrorFrame({ error: `${this} is not connected` });
          return;
        }
      }

      await this._transportSendJson({ type: "Speak", text });

      await this.startTtsUsageMetrics(text);
    } catch (e) {
      rethrowIfCancelled(e);
      yield new ErrorFrame({ error: `Unknown error occurred: ${errorMessage(e)}` });
      return;
    }

    // The audio frames will be handled by the receive task
    yield null;
  }

  // ------------------------------------------------------------------
  // Message handling
  // ------------------------------------------------------------------

  /**
   * Append a chunk of synthesized audio to the active audio context.
   *
   * Audio carries no speech_id, so it is attributed to the active audio
   * context. This is safe because `pauseFrameProcessing: true` serializes
   * turns, and an interruption leaves no active context, so audio the server
   * had already generated for the abandoned turn is discarded.
   */
  protected async _handleAudio(audio: Uint8Array): Promise<void> {
    const ctxId = this.getActiveAudioContextId();
    const frame = new TTSAudioRawFrame({
      audio,
      sampleRate: this.sampleRate,
      numChannels: 1,
      contextId: ctxId,
    });
    await this.appendToAudioContext(ctxId, frame);
  }

  /** Rebase the playout clock and correct the assistant's interrupted message. */
  protected async _handleSpeechInterrupted(msg: Dict): Promise<void> {
    const prefix = this._pendingInterrupts.length > 0 ? this._pendingInterrupts.shift()! : null;
    const audioPlayedMs = msg.audio_played_ms ?? null;
    const textSpoken = msg.text_spoken ?? null;
    logger.debug(
      `${this}: speech interrupted at ${pyStr(audioPlayedMs)}ms; text_spoken=${pyRepr(textSpoken)}`,
    );
    if (typeof audioPlayedMs === "number") {
      this._audioPushedS = audioPlayedMs / 1000;
      this._playoutEndsAt = 0.0;
    }
    if (!prefix || typeof textSpoken !== "string") {
      return;
    }

    const spoken = textSpoken.trim();
    // Flux reports whole words only, so nothing reported doesn't mean
    // nothing was heard (e.g. a long token without spaces partly played).
    if (!spoken) {
      return;
    }

    const transform = (messages: LLMContextMessage[]): LLMContextMessage[] => {
      for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index] as Dict;
        if (
          typeof message !== "object" ||
          message === null ||
          Array.isArray(message) ||
          message.role !== "assistant"
        ) {
          continue;
        }
        const content = message.content;
        if (typeof content !== "string") {
          continue;
        }
        if (content.split(/\s+/).filter(Boolean).join(" ").startsWith(prefix)) {
          const replacement = { ...message, content: spoken } as LLMContextMessage;
          return [...messages.slice(0, index), replacement, ...messages.slice(index + 1)];
        }
        break;
      }
      return messages;
    };

    await this.pushFrame(new LLMMessagesTransformFrame({ transform }));
  }

  /** Handle a JSON control message from Flux. */
  protected async _handleMessage(msg: Dict): Promise<void> {
    const msgType = msg?.type;

    if (msgType === "Connected") {
      this._resetPlaybackState();
      await this._releaseFlushProbes();
      logger.debug(
        `${this}: connected (request_id: ${pyStr(msg.request_id)}, ` +
          `model: ${pyStr(msg.model_name)})`,
      );
    } else if (msgType === "SpeechStarted") {
      logger.trace(`Received SpeechStarted: ${pyJsonDumps(msg)}`);
    } else if (msgType === "Flushed") {
      // Not end-of-turn: Flux acknowledges the flush and may still send audio
      // afterwards. SpeechMetadata is the definitive end-of-turn signal.
      logger.trace(`Received Flushed: ${pyJsonDumps(msg)}`);
    } else if (msgType === "SpeechMetadata") {
      // Sent once per turn after all of its audio.
      logger.debug(
        `${this}: speech complete (speech_id: ${pyStr(msg.speech_id)}, ` +
          `duration: ${pyStr(msg.audio_duration_ms)}ms, ` +
          `billable characters: ${pyStr(msg.billable_character_count)})`,
      );
      const ctxId = this.getActiveAudioContextId();
      await this.appendToAudioContext(ctxId, new TTSStoppedFrame({ contextId: ctxId }));
      await this.removeAudioContext(ctxId);
    } else if (msgType === "SpeechInterrupted") {
      await this._handleSpeechInterrupted(msg);
      await this._releaseSettledFlushProbes();
    } else if (msgType === "SessionMetadata") {
      logger.debug(`${this}: session totals: ${pyJsonDumps(msg)}`);
    } else if (msgType === "ConfigureSuccess") {
      logger.debug(`${this}: configuration applied: ${pyJsonDumps(msg.applied ?? null)}`);
    } else if (msgType === "ConfigureFailure") {
      // Non-fatal: synthesis continues with the previous configuration, so
      // application code decides what a rejected settings update means for
      // the conversation.
      const errorMsg =
        `${this} configuration rejected ${pyStr(msg.code)} ` +
        `(${pyStr(msg.field)}=${pyStr(msg.value)}): ` +
        `${msg.description ?? "Unknown failure"}`;
      await this.pushError(errorMsg);
    } else if (msgType === "Warning") {
      const code = msg.code;
      if (_IGNORED_INTERRUPT_WARNINGS.includes(code) && this._pendingInterrupts.length > 0) {
        this._pendingInterrupts.shift();
        await this._releaseSettledFlushProbes();
      }
      if (code === "NO_ACTIVE_SPEECH") {
        // Routine: an audio context outlives the turn that filled it, so a
        // barge-in late in playback sends an Interrupt the server has nothing
        // left to cancel.
        logger.trace(`${this}: no active turn to interrupt`);
      } else {
        logger.warning(`${this} warning ${pyStr(code)}: ${msg.description ?? "Unknown warning"}`);
      }
    } else if (msgType === "Error") {
      const errorMsg = `${this} error ${pyStr(msg.code)}: ${msg.description ?? "Unknown error"}`;
      logger.error(errorMsg);
      await this.pushError(errorMsg);
    } else {
      logger.debug(`Received unknown message type: ${pyJsonDumps(msg)}`);
    }
  }
}
