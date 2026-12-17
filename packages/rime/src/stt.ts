// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/rime/stt.py

/**
 * Rime speech-to-text service implementation.
 *
 * Rime transcribes one utterance per stream and does not detect when the speaker
 * stops, so this service streams each VAD speech segment as its own request.
 *
 * Porting notes:
 * - PORTING: upstream uses the Python `rimelabs_sdk` client (`Rime(...).stt.stream(...)`),
 *   which has no JavaScript counterpart. The service takes the client through the `client`
 *   option (see `_sdk.ts` for the interface). Without one, creating the client throws
 *   "not ported yet".
 * - Untested against the real service.
 */

import {
  Event as AsyncEvent,
  gatherSettled,
  Queue,
  rethrowIfCancelled,
  type Task,
} from "@pipedog/asyncio";
import { SpeechSegmentBuffer } from "@pipedog/core/audio/speech_segment_buffer";
import {
  type CancelFrame,
  type EndFrame,
  type Frame,
  type InputAudioRawFrame,
  InterimTranscriptionFrame,
  type StartFrame,
  TranscriptionFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import type { FrameDirection, FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { STTSettings, type STTSettingsOptions } from "@pipedog/core/services/settings";
import { RIME_TTFS_P99 } from "@pipedog/core/services/stt_latency";
import { STTService, type STTServiceOptions } from "@pipedog/core/services/stt_service";
import { isLanguage, type Language } from "@pipedog/core/transcriptions/language";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { timeNowIso8601 } from "@pipedog/core/utils/time";
import { installTracedStt } from "@pipedog/core/utils/tracing/service_decorators";
import { isGiven, NOT_GIVEN, type NotGiven } from "@pipedog/core/utils/types";
import {
  createRimeClient,
  type PCMFormat,
  type Rime,
  RimeAudioFormatError,
  RimeAuthenticationError,
  RimeBillingError,
  RimeCancelledError,
  RimeInputError,
  RimePermissionError,
  RimeTimeoutError,
  RimeUnavailableError,
  ValueError,
} from "./_sdk.ts";

const _SUPPORTED_SAMPLE_RATES = [8000, 16000, 24000, 48000];
const _FALLBACK_SAMPLE_RATE = 16000;
const _MAX_CONTEXT_TERMS_BYTES = 1024;
const _CONTROL_MARKER = /<\|[\s\S]*?\|>/;

export interface RimeSTTSettingsOptions extends STTSettingsOptions {
  mode?: "written" | "verbatim" | NotGiven;
  contextTerms?: readonly string[] | NotGiven;
  outputContract?: "revised_hypotheses" | "append_fragments" | NotGiven;
}

/**
 * Settings for RimeSTTService.
 *
 * - `language`: spoken BCP-47 tag or Language value, passed to Rime unchanged.
 *   Rime documents `ar`, `cmn`, `de`, `en`, `es`, `fr`, `hi`, `id`, `it`, `ja`,
 *   `ko`, `nl` and `pt`; a regional or script variant resolves to its canonical tag.
 * - `mode`: written formatting or verbatim recognition. Rime offers verbatim in
 *   every language but `id`.
 * - `contextTerms`: recognition hints, kept in order. Each term must be nonempty,
 *   and the terms joined with `", "` must fit in 1,024 UTF-8 bytes.
 * - `model`: must be null; Rime selects the recognizer.
 * - `outputContract`: replacement hypotheses or append-only fragments. Both
 *   produce cumulative interim transcripts and one final.
 */
export class RimeSTTSettings extends STTSettings {
  mode: "written" | "verbatim" | NotGiven = NOT_GIVEN;
  contextTerms: readonly string[] | NotGiven = NOT_GIVEN;
  outputContract: "revised_hypotheses" | "append_fragments" | NotGiven = NOT_GIVEN;

  constructor(options: RimeSTTSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

function _validateSettings(settings: RimeSTTSettings): void {
  if (settings.model !== null) {
    throw new ValueError("Rime STT does not support model selection");
  }
  if (typeof settings.language !== "string" || !settings.language.trim()) {
    throw new ValueError("Rime STT language must be a nonempty BCP-47 string");
  }
  if (settings.mode !== "written" && settings.mode !== "verbatim") {
    throw new ValueError("Rime STT mode must be 'written' or 'verbatim'");
  }
  const terms = settings.contextTerms;
  if (!Array.isArray(terms)) {
    throw new ValueError("Rime STT context_terms must be a sequence of strings");
  }
  if (terms.some((term) => typeof term !== "string" || !term.trim())) {
    throw new ValueError("Rime STT context_terms must be nonempty strings");
  }
  if (terms.some((term) => _CONTROL_MARKER.test(term))) {
    throw new ValueError("Rime STT context_terms cannot contain model control markers");
  }
  if (new TextEncoder().encode(terms.join(", ")).length > _MAX_CONTEXT_TERMS_BYTES) {
    throw new ValueError("Rime STT context_terms must fit in 1,024 UTF-8 bytes when joined");
  }
  if (
    settings.outputContract !== "revised_hypotheses" &&
    settings.outputContract !== "append_fragments"
  ) {
    throw new ValueError("Rime STT output_contract must be revised_hypotheses or append_fragments");
  }
  if (Object.keys(settings.extra).length > 0) {
    throw new ValueError("Rime STT does not support additional recognition settings");
  }
}

function _errorCategory(error: unknown): ErrorCategory {
  if (error instanceof RimeAuthenticationError) {
    return ErrorCategory.AUTHENTICATION;
  }
  if (error instanceof RimePermissionError) {
    return ErrorCategory.AUTHORIZATION;
  }
  if (error instanceof RimeBillingError) {
    return ErrorCategory.QUOTA;
  }
  if (error instanceof RimeTimeoutError || error instanceof RimeUnavailableError) {
    return ErrorCategory.CONNECTIVITY;
  }
  if (error instanceof RimeInputError) {
    return ErrorCategory.INVALID_REQUEST;
  }
  if (error instanceof RimeAudioFormatError) {
    return ErrorCategory.APPLICATION;
  }
  return ErrorCategory.UNKNOWN;
}

function _frameLanguage(language: string | null): Language | null {
  return language !== null && isLanguage(language) ? language : null;
}

/** One VAD speech segment and the stream that transcribes it. */
class _Segment {
  /** The segment's position in the user's speech, from 1. */
  number: number;
  /** The settings the segment's stream uses. */
  settings: RimeSTTSettings;
  /** The segment before this one, until its final is published. */
  previous: _Segment | null;
  /** Audio for the stream, ended by null. */
  audio = new Queue<Uint8Array | null>();
  /** Set once this segment's final is published or abandoned. */
  published = new AsyncEvent();

  constructor(number: number, settings: RimeSTTSettings, previous: _Segment | null) {
    this.number = number;
    this.settings = settings;
    this.previous = previous;
  }

  async *audioStream(): AsyncGenerator<Uint8Array, void, unknown> {
    while (true) {
      const audio = await this.audio.get();
      if (audio === null) {
        return;
      }
      yield audio;
    }
  }
}

export interface RimeSTTServiceOptions extends STTServiceOptions {
  /** Rime API key. Defaults to the `RIME_API_KEY` environment variable. */
  apiKey?: string | null;
  /** Audio sample rate. If null, uses the pipeline's input rate. */
  sampleRate?: number | null;
  /** Runtime-updatable settings. */
  settings?: RimeSTTSettings | null;
  /**
   * P99 latency from speech end to final transcript in seconds.
   * Override for your deployment. See https://github.com/pipecat-ai/stt-benchmark
   */
  ttfsP99Latency?: number | null;
  /**
   * A Rime client. DIVERGENCE: upstream always builds one with `Rime(api_key=...)`; there is
   * no JavaScript SDK, so the client is injected.
   */
  client?: Rime | null;
}

/**
 * Speech-to-text service using Rime's streaming recognition.
 *
 * Rime transcribes one utterance per stream, so the service needs VAD frames
 * (from the user aggregator or a `VADProcessor`): each VAD speech segment
 * is streamed as its own request, starting with the audio from just before
 * the VAD reported speech. Ending the segment's audio asks Rime for the final
 * transcript. Finals are pushed in speech order, and one is finalized only
 * while its segment is the user's latest speech.
 *
 * Rime's model runs out of context after about 90 to 110 seconds of speech,
 * so a segment with no pause that long fails with no transcript.
 */
export class RimeSTTService extends STTService {
  static Settings: typeof RimeSTTSettings = RimeSTTSettings;
  declare protected _settings: RimeSTTSettings;

  static {
    installTracedStt(RimeSTTService.prototype, "_handleTranscription");
  }

  protected _apiKey: string | null;
  protected _client: Rime | null;
  protected _injectedClient: Rime | null;
  // Never started, so it keeps only the audio from just before speech.
  protected _preSpeech = new SpeechSegmentBuffer();
  protected _segment: _Segment | null = null;
  protected _lastSegment: _Segment | null = null;
  protected _segmentCount = 0;
  protected _segmentTasks = new Set<Task<unknown>>();

  /** Initialize the Rime STT service. */
  constructor(options: RimeSTTServiceOptions = {}) {
    const defaultSettings = new (new.target as typeof RimeSTTService).Settings({
      model: null,
      language: "en",
      mode: "written",
      contextTerms: [],
      outputContract: "revised_hypotheses",
    });
    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }
    _validateSettings(defaultSettings);

    super({
      ...options,
      sampleRate: options.sampleRate ?? null,
      settings: defaultSettings,
      ttfsP99Latency: options.ttfsP99Latency === undefined ? RIME_TTFS_P99 : options.ttfsP99Latency,
    });

    this._apiKey = options.apiKey ?? null;
    this._injectedClient = options.client ?? null;
    this._client = null;
  }

  /**
   * Check if this service can generate processing metrics.
   *
   * @returns True, as Rime STT supports metrics generation.
   */
  override canGenerateMetrics(): boolean {
    return true;
  }

  /**
   * Pass the language tag to Rime unchanged.
   *
   * @param language The language to convert.
   * @returns The BCP-47 tag of `language`.
   */
  override languageToServiceLanguage(language: Language): string {
    return language;
  }

  /**
   * Get the rate audio is sent at: the input rate, or 16 kHz if Rime doesn't take it.
   *
   * @returns The sample rate in Hz.
   */
  override get sendSampleRate(): number {
    if (_SUPPORTED_SAMPLE_RATES.includes(this.sampleRate)) {
      return this.sampleRate;
    }
    return _FALLBACK_SAMPLE_RATE;
  }

  /**
   * Apply a settings delta, used by segments that start afterwards.
   *
   * `model` and `extra` are ignored with a warning. A delta with an
   * invalid value is rejected whole and reported as an error.
   *
   * @param delta A Rime STT settings delta.
   * @returns Object mapping changed field names to their previous values.
   */
  protected override async _updateSettings(delta: STTSettings): Promise<Record<string, unknown>> {
    const rimeDelta = delta as RimeSTTSettings;
    const unsupported = new Set(Object.keys(rimeDelta.extra));
    if (isGiven(rimeDelta.model) && rimeDelta.model !== null) {
      unsupported.add("model");
    }
    this._warnUnhandledUpdatedSettings(unsupported);
    rimeDelta.model = NOT_GIVEN;
    rimeDelta.extra = {};
    const candidate = this._settings.copy();
    candidate.applyUpdate(rimeDelta);
    try {
      _validateSettings(candidate);
    } catch (error) {
      rethrowIfCancelled(error);
      if (!(error instanceof ValueError)) {
        throw error;
      }
      await this.pushError(`Rime STT settings update rejected: ${error.message}`, {
        exception: error,
        category: ErrorCategory.APPLICATION,
      });
      return {};
    }
    return await super._updateSettings(delta);
  }

  /**
   * Set up the service.
   *
   * @param setup Configuration object containing setup parameters.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    this._preSpeech.setSampleRate(this.sendSampleRate);
  }

  /**
   * Start the service and create the Rime client.
   *
   * @param frame The start frame.
   */
  override async start(frame: StartFrame): Promise<void> {
    await super.start(frame);
    await this._ensureClient();
  }

  /**
   * Finish transcribing the segments in progress, then stop.
   *
   * @param frame The end frame.
   */
  override async stop(frame: EndFrame): Promise<void> {
    this._endSegment();
    if (this._segmentTasks.size > 0) {
      await gatherSettled(...this._segmentTasks);
    }
    await this._closeClient();
    await super.stop(frame);
  }

  /**
   * Stop at once, dropping the segments in progress.
   *
   * @param frame The cancel frame.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    await this._cancelSegments();
    await this._closeClient();
    await super.cancel(frame);
  }

  /** Release the Rime client at teardown. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this._cancelSegments();
    await this._closeClient();
  }

  /**
   * Process frames, streaming each VAD speech segment as its own request.
   *
   * @param frame The frame to process.
   * @param direction The direction of frame processing.
   */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);

    if (frame instanceof VADUserStartedSpeakingFrame) {
      await this._startSegment();
    } else if (frame instanceof VADUserStoppedSpeakingFrame) {
      if (this._segment !== null) {
        this.requestFinalize();
      }
      this._endSegment();
    }
  }

  /**
   * Stream audio within a speech segment, and keep the audio just before one.
   *
   * The audio kept goes through the same resampler as the audio streamed,
   * so a segment's audio stays continuous where its pre-speech ends.
   *
   * @param frame The audio frame to process.
   * @param direction The direction of frame processing.
   */
  override async processAudioFrame(
    frame: InputAudioRawFrame,
    direction: FrameDirection,
  ): Promise<void> {
    if (this._segment !== null) {
      await super.processAudioFrame(frame, direction);
    } else if (!this.isMuted) {
      this._preSpeech.append(await this._resampleAudioFrame(frame));
    }
  }

  /**
   * Send audio to the current segment's stream.
   *
   * @param audio Raw 16-bit mono PCM audio at the send sample rate.
   * @yields null, as transcripts arrive from the segment's stream.
   */
  override async *runStt(audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
    if (this._segment !== null) {
      this._sendAudio(this._segment, audio);
    }
    yield null;
  }

  /** Handle a transcription result with tracing. */
  protected async _handleTranscription(
    _transcript: string,
    _isFinal: boolean,
    _language: Language | null = null,
  ): Promise<void> {}

  protected _sendAudio(segment: _Segment, audio: Uint8Array): void {
    segment.audio.putNowait(audio);
  }

  protected async _ensureClient(): Promise<boolean> {
    if (this._client !== null) {
      return true;
    }
    try {
      this._client = this._injectedClient ?? createRimeClient({ apiKey: this._apiKey });
    } catch (e) {
      rethrowIfCancelled(e);
      await this._pushRimeError(e);
      return false;
    }
    return true;
  }

  protected async _closeClient(): Promise<void> {
    if (this._client !== null) {
      const client = this._client;
      this._client = null;
      await client.close();
    }
  }

  protected async _startSegment(): Promise<void> {
    this._endSegment();
    if (this.isMuted || !this.isUsable || !(await this._ensureClient())) {
      return;
    }
    this._segmentCount += 1;
    const segment = new _Segment(this._segmentCount, this._settings.copy(), this._lastSegment);
    this._segment = this._lastSegment = segment;
    const preSpeech = this._preSpeech.stop();
    if (preSpeech.length > 0) {
      this._recordSttAudioUsage(preSpeech);
      this._sendAudio(segment, preSpeech);
    }
    const task = this.createTask(() => this._transcribe(segment), `rime_stt_${segment.number}`);
    this._segmentTasks.add(task);
    task.addDoneCallback(() => this._segmentTasks.delete(task));
  }

  protected _endSegment(): void {
    if (this._segment !== null) {
      this._segment.audio.putNowait(null);
      this._segment = null;
    }
  }

  protected async _cancelSegments(): Promise<void> {
    this._segment = null;
    for (const task of [...this._segmentTasks]) {
      await this.cancelTask(task);
    }
  }

  /** Stream a segment to Rime and push its transcripts in speech order. */
  protected async _transcribe(segment: _Segment): Promise<void> {
    const client = this._client as Rime;
    const settings = segment.settings;
    let text = "";
    let final: { text: string; language: string } | null = null;
    try {
      const stream = client.stt.stream(segment.audioStream(), {
        language: settings.language as string,
        mode: settings.mode as "written" | "verbatim",
        contextTerms: [...(settings.contextTerms as readonly string[])],
        outputContract: settings.outputContract as "revised_hypotheses" | "append_fragments",
        inputFormat: { sampleRate: this.sendSampleRate, channels: 1 } as PCMFormat,
      });
      try {
        for await (const update of stream) {
          if (update.kind === "final") {
            final = update;
            continue;
          }
          text = update.kind === "delta" ? text + update.text : update.text;
          // Drop a later segment's interims until the earlier final is
          // out; the next interim replaces them.
          const previous = segment.previous;
          if (text && (previous === null || previous.published.isSet())) {
            await this.pushFrame(
              new InterimTranscriptionFrame({
                text,
                userId: this._userId,
                timestamp: timeNowIso8601(),
                language: _frameLanguage(settings.language as string),
                result: update,
              }),
            );
          }
        }
      } finally {
        await stream.close();
      }
      if (segment.previous !== null) {
        await segment.previous.published.wait();
      }
      if (final !== null) {
        await this._pushFinal(segment, final.text, final.language, final);
      }
    } catch (e) {
      rethrowIfCancelled(e);
      if (!(e instanceof RimeCancelledError)) {
        await this._pushRimeError(e);
      }
    } finally {
      segment.published.set();
      segment.previous = null;
      if (this._segment === segment) {
        this._segment = null;
      }
    }
  }

  protected async _pushFinal(
    segment: _Segment,
    text: string,
    language: string,
    result: unknown,
  ): Promise<void> {
    // Once the user speaks again, this final covers only the words before
    // they resumed, so only the latest segment's final is finalized.
    const latest = segment.number === this._segmentCount;
    // An empty final has no words to add, but the latest one still tells
    // the user turn that no more transcripts are coming.
    if (!text && !latest) {
      return;
    }
    if (latest) {
      this.confirmFinalize();
    }
    const frameLanguage = _frameLanguage(language);
    // Report usage before the transcription frame so tracing can attach it
    // to the STT span the frame closes.
    await this.emitSttUsageMetrics();
    await this.pushFrame(
      new TranscriptionFrame({
        text,
        userId: this._userId,
        timestamp: timeNowIso8601(),
        language: frameLanguage,
        result,
      }),
    );
    await this._handleTranscription(text, true, frameLanguage);
  }

  protected async _pushRimeError(error: unknown): Promise<void> {
    // Rime's messages can echo request data such as context terms, so the
    // message names only the error type and request.
    const requestId = (error as { requestId?: string | null } | null)?.requestId;
    const request = requestId ? ` (request ${requestId})` : "";
    const name = error instanceof Error ? error.constructor.name : typeof error;
    await this.pushError(`Rime STT request failed: ${name}${request}`, {
      exception: error,
      category: _errorCategory(error),
    });
  }
}
