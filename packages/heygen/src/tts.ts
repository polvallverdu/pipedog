// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/heygen/tts.py

/**
 * HeyGen Voice text-to-speech service implementation.
 *
 * Provides two TTS services against HeyGen Voice:
 *
 * - `HeyGenTTSService` streams text in and audio out over the
 *   `/v3/models/audio/tts/multi-stream-input` WebSocket, with word timestamps.
 * - `HeyGenHttpTTSService` streams raw PCM audio from the
 *   `POST /v3/models/audio/tts/stream` endpoint, one request per sentence.
 *
 * See https://developers.heygen.com/docs/voices/heygen-voice-speech.
 *
 * Porting notes:
 * - The WebSocket service connects through core's `websocketConnect` (via
 *   `WebsocketService._websocketConnect()`), sending the `x-api-key` header on the
 *   handshake. DIVERGENCE: the standard `WebSocket` has no maximum message size, so
 *   upstream's 16 MB `max_size` is not applied, and a refused handshake's response
 *   body is not available, so only its HTTP status is reported.
 * - `HeyGenHttpTTSService` uses `fetch`. Upstream's required `aiohttp_session` becomes
 *   an optional `fetch` function (defaults to the global `fetch`).
 */

import { abortable, currentSignal, rethrowIfCancelled, type Task } from "@pipedog/asyncio";
import {
  ErrorFrame,
  type Frame,
  TTSAudioRawFrame,
  TTSStoppedFrame,
} from "@pipedog/core/frames/frames";
import type { FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { TTSSettings, type TTSSettingsOptions } from "@pipedog/core/services/settings";
import {
  TTSService,
  type TTSServiceOptions,
  WebsocketTTSService,
  type WebsocketTTSServiceOptions,
} from "@pipedog/core/services/tts_service";
import { ConnectionClosed, State } from "@pipedog/core/services/websocket_service";
import { Language, resolveLanguage } from "@pipedog/core/transcriptions/language";
import { base64ToBytes } from "@pipedog/core/utils/base64";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps } from "@pipedog/core/utils/py_json";
import { installTracedTts } from "@pipedog/core/utils/tracing/service_decorators";
import { assertGiven, isGiven, NOT_GIVEN, type NotGiven } from "@pipedog/core/utils/types";

type Dict = Record<string, any>;

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Python truthiness: empty strings, lists and dicts, `0` and `None` are false. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return Boolean(value);
}

/** Python `str(None)`. */
function pyStr(value: unknown): string {
  return value === null || value === undefined ? "None" : String(value);
}

/** Python `str(float)`: whole numbers keep their `.0`. */
function pyFloatStr(value: number): string {
  return Number.isInteger(value) ? `${value}.0` : `${value}`;
}

// Nadine, a HeyGen public voice. All HeyGen Voice models serve it.
const DEFAULT_VOICE_ID = "83548de556df48ba8c09c42a57c51d85";

const HTTP_SAMPLE_RATES: readonly number[] = [8000, 16000, 22050, 24000, 44100, 48000];

const WEBSOCKET_SAMPLE_RATES: readonly number[] = [8000, 16000, 22050, 24000, 32000, 44100, 48000];

// HeyGen synthesizes at this rate when it does not offer the pipeline rate, and
// its audio is resampled to the pipeline's rate.
const FALLBACK_SAMPLE_RATE = 24000;

const KEEPALIVE_INTERVAL_S = 10;

// The service never opens this context. Idle keepalives close it.
const KEEPALIVE_CONTEXT_ID = "pipecat-keepalive";

const ERROR_CATEGORIES: ReadonlyMap<string, ErrorCategory> = new Map([
  ["rate_limit_exceeded", ErrorCategory.RATE_LIMIT],
  ["usage_limit_reached", ErrorCategory.QUOTA],
  ["insufficient_credit", ErrorCategory.QUOTA],
  ["plan_upgrade_required", ErrorCategory.QUOTA],
]);

const LANGUAGE_MAP: Partial<Record<Language, string>> = {
  [Language.AR]: "ar",
  [Language.BE]: "be",
  [Language.BG]: "bg",
  [Language.CA]: "ca",
  [Language.CS]: "cs",
  [Language.DA]: "da",
  [Language.DE]: "de",
  [Language.EL]: "el",
  [Language.EN]: "en",
  [Language.ES]: "es",
  [Language.FA]: "fa",
  [Language.FI]: "fi",
  [Language.FR]: "fr",
  [Language.HE]: "he",
  [Language.HI]: "hi",
  [Language.HR]: "hr",
  [Language.HU]: "hu",
  [Language.ID]: "id",
  [Language.IT]: "it",
  [Language.JA]: "ja",
  [Language.KO]: "ko",
  [Language.MK]: "mk",
  [Language.MS]: "ms",
  [Language.NL]: "nl",
  [Language.PL]: "pl",
  [Language.PT]: "pt",
  [Language.RO]: "ro",
  [Language.RU]: "ru",
  [Language.SK]: "sk",
  [Language.SL]: "sl",
  [Language.SR]: "sr",
  [Language.SV]: "sv",
  [Language.TA]: "ta",
  [Language.TH]: "th",
  [Language.TL]: "tl",
  [Language.TR]: "tr",
  [Language.UK]: "uk",
  [Language.VI]: "vi",
  [Language.ZH]: "zh",
};

const LANGUAGES: ReadonlySet<string> = new Set(Object.values(LANGUAGE_MAP));

/**
 * Convert a Language enum to a HeyGen Voice language code.
 *
 * HeyGen Voice takes lowercase ISO 639-1 codes and has no regional accents, so
 * regional variants (e.g. `en-US`) resolve to their base code (`en`).
 *
 * @param language The Language enum value to convert.
 * @returns The corresponding HeyGen language code. A code HeyGen Voice doesn't
 *   support is logged, and the services don't send it.
 */
export function languageToHeygenLanguage(language: Language): string {
  const code = resolveLanguage(language, LANGUAGE_MAP, true);
  if (!LANGUAGES.has(code)) {
    logger.warning(
      `Language code [${code}] not applied. HeyGen Voice doesn't support it, ` +
        "so HeyGen detects the language.",
    );
  }
  return code;
}

/** Return the PCM rate to request from HeyGen for the pipeline's rate. */
function synthesisRate(sampleRate: number, supported: readonly number[]): number {
  if (supported.includes(sampleRate)) {
    return sampleRate;
  }
  logger.warning(
    `HeyGen cannot synthesize ${sampleRate} Hz (supports [${supported.join(", ")}]); ` +
      `synthesizing at ${FALLBACK_SAMPLE_RATE} Hz and resampling on output`,
  );
  return FALLBACK_SAMPLE_RATE;
}

/**
 * Unwrap HeyGen's `{"error": {"code", "message", "request_id"}}` envelope.
 *
 * @param body A response body or WebSocket message.
 * @returns The error's code, message and request ID, or the raw body if it is not
 *   an envelope.
 */
function errorDetail(body: string | Uint8Array): string {
  const text = typeof body === "string" ? body : new TextDecoder().decode(body);
  try {
    const error = JSON.parse(text).error;
    if (error === undefined || error === null || error.code === undefined) {
      throw new TypeError("not an envelope");
    }
    if (error.message === undefined) {
      throw new TypeError("not an envelope");
    }
    return `${pyStr(error.code)}: ${pyStr(error.message)} (request_id: ${pyStr(error.request_id)})`;
  } catch (e) {
    rethrowIfCancelled(e);
    return text.slice(0, 500);
  }
}

/** Yield a body stream's bytes as they arrive, in chunks of at most `chunkSize` bytes. */
async function* iterChunked(
  body: ReadableStream<Uint8Array> | null,
  chunkSize: number,
): AsyncGenerator<Uint8Array, void, unknown> {
  if (!body) return;
  const reader = body.getReader();
  try {
    while (true) {
      const { done, value } = await abortable(reader.read());
      if (done) break;
      if (!value || value.length === 0) continue;
      for (let offset = 0; offset < value.length; offset += chunkSize) {
        yield value.subarray(offset, Math.min(offset + chunkSize, value.length));
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch (e) {
      rethrowIfCancelled(e);
    }
  }
}

export interface HeyGenHttpTTSSettingsOptions extends TTSSettingsOptions {
  applyTextNormalization?: "auto" | "on" | "off" | null | NotGiven;
  expressivenessBoost?: number | null | NotGiven;
  speed?: number | null | NotGiven;
  pitchShift?: number | null | NotGiven;
  pitchVariance?: number | null | NotGiven;
  seed?: number | null | NotGiven;
}

/**
 * Settings for HeyGenHttpTTSService.
 *
 * Fields:
 * - `model`: HeyGen Voice model: `heygen-voice-1`, `heygen-voice-1-turbo`,
 *   or `heygen-voice-1-turbo-free`.
 * - `voice`: HeyGen voice ID: a public voice, or an instant or professional
 *   clone in your workspace. A professional clone needs the `heygen-voice-1`
 *   model; the Turbo models refuse it.
 * - `language`: Language of the text. If `null`, HeyGen detects it.
 * - `applyTextNormalization`: Text normalization mode (`"auto"`, `"on"` or
 *   `"off"`). If `null`, HeyGen uses `"auto"`.
 * - `expressivenessBoost`: Voice expressiveness from 0.0 to 1.0. If `null`,
 *   HeyGen chooses it.
 * - `speed`: Speaking rate from 0.75 to 1.25. If `null`, HeyGen uses the
 *   voice's own rate.
 * - `pitchShift`: Pitch shift in semitones, from -4.0 to 4.0. If `null`,
 *   HeyGen keeps the voice's pitch.
 * - `pitchVariance`: Pitch variation from 0.5 to 2.0, where 1.0 is the voice's
 *   own variation. If `null`, HeyGen keeps it.
 * - `seed`: Generation seed from 0 to 4294967295, which makes a repeated
 *   request sound the same on a best-effort basis. If `null`, HeyGen
 *   picks one at random.
 */
export class HeyGenHttpTTSSettings extends TTSSettings {
  applyTextNormalization: "auto" | "on" | "off" | null | NotGiven = NOT_GIVEN;
  expressivenessBoost: number | null | NotGiven = NOT_GIVEN;
  speed: number | null | NotGiven = NOT_GIVEN;
  pitchShift: number | null | NotGiven = NOT_GIVEN;
  pitchVariance: number | null | NotGiven = NOT_GIVEN;
  seed: number | null | NotGiven = NOT_GIVEN;

  constructor(options: HeyGenHttpTTSSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

export interface HeyGenHttpTTSServiceOptions extends TTSServiceOptions {
  /** HeyGen API key. */
  apiKey: string;
  /**
   * `fetch` used for HTTP requests. Defaults to the global `fetch`.
   *
   * DIVERGENCE: upstream takes a required `aiohttp_session`.
   */
  fetch?: typeof fetch | null;
  /** HeyGen API base URL. */
  baseUrl?: string;
  /** Runtime-updatable settings. */
  settings?: HeyGenHttpTTSSettings | null;
}

/**
 * HeyGen Voice HTTP text-to-speech service.
 *
 * Sends each sentence to HeyGen's streaming speech endpoint and yields the raw
 * PCM audio as it arrives.
 *
 * Defaults to `heygen-voice-1-turbo`, the lowest-latency model, and the
 * public voice Nadine. Professional voice clones need `heygen-voice-1`.
 */
export class HeyGenHttpTTSService extends TTSService {
  static Settings: typeof HeyGenHttpTTSSettings = HeyGenHttpTTSSettings;
  declare protected _settings: HeyGenHttpTTSSettings;

  static {
    installTracedTts(HeyGenHttpTTSService.prototype, "runTts");
  }

  protected _apiKey: string;
  protected _fetch: typeof fetch;
  protected _url: string;
  // HeyGen's synthesis rate, resolved in setup().
  protected _synthesisSampleRate = FALLBACK_SAMPLE_RATE;

  /**
   * Initialize the HeyGen TTS service.
   *
   * @param options.apiKey HeyGen API key.
   * @param options.fetch `fetch` used for HTTP requests (upstream: an aiohttp session).
   * @param options.baseUrl HeyGen API base URL.
   * @param options.sampleRate Output audio sample rate in Hz. If null, uses the
   *   pipeline default.
   * @param options.settings Runtime-updatable settings.
   *   Other options are passed to `TTSService`.
   */
  constructor(options: HeyGenHttpTTSServiceOptions) {
    const defaultSettings = new (new.target as typeof HeyGenHttpTTSService).Settings({
      model: "heygen-voice-1-turbo",
      voice: DEFAULT_VOICE_ID,
      language: null,
      applyTextNormalization: null,
      expressivenessBoost: null,
      speed: null,
      pitchShift: null,
      pitchVariance: null,
      seed: null,
    });

    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    super({
      ...options,
      sampleRate: options.sampleRate ?? null,
      pushStartFrame: true,
      pushStopFrames: true,
      settings: defaultSettings,
    });

    this._apiKey = options.apiKey;
    this._fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this._url = `${(options.baseUrl ?? "https://api.heygen.com").replace(/\/+$/, "")}/v3/models/audio/tts/stream`;
  }

  /**
   * Set up the service.
   *
   * @param setup Configuration object containing setup parameters.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    this._synthesisSampleRate = synthesisRate(this.sampleRate, HTTP_SAMPLE_RATES);
  }

  /** Check if this service can generate processing metrics. */
  override canGenerateMetrics(): boolean {
    return true;
  }

  /**
   * Convert a Language enum to a HeyGen Voice language code.
   *
   * @param language The language to convert.
   * @returns The HeyGen language code.
   */
  override languageToServiceLanguage(language: Language): string | null {
    return languageToHeygenLanguage(language);
  }

  /**
   * Generate speech from text using HeyGen's streaming speech endpoint.
   *
   * @param text Text to synthesize.
   * @param contextId Unique identifier for this TTS context.
   * @returns Audio frames containing the synthesized speech.
   */
  override async *runTts(text: string, contextId: string): AsyncGenerator<Frame | null, void> {
    const headers = { "x-api-key": this._apiKey, "Content-Type": "application/json" };
    const payload: Dict = {
      text,
      voice_id: assertGiven(this._settings.voice),
      model: assertGiven(this._settings.model),
      output_format: {
        encoding: "pcm",
        sample_rate_hertz: this._synthesisSampleRate,
      },
    };
    // HeyGen refuses a language it does not speak, and detects one left out.
    const language = assertGiven(this._settings.language) as string | null;
    if (language !== null && LANGUAGES.has(language)) {
      payload.language = language;
    }
    const optional: [string, unknown][] = [
      ["apply_text_normalization", this._settings.applyTextNormalization],
      ["expressiveness_boost", this._settings.expressivenessBoost],
      ["speed", this._settings.speed],
      ["pitch_shift", this._settings.pitchShift],
      ["pitch_variance", this._settings.pitchVariance],
      ["seed", this._settings.seed],
    ];
    for (const [name, value] of optional) {
      if (value !== null && isGiven(value)) {
        payload[name] = value;
      }
    }

    try {
      const response = await abortable(
        this._fetch(this._url, {
          method: "POST",
          headers,
          body: pyJsonDumps(payload),
          signal: currentSignal(),
        }),
      );
      try {
        if (response.status !== 200) {
          const error = errorDetail(await abortable(response.text()));
          yield new ErrorFrame({
            error: `HeyGen TTS error (status: ${response.status}): ${error}`,
          });
          return;
        }

        await this.startTtsUsageMetrics(text);

        // A chunk can split a sample. The helper keeps frames sample-aligned.
        for await (const frame of this._streamAudioFramesFromIterator(
          iterChunked(response.body, this.chunkSize),
          { inSampleRate: this._synthesisSampleRate, contextId },
        )) {
          await this.stopTtfbMetrics();
          yield frame;
        }
      } finally {
        await response.body?.cancel().catch(() => {});
      }
    } catch (e) {
      rethrowIfCancelled(e);
      yield new ErrorFrame({ error: `HeyGen TTS error: ${errorMessage(e)}` });
    }
  }
}

export interface HeyGenTTSSettingsOptions extends TTSSettingsOptions {
  applyTextNormalization?: "auto" | "on" | "off" | null | NotGiven;
  expressivenessBoost?: number | null | NotGiven;
}

/**
 * Settings for HeyGenTTSService.
 *
 * Fields:
 * - `model`: HeyGen Voice model: `heygen-voice-1`, `heygen-voice-1-turbo`
 *   or `heygen-voice-1-turbo-free`.
 * - `voice`: HeyGen voice ID: a public voice or an instant clone in your workspace.
 * - `language`: Language of the text. If `null`, HeyGen detects it.
 * - `applyTextNormalization`: Text normalization mode (`"auto"`, `"on"` or
 *   `"off"`). If `null`, HeyGen uses `"auto"`.
 * - `expressivenessBoost`: Voice expressiveness from 0.0 to 1.0. If `null`,
 *   HeyGen chooses it.
 */
export class HeyGenTTSSettings extends TTSSettings {
  applyTextNormalization: "auto" | "on" | "off" | null | NotGiven = NOT_GIVEN;
  expressivenessBoost: number | null | NotGiven = NOT_GIVEN;

  constructor(options: HeyGenTTSSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

/**
 * Word-timing state of one context.
 *
 * Fields:
 * - `offsetS`: Seconds of the context's audio before the current message. Each
 *   alignment's times start at zero, and some audio has no alignment.
 * - `partialWord`: A word whose end has not arrived yet.
 * - `partialWordStartS`: Start time of `partialWord`.
 */
class WordClock {
  offsetS = 0.0;
  partialWord = "";
  partialWordStartS = 0.0;

  /**
   * Take one audio message's character alignment.
   *
   * @param alignment The message's `chars` and `charStartTimesMs`.
   * @param perCharacter Whether each character is a word, as in Chinese and
   *   Japanese, which have no spaces between words.
   * @returns The (word, start seconds) pairs this alignment completes.
   */
  add(alignment: Dict, perCharacter: boolean): [string, number][] {
    const words: [string, number][] = [];
    const chars: string[] = alignment.chars;
    const starts: number[] = alignment.charStartTimesMs;
    const n = Math.min(chars.length, starts.length);
    for (let i = 0; i < n; i++) {
      const char = chars[i] as string;
      const startMs = starts[i] as number;
      if (char !== " ") {
        if (!this.partialWord) {
          this.partialWordStartS = this.offsetS + startMs / 1000;
        }
        this.partialWord += char;
      }
      if (this.partialWord && (char === " " || perCharacter)) {
        words.push([this.partialWord, this.partialWordStartS]);
        this.partialWord = "";
      }
    }
    return words;
  }
}

export interface HeyGenTTSServiceOptions extends WebsocketTTSServiceOptions {
  /** HeyGen API key. */
  apiKey: string;
  /** HeyGen WebSocket base URL. */
  url?: string;
  /**
   * Whether `<break time="1s"/>` tags become pauses. Without it, HeyGen closes the
   * WebSocket on a break tag.
   */
  enableSsmlParsing?: boolean | null;
  /** Whether HeyGen stores a copy of the audio and text. If null, HeyGen stores them. */
  enableLogging?: boolean | null;
  /** Your identifier for the end user, recorded with HeyGen's usage for attribution. */
  endUserId?: string | null;
  /** Runtime-updatable settings. */
  settings?: HeyGenTTSSettings | null;
}

/**
 * HeyGen Voice WebSocket text-to-speech service.
 *
 * Streams text to HeyGen's `multi-stream-input` WebSocket and plays the audio
 * as it arrives. One connection carries a context per turn, and an interruption
 * closes the turn's context without reconnecting. HeyGen's per-character
 * alignment drives word-level `TTSTextFrame` objects, so an interruption
 * commits only the words actually spoken.
 *
 * Defaults to `heygen-voice-1-turbo` and the public voice Nadine.
 * Professional voice clones are served only by `HeyGenHttpTTSService`.
 */
export class HeyGenTTSService extends WebsocketTTSService {
  static Settings: typeof HeyGenTTSSettings = HeyGenTTSSettings;
  declare protected _settings: HeyGenTTSSettings;

  static {
    installTracedTts(HeyGenTTSService.prototype, "runTts");
  }

  protected _apiKey: string;
  protected _url: string;
  protected _enableSsmlParsing: boolean | null;
  protected _enableLogging: boolean | null;
  protected _endUserId: string | null;

  protected _receiveTask: Task<unknown> | null = null;
  // HeyGen's synthesis rate, resolved in setup().
  protected _synthesisSampleRate = FALLBACK_SAMPLE_RATE;
  // Open contexts. A message that names any other context opens it at HeyGen.
  protected _openContexts: Set<string> = new Set();
  protected _wordClocks: Map<string, WordClock> = new Map();

  /**
   * Initialize the HeyGen WebSocket TTS service.
   *
   * @param options.apiKey HeyGen API key.
   * @param options.url HeyGen WebSocket base URL.
   * @param options.sampleRate Output audio sample rate in Hz. If null, uses the
   *   pipeline default.
   * @param options.enableSsmlParsing Whether `<break time="1s"/>` tags become pauses.
   *   Without it, HeyGen closes the WebSocket on a break tag.
   * @param options.enableLogging Whether HeyGen stores a copy of the audio and text.
   *   If null, HeyGen stores them.
   * @param options.endUserId Your identifier for the end user, recorded with HeyGen's
   *   usage for attribution.
   * @param options.settings Runtime-updatable settings.
   * @param options.textAggregationMode How to aggregate incoming text before synthesis.
   *   `TextAggregationMode.TOKEN` streams LLM tokens as they arrive, and
   *   HeyGen generates at each sentence end.
   *   Other options are passed to `WebsocketTTSService`.
   */
  constructor(options: HeyGenTTSServiceOptions) {
    const defaultSettings = new (new.target as typeof HeyGenTTSService).Settings({
      model: "heygen-voice-1-turbo",
      voice: DEFAULT_VOICE_ID,
      language: null,
      applyTextNormalization: null,
      expressivenessBoost: null,
    });

    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    super({
      ...options,
      textAggregationMode: options.textAggregationMode ?? null,
      pushTextFrames: false,
      pushStartFrame: true,
      // HeyGen closes the socket at more than 5 running contexts. So a turn
      // plays its audio before the next turn opens a context.
      pauseFrameProcessing: true,
      // HeyGen joins text messages without a separator.
      appendTrailingSpace: true,
      sampleRate: options.sampleRate ?? null,
      settings: defaultSettings,
    });

    this._apiKey = options.apiKey;
    this._url = (options.url ?? "wss://api.heygen.com").replace(/\/+$/, "");
    this._enableSsmlParsing = options.enableSsmlParsing ?? null;
    this._enableLogging = options.enableLogging ?? null;
    this._endUserId = options.endUserId ?? null;
  }

  /** Check if this service can generate processing metrics. */
  override canGenerateMetrics(): boolean {
    return true;
  }

  /**
   * Convert a Language enum to a HeyGen Voice language code.
   *
   * @param language The language to convert.
   * @returns The HeyGen language code.
   */
  override languageToServiceLanguage(language: Language): string | null {
    return languageToHeygenLanguage(language);
  }

  /**
   * Set up the service and connect.
   *
   * @param setup Configuration object containing setup parameters.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    this._synthesisSampleRate = synthesisRate(this.sampleRate, WEBSOCKET_SAMPLE_RATES);
    await this._connect();
  }

  override async _connect(): Promise<void> {
    await super._connect();

    await this._connectWebsocket();

    if (this._websocket && !this._receiveTask) {
      this._receiveTask = this.createTask(() =>
        this._receiveTaskHandler((error, options) => this._reportError(error, options)),
      );
    }

    if (this._websocket) {
      this._createKeepaliveTask(KEEPALIVE_INTERVAL_S);
    }
  }

  override async _disconnect(): Promise<void> {
    await super._disconnect();

    if (this._receiveTask) {
      await this.cancelTask(this._receiveTask);
      this._receiveTask = null;
    }

    await this._cancelKeepaliveTask();

    await this._disconnectWebsocket();
  }

  /** Apply a settings delta. Every setting is in the URL, so a change reconnects. */
  protected override async _updateSettings(delta: TTSSettings): Promise<Record<string, unknown>> {
    const changed = await super._updateSettings(delta);

    if (Object.keys(changed).length > 0) {
      await this._disconnect();
      await this._connect();
    }

    return changed;
  }

  protected _buildWebsocketUrl(): string {
    const params: Record<string, string> = {
      voice_id: assertGiven(this._settings.voice) as string,
      model: assertGiven(this._settings.model) as string,
      output_format: `pcm_${this._synthesisSampleRate}`,
      // Without auto mode, HeyGen waits for 120 characters of text.
      auto_mode: "true",
    };
    const language = assertGiven(this._settings.language) as string | null;
    if (language !== null && LANGUAGES.has(language)) {
      params.language = language;
    }
    const normalization = this._settings.applyTextNormalization;
    if (normalization !== null && isGiven(normalization)) {
      params.apply_text_normalization = normalization as string;
    }
    const boost = this._settings.expressivenessBoost;
    if (boost !== null && isGiven(boost)) {
      params.expressiveness_boost = pyFloatStr(boost as number);
    }
    if (this._enableSsmlParsing !== null) {
      params.enable_ssml_parsing = String(this._enableSsmlParsing);
    }
    if (this._enableLogging !== null) {
      params.enable_logging = String(this._enableLogging);
    }
    if (this._endUserId) {
      params.end_user_id = this._endUserId;
    }
    return `${this._url}/v3/models/audio/tts/multi-stream-input?${new URLSearchParams(params).toString()}`;
  }

  override async _connectWebsocket(): Promise<void> {
    try {
      if (this._websocket && this._websocket.state === State.OPEN) {
        return;
      }

      logger.debug("Connecting to HeyGen");

      this._websocket = await this._websocketConnect(this._buildWebsocketUrl(), {
        additionalHeaders: { "x-api-key": this._apiKey },
      });

      await this._callEventHandler("on_connected");
    } catch (e) {
      rethrowIfCancelled(e);
      this._websocket = null;
      // DIVERGENCE: upstream appends an InvalidStatus response's body, which holds
      // the reason for the refusal. The standard WebSocket exposes no body; the
      // InvalidStatus message already carries the HTTP status.
      const error = `${errorMessage(e)}`;
      await this.pushError(`Error connecting to HeyGen: ${error}`, { exception: e });
      await this._callEventHandler("on_connection_error", error);
    }
  }

  override async _disconnectWebsocket(): Promise<void> {
    try {
      await this.stopAllMetrics();

      if (this._websocket) {
        logger.debug("Disconnecting from HeyGen");
        await this._websocket.close();
      }
    } catch (e) {
      rethrowIfCancelled(e);
      await this.pushError(`Error disconnecting from HeyGen: ${errorMessage(e)}`, {
        exception: e,
      });
    } finally {
      this._websocket = null;
      this._openContexts.clear();
      await this._callEventHandler("on_disconnected");
    }
  }

  protected _getWebsocket() {
    if (this._websocket) {
      return this._websocket;
    }
    throw new Error("Websocket not connected");
  }

  protected get _isConnected(): boolean {
    return this._websocket !== null && this._websocket.state === State.OPEN;
  }

  protected async _send(contextId: string, message: Dict): Promise<void> {
    if (!this._websocket) {
      return;
    }
    try {
      await this._websocket.send(pyJsonDumps({ context_id: contextId, ...message }));
    } catch (e) {
      rethrowIfCancelled(e);
      if (!(e instanceof ConnectionClosed)) throw e;
      // The receive loop handles a lost connection and its contexts.
      logger.debug(`${this}: message to context ${contextId} not sent: ${errorMessage(e)}`);
    }
  }

  protected async _closeContext(contextId: string | null): Promise<void> {
    if (contextId !== null && this._openContexts.has(contextId)) {
      this._openContexts.delete(contextId);
      await this._send(contextId, { close_context: true });
    }
  }

  protected _forgetContext(contextId: string): void {
    this._openContexts.delete(contextId);
    this._wordClocks.delete(contextId);
  }

  /**
   * Ask HeyGen to generate any text still buffered for a context.
   *
   * @param contextId The context to flush. If null, the active context.
   */
  override async flushAudio(contextId: string | null = null): Promise<void> {
    const flushId = contextId || this.getActiveAudioContextId();
    if (flushId && this._openContexts.has(flushId)) {
      await this._send(flushId, { flush: true });
    }
  }

  /** Close the turn's context so its final message arrives. */
  override async onTurnContextCompleted(): Promise<void> {
    const contextId = this._turnContextId;
    // The parent flushes first. A close without a flush discards unspoken text.
    await super.onTurnContextCompleted();
    await this._closeContext(contextId);
  }

  /** Close the context when the bot is interrupted, keeping the connection. */
  override async onAudioContextInterrupted(contextId: string): Promise<void> {
    await this.stopAllMetrics();
    await this._closeContext(contextId);
    this._forgetContext(contextId);
    await super.onAudioContextInterrupted(contextId);
  }

  /** Forget the context once its audio has played. */
  override async onAudioContextCompleted(contextId: string): Promise<void> {
    this._forgetContext(contextId);
    await super.onAudioContextCompleted(contextId);
  }

  protected override async _sendKeepalive(): Promise<void> {
    // A keepalive that names a closed context opens it at HeyGen. With no
    // context_id, it opens "default". So a keepalive names only an open context.
    // With no open context, the service closes an unknown context. This resets
    // HeyGen's inactivity timer and changes nothing else.
    const contextId = this.getActiveAudioContextId();
    if (contextId && this._openContexts.has(contextId)) {
      await this._send(contextId, { text: "" });
    } else {
      await this._send(KEEPALIVE_CONTEXT_ID, { close_context: true });
    }
  }

  override async _receiveMessages(): Promise<void> {
    for await (const message of this._getWebsocket()) {
      await this._handleMessage(message);
    }
  }

  protected async _handleMessage(message: string | Uint8Array): Promise<void> {
    const text = typeof message === "string" ? message : new TextDecoder().decode(message);
    const msg = JSON.parse(text) as Dict;

    // HeyGen sends an error message just before it closes the socket.
    if (pyTruthy(msg.error)) {
      await this.pushError(`HeyGen TTS error: ${errorDetail(message)}`, {
        category: ERROR_CATEGORIES.get(msg.error.code) ?? null,
      });
      return;
    }

    const contextId: string = msg.contextId;

    if (msg.isFinal === true) {
      await this._finishContext(contextId);
      return;
    }

    // An interrupted context's audio and alignment can still arrive.
    if (!msg.audio || !this.audioContextAvailable(contextId)) {
      return;
    }

    const audio = base64ToBytes(msg.audio);
    const seconds = audio.length / 2 / this._synthesisSampleRate;
    const frame = new TTSAudioRawFrame({
      audio,
      sampleRate: this._synthesisSampleRate,
      numChannels: 1,
      contextId,
    });
    await this.appendToAudioContext(contextId, frame);

    let clock = this._wordClocks.get(contextId);
    if (!clock) {
      clock = new WordClock();
      this._wordClocks.set(contextId, clock);
    }
    if (pyTruthy(msg.alignment)) {
      await this._addWords(clock.add(msg.alignment, this._isCjk), contextId);
    }
    clock.offsetS += seconds;
  }

  /** End a context HeyGen reported final, which it can do on its own mid-turn. */
  protected async _finishContext(contextId: string): Promise<void> {
    if (this.audioContextAvailable(contextId)) {
      const clock = this._wordClocks.get(contextId);
      if (clock?.partialWord) {
        await this._addWords([[clock.partialWord, clock.partialWordStartS]], contextId);
      }
      await this.appendToAudioContext(contextId, new TTSStoppedFrame({ contextId }));
      await this.removeAudioContext(contextId);
    }
    this._forgetContext(contextId);
    // The turn's next sentence opens a new context.
    if (contextId && contextId === this._turnContextId) {
      this._turnContextId = null;
      this._turnContextId = this.createContextId();
    }
  }

  protected get _isCjk(): boolean {
    const language = assertGiven(this._settings.language);
    return language === "ja" || language === "zh";
  }

  protected async _addWords(words: [string, number][], contextId: string): Promise<void> {
    await this.addWordTimestamps(words, contextId, {
      includesInterFrameSpaces: this._isCjk,
      preMergeTokens: this._isCjk,
    });
  }

  /**
   * Send text to the context for synthesis.
   *
   * @param text The text to synthesize into speech.
   * @param contextId The context ID for tracking audio frames.
   * @returns Nothing directly; audio arrives on the receive task.
   */
  override async *runTts(text: string, contextId: string): AsyncGenerator<Frame | null, void> {
    try {
      // A handshake during a reconnect, or while failed handshakes hold
      // back another, spends the rate limit.
      if (!this._isConnected && !this._reconnectInProgress && !this._connectHeldBack) {
        await this._connect();
      }
      let failure: unknown = null;
      try {
        await this._getWebsocket().send(pyJsonDumps({ context_id: contextId, text }));
        this._openContexts.add(contextId);
        await this.startTtsUsageMetrics(text);
      } catch (e) {
        rethrowIfCancelled(e);
        failure = e;
      }
      if (failure !== null) {
        yield new ErrorFrame({ error: `Unknown error occurred: ${errorMessage(failure)}` });
        yield new TTSStoppedFrame({ contextId });
        return;
      }
      yield null;
    } catch (e) {
      rethrowIfCancelled(e);
      yield new ErrorFrame({ error: `Unknown error occurred: ${errorMessage(e)}` });
    }
  }
}
