// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/plivo/tts.py

/**
 * Plivo text-to-speech service implementations.
 *
 * See https://www.plivo.com/docs/models/text-to-speech/overview for more details on Koyal,
 * Plivo's TTS model.
 *
 * Porting notes:
 * - DIVERGENCE: `PlivoHttpTTSService` takes an optional `fetch` instead of upstream's required
 *   `aiohttp_session`; its timeout is the caller's (pass a `fetch` that applies one).
 * - DIVERGENCE: the WebSocket handshake's API ID header and refusal body are not available from
 *   the runtime's `WebSocket`, so the "Plivo API ID" debug line and the body of a refused
 *   handshake are logged only when the connection has a `response` and the `InvalidStatus`
 *   a `response.body` (a custom connect, or a test fake).
 */

import { abortable, currentSignal, rethrowIfCancelled, type Task } from "@pipedog/asyncio";
import { ErrorFrame, type Frame, TTSAudioRawFrame } from "@pipedog/core/frames/frames";
import type { FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { TTSSettings, type TTSSettingsOptions } from "@pipedog/core/services/settings";
import {
  TextAggregationMode,
  TTSService,
  type TTSServiceOptions,
  WebsocketTTSService,
  type WebsocketTTSServiceOptions,
} from "@pipedog/core/services/tts_service";
import {
  ConnectionClosed,
  InvalidStatus,
  State,
  type WebsocketClientConnection,
} from "@pipedog/core/services/websocket_service";
import { Language, resolveLanguage } from "@pipedog/core/transcriptions/language";
import { bytesToBase64 } from "@pipedog/core/utils/base64";
import type { WordTime } from "@pipedog/core/utils/context/word_timestamp_tracker";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";
import { normalizeIpa } from "@pipedog/core/utils/text/phonemes";
import { installTracedTts } from "@pipedog/core/utils/tracing/service_decorators";
import { isGiven, NOT_GIVEN, type NotGiven } from "@pipedog/core/utils/types";

type Dict = Record<string, any>;

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Convert a Language enum to Plivo's language code.
 *
 * @param language The Language enum value to convert.
 * @returns The corresponding Plivo language code. The four English regions (`en-IN`, `en-US`,
 *   `en-GB`, `en-AU`) are kept. Any other regional code falls back to its base code
 *   (e.g. `hi` from `Language.HI_IN`) and logs a warning.
 */
export function languageToPlivoLanguage(language: Language): string | null {
  const LANGUAGE_MAP: Partial<Record<Language, string>> = {
    [Language.BN]: "bn",
    [Language.EN_AU]: "en-AU",
    [Language.EN_GB]: "en-GB",
    [Language.EN_IN]: "en-IN",
    [Language.EN_US]: "en-US",
    [Language.GU]: "gu",
    [Language.HI]: "hi",
    [Language.KN]: "kn",
    [Language.MR]: "mr",
    [Language.TA]: "ta",
    [Language.TE]: "te",
  };

  return resolveLanguage(language, LANGUAGE_MAP, true);
}

/**
 * Render a pronunciation as Plivo phoneme spans.
 *
 * The TTS model reads a phoneme span between braces, in IPA or ARPAbet: one span for each
 * word of the IPA.
 *
 * @param word The word being pronounced (unused: the spans replace it).
 * @param ipa The pronunciation, in IPA.
 * @returns The phoneme spans, e.g. `{ˈpliːvoʊ}`, or null for an empty pronunciation.
 */
export function formatPlivoPronunciation(_word: string, ipa: string): string | null {
  const spans = normalizeIpa(ipa)
    .split(/\s+/)
    .filter((w) => w !== "")
    .map((wordIpa) => `{${wordIpa}}`)
    .join(" ");
  return spans || null;
}

export interface PlivoTTSSettingsOptions extends TTSSettingsOptions {
  speed?: number | null | NotGiven;
  volume?: number | null | NotGiven;
  pronunciationDictionaryId?: string | null | NotGiven;
  seed?: number | null | NotGiven;
  continuation?: boolean | null | NotGiven;
  textNormalization?: boolean | null | NotGiven;
}

/**
 * Settings for PlivoTTSService and PlivoHttpTTSService.
 *
 * - `model`: TTS model to use. Defaults to `"koyal-v1"`.
 * - `voice`: ID of the voice. Defaults to `"lC7qzMoRE7SSjaNCVeff"` (Hailey, US English).
 * - `language`: Language of the text, such as `Language.HI` or `Language.EN_IN`. For English,
 *   the region (`Language.EN_IN`, `Language.EN_US`, `Language.EN_GB` or `Language.EN_AU`) sets
 *   how numbers and dates are normalized; the voice keeps its accent. By default, the TTS model
 *   finds the language of each sentence among the voice's languages.
 * - `speed`: Speaking rate, from 0.7 to 1.2. Defaults to `1.0`.
 * - `volume`: Volume of the speech, from 0.5 to 2.0. Defaults to `1.0`.
 * - `pronunciationDictionaryId`: ID of a pronunciation dictionary. Its rules can be used to set
 *   the pronunciation of a word in IPA, in ARPAbet or as a respelling.
 *
 *   Another way to guide pronunciation is to pass `replaceText` find-and-replace rules through
 *   the `textTransforms` parameter. Pipecat applies them before the text reaches the provider,
 *   so the same rules can work across TTS services and depend less on what each provider
 *   supports.
 * - `seed`: Seed of the speech, from 0 to 2**53 - 1. Defaults to the voice's default seed.
 * - `continuation`: Whether the speech of a context continues from the previous context's, for
 *   continuity between them. Realtime API only. Defaults to `true`.
 * - `textNormalization`: Whether the TTS model normalizes the text before speech: it spells out
 *   numbers, dates and similar text. Defaults to `true`.
 */
export class PlivoTTSSettings extends TTSSettings {
  speed: number | null | NotGiven = NOT_GIVEN;
  volume: number | null | NotGiven = NOT_GIVEN;
  pronunciationDictionaryId: string | null | NotGiven = NOT_GIVEN;
  seed: number | null | NotGiven = NOT_GIVEN;
  continuation: boolean | null | NotGiven = NOT_GIVEN;
  textNormalization: boolean | null | NotGiven = NOT_GIVEN;

  constructor(options: PlivoTTSSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

/** Return the default settings, updated with those given. */
function _defaultSettings(settings: PlivoTTSSettings | null | undefined): PlivoTTSSettings {
  const defaults = new PlivoTTSSettings({
    model: "koyal-v1",
    voice: "lC7qzMoRE7SSjaNCVeff",
    language: null,
    speed: null,
    volume: null,
    pronunciationDictionaryId: null,
    seed: null,
    continuation: null,
    textNormalization: null,
  });
  if (settings !== undefined && settings !== null) {
    defaults.applyUpdate(settings);
  }
  return defaults;
}

/** Return the headers of a request. */
function _headers(authId: string, authToken: string, clientRef: string | null): Dict {
  const credentials = bytesToBase64(new TextEncoder().encode(`${authId}:${authToken}`));
  const headers: Dict = { Authorization: `Basic ${credentials}` };
  if (clientRef) {
    headers["client-ref"] = clientRef;
  }
  return headers;
}

/** Return the settings as the fields of a request, without those that are None. */
function _requestFields(settings: PlivoTTSSettings, sampleRate: number, streaming: boolean): Dict {
  const fields: Dict = {
    model_id: settings.model,
    voice_id: settings.voice,
    language: settings.language,
    pace: settings.speed,
    volume: settings.volume,
    pronunciation_dictionary_id: settings.pronunciationDictionaryId,
    seed: settings.seed,
    continuation: settings.continuation,
    text_normalization: settings.textNormalization,
    output_format: { container: "raw", encoding: "pcm_s16le", sample_rate: sampleRate },
    timestamps: streaming ? true : null,
  };
  const out: Dict = {};
  for (const [name, value] of Object.entries(fields)) {
    if (value !== null && value !== undefined && isGiven(value)) {
      out[name] = value;
    }
  }
  return out;
}

export interface PlivoTTSServiceOptions
  extends Omit<WebsocketTTSServiceOptions, "settings" | "sampleRate" | "textAggregationMode"> {
  /** Plivo auth ID. */
  authId: string;
  /** Plivo auth token. */
  authToken: string;
  /** Base URL of the Realtime API. Defaults to "wss://api.plivo.com". */
  url?: string;
  /**
   * Label of 1 to 64 letters, digits, `_` or `-`. The API ID of each request starts with it.
   */
  clientRef?: string | null;
  /**
   * Sample rate of the audio in Hz: 8000, 16000, 22050, 24000, 32000, 44100 or 48000. If null,
   * uses the pipeline default.
   */
  sampleRate?: number | null;
  /**
   * Runtime-updatable settings. During a turn, a new model, voice or language applies to the
   * rest of the turn, and any other setting applies from the next context.
   */
  settings?: PlivoTTSSettings | null;
  /**
   * How to aggregate incoming text before synthesis. With `TextAggregationMode.TOKEN`, the
   * default, the text is sent as it arrives and the TTS model cuts the sentences: a
   * `textTransforms` rule sees one token at a time, and the TTFB metric starts at the turn's
   * first token. With `TextAggregationMode.SENTENCE`, Pipecat cuts them and the TTS model speaks
   * each one as it arrives. In an Indian language, Pipecat also ends a sentence after an
   * abbreviation such as `डॉ.`, which is then spoken as a sentence of its own.
   */
  textAggregationMode?: TextAggregationMode;
}

/**
 * Plivo TTS service for the Realtime API, with word timestamps.
 *
 * Synthesizes streamed text with the Realtime API. Each turn is one context on a WebSocket
 * connection that the turns of a service share. A new model, voice or language inside a turn
 * gives the rest of the turn a new context.
 */
export class PlivoTTSService extends WebsocketTTSService {
  static Settings: typeof PlivoTTSSettings = PlivoTTSSettings;
  declare protected _settings: PlivoTTSSettings;

  static {
    installTracedTts(PlivoTTSService.prototype, "runTts");
  }

  protected _url: string;
  protected _headers: Dict;

  // The contexts opened on this connection. A context takes its settings from the text that
  // opens it, so only that first text carries them.
  protected _openedContexts: Set<string> = new Set();
  protected _receiveTask: Task<unknown> | null = null;

  /**
   * Initialize the Plivo TTS service for the Realtime API.
   *
   * @param options.authId Plivo auth ID.
   * @param options.authToken Plivo auth token.
   * @param options.url Base URL of the Realtime API.
   * @param options.clientRef Label of 1 to 64 letters, digits, `_` or `-`.
   * @param options.sampleRate Sample rate of the audio in Hz. If null, uses the pipeline default.
   * @param options.settings Runtime-updatable settings.
   * @param options.textAggregationMode How to aggregate incoming text before synthesis.
   *   Other options are passed to the parent service.
   */
  constructor(options: PlivoTTSServiceOptions) {
    super({
      ...options,
      textAggregationMode: options.textAggregationMode ?? TextAggregationMode.TOKEN,
      // The text frames come from the per-character timestamps.
      pushTextFrames: false,
      sampleRate: options.sampleRate ?? null,
      pushStartFrame: true,
      pushStopFrames: true,
      // The text messages of a context are joined without a separator.
      appendTrailingSpace: true,
      settings: _defaultSettings(options.settings),
    });

    this._url = `${options.url ?? "wss://api.plivo.com"}/v1/Account/${options.authId}/TTS/Realtime`;
    this._headers = _headers(options.authId, options.authToken, options.clientRef ?? null);
  }

  /**
   * Check if this service can generate metrics.
   *
   * @returns True, as Plivo TTS supports metrics generation.
   */
  override canGenerateMetrics(): boolean {
    return true;
  }

  /**
   * Convert a Language enum to Plivo's language code.
   *
   * @param language The language to convert.
   * @returns Plivo's language code.
   */
  override languageToServiceLanguage(language: Language): string | null {
    return languageToPlivoLanguage(language);
  }

  /**
   * Render a pronunciation as Plivo phoneme spans.
   *
   * See formatPlivoPronunciation.
   *
   * @param word The word being pronounced.
   * @param ipa The pronunciation, in IPA.
   * @returns The phoneme spans, or null when the pronunciation cannot be used.
   */
  static override formatPronunciation(word: string, ipa: string): string | null {
    return formatPlivoPronunciation(word, ipa);
  }

  /**
   * Set up the service and connect to the Realtime API.
   *
   * @param setup Configuration object containing setup parameters.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    await this._connect();
  }

  /** Connect to the Realtime API and start the receive task. */
  override async _connect(): Promise<void> {
    await super._connect();

    await this._connectWebsocket();

    // A receive loop that gave up reconnecting has ended: a new connection starts another.
    if (this._websocket && (!this._receiveTask || this._receiveTask.done())) {
      this._receiveTask = this.createTask(() =>
        this._receiveTaskHandler((error, options) => this._reportError(error, options)),
      );
    }
  }

  /** Stop the receive task and close the connection. */
  override async _disconnect(): Promise<void> {
    await super._disconnect();

    if (this._receiveTask) {
      await this.cancelTask(this._receiveTask);
      this._receiveTask = null;
    }

    await this._disconnectWebsocket();
  }

  /** Open the WebSocket connection. */
  override async _connectWebsocket(): Promise<void> {
    try {
      if (this._websocket && this._websocket.state === State.OPEN) {
        return;
      }
      logger.debug("Connecting to Plivo TTS");
      this._websocket = await this._websocketConnect(this._url, {
        additionalHeaders: this._headers,
      });
      this._openedContexts.clear();
      // A connection whose runtime exposes the handshake's response names the API ID.
      const handshake = (this._websocket as { response?: { headers?: Headers } }).response;
      if (handshake) {
        logger.debug(`${this}: Plivo API ID ${handshake.headers?.get("api-id") ?? "None"}`);
      }
      await this._callEventHandler("on_connected");
    } catch (e) {
      rethrowIfCancelled(e);
      this._websocket = null;
      let error = errorMessage(e);
      if (e instanceof InvalidStatus) {
        // A refused handshake carries its reason in its body, when the runtime exposes it.
        const body = (e.response as { body?: Uint8Array | null }).body;
        if (body?.length) {
          error += `: ${new TextDecoder().decode(body)}`;
        }
      }
      await this.pushError(`Error connecting to Plivo: ${error}`, { exception: e });
      await this._callEventHandler("on_connection_error", error);
    }
  }

  /** Close the WebSocket connection, which ends every context opened on it. */
  override async _disconnectWebsocket(): Promise<void> {
    try {
      await this.stopAllMetrics();

      if (this._websocket) {
        logger.debug(`${this}: Disconnecting from Plivo`);
        await this._websocket.close();
      }
    } finally {
      this._websocket = null;
      await this._callEventHandler("on_disconnected");
    }
  }

  /** Return the WebSocket connection, or raise an error if there is none. */
  protected _getWebsocket(): WebsocketClientConnection {
    if (this._websocket) {
      return this._websocket;
    }
    throw new PlivoConnectionError("Plivo is not connected");
  }

  /**
   * Send a control message for a context.
   *
   * A lost connection is not reported: the receive loop reconnects, and the contexts of
   * the old connection end with it.
   */
  protected async _send(kind: string, contextId: string, fields: Dict = {}): Promise<void> {
    const message = { type: kind, context_id: contextId, ...fields };
    try {
      await this._getWebsocket().send(pyJsonDumps(message));
    } catch (e) {
      rethrowIfCancelled(e);
      if (e instanceof PlivoConnectionError || e instanceof ConnectionClosed) {
        return;
      }
      throw e;
    }
  }

  /**
   * Cancel the context when the bot is interrupted, keeping the connection.
   *
   * @param contextId The ID of the audio context that was interrupted.
   */
  override async onAudioContextInterrupted(contextId: string): Promise<void> {
    await this._send("cancel", contextId);
    await super.onAudioContextInterrupted(contextId);
  }

  /**
   * Finish the context, so that the TTS model speaks the text it still buffers.
   *
   * @param contextId The context to finish. If null, finishes the active context.
   */
  override async flushAudio(contextId: string | null = null): Promise<void> {
    const flushId = contextId || this.getActiveAudioContextId();
    if (flushId && this._openedContexts.has(flushId)) {
      await this._send("text", flushId, { finish: true });
    }
  }

  /** Apply a settings delta. A new model, voice or language gives the turn a new context. */
  protected override async _updateSettings(delta: TTSSettings): Promise<Record<string, unknown>> {
    const changed = await super._updateSettings(delta);
    if (
      (Object.hasOwn(changed, "voice") ||
        Object.hasOwn(changed, "model") ||
        Object.hasOwn(changed, "language")) &&
      this._turnContextId
    ) {
      const contextId = this._turnContextId;
      // End the sentence in progress with the old context, so that the words already
      // spoken stay in the transcript.
      const sentence = await this._aggregatedFrameSequencer.finalize(contextId);
      await this._pushSequencerFrames(sentence, contextId);
      if (this.audioContextAvailable(contextId)) {
        await this.flushAudio(contextId);
      }
      // The rest of the turn opens a new context with the new settings.
      if (this._turnContextId) {
        this._turnContextId = null;
        this._turnContextId = this.createContextId();
      }
    }
    return changed;
  }

  /** Route each message to its context. */
  override async _receiveMessages(): Promise<void> {
    for await (const message of this._getWebsocket()) {
      if (typeof message !== "string") {
        // [2-byte little-endian length of the context ID][context ID][audio]
        const audioStart = 2 + (message[0]! | (message[1]! << 8));
        const contextId = new TextDecoder().decode(message.subarray(2, audioStart));
        // Audio for a context whose audio context has ended, by an interruption or after
        // stop_frame_timeout_s, is dropped, so that the parent does not recreate it.
        if (this.audioContextAvailable(contextId)) {
          const audio = message.slice(audioStart);
          const frame = new TTSAudioRawFrame({
            audio,
            sampleRate: this.sampleRate,
            numChannels: 1,
            contextId,
          });
          await this.appendToAudioContext(contextId, frame);
        }
        continue;
      }

      const event = pyJsonLoads(message) as Dict;
      const contextId: string | null = event.context_id ?? null;

      if (event.type === "warning") {
        logger.warning(`${this}: Plivo warning ${event.code}: ${event.message}`);
        continue;
      }
      // An interrupted context, or one that went quiet, has no audio context left. Its late
      // events are skipped, so that its error is not reported. An error with no context is
      // the connection's own, such as an account with no credit: it is reported.
      if (contextId && !this.audioContextAvailable(contextId)) {
        continue;
      }

      if (event.type === "timestamps") {
        // Join the event's timed characters into words: a word runs from the start of
        // its first character to the end of its last.
        const wordTimes: WordTime[] = [];
        const chars: string = (event.chars as string[]).join("");
        // Python indexes the joined string by code point.
        const points = Array.from(chars);
        const starts: number[] = event.start_ms;
        const durations: number[] = event.duration_ms;
        let i = 0;
        while (i < points.length) {
          if (/\s/.test(points[i]!)) {
            i++;
            continue;
          }
          const first = i;
          while (i < points.length && !/\s/.test(points[i]!)) i++;
          const last = i - 1;
          const start = starts[first]! / 1000;
          const end = (starts[last]! + durations[last]!) / 1000;
          wordTimes.push([points.slice(first, i).join(""), start, end]);
        }
        await this.addWordTimestamps(wordTimes, contextId);
      } else if (event.type === "done") {
        await this.removeAudioContext(contextId as string);
      } else if (event.type === "error") {
        await this.stopAllMetrics();
        const error = `Plivo error ${event.code}: ${event.message}`;
        await this.pushError(`${error} (API ID ${event.api_id})`);
      }
    }
  }

  /**
   * Generate speech from text using the Realtime API.
   *
   * @param text The text to synthesize into speech.
   * @param contextId The context ID for tracking audio frames.
   * @returns Null once the text is sent; audio arrives on the receive task.
   */
  override async *runTts(text: string, contextId: string): AsyncGenerator<Frame | null, void> {
    // While failed handshakes hold back another, the text goes unsent without one.
    const closed = !this._websocket || this._websocket.state === State.CLOSED;
    if (closed && !this._connectHeldBack) {
      await this._connect();
    }

    // Text outside a turn is a context of its own, so its message finishes it.
    const finish = contextId !== this._turnContextId;
    let message: Dict = { type: "text", context_id: contextId, text, finish };
    if (!this._openedContexts.has(contextId)) {
      message = { ...message, ..._requestFields(this._settings, this.sampleRate, true) };
    }

    try {
      await this._getWebsocket().send(pyJsonDumps(message));
      this._openedContexts.add(contextId);
      // In SENTENCE mode Pipecat has cut the sentence, so a flush has it spoken now.
      // A finish already does that.
      if (!finish && !this._isStreamingTokens) {
        const flush = { type: "flush", context_id: contextId };
        await this._getWebsocket().send(pyJsonDumps(flush));
      }
    } catch (e) {
      rethrowIfCancelled(e);
      if (e instanceof PlivoConnectionError || e instanceof ConnectionClosed) {
        // Pushed rather than yielded: a reconnect during the send ends the text's audio
        // context, which a yielded error goes through.
        await this.pushError("Plivo connection unavailable: message not sent");
        return;
      }
      throw e;
    }

    await this.startTtsUsageMetrics(text);
    yield null;
  }
}

/** Raised when there is no WebSocket connection (Python's `ConnectionError`). */
class PlivoConnectionError extends Error {
  override name = "PlivoConnectionError";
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

export interface PlivoHttpTTSServiceOptions extends Omit<TTSServiceOptions, "settings"> {
  /** Plivo auth ID. */
  authId: string;
  /** Plivo auth token. */
  authToken: string;
  /**
   * `fetch` used for the requests. Defaults to the global `fetch`.
   *
   * DIVERGENCE: upstream takes a required `aiohttp_session`.
   */
  fetch?: typeof fetch | null;
  /** Base URL of the Batch API. Defaults to "https://api.plivo.com". */
  baseUrl?: string;
  /**
   * Label of 1 to 64 letters, digits, `_` or `-`. The API ID of each request starts with it.
   */
  clientRef?: string | null;
  /** Runtime-updatable settings. An update applies from the next request. */
  settings?: PlivoTTSSettings | null;
}

/**
 * Plivo TTS service for the Batch API.
 *
 * Synthesizes each sentence with one request to the Batch API.
 */
export class PlivoHttpTTSService extends TTSService {
  static Settings: typeof PlivoTTSSettings = PlivoTTSSettings;
  declare protected _settings: PlivoTTSSettings;

  static {
    installTracedTts(PlivoHttpTTSService.prototype, "runTts");
  }

  protected _url: string;
  protected _headers: Dict;
  protected _fetch: typeof fetch;

  /**
   * Initialize the Plivo TTS service for the Batch API.
   *
   * @param options.authId Plivo auth ID.
   * @param options.authToken Plivo auth token.
   * @param options.fetch `fetch` used for the requests (upstream: an aiohttp session).
   * @param options.baseUrl Base URL of the Batch API.
   * @param options.clientRef Label of 1 to 64 letters, digits, `_` or `-`.
   * @param options.sampleRate Sample rate of the audio in Hz. If null, uses the pipeline default.
   * @param options.settings Runtime-updatable settings. An update applies from the next request.
   *   Other options are passed to the parent service.
   */
  constructor(options: PlivoHttpTTSServiceOptions) {
    super({
      ...options,
      sampleRate: options.sampleRate ?? null,
      pushStartFrame: true,
      pushStopFrames: true,
      settings: _defaultSettings(options.settings),
    });

    this._url = `${options.baseUrl ?? "https://api.plivo.com"}/v1/Account/${options.authId}/TTS`;
    this._headers = _headers(options.authId, options.authToken, options.clientRef ?? null);
    this._fetch = options.fetch ?? ((input, init) => fetch(input, init));
  }

  /**
   * Check if this service can generate metrics.
   *
   * @returns True, as Plivo TTS supports metrics generation.
   */
  override canGenerateMetrics(): boolean {
    return true;
  }

  /**
   * Convert a Language enum to Plivo's language code.
   *
   * @param language The language to convert.
   * @returns Plivo's language code.
   */
  override languageToServiceLanguage(language: Language): string | null {
    return languageToPlivoLanguage(language);
  }

  /**
   * Render a pronunciation as Plivo phoneme spans.
   *
   * See formatPlivoPronunciation.
   *
   * @param word The word being pronounced.
   * @param ipa The pronunciation, in IPA.
   * @returns The phoneme spans, or null when the pronunciation cannot be used.
   */
  static override formatPronunciation(word: string, ipa: string): string | null {
    return formatPlivoPronunciation(word, ipa);
  }

  /**
   * Generate speech from text using the Batch API.
   *
   * @param text The text to synthesize into speech.
   * @param contextId The context ID for tracking audio frames.
   * @returns Audio frames as they stream back, or an ErrorFrame if the request is refused or the
   *   stream fails.
   */
  override async *runTts(text: string, contextId: string): AsyncGenerator<Frame | null, void> {
    try {
      const body = { text, ..._requestFields(this._settings, this.sampleRate, false) };
      const response = await abortable(
        this._fetch(this._url, {
          method: "POST",
          headers: { ...this._headers, "Content-Type": "application/json" },
          body: pyJsonDumps(body),
          signal: currentSignal(),
        }),
      );
      try {
        logger.debug(`${this}: Plivo API ID ${response.headers.get("api-id") ?? "None"}`);

        if (response.status !== 200) {
          const refusal = await abortable(response.text());
          yield new ErrorFrame({ error: `Plivo error (status ${response.status}): ${refusal}` });
          return;
        }

        await this.startTtsUsageMetrics(text);

        // A chunk can end mid-sample, so the iterator helper keeps frames sample-aligned.
        for await (const frame of this._streamAudioFramesFromIterator(
          iterChunked(response.body, this.chunkSize),
          { contextId },
        )) {
          yield frame;
        }
      } finally {
        await response.body?.cancel().catch(() => {});
      }
    } catch (e) {
      rethrowIfCancelled(e);
      yield new ErrorFrame({ error: `Plivo request or audio stream failed: ${errorMessage(e)}` });
    }
  }
}
