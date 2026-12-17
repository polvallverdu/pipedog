// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/soniox/stt.py

/**
 * Soniox speech-to-text service implementation.
 *
 * Wire format: Soniox real-time STT WebSocket API,
 * https://soniox.com/docs/stt/api-reference/websocket-api (start message,
 * binary audio frames, empty text frame as end of audio, `finished` /
 * `error_code` responses), https://soniox.com/docs/stt/rt/manual-finalization
 * (`{"type": "finalize"}` and the `<fin>` token) and
 * https://soniox.com/docs/stt/rt/connection-keepalive (`{"type": "keepalive"}`).
 * Checked against the docs on 2026-10-22; the `<end>` token and the way
 * upstream reads it are not on those pages and come from upstream's code.
 *
 * Porting notes:
 * - The socket is opened through `WebsocketService._websocketConnect()` (core's
 *   `websocketConnect`), with `Authorization: Bearer <key>` on the opening
 *   handshake (sent through `fetch` on Cloudflare Workers).
 * - Deprecated APIs are not ported: `SonioxInputParams`, and the `model` and
 *   `params` constructor parameters.
 * - `SonioxContextObject` is a class with a `modelDump()` that produces
 *   Pydantic's `model_dump()` (snake_case keys, nulls kept), so the context
 *   goes over the wire exactly as upstream sends it.
 */

import {
  Event,
  Queue,
  rethrowIfCancelled,
  sleep,
  type Task,
  TimeoutError,
  time,
  waitFor,
} from "@pipedog/asyncio";
import {
  type CancelFrame,
  type EndFrame,
  type Frame,
  InterimTranscriptionFrame,
  ProposedUserStartedSpeakingFrame,
  ProposedUserStoppedSpeakingFrame,
  type STTMetadataFrame,
  type TTSTextFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import { BotSpeechObserver } from "@pipedog/core/observers/bot_speech_observer";
import { FrameDirection, type FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { STTSettings, type STTSettingsOptions } from "@pipedog/core/services/settings";
import { SONIOX_TTFS_P99 } from "@pipedog/core/services/stt_latency";
import {
  WebsocketSTTService,
  type WebsocketSTTServiceOptions,
} from "@pipedog/core/services/stt_service";
import { State, type WebsocketClientConnection } from "@pipedog/core/services/websocket_service";
import { isLanguage, Language, resolveLanguage } from "@pipedog/core/transcriptions/language";
import { ExternalUserTurnStrategies } from "@pipedog/core/turns/user_turn_strategies";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";
import { nanosecondsToSeconds, timeNowIso8601 } from "@pipedog/core/utils/time";
import { installTracedStt } from "@pipedog/core/utils/tracing/service_decorators";
import { assertGiven, isGiven, NOT_GIVEN, type NotGiven } from "@pipedog/core/utils/types";
import { classifyErrorCode } from "./errors.ts";
import { SonioxWebSocket } from "./stream_reconnect.ts";

type Dict = Record<string, any>;

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export const KEEPALIVE_MESSAGE = '{"type": "keepalive"}';

export const FINALIZE_MESSAGE = '{"type": "finalize"}';

export const DEFAULT_AGENT_TEXT_LEAD_MS = 700;

export const END_TOKEN = "<end>";

export const FINALIZED_TOKEN = "<fin>";

// The versioned real-time model names, e.g. "stt-rt-v6".
const _VERSIONED_MODEL = /^stt-rt-v(\d+)$/;

// The first real-time model version that accepts agent text input.
const _AGENT_TEXT_INPUT_MIN_VERSION = 6;

/** Represents a key-value pair for structured general context information. */
export interface SonioxContextGeneralItem {
  key: string;
  value: string;
}

/** Represents a custom translation mapping for ambiguous or domain-specific terms. */
export interface SonioxContextTranslationTerm {
  source: string;
  target: string;
}

export interface SonioxContextObjectOptions {
  general?: SonioxContextGeneralItem[] | null;
  text?: string | null;
  terms?: string[] | null;
  translationTerms?: SonioxContextTranslationTerm[] | null;
}

/**
 * Structured context that steers transcription and translation.
 *
 * Every section is optional; supply only the ones that are relevant. Soniox
 * caps the whole object at 8k tokens.
 *
 * Learn more about context in the documentation:
 * https://soniox.com/docs/stt/concepts/context
 */
export class SonioxContextObject {
  general: SonioxContextGeneralItem[] | null;
  text: string | null;
  terms: string[] | null;
  translationTerms: SonioxContextTranslationTerm[] | null;

  constructor(options: SonioxContextObjectOptions = {}) {
    this.general = options.general ?? null;
    this.text = options.text ?? null;
    this.terms = options.terms ?? null;
    this.translationTerms = options.translationTerms ?? null;
  }

  /** The wire form, equal to Pydantic's `model_dump()` (snake_case keys, nulls kept). */
  modelDump(): Dict {
    return {
      general: this.general === null ? null : this.general.map((i) => ({ ...i })),
      text: this.text,
      terms: this.terms === null ? null : [...this.terms],
      translation_terms:
        this.translationTerms === null ? null : this.translationTerms.map((t) => ({ ...t })),
    };
  }
}

/** Determine if a token is an end token. */
export function isEndToken(token: Dict): boolean {
  return token.text === END_TOKEN || token.text === FINALIZED_TOKEN;
}

/**
 * Convert a pipedog Language to a Soniox language code.
 *
 * For a list of all supported languages, see:
 * https://soniox.com/docs/speech-to-text/core-concepts/supported-languages
 */
export function languageToSonioxLanguage(language: Language): string {
  const LANGUAGE_MAP: Partial<Record<Language, string>> = {
    [Language.AF]: "af",
    [Language.AR]: "ar",
    [Language.AZ]: "az",
    [Language.BE]: "be",
    [Language.BG]: "bg",
    [Language.BN]: "bn",
    [Language.BS]: "bs",
    [Language.CA]: "ca",
    [Language.CS]: "cs",
    [Language.CY]: "cy",
    [Language.DA]: "da",
    [Language.DE]: "de",
    [Language.EL]: "el",
    [Language.EN]: "en",
    [Language.ES]: "es",
    [Language.ET]: "et",
    [Language.EU]: "eu",
    [Language.FA]: "fa",
    [Language.FI]: "fi",
    [Language.FR]: "fr",
    [Language.GL]: "gl",
    [Language.GU]: "gu",
    [Language.HE]: "he",
    [Language.HI]: "hi",
    [Language.HR]: "hr",
    [Language.HU]: "hu",
    [Language.ID]: "id",
    [Language.IS]: "is",
    [Language.IT]: "it",
    [Language.JA]: "ja",
    [Language.KK]: "kk",
    [Language.KN]: "kn",
    [Language.KO]: "ko",
    [Language.LT]: "lt",
    [Language.LV]: "lv",
    [Language.MK]: "mk",
    [Language.ML]: "ml",
    [Language.MR]: "mr",
    [Language.MS]: "ms",
    [Language.NB]: "no",
    [Language.NL]: "nl",
    [Language.NO]: "no",
    [Language.PA]: "pa",
    [Language.PL]: "pl",
    [Language.PT]: "pt",
    [Language.RO]: "ro",
    [Language.RU]: "ru",
    [Language.SK]: "sk",
    [Language.SL]: "sl",
    [Language.SQ]: "sq",
    [Language.SR]: "sr",
    [Language.SU]: "su",
    [Language.SV]: "sv",
    [Language.SW]: "sw",
    [Language.TA]: "ta",
    [Language.TE]: "te",
    [Language.TH]: "th",
    [Language.TL]: "tl",
    [Language.TR]: "tr",
    [Language.UK]: "uk",
    [Language.UR]: "ur",
    [Language.UZ]: "uz",
    [Language.VI]: "vi",
    [Language.ZH]: "zh",
  };
  return resolveLanguage(language, LANGUAGE_MAP, true);
}

function _prepareLanguageHints(languageHints: Language[] | null): string[] | null {
  if (languageHints === null) {
    return null;
  }

  const prepared = languageHints.map((lang) => languageToSonioxLanguage(lang));
  // Remove duplicates (in case of language_hints with multiple regions).
  return Array.from(new Set(prepared));
}

/** The language most tokens carry, or null; the first one reaching the top count wins a tie. */
export function _languageFromTokens(tokens: Dict[]): Language | null {
  const counts = new Map<Language, number>();

  for (const token of tokens) {
    const language = token.language;
    if (!language) {
      continue;
    }
    if (typeof language === "string" && isLanguage(language)) {
      counts.set(language, (counts.get(language) ?? 0) + 1);
    }
  }

  let best: Language | null = null;
  let bestCount = 0;
  for (const [language, count] of counts) {
    if (count > bestCount) {
      best = language;
      bestCount = count;
    }
  }
  return best;
}

export interface SonioxSTTSettingsOptions extends STTSettingsOptions {
  languageHints?: Language[] | null | NotGiven;
  languageHintsStrict?: boolean | null | NotGiven;
  context?: SonioxContextObject | string | null | NotGiven;
  enableSpeakerDiarization?: boolean | null | NotGiven;
  enableLanguageIdentification?: boolean | null | NotGiven;
  maxEndpointDelayMs?: number | null | NotGiven;
  endpointSensitivity?: number | null | NotGiven;
  endpointLatencyAdjustmentLevel?: number | null | NotGiven;
  clientReferenceId?: string | null | NotGiven;
  enableAgentTextInput?: boolean | null | NotGiven;
  enableEchoCancellation?: boolean | null | NotGiven;
  agentTextLeadMs?: number | NotGiven;
  enableReconnect?: boolean | null | NotGiven;
  speakerFormat?: string | null | NotGiven;
}

/**
 * Settings for SonioxSTTService.
 *
 * - `languageHints`: list of language hints to use for transcription.
 * - `languageHintsStrict`: if true, strictly enforce language hints.
 * - `context`: customization for transcription. Either a
 *   `SonioxContextObject` or a plain string of background text.
 * - `enableSpeakerDiarization`: whether to enable speaker diarization. Each
 *   contiguous speaker run of a final transcript is emitted as its own frame
 *   with Soniox's speaker label as `speaker.label`. Interim transcripts are
 *   not labelled.
 * - `enableLanguageIdentification`: whether to enable language identification.
 * - `maxEndpointDelayMs`: max ms after speech ends before endpoint detection returns
 *   an endpoint (500-3000).
 * - `endpointSensitivity`: endpoint detection sensitivity (-1.0 to 1.0); higher finalizes sooner.
 * - `endpointLatencyAdjustmentLevel`: reduces endpoint latency vs. the default (0-3); higher
 *   finalizes sooner but may reduce accuracy.
 * - `clientReferenceId`: client reference ID to use for transcription.
 * - `enableAgentTextInput`: whether to send each completed bot reply to
 *   Soniox as agent text, so words the bot said (e.g. a product name) are
 *   recognized when the user says them. Defaults to true. Only takes effect
 *   on models that support agent text input (`stt-rt-v6` and later); it stays
 *   off for older models. Agent text is billed as input text tokens.
 * - `enableEchoCancellation`: whether to send the bot's speech to Soniox as
 *   agent text while it plays, which also lets Soniox cancel the bot's echo in
 *   the user's audio. Implies `enableAgentTextInput`, and likewise only takes
 *   effect on models that support it. Needs a TTS service that reports word
 *   timestamps.
 * - `agentTextLeadMs`: how far ahead of playback each of the bot's words is
 *   sent, in milliseconds. Soniox places agent text where it sits among the
 *   audio frames and wants it a little before the caller hears it; 500 to
 *   1000 is the documented range. 0 sends each word as it starts playing.
 *   Only used with `enableEchoCancellation`, and only for a TTS service that
 *   reports word timestamps.
 * - `enableReconnect`: whether to reconnect a dropped connection to the same
 *   Soniox stream, keeping the transcript and the audio sent around the drop.
 *   Soniox bills the up to 20 s a dropped stream waits for the reconnect.
 *   Defaults to false.
 * - `speakerFormat`: optional format string for diarized speaker runs. Use
 *   `{speaker}` for the speaker label, `{text}` for the transcript text, and
 *   `{speaker_number}` for the speaker's order of first appearance in the
 *   session (`1`, `2`, ...), e.g. `"{speaker}: {text}"`. If null, transcript
 *   text is not modified. Applied locally, so changing it does not reconnect.
 *
 * Endpoint detection runs in both turn detection modes. With
 * `vadForceTurnEndpoint: true` it only ends transcripts, so
 * `maxEndpointDelayMs` bounds how long the transcript of speech the local VAD
 * missed waits.
 */
export class SonioxSTTSettings extends STTSettings {
  languageHints: Language[] | null | NotGiven = NOT_GIVEN;
  languageHintsStrict: boolean | null | NotGiven = NOT_GIVEN;
  context: SonioxContextObject | string | null | NotGiven = NOT_GIVEN;
  enableSpeakerDiarization: boolean | null | NotGiven = NOT_GIVEN;
  enableLanguageIdentification: boolean | null | NotGiven = NOT_GIVEN;
  maxEndpointDelayMs: number | null | NotGiven = NOT_GIVEN;
  endpointSensitivity: number | null | NotGiven = NOT_GIVEN;
  endpointLatencyAdjustmentLevel: number | null | NotGiven = NOT_GIVEN;
  clientReferenceId: string | null | NotGiven = NOT_GIVEN;
  enableAgentTextInput: boolean | null | NotGiven = NOT_GIVEN;
  enableEchoCancellation: boolean | null | NotGiven = NOT_GIVEN;
  agentTextLeadMs: number | NotGiven = NOT_GIVEN;
  enableReconnect: boolean | null | NotGiven = NOT_GIVEN;
  speakerFormat: string | null | NotGiven = NOT_GIVEN;

  /** Fields applied locally to transcripts: changing them needs no reconnect. */
  static readonly LOCAL_FIELDS: ReadonlySet<string> = new Set(["speakerFormat"]);

  constructor(options: SonioxSTTSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

/** A shallow copy of a settings object, of the same class (`dataclasses.replace(x)`). */
function _copySettings<T extends STTSettings>(settings: T): T {
  const copy = Object.assign(Object.create(Object.getPrototypeOf(settings)), settings) as T;
  copy.extra = { ...settings.extra };
  return copy;
}

/**
 * Replace `languageHints` with `delta.language`, the field Soniox reads on connect.
 *
 * Hints given in the same delta win. A string outside `Language` stays in
 * `language` for the base class to handle.
 */
function _moveLanguageToHints(delta: STTSettings): void {
  const language = delta.language;
  if (!isGiven(language) || language === null) {
    return;
  }
  // `getattr(delta, "language_hints", NOT_GIVEN)`: an explicit null is given.
  const hints = (delta as unknown as Dict).languageHints;
  if (hints !== undefined && isGiven(hints)) {
    return;
  }
  if (typeof language !== "string" || !isLanguage(language)) {
    return;
  }
  (delta as unknown as Dict).languageHints = [language];
  delta.language = NOT_GIVEN;
}

export interface SonioxSTTServiceOptions extends WebsocketSTTServiceOptions {
  /** Soniox API key. */
  apiKey: string;
  /** Soniox WebSocket API URL. */
  url?: string;
  /**
   * Audio format for transcription. Defaults to `"pcm_s16le"`.
   */
  audioFormat?: string;
  /** Number of audio channels. Defaults to 1. */
  numChannels?: number;
  /**
   * Controls turn detection mode.
   * When true (pipedog mode, default): pipedog's user turn strategies decide
   * turn endings, and a `VADUserStoppedSpeakingFrame` sends a finalize
   * message to Soniox so the transcript arrives sooner. Soniox endpoint
   * detection still ends the transcript when the VAD misses speech, but never
   * the turn. When false (Soniox turn detection mode): Soniox endpoint
   * detection controls turn endings. Proposes a turn start on the local VAD
   * signal when a VAD analyzer is configured (most responsive) or on the
   * first transcript token otherwise, and a turn stop when the endpoint is
   * detected.
   */
  vadForceTurnEndpoint?: boolean;
  /**
   * Whether to interrupt the bot when the user starts speaking in Soniox turn
   * detection mode (`vadForceTurnEndpoint: false`). Passed along to the user
   * turn strategies this service recommends, which own the interruption; a
   * user-supplied `userTurnStrategies` overrides the recommendation and this
   * setting with it. Defaults to true.
   */
  shouldInterrupt?: boolean;
  /** Runtime-updatable settings. */
  settings?: STTSettings | null;
}

/**
 * Speech-to-Text service using Soniox's WebSocket API.
 *
 * This service connects to Soniox's WebSocket API for real-time transcription
 * with support for multiple languages, custom context, speaker diarization,
 * and more.
 *
 * For complete API documentation, see:
 * https://soniox.com/docs/speech-to-text/api-reference/websocket-api
 */
export class SonioxSTTService extends WebsocketSTTService {
  static Settings: typeof SonioxSTTSettings = SonioxSTTSettings;
  declare protected _settings: SonioxSTTSettings;

  static {
    installTracedStt(SonioxSTTService.prototype, "_handleTranscription");
  }

  protected _apiKey: string;
  protected _url: string;
  protected _vadForceTurnEndpoint: boolean;
  protected _shouldInterrupt: boolean;
  protected _audioFormat: string;
  protected _numChannels: number;
  protected _finalTranscriptionBuffer: Dict[] = [];
  protected _lastTokensReceived: number | null = null;
  // Turn tracking for Soniox turn-detection mode.
  protected _userTurnOpen = false;
  protected _receiveTask: Task<unknown> | null = null;
  // Present while echo cancellation is on, reporting the bot's words.
  protected _agentTextObserver: BotSpeechObserver | null = null;
  // Whether agent text was sent since the last segment was closed.
  protected _agentTextSegmentOpen = false;
  protected _warnedUntimedText = false;
  // Timed words waiting for their moment, each with the turn it belongs to.
  protected _agentTextWords: Queue<[TTSTextFrame, Event]> = new Queue();
  protected _agentTextSender: Task<unknown> | null = null;
  protected _agentTextLastPts = 0;
  // Set when the turn is interrupted. A word decides whether it is still
  // wanted when its turn to be sent comes round.
  protected _agentTextTurn: Event = new Event();

  /**
   * Initialize the Soniox STT service.
   *
   * @param options.apiKey Soniox API key.
   * @param options.url Soniox WebSocket API URL.
   * @param options.sampleRate Audio sample rate.
   * @param options.audioFormat Audio format for transcription. Defaults to "pcm_s16le".
   * @param options.numChannels Number of audio channels. Defaults to 1.
   * @param options.vadForceTurnEndpoint Controls turn detection mode.
   * @param options.shouldInterrupt Whether to interrupt the bot when the user
   *   starts speaking in Soniox turn detection mode.
   * @param options.settings Runtime-updatable settings.
   * @param options.ttfsP99Latency P99 latency from speech end to final
   *   transcript in seconds. Override for your deployment. See
   *   https://github.com/pipecat-ai/stt-benchmark
   *   Other options are passed to WebsocketSTTService.
   */
  constructor(options: SonioxSTTServiceOptions) {
    // --- 1. Hardcoded defaults ---
    const defaultSettings = new (new.target as typeof SonioxSTTService).Settings({
      model: "stt-rt-v6",
      language: null,
      languageHints: null,
      languageHintsStrict: null,
      context: null,
      enableSpeakerDiarization: false,
      enableLanguageIdentification: false,
      maxEndpointDelayMs: null,
      endpointSensitivity: null,
      endpointLatencyAdjustmentLevel: null,
      clientReferenceId: null,
      enableAgentTextInput: true,
      enableEchoCancellation: false,
      agentTextLeadMs: DEFAULT_AGENT_TEXT_LEAD_MS,
      enableReconnect: false,
      speakerFormat: null,
    });

    // --- 2. Settings delta (canonical API, always wins) ---
    if (options.settings !== undefined && options.settings !== null) {
      const settings = _copySettings(options.settings);
      _moveLanguageToHints(settings);
      defaultSettings.applyUpdate(settings as SonioxSTTSettings);
    }

    super({
      ...options,
      sampleRate: options.sampleRate ?? null,
      ttfsP99Latency:
        options.ttfsP99Latency === undefined ? SONIOX_TTFS_P99 : options.ttfsP99Latency,
      keepaliveTimeout: 1,
      keepaliveInterval: 5,
      settings: defaultSettings,
    });

    this._apiKey = options.apiKey;
    this._url = options.url ?? "wss://stt-rt.soniox.com/transcribe-websocket";
    this._vadForceTurnEndpoint = options.vadForceTurnEndpoint ?? true;
    this._shouldInterrupt = options.shouldInterrupt ?? true;

    // Init-only audio config
    this._audioFormat = options.audioFormat ?? "pcm_s16le";
    this._numChannels = options.numChannels ?? 1;

    const lead = defaultSettings.agentTextLeadMs;
    if (isGiven(lead) && lead < 0) {
      throw new Error(`agentTextLeadMs cannot be negative, but got ${lead}`);
    }
  }

  /**
   * Check if this service can generate processing metrics.
   *
   * @returns True, as Soniox STT supports metrics generation.
   */
  override canGenerateMetrics(): boolean {
    return true;
  }

  /**
   * Request external turn strategies in Soniox's turn-detection mode.
   *
   * With `vadForceTurnEndpoint: false` Soniox's endpoint detection decides
   * turn endings and this service proposes turn boundaries, so the user
   * aggregator resolves those rather than running local VAD/smart-turn. In
   * the default mode (`vadForceTurnEndpoint: true`) the STT proposes no
   * turns, so the defaults are left in place. Applied unless the user passed
   * their own `userTurnStrategies`.
   */
  override serviceMetadataFrame(): STTMetadataFrame {
    const frame = super.serviceMetadataFrame();
    if (!this._vadForceTurnEndpoint) {
      frame.userTurnStrategies = new ExternalUserTurnStrategies({
        enableInterruptions: this._shouldInterrupt,
      });
    }
    return frame;
  }

  /**
   * Propose a turn start (Soniox turn-detection mode only).
   *
   * Soniox has no speech-started event, so the turn opens on the local VAD
   * signal when available (fast path) or on the first transcript token
   * otherwise; whichever arrives first wins, the other is a no-op. The
   * proposal goes out before any transcription frames for the turn are
   * pushed.
   */
  protected async _userTurnStarted(): Promise<void> {
    if (this._vadForceTurnEndpoint || this._userTurnOpen) {
      return;
    }
    this._userTurnOpen = true;
    await this.broadcastFrame(ProposedUserStartedSpeakingFrame);
  }

  /**
   * Propose a turn stop (Soniox turn-detection mode only).
   *
   * Broadcast right after the endpoint's finalized TranscriptionFrame (same
   * downstream queue, so ordering is preserved).
   */
  protected async _userTurnStopped(): Promise<void> {
    if (this._vadForceTurnEndpoint || !this._userTurnOpen) {
      return;
    }
    this._userTurnOpen = false;
    await this.broadcastFrame(ProposedUserStoppedSpeakingFrame);
  }

  /**
   * Apply settings delta and reconnect if anything changed.
   *
   * A `language` replaces `languageHints`, the field Soniox reads on connect.
   *
   * @param delta A settings delta.
   * @returns Dict mapping changed field names to their previous values.
   */
  protected override async _updateSettings(delta: STTSettings): Promise<Record<string, unknown>> {
    delta = _copySettings(delta);
    _moveLanguageToHints(delta);
    const changed = await super._updateSettings(delta);

    if (Object.keys(changed).length > 0) {
      await this._updateAgentTextObserver();
    }
    const local = SonioxSTTSettings.LOCAL_FIELDS;
    if (Object.keys(changed).some((k) => !local.has(k))) {
      await this._requestReconnect();
    }

    return changed;
  }

  /**
   * Set up the service and connect.
   *
   * @param setup Configuration object containing setup parameters.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    await this._updateAgentTextObserver();
    await this._connect();
  }

  /** Stop observing the bot's speech and release the service's resources. */
  override async cleanup(): Promise<void> {
    await this._stopAgentTextObserver();
    await super.cleanup();
  }

  /**
   * Stop the Soniox STT websocket connection.
   *
   * @param frame The end frame.
   */
  override async stop(frame: EndFrame): Promise<void> {
    // The end-of-audio frame has to reach the socket before teardown closes
    // it. Trailing final tokens are not waited for: that would hold shutdown
    // open for a transcript that generates no further turn.
    await this._sendStopRecording();
    await super.stop(frame);
  }

  /**
   * Cancel the Soniox STT websocket connection.
   *
   * Compared to stop, this closes the connection without sending the
   * end-of-audio frame.
   *
   * @param frame The cancel frame.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    await super.cancel(frame);
    await this._disconnect();
  }

  /**
   * Send audio data to Soniox STT Service.
   *
   * @param audio Raw audio bytes to transcribe.
   * @returns An async generator yielding null (transcription results come
   *   via WebSocket callbacks).
   */
  override async *runStt(audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
    if (this._websocket && this._websocket.state === State.OPEN) {
      try {
        await this._websocket.send(audio);
      } catch (e) {
        rethrowIfCancelled(e);
        logger.warning(`${this}: send failed: ${errorMessage(e)}`);
      }
    }

    yield null;
  }

  /** Handle a transcription result with tracing. */
  protected async _handleTranscription(
    _transcript: string,
    _isFinal: boolean,
    _language: Language | null = null,
  ): Promise<void> {}

  /**
   * Process a frame of audio data, either buffering or transcribing it.
   *
   * @param frame The frame to process.
   * @param direction The direction of frame processing.
   */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);

    if (frame instanceof VADUserStartedSpeakingFrame) {
      // In Soniox turn-detection mode the local VAD signal is the fast
      // path for opening the turn: the first transcript token arrives a
      // full network round-trip plus model TTFB later and remains the
      // fallback when no VAD analyzer is configured. No-op in default mode
      // or mid-turn.
      await this._userTurnStarted();
    } else if (frame instanceof VADUserStoppedSpeakingFrame && this._vadForceTurnEndpoint) {
      // Send finalize message to Soniox so we get the final tokens asap.
      if (this._websocket && this._websocket.state === State.OPEN) {
        await this._websocket.send(FINALIZE_MESSAGE);
        const directionName = direction === FrameDirection.DOWNSTREAM ? "DOWNSTREAM" : "UPSTREAM";
        logger.debug(
          `Triggered finalize event on: frame.name='${frame.name}', ` +
            `direction=<FrameDirection.${directionName}: ${direction}>`,
        );
      }
    }
  }

  /**
   * Send the bot's completed reply to Soniox as agent text.
   *
   * The text arrives without turn completion markers or expression tags, and
   * goes out as one segment. With echo cancellation enabled the reply was
   * already sent while it played.
   *
   * @param text The assistant's aggregated spoken text for this turn.
   */
  protected override async _processAssistantTurn(text: string): Promise<void> {
    if (this._agentTextObserver === null && text.trim()) {
      await this._sendAgentText(text);
    }
  }

  /**
   * Whether this session takes agent text: enabled, on a model that supports it.
   *
   * Echo cancellation enables it too. Soniox ends the stream on an
   * `agent_text` message to a session that did not enable it, and on enabling
   * it for a model without support.
   */
  protected _agentTextInputEnabled(): boolean {
    const s = this._settings;
    const enabled = Boolean(s.enableAgentTextInput || s.enableEchoCancellation);
    return enabled && _supportsAgentTextInput(s.model);
  }

  /** Send text the bot is speaking, which Soniox places by its position in the audio. */
  protected async _sendAgentText(text: string, endOfSegment = true): Promise<void> {
    if (!this._agentTextInputEnabled()) {
      return;
    }
    if (this._websocket && this._websocket.state === State.OPEN) {
      const message = { type: "agent_text", text, end_of_segment: endOfSegment };
      try {
        await this._websocket.send(pyJsonDumps(message));
      } catch (e) {
        rethrowIfCancelled(e);
        logger.warning(`${this}: agent text send failed: ${errorMessage(e)}`);
      }
    }
  }

  /** Observe the bot's speech while echo cancellation is on. */
  protected async _updateAgentTextObserver(): Promise<void> {
    if (!this._setup) {
      return;
    }
    if (this._settings.enableEchoCancellation && this._agentTextInputEnabled()) {
      if (!this._agentTextObserver) {
        const observer = new BotSpeechObserver();
        observer.addEventHandler("on_bot_text", (o: BotSpeechObserver, frame: TTSTextFrame) =>
          this._onBotText(o, frame),
        );
        observer.addEventHandler(
          "on_bot_speech_ended",
          (o: BotSpeechObserver, interrupted: boolean) => this._onBotSpeechEnded(o, interrupted),
        );
        this.pipelineWorker.addObserver(observer);
        this._agentTextObserver = observer;
      }
    } else {
      await this._stopAgentTextObserver();
    }
  }

  protected async _stopAgentTextObserver(): Promise<void> {
    const observer = this._agentTextObserver;
    this._agentTextObserver = null;
    if (observer) {
      await this.pipelineWorker.removeObserver(observer);
    }
    if (this._agentTextSender) {
      await this.cancelTask(this._agentTextSender);
      this._agentTextSender = null;
    }
    this._dropAgentTextWords();
  }

  /** Time a word the bot will say against its playback, or send untimed text now. */
  protected async _onBotText(_observer: BotSpeechObserver, frame: TTSTextFrame): Promise<void> {
    if (frame.pts) {
      this._queueAgentText(frame);
      return;
    }
    if (!this._warnedUntimedText) {
      this._warnedUntimedText = true;
      logger.warning(
        `${this}: the TTS service does not report word timestamps; ` +
          "agent text is sent untimed, so echo cancellation will not work",
      );
    }
    await this._sendBotText(frame);
  }

  /**
   * Close the turn's segment, and on an interruption drop the words not yet sent.
   *
   * Each word still queued is dropped as the sender reaches it, because the
   * transport drops its audio too.
   */
  protected async _onBotSpeechEnded(
    _observer: BotSpeechObserver,
    interrupted: boolean,
  ): Promise<void> {
    if (interrupted) {
      this._agentTextTurn.set();
      this._agentTextTurn = new Event();
    }
    await this._closeAgentTextSegment();
  }

  /** Queue a timed word behind the words reported before it. */
  protected _queueAgentText(frame: TTSTextFrame): void {
    const pts = frame.pts as number;
    if (pts < this._agentTextLastPts) {
      logger.warning(
        `${this}: the TTS service reported a word timestamp earlier than ` +
          "the previous one; agent text keeps the order the words arrived in",
      );
    }
    this._agentTextLastPts = pts;
    this._agentTextWords.putNowait([frame, this._agentTextTurn]);
    // `done()` as well as null: a sender that raised is finished, and
    // without this the words after it would wait on a task that is over.
    if (this._agentTextSender === null || this._agentTextSender.done()) {
      this._agentTextSender = this.createTask(
        () => this._sendAgentTextWords(),
        "soniox-agent-text",
      ) as Task<unknown>;
    }
  }

  /** Send the queued words one after another, each when its moment comes. */
  protected async _sendAgentTextWords(): Promise<void> {
    while (true) {
      const [frame, interrupted] = await this._agentTextWords.get();
      await this._sendBotWordAt(frame, interrupted);
      this._agentTextWords.taskDone();
    }
  }

  /**
   * Send a word `agentTextLeadMs` before it is played.
   *
   * Soniox places agent text where it sits among the audio frames, and
   * recognizes the caller's reply better when the words arrive a little
   * before the caller hears them. The pts is when the audio reaches the
   * transport, so the caller hears it that much later again.
   */
  protected async _sendBotWordAt(frame: TTSTextFrame, interrupted: Event): Promise<void> {
    // Read the clock here, not at push time: whatever the frame waited in
    // the queue is time the lead would otherwise have lost.
    let delay = nanosecondsToSeconds((frame.pts as number) - this.getClock().getTime());
    delay -= assertGiven(this._settings.agentTextLeadMs) / 1000;
    if (!frame.interruptible) {
      // Uninterruptible speech plays on through an interruption.
      if (delay > 0) {
        await sleep(delay);
      }
    } else {
      // An interruption ends the wait: the transport drops this word's
      // audio, so the caller never hears it.
      try {
        await waitFor(() => interrupted.wait(), Math.max(delay, 0));
      } catch (e) {
        rethrowIfCancelled(e);
        if (!(e instanceof TimeoutError)) {
          throw e;
        }
      }
      if (interrupted.isSet()) {
        return;
      }
    }
    await this._sendBotText(frame);
  }

  /** Send one piece of the bot's text, restoring the space the aggregator stripped. */
  protected async _sendBotText(frame: TTSTextFrame): Promise<void> {
    let text = frame.text;
    if (this._agentTextSegmentOpen && !frame.includesInterFrameSpaces) {
      text = ` ${text}`;
    }
    this._agentTextSegmentOpen = true;
    await this._sendAgentText(text, false);
  }

  /** Close the open segment, if there is one. Closing it twice would open another. */
  protected async _closeAgentTextSegment(): Promise<void> {
    if (!this._agentTextSegmentOpen) {
      return;
    }
    this._agentTextSegmentOpen = false;
    await this._sendAgentText("", true);
  }

  /** Drop the words waiting on the clock, uninterruptible ones too. */
  protected _dropAgentTextWords(): void {
    this._agentTextTurn.set();
    this._agentTextTurn = new Event();
    // The event alone leaves uninterruptible speech, which ignores it, so
    // the queue itself goes too.
    while (!this._agentTextWords.empty()) {
      this._agentTextWords.getNowait();
      this._agentTextWords.taskDone();
    }
  }

  /** Send the end-of-audio frame, an empty message that ends the session. */
  protected async _sendStopRecording(): Promise<void> {
    if (this._websocket && this._websocket.state === State.OPEN) {
      try {
        await this._websocket.send("");
      } catch (e) {
        rethrowIfCancelled(e);
        logger.warning(`${this}: end-of-audio send failed: ${errorMessage(e)}`);
      }
    }
  }

  /**
   * Connect to the Soniox service.
   *
   * Establishes websocket connection and starts the receive task.
   */
  override async _connect(): Promise<void> {
    await this._connectWebsocket();

    await super._connect();

    // Started even when the connection failed: with no socket the receive
    // loop goes straight to its reconnect path, which retries the connect.
    if (!this._receiveTask) {
      this._receiveTask = this.createTask(() =>
        this._receiveTaskHandler((error, options) => this._reportError(error, options)),
      );
    }
  }

  /**
   * Disconnect from the Soniox service.
   *
   * Cleans up tasks and closes websocket connection.
   */
  override async _disconnect(): Promise<void> {
    await super._disconnect();

    if (this._receiveTask) {
      await this.cancelTask(this._receiveTask);
      this._receiveTask = null;
    }

    await this._disconnectWebsocket();
  }

  /**
   * Open a connection to a Soniox URL, authenticated with the API key.
   *
   * @param url The URL to connect to.
   * @returns The connection.
   */
  protected async _connectTo(url: string): Promise<WebsocketClientConnection> {
    return await this._websocketConnect(url, {
      additionalHeaders: { Authorization: `Bearer ${this._apiKey}` },
    });
  }

  /** Establish the websocket connection to Soniox. */
  override async _connectWebsocket(): Promise<void> {
    let websocket: WebsocketClientConnection | null = null;
    try {
      if (this._websocket && this._websocket.state === State.OPEN) {
        return;
      }

      logger.debug("Connecting to Soniox STT");

      websocket = await this._connectTo(this._url);

      const s = this._settings;

      let context: unknown = s.context;
      if (context instanceof SonioxContextObject) {
        context = context.modelDump();
      }

      // Send the initial configuration message.
      const config: Dict = {
        model: s.model,
        audio_format: this._audioFormat,
        num_channels: this._numChannels,
        // On in both modes. In pipedog mode a VAD stop finalizes sooner, and
        // the endpoint still ends the transcript of speech the VAD missed; it
        // never ends the turn.
        enable_endpoint_detection: true,
        max_endpoint_delay_ms: s.maxEndpointDelayMs,
        endpoint_sensitivity: s.endpointSensitivity,
        endpoint_latency_adjustment_level: s.endpointLatencyAdjustmentLevel,
        sample_rate: this.sampleRate,
        language_hints: _prepareLanguageHints(assertGiven(s.languageHints)),
        language_hints_strict: s.languageHintsStrict,
        context,
        enable_speaker_diarization: s.enableSpeakerDiarization,
        enable_language_identification: s.enableLanguageIdentification,
        client_reference_id: s.clientReferenceId,
      };

      // Left out unless enabled: older models reject the field.
      if (this._agentTextInputEnabled()) {
        config.enable_agent_text_input = true;
      }
      if (s.enableReconnect) {
        config.enable_reconnect = true;
      }

      // Send the configuration message.
      await websocket.send(pyJsonDumps(config));
      // Wrapped after the config, which Soniox leaves out of the client
      // messages it counts. DIVERGENCE: `_websocket` is typed as a
      // `WebsocketClientConnection`; the wrapper stands in for it (the setter
      // leaves any other connection for its owner to close).
      this._websocket = s.enableReconnect
        ? (new SonioxWebSocket(websocket, (url) =>
            this._connectTo(url),
          ) as unknown as WebsocketClientConnection)
        : websocket;
      // The new session has no open segment, and words timed against the
      // old one's audio would be placed where the bot's voice is not,
      // where they can cancel the caller's own speech.
      this._agentTextSegmentOpen = false;
      this._dropAgentTextWords();

      await this._callEventHandler("on_connected");
      logger.debug("Connected to Soniox STT");
    } catch (e) {
      rethrowIfCancelled(e);
      this._websocket = null;
      if (websocket) {
        // Clearing `_websocket` aborts only a connection stored unwrapped.
        websocket.abort();
      }
      await this.pushError(`Unable to connect to Soniox: ${errorMessage(e)}`, { exception: e });
    }
  }

  /** Close the websocket connection to Soniox. */
  override async _disconnectWebsocket(): Promise<void> {
    try {
      if (this._websocket) {
        logger.debug("Disconnecting from Soniox STT");
        await this._websocket.close();
      }
    } catch (e) {
      rethrowIfCancelled(e);
      await this.pushError(`Error closing websocket: ${errorMessage(e)}`, { exception: e });
    } finally {
      this._websocket = null;
      this._dropAgentTextWords();
      await this._callEventHandler("on_disconnected");
    }
  }

  /**
   * Get the current WebSocket connection.
   *
   * @returns The WebSocket connection.
   * @throws If the WebSocket is not connected.
   */
  protected _getWebsocket(): WebsocketClientConnection {
    if (this._websocket) {
      return this._websocket;
    }
    throw new Error("Websocket not connected");
  }

  /**
   * Receive and process websocket messages.
   *
   * Continuously processes messages from the websocket connection.
   */
  override async _receiveMessages(): Promise<void> {
    // Transcription frame will be only sent after we get the "endpoint" event.
    this._finalTranscriptionBuffer = [];

    const sendEndpointTranscript = async (): Promise<void> => {
      if (this._finalTranscriptionBuffer.length > 0) {
        const tokens = this._finalTranscriptionBuffer;
        const text = tokens.map((token) => token.text).join("");
        const language = _languageFromTokens(tokens);
        let words: [string, unknown][] | null = null;
        if (this._settings.enableSpeakerDiarization) {
          words = tokens.map((token): [string, unknown] => [token.text, token.speaker ?? null]);
        }
        const runs = this._diarizedRuns(text, words);
        // Report usage before the transcription frame so tracing can
        // attach it to the STT span the frame closes.
        await this.emitSttUsageMetrics();
        // Soniox only pushes TranscriptionFrame when an end token is received,
        // so every TranscriptionFrame is inherently finalized
        await this._pushTranscriptionRuns(runs, { language, result: tokens, finalized: true });
        await this._handleTranscription(text, true, language);
        this._finalTranscriptionBuffer = [];
      }
    };

    const finalizeTurn = async (): Promise<void> => {
      await sendEndpointTranscript();
      await this._userTurnStopped();
    };

    for await (const message of this._getWebsocket()) {
      try {
        const text = typeof message === "string" ? message : new TextDecoder().decode(message);
        const content = pyJsonLoads(text) as Dict;

        const tokens: Dict[] = content.tokens;

        if (tokens.length > 0) {
          if (!(tokens.length === 1 && tokens[0]?.text === FINALIZED_TOKEN)) {
            // Got at least one token, so we can reset the auto finalize delay.
            this._lastTokensReceived = time();
          }
          // else: ignore finalized token, prevent auto-finalize cycling.
        }

        // We will only send the final tokens after we get the "endpoint" event.
        const nonFinalTranscription: Dict[] = [];

        for (const token of tokens) {
          if (!isEndToken(token)) {
            // In Soniox turn-detection mode, the first token of a new
            // turn opens it (no-op in default mode or when a VAD
            // signal already opened the turn).
            await this._userTurnStarted();
          }
          if (token.is_final) {
            if (isEndToken(token)) {
              // Found an endpoint, tokens until here will be sent as transcript,
              // the rest will be sent as interim tokens (even final tokens).
              await finalizeTurn();
            } else {
              this._finalTranscriptionBuffer.push(token);
            }
          } else {
            nonFinalTranscription.push(token);
          }
        }

        if (this._finalTranscriptionBuffer.length > 0 || nonFinalTranscription.length > 0) {
          const finalText = this._finalTranscriptionBuffer.map((token) => token.text).join("");
          const nonFinalText = nonFinalTranscription.map((token) => token.text).join("");

          await this.pushFrame(
            new InterimTranscriptionFrame({
              // Even final tokens are sent as interim tokens as we want to send
              // nicely formatted messages - therefore waiting for the endpoint.
              text: finalText + nonFinalText,
              userId: this._userId,
              timestamp: timeNowIso8601(),
              result: [...this._finalTranscriptionBuffer, ...nonFinalTranscription],
            }),
          );
        }

        const errorCode = content.error_code;
        const errorMsg = content.error_message;
        if (errorCode || errorMsg) {
          // In case of error, still send the final transcript (if any remaining
          // in the buffer) and close any open user turn.
          await finalizeTurn();
          await this.pushError(`Error: ${errorCode} (_receive_messages) - ${errorMsg}`, {
            category: classifyErrorCode(errorCode),
          });
        }

        if (content.finished) {
          // When finished, still send the final transcript (if any remaining
          // in the buffer) and close any open user turn.
          await finalizeTurn();
          logger.debug("Transcription finished.");
          return;
        }
      } catch (e) {
        rethrowIfCancelled(e);
        if (e instanceof SyntaxError) {
          logger.warning(`Received non-JSON message: ${String(message)}`);
        } else {
          logger.warning(`Error processing message: ${errorMessage(e)}`);
        }
      }
    }
  }

  /**
   * Send a Soniox protocol-level keepalive message.
   *
   * @param _silence Silent PCM audio bytes (unused, Soniox uses a protocol message).
   */
  protected override async _sendKeepalive(_silence: Uint8Array): Promise<void> {
    if (this._websocket === null) {
      logger.warning(`${this}: websocket unavailable, skipping keepalive`);
      return;
    }
    await this._websocket.send(KEEPALIVE_MESSAGE);
  }
}

/**
 * Whether a Soniox model accepts agent text input.
 *
 * Versioned models before `stt-rt-v6` do not. Any other name is assumed to.
 */
function _supportsAgentTextInput(model: string | null | NotGiven): boolean {
  const match = typeof model === "string" ? _VERSIONED_MODEL.exec(model) : null;
  return !match || Number(match[1]) >= _AGENT_TEXT_INPUT_MIN_VERSION;
}
