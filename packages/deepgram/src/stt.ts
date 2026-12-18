// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/deepgram/stt.py

/**
 * Deepgram speech-to-text service implementation.
 *
 * Porting notes:
 * - The streaming service connects with the global `WebSocket` through
 *   `WebsocketService._websocketConnect()`, sending the API key as the
 *   `Authorization: Token <key>` header on the opening handshake (Bun, Node and
 *   Deno; on Cloudflare Workers `websocketConnect` opens the socket through
 *   `fetch` so the header is sent there too).
 * - A standard `WebSocket` exposes neither the handshake's HTTP status nor its
 *   response headers, so the `dg-request-id` header upstream logs on connect is
 *   not available (logged as `request_id=None`), and `describeRefusal()` only
 *   finds Deepgram's `dg-error` reason when the error thrown by the connect
 *   (e.g. from a custom `webSocketFactory`) carries a `response` with
 *   `headers`.
 * - DIVERGENCE: upstream passes `user_agent_header=USER_AGENT` to the
 *   `websockets` connect. The global `WebSocket` has no such option, so the
 *   value is sent as a `User-Agent` entry of the handshake headers (runtimes
 *   that forbid setting it ignore it).
 * - DIVERGENCE: `DeepgramSegmentedSTTService` takes an optional `fetch` option
 *   (the global `fetch` by default) in place of upstream's required
 *   `aiohttp_session`. A non-200 response raises `ClientResponseError`, the
 *   stand-in for `aiohttp.ClientResponseError`, carrying the `status`. The
 *   single retry of a dropped connection is made for a `fetch` failure whose
 *   cause is a connection reset; a failure to connect is not retried.
 * - A `settings` key given through `extra` is promoted to its field in either
 *   spelling (`smart_format` or `smartFormat`). Query keys are always written
 *   snake_case.
 * - Query values are written with JS number formatting.
 * - Deprecated APIs are not ported: `LiveOptions` and the `liveOptions`
 *   constructor option.
 */

import {
  abortable,
  currentSignal,
  rethrowIfCancelled,
  type Task,
  TimeoutError,
} from "@pipedog/asyncio";
import { version as pipecatVersion } from "@pipedog/core";
import {
  ErrorFrame,
  type Frame,
  InterimTranscriptionFrame,
  TranscriptionFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import { FrameDirection, type FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { STTSettings, type STTSettingsOptions } from "@pipedog/core/services/settings";
import { DEEPGRAM_SEGMENTED_TTFS_P99, DEEPGRAM_TTFS_P99 } from "@pipedog/core/services/stt_latency";
import {
  SegmentedSTTService,
  type SegmentedSTTServiceOptions,
  WebsocketSTTService,
  type WebsocketSTTServiceOptions,
} from "@pipedog/core/services/stt_service";
import {
  State,
  type WebsocketClientConnection,
  type WebsocketConnectOptions,
} from "@pipedog/core/services/websocket_service";
import { isLanguage, Language } from "@pipedog/core/transcriptions/language";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";
import { timeNowIso8601 } from "@pipedog/core/utils/time";
import { installTracedStt } from "@pipedog/core/utils/tracing/service_decorators";
import { assertGiven, isGiven, NOT_GIVEN, type NotGiven } from "@pipedog/core/utils/types";
import { describeRefusal } from "./_errors.ts";

export const USER_AGENT = `pipecat/${pipecatVersion()}`;

type Dict = Record<string, any>;

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Convert a snake_case key to camelCase (`smart_format` → `smartFormat`). */
function snakeToCamel(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

/** Convert a camelCase field name to its snake_case wire name. */
function camelToSnake(key: string): string {
  return key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

/** Python's `repr()` of a string. */
function pyRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  const escaped = value.replace(/\\/g, "\\\\").replace(quote === "'" ? /'/g : /"/g, `\\${quote}`);
  return `${quote}${escaped}${quote}`;
}

/** Python's `urllib.parse.urlencode(pairs)`. */
function urlencode(pairs: readonly (readonly [string, string])[]): string {
  return new URLSearchParams(pairs as [string, string][]).toString();
}

/**
 * Encode a setting as query parameter values.
 *
 * A list becomes one value per item, sent as a repeated parameter, and a
 * bool is spelled the way Deepgram expects (`true`/`false`).
 *
 * @param value The setting's value.
 * @returns The values, as strings.
 */
export function _queryValues(value: unknown): string[] {
  const items = Array.isArray(value) ? value : [value];
  // JS spells a boolean `true`/`false` already.
  return items.map((item) => String(item));
}

//
// Settings
//

export interface BaseDeepgramSTTSettingsOptions extends STTSettingsOptions {
  /** Enable named entity detection. */
  detectEntities?: boolean | NotGiven;
  /** Enable speaker diarization. */
  diarize?: boolean | NotGiven;
  /** Enable dictation mode (converts commands to punctuation). */
  dictation?: boolean | NotGiven;
  /** Keyterms to boost (str or list of str). */
  keyterm?: any;
  /** Keywords to boost (str or list of str). */
  keywords?: any;
  /** BCP-47 language tag, or list of tags, biasing language detection. */
  languageHint?: string | string[] | null | NotGiven;
  /** Convert spoken numbers to numerals. */
  numerals?: boolean | NotGiven;
  /** Filter profanity from transcripts. */
  profanityFilter?: boolean | null | NotGiven;
  /** Add punctuation to transcripts. */
  punctuate?: boolean | NotGiven;
  /** Redact sensitive information (str or list of redaction types). */
  redact?: any;
  /** Store request parameters as `[REDACTED]` in Deepgram's usage records. */
  redactUsage?: boolean | null | NotGiven;
  /** Word replacement rules (str or list). */
  replace?: any;
  /** Search terms to highlight (str or list of str). */
  search?: any;
  /** Apply smart formatting to transcripts. */
  smartFormat?: boolean | NotGiven;
  /** Model version to transcribe with. */
  version?: string | null | NotGiven;
  /** Format string for diarized speaker runs (applied locally). */
  speakerFormat?: string | null | NotGiven;
}

/**
 * Settings both Deepgram speech-to-text APIs accept, streaming and pre-recorded.
 *
 * The base of `DeepgramSTTSettings` and `DeepgramSegmentedSTTSettings`, which
 * add the settings only their own API accepts.
 *
 * `model` and `language` are inherited from `STTSettings` /
 * `ServiceSettings`. Additional Deepgram request params may be passed in
 * through `extra` (also inherited).
 *
 * - `detectEntities`: enable named entity detection.
 * - `diarize`: enable speaker diarization. Each contiguous speaker run of a
 *   final result is emitted as its own frame with Deepgram's speaker number
 *   (`"0"`, `"1"`, ...) as `speaker.label`.
 * - `dictation`: enable dictation mode (converts commands to punctuation).
 * - `keyterm`: keyterms to boost (str or list of str).
 * - `keywords`: keywords to boost (str or list of str).
 * - `languageHint`: BCP-47 language tag, or list of tags, biasing language
 *   detection on Nova-3 multilingual. Deepgram ignores it unless the request
 *   sets `model="nova-3"` and `language="multi"`, and rejects a tag the
 *   multilingual model does not cover.
 * - `numerals`: convert spoken numbers to numerals.
 * - `profanityFilter`: filter profanity from transcripts.
 * - `punctuate`: add punctuation to transcripts.
 * - `redact`: redact sensitive information (str or list of redaction types).
 * - `redactUsage`: store `keyterm`, `keywords`, `replace`, `search` and `extra`
 *   as `[REDACTED]` in Deepgram's usage records, plus `custom_topic` and
 *   `custom_intent` on pre-recorded requests. Transcription and the response
 *   are unaffected.
 * - `replace`: word replacement rules (str or list).
 * - `search`: search terms to highlight (str or list of str).
 * - `smartFormat`: apply smart formatting to transcripts.
 * - `version`: model version to transcribe with, e.g. a dated standard-model
 *   version such as `"2021-03-17.0"` or a custom model's version id. `null`
 *   omits the parameter, leaving Deepgram on `"latest"`.
 * - `speakerFormat`: optional format string for diarized speaker runs. Use
 *   `{speaker}` for the speaker label, `{text}` for the transcript text, and
 *   `{speaker_number}` for the speaker's order of first appearance in the
 *   session (`1`, `2`, ...), e.g. `"{speaker}: {text}"`. If `null`, transcript
 *   text is not modified. Applied locally, so changing it does not reconnect.
 */
export class BaseDeepgramSTTSettings extends STTSettings {
  detectEntities: boolean | NotGiven = NOT_GIVEN;
  diarize: boolean | NotGiven = NOT_GIVEN;
  dictation: boolean | NotGiven = NOT_GIVEN;
  keyterm: any = NOT_GIVEN;
  keywords: any = NOT_GIVEN;
  languageHint: string | string[] | null | NotGiven = NOT_GIVEN;
  numerals: boolean | NotGiven = NOT_GIVEN;
  profanityFilter: boolean | null | NotGiven = NOT_GIVEN;
  punctuate: boolean | NotGiven = NOT_GIVEN;
  redact: any = NOT_GIVEN;
  redactUsage: boolean | null | NotGiven = NOT_GIVEN;
  replace: any = NOT_GIVEN;
  search: any = NOT_GIVEN;
  smartFormat: boolean | NotGiven = NOT_GIVEN;
  version: string | null | NotGiven = NOT_GIVEN;
  speakerFormat: string | null | NotGiven = NOT_GIVEN;

  /**
   * Fields applied locally to transcripts: never sent to Deepgram, and
   * changing them needs no reconnect.
   */
  static readonly LOCAL_FIELDS: ReadonlySet<string> = new Set(["speakerFormat"]);

  constructor(options: BaseDeepgramSTTSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }

  /**
   * Sync values from extra dict to declared fields.
   *
   * If a key in extra matches a field name and the field is NOT_GIVEN,
   * promote the extra value to the field. This ensures `this._settings`
   * always reflects the "final truth" of values that will be used.
   *
   * Keys in extra that match declared fields are always removed from extra
   * to avoid confusion, even if the field was already set.
   *
   * A key matches its field in either spelling: the wire name
   * (`smart_format`) or the field name (`smartFormat`).
   */
  _syncExtraToFields(): void {
    if (Object.keys(this.extra).length === 0) {
      return;
    }

    const fieldNames = new Set(this._deepgramFieldNames());

    const self = this as unknown as Record<string, unknown>;
    for (const key of Object.keys(this.extra)) {
      const fieldName = fieldNames.has(key)
        ? key
        : fieldNames.has(snakeToCamel(key))
          ? snakeToCamel(key)
          : null;
      if (fieldName !== null) {
        const currentValue = self[fieldName];
        if (!isGiven(currentValue)) {
          // Promote extra value to the field
          self[fieldName] = this.extra[key];
        }
        // Always remove from extra to avoid ambiguity
        delete this.extra[key];
      }
    }
  }

  /** Names of the declared fields other than `model`, `language` and `extra`. */
  _deepgramFieldNames(): string[] {
    return this._fieldNames().filter(
      (name) => name !== "model" && name !== "language" && !name.startsWith("_"),
    );
  }
}

export interface DeepgramSTTSettingsOptions extends BaseDeepgramSTTSettingsOptions {
  /** Endpointing sensitivity in ms, or `false` to disable. */
  endpointing?: any;
  /** Whether to emit interim transcriptions. */
  interimResults?: boolean | NotGiven;
  /** Silence duration in ms before an utterance-end event. */
  utteranceEndMs?: number | null | NotGiven;
}

/**
 * Settings for DeepgramSTTService.
 *
 * - `endpointing`: endpointing sensitivity in ms, or `false` to disable.
 * - `interimResults`: whether to emit interim transcriptions. Interim results
 *   are not split by speaker.
 * - `utteranceEndMs`: silence duration in ms before an utterance-end event.
 */
export class DeepgramSTTSettings extends BaseDeepgramSTTSettings {
  endpointing: any = NOT_GIVEN;
  interimResults: boolean | NotGiven = NOT_GIVEN;
  utteranceEndMs: number | null | NotGiven = NOT_GIVEN;

  constructor(options: DeepgramSTTSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

/**
 * Turn a `baseUrl` into the WebSocket URL Deepgram's API is under.
 *
 * Preserves the security level the caller chose. Useful for air-gapped or
 * private deployments where an insecure scheme is acceptable.
 *
 * Accepted inputs:
 * - `wss://` or `https://`: secure (`wss://`)
 * - `ws://` or `http://`: insecure (`ws://`)
 * - Bare hostname (no scheme): secure
 * - Unrecognized scheme: logs a warning and uses `wss://`
 *
 * @param baseUrl Host with optional scheme, port, and path.
 * @returns The URL with a `ws://` or `wss://` scheme and no trailing slash.
 */
export function _websocketBaseUrl(baseUrl: string): string {
  const knownSchemes = ["wss://", "https://", "ws://", "http://"];
  let scheme: string;
  let host: string;
  const sep = baseUrl.indexOf("://");
  if (sep !== -1) {
    scheme = `${baseUrl.slice(0, sep)}://`;
    host = baseUrl.slice(sep + 3);
    if (!knownSchemes.includes(scheme)) {
      logger.warning(`Unrecognized scheme in base_url '${baseUrl}', defaulting to wss://`);
    }
  } else {
    scheme = "";
    host = baseUrl;
  }

  const insecure = scheme === "ws://" || scheme === "http://";
  return `${insecure ? "ws" : "wss"}://${host.replace(/\/+$/, "")}`;
}

//
// Streaming service
//

export interface DeepgramSTTServiceOptions extends WebsocketSTTServiceOptions {
  /** Deepgram API key for authentication. */
  apiKey: string;
  /**
   * Deepgram API base URL, for a regional endpoint or a self-hosted
   * deployment. `http`/`ws` schemes connect without TLS. Defaults to
   * `wss://api.deepgram.com`.
   */
  baseUrl?: string;
  /** Audio encoding format. Defaults to "linear16". */
  encoding?: string;
  /** Number of audio channels. Defaults to 1. */
  channels?: number;
  /** Transcribe each audio channel independently. Defaults to false. */
  multichannel?: boolean;
  /** Callback URL for async transcription delivery. */
  callback?: string | null;
  /** HTTP method for the callback ("GET" or "POST"). */
  callbackMethod?: string | null;
  /** Custom billing tag. */
  tag?: any;
  /** Opt out of Deepgram model improvement program. */
  mipOptOut?: boolean | null;
  /** Additional Deepgram features to enable. */
  addons?: Record<string, unknown> | null;
  /** Runtime-updatable settings. */
  settings?: DeepgramSTTSettings | null;
  /**
   * Creates the underlying `WebSocket`, to open it some other way (through a
   * proxy, say). Defaults to `websocketConnect`'s, which sends the header on
   * every runtime, Cloudflare Workers included. Not in upstream.
   */
  webSocketFactory?: WebsocketConnectOptions["webSocketFactory"];
}

/**
 * Deepgram speech-to-text service.
 *
 * Provides real-time speech recognition using Deepgram's WebSocket API.
 * Supports configurable models, languages, and various audio processing
 * options.
 */
export class DeepgramSTTService extends WebsocketSTTService {
  static Settings: typeof DeepgramSTTSettings = DeepgramSTTSettings;
  declare protected _settings: DeepgramSTTSettings;

  static {
    installTracedStt(DeepgramSTTService.prototype, "_handleTranscription");
  }

  protected _apiKey: string;
  protected _url: string;
  protected _addons: Record<string, unknown> | null;
  protected _encoding: string;
  protected _channels: number;
  protected _multichannel: boolean;
  protected _callback: string | null;
  protected _callbackMethod: string | null;
  protected _tag: any;
  protected _mipOptOut: boolean | null;
  protected _receiveTask: Task<unknown> | null = null;
  protected _webSocketFactory: WebsocketConnectOptions["webSocketFactory"];

  /**
   * Initialize the Deepgram STT service.
   *
   * @param options.apiKey Deepgram API key for authentication.
   * @param options.baseUrl Deepgram API base URL, for a regional endpoint or a
   *   self-hosted deployment. `http`/`ws` schemes connect without TLS.
   *   Defaults to `wss://api.deepgram.com`.
   * @param options.encoding Audio encoding format. Defaults to "linear16".
   * @param options.channels Number of audio channels. Defaults to 1.
   * @param options.multichannel Transcribe each audio channel independently.
   *   Defaults to false.
   * @param options.sampleRate Audio sample rate in Hz. If null, uses the
   *   pipeline sample rate.
   * @param options.callback Callback URL for async transcription delivery.
   * @param options.callbackMethod HTTP method for the callback ("GET" or
   *   "POST").
   * @param options.tag Custom billing tag.
   * @param options.mipOptOut Opt out of Deepgram model improvement program.
   * @param options.addons Additional Deepgram features to enable.
   * @param options.settings Runtime-updatable settings.
   * @param options.ttfsP99Latency P99 latency from speech end to final
   *   transcript in seconds. Override for your deployment. See
   *   https://github.com/pipecat-ai/stt-benchmark
   *   Other options are passed to the parent STTService.
   */
  constructor(options: DeepgramSTTServiceOptions) {
    // 1. Initialize default_settings with hardcoded defaults
    const defaultSettings = new (new.target as typeof DeepgramSTTService).Settings({
      model: "nova-3-general",
      language: Language.EN,
      detectEntities: false,
      diarize: false,
      dictation: false,
      endpointing: null,
      interimResults: true,
      keyterm: null,
      keywords: null,
      languageHint: null,
      numerals: false,
      profanityFilter: null,
      punctuate: true,
      redact: null,
      redactUsage: null,
      replace: null,
      search: null,
      smartFormat: false,
      utteranceEndMs: null,
      version: null,
      speakerFormat: null,
    });

    // 2. Apply settings delta (canonical API, always wins)
    if (options.settings !== undefined && options.settings !== null) {
      // Sync the delta first: on a delta, an unset field is NOT_GIVEN, so a
      // matching extra key can still be promoted. On the merged store every
      // field already holds a default and the value would be dropped.
      const settings = options.settings.copy();
      settings._syncExtraToFields();
      defaultSettings.applyUpdate(settings);
    }

    // Sync extra to top-level fields so this._settings is unambiguous
    defaultSettings._syncExtraToFields();

    super({
      ...options,
      sampleRate: options.sampleRate ?? null,
      ttfsP99Latency:
        options.ttfsP99Latency === undefined ? DEEPGRAM_TTFS_P99 : options.ttfsP99Latency,
      // Deepgram closes a connection that gets no audio for 10 seconds,
      // so an idle one is sent a KeepAlive message every 3 to 4 seconds.
      keepaliveTimeout: 3.0,
      keepaliveInterval: 1.0,
      settings: defaultSettings,
    });

    this._apiKey = options.apiKey;
    this._url = `${_websocketBaseUrl(options.baseUrl || "wss://api.deepgram.com")}/v1/listen`;
    this._addons = options.addons ?? null;
    this._encoding = options.encoding ?? "linear16";
    this._channels = options.channels ?? 1;
    this._multichannel = options.multichannel ?? false;
    this._callback = options.callback ?? null;
    this._callbackMethod = options.callbackMethod ?? null;
    this._tag = options.tag ?? null;
    this._mipOptOut = options.mipOptOut ?? null;
    this._receiveTask = null;
    this._webSocketFactory = options.webSocketFactory ?? null;
  }

  /**
   * Check if this service can generate processing metrics.
   *
   * @returns True, as Deepgram service supports metrics generation.
   */
  override canGenerateMetrics(): boolean {
    return true;
  }

  /** Apply a settings delta and reconnect if a connection setting changed. */
  protected override async _updateSettings(delta: STTSettings): Promise<Record<string, unknown>> {
    let settingsDelta = delta;
    if (delta instanceof DeepgramSTTSettings) {
      const copy = delta.copy();
      copy._syncExtraToFields();
      settingsDelta = copy;
    }

    const changed = await super._updateSettings(settingsDelta);

    if (Object.keys(changed).length === 0) {
      return changed;
    }

    // Sync extra to fields after the update so this._settings stays unambiguous
    if (this._settings instanceof DeepgramSTTSettings) {
      this._settings._syncExtraToFields();
    }

    const local = DeepgramSTTSettings.LOCAL_FIELDS;
    if (Object.keys(changed).some((key) => !local.has(key))) {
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
    await this._connect();
  }

  /**
   * Send audio data to Deepgram for transcription.
   *
   * Audio that arrives while the connection is down is dropped; the receive
   * loop reconnects in the background.
   *
   * @param audio Raw audio bytes to transcribe.
   * @returns null (transcription results come via WebSocket callbacks).
   */
  override async *runStt(audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
    if (this._websocket && this._websocket.state === State.OPEN) {
      try {
        await this._websocket.send(audio);
      } catch (e) {
        rethrowIfCancelled(e);
        logger.warning(`${this}: send failed, connection will reconnect: ${errorMessage(e)}`);
      }
    }
    yield null;
  }

  /**
   * Process frames with Deepgram-specific handling.
   *
   * @param frame The frame to process.
   * @param direction The direction of frame processing.
   */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);

    if (frame instanceof VADUserStoppedSpeakingFrame) {
      // https://developers.deepgram.com/docs/finalize
      // Mark that we're awaiting a from_finalize response
      if (this._websocket && this._websocket.state === State.OPEN) {
        this.requestFinalize();
        await this._websocket.send(pyJsonDumps({ type: "Finalize" }));
        const directionName = direction === FrameDirection.DOWNSTREAM ? "DOWNSTREAM" : "UPSTREAM";
        logger.trace(
          `Triggered finalize event on: frame.name=${pyRepr(frame.name)}, ` +
            `direction=<FrameDirection.${directionName}: ${direction}>`,
        );
      }
    }
  }

  /** Build the `/v1/listen` query parameters from the current settings. */
  protected _queryParams(): [string, string][] {
    const s = this._settings;
    const self = s as unknown as Record<string, unknown>;
    const params: [string, string][] = [];

    const add = (name: string, value: unknown): void => {
      if (isGiven(value) && value !== null && value !== undefined) {
        for (const v of _queryValues(value)) {
          params.push([name, v]);
        }
      }
    };

    add("model", s.model);
    add("language", s.language);
    for (const name of s._deepgramFieldNames()) {
      if (DeepgramSTTSettings.LOCAL_FIELDS.has(name)) {
        continue;
      }
      add(camelToSnake(name), self[name]);
    }

    // Init-only connection config
    add("encoding", this._encoding);
    add("channels", this._channels);
    add("multichannel", this._multichannel);
    add("sample_rate", this.sampleRate);
    add("callback", this._callback);
    add("callback_method", this._callbackMethod);
    add("tag", this._tag);
    add("mip_opt_out", this._mipOptOut);

    // Any remaining values in extra (that didn't map to declared fields)
    for (const [key, value] of Object.entries(s.extra)) {
      add(key, value);
    }

    for (const [key, value] of Object.entries(this._addons ?? {})) {
      add(key, value);
    }

    return params;
  }

  /**
   * Connect and start the receive loop.
   *
   * The receive loop starts even when the connection fails: with no socket
   * it goes straight to its reconnect path, which retries the connect.
   */
  override async _connect(): Promise<void> {
    await super._connect();
    await this._connectWebsocket();
    if (!this._receiveTask) {
      this._receiveTask = this.createTask(() =>
        this._receiveTaskHandler((error, options) => this._reportError(error, options)),
      );
    }
  }

  /** Stop the receive loop, then close the connection. */
  override async _disconnect(): Promise<void> {
    await super._disconnect();
    if (this._receiveTask) {
      await this.cancelTask(this._receiveTask);
      this._receiveTask = null;
    }
    await this._disconnectWebsocket();
  }

  override async _connectWebsocket(): Promise<void> {
    try {
      if (this._websocket && this._websocket.state === State.OPEN) {
        return;
      }
      logger.debug(`${this}: Connecting to Deepgram`);
      const query = urlencode(this._queryParams());
      this._websocket = await this._websocketConnect(`${this._url}?${query}`, {
        additionalHeaders: { Authorization: `Token ${this._apiKey}`, "User-Agent": USER_AGENT },
        webSocketFactory: this._webSocketFactory,
      });
      // The standard WebSocket API doesn't expose the handshake response, so
      // the dg-request-id response header is unavailable.
      logger.debug(`${this}: Websocket connection initialized (request_id=None)`);
      await this._callEventHandler("on_connected");
    } catch (e) {
      rethrowIfCancelled(e);
      this._websocket = null;
      const refusal = describeRefusal(e);
      await this.pushError(refusal ?? `Unable to connect to Deepgram: ${errorMessage(e)}`, {
        exception: e,
      });
      await this._callEventHandler("on_connection_error", refusal ?? `${errorMessage(e)}`);
    }
  }

  override async _disconnectWebsocket(): Promise<void> {
    const ws = this._websocket;
    try {
      if (ws && ws.state === State.OPEN) {
        logger.debug(`${this}: Disconnecting from Deepgram`);
        await ws.send(pyJsonDumps({ type: "CloseStream" }));
        await ws.close();
      }
    } catch (e) {
      rethrowIfCancelled(e);
      await this.pushError(`Error closing websocket: ${errorMessage(e)}`, { exception: e });
    } finally {
      // Only clear if no concurrent _connect has already replaced it.
      if (this._websocket === ws) {
        this._websocket = null;
      }
      await this._callEventHandler("on_disconnected");
    }
  }

  protected _getWebsocket(): WebsocketClientConnection {
    if (this._websocket) {
      return this._websocket;
    }
    throw new Error("Websocket not connected");
  }

  override async _receiveMessages(): Promise<void> {
    for await (const message of this._getWebsocket()) {
      if (typeof message !== "string") {
        continue;
      }
      let data: unknown;
      try {
        data = pyJsonLoads(message);
      } catch (e) {
        rethrowIfCancelled(e);
        if (e instanceof SyntaxError) {
          logger.warning(`${this}: received non-JSON message: ${message}`);
          continue;
        }
        throw e;
      }
      try {
        await this._onMessage(data as Dict);
      } catch (e) {
        rethrowIfCancelled(e);
        await this.pushError(`Error handling message: ${errorMessage(e)}`, { exception: e });
      }
    }
  }

  /** Send Deepgram's KeepAlive message in place of silence, so it isn't billed. */
  protected override async _sendKeepalive(_silence: Uint8Array): Promise<void> {
    if (this._websocket === null) {
      return;
    }
    await this._websocket.send(pyJsonDumps({ type: "KeepAlive" }));
  }

  /** Handle a transcription result with tracing. */
  protected async _handleTranscription(
    _transcript: string,
    _isFinal: boolean,
    _language: Language | null = null,
  ): Promise<void> {}

  protected async _onMessage(message: Dict): Promise<void> {
    if (message?.type !== "Results") {
      return;
    }
    const alternatives: Dict[] = message.channel?.alternatives || [];
    if (alternatives.length === 0) {
      return;
    }
    const alternative = alternatives[0] as Dict;
    const isFinal = Boolean(message.is_final);
    const transcript: string = alternative.transcript || "";
    let language: Language | null = null;
    if (Array.isArray(alternative.languages) && alternative.languages.length > 0) {
      const code = String(alternative.languages[0]);
      if (!isLanguage(code)) {
        throw new Error(`'${code}' is not a valid Language`);
      }
      language = code;
    }
    if (isFinal) {
      // Check if this response is from a finalize() call.
      // Only mark as finalized when both we requested it AND Deepgram confirms it.
      const fromFinalize = Boolean(message.from_finalize);
      if (fromFinalize) {
        this.confirmFinalize();
      }
      if (transcript.length > 0) {
        let words: [string, unknown][] | null = null;
        if (this._settings.diarize) {
          words = ((alternative.words as Dict[] | null) || []).map((word) => [
            (word.punctuated_word || word.word) as string,
            word.speaker,
          ]);
        }
        const runs = this._diarizedRuns(transcript, words);
        // Report usage before the transcription frame so tracing can
        // attach it to the STT span the frame closes.
        await this.emitSttUsageMetrics();
        await this._pushTranscriptionRuns(runs, { language, result: message });
        await this._handleTranscription(transcript, isFinal, language);
      } else if (fromFinalize) {
        // Deepgram's own endpointing already sent the transcript in
        // a regular is_final, before it was asked to finalize, so
        // the confirmation has no text to mark as finalized. Push it
        // on its own: that finalizes those transcripts for the
        // pipeline and reports the STT TTFB.
        await this._pushTranscriptionFinalized();
      }
    } else if (transcript.length > 0) {
      // For interim transcriptions, just push the frame without tracing
      await this.pushFrame(
        new InterimTranscriptionFrame({
          text: transcript,
          userId: this._userId,
          timestamp: timeNowIso8601(),
          language,
          result: message,
        }),
      );
    }
  }
}

//
// Pre-recorded (segmented) service
//

export interface DeepgramSegmentedSTTSettingsOptions extends BaseDeepgramSTTSettingsOptions {
  /** Detect the spoken language and transcribe in it, overriding `language`. */
  detectLanguage?: boolean | NotGiven;
  /** The diarization model `diarize` turns on: "latest" or a version such as "v2". */
  diarizeModel?: string | NotGiven;
  /** Include filler words such as "uh" and "um". */
  fillerWords?: boolean | NotGiven;
}

/**
 * Settings for `DeepgramSegmentedSTTService`.
 *
 * Each setting is sent as the Deepgram query parameter of the same name,
 * except `diarize` (see `diarizeModel`) and the local `speakerFormat`, and
 * `null` leaves it out. Any other Deepgram pre-recorded query parameter can be
 * passed through `extra`.
 *
 * - `detectLanguage`: detect the spoken language and transcribe in it,
 *   overriding `language`. The detected language is reported on the
 *   transcript.
 * - `diarizeModel`: the diarization model `diarize` turns on: `"latest"` or a
 *   version such as `"v2"`. Diarization is requested with this parameter alone,
 *   since Deepgram's `diarize` parameter selects its oldest model and is
 *   refused alongside `diarize_model`.
 * - `fillerWords`: include filler words such as "uh" and "um".
 */
export class DeepgramSegmentedSTTSettings extends BaseDeepgramSTTSettings {
  detectLanguage: boolean | NotGiven = NOT_GIVEN;
  diarizeModel: string | NotGiven = NOT_GIVEN;
  fillerWords: boolean | NotGiven = NOT_GIVEN;

  constructor(options: DeepgramSegmentedSTTSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

/**
 * The stand-in for `aiohttp.ClientResponseError`: a non-200 response from
 * Deepgram's pre-recorded API.
 *
 * `status` rides on the error so the framework can classify the failure.
 */
export class ClientResponseError extends Error {
  override name = "ClientResponseError";
  status: number;
  /** Stand-in for aiohttp's `request_info`: the URL the request was sent to. */
  requestInfo: { url: string };

  constructor(message: string, status: number, requestInfo: { url: string } = { url: "" }) {
    super(message);
    this.status = status;
    this.requestInfo = requestInfo;
  }
}

export interface DeepgramSegmentedSTTServiceOptions extends SegmentedSTTServiceOptions {
  /** Deepgram API key for authentication. */
  apiKey: string;
  /**
   * `fetch` used for HTTP requests. Defaults to the global `fetch`.
   *
   * DIVERGENCE: replaces upstream's required `aiohttp_session`.
   */
  fetch?: typeof fetch | null;
  /**
   * Base URL for the Deepgram API. Override for a regional endpoint (e.g.
   * `https://api.eu.deepgram.com`) or a self-hosted deployment. Defaults to
   * `https://api.deepgram.com`.
   */
  baseUrl?: string;
  /** Custom billing tag (str or list of str). */
  tag?: string | string[] | null;
  /** Opt out of Deepgram's Model Improvement Program. */
  mipOptOut?: boolean | null;
  /** Runtime-updatable settings. */
  settings?: DeepgramSegmentedSTTSettings | null;
}

/** Whether `e` is a `fetch` failure from a connection dropped mid-request. */
function isDroppedConnection(e: unknown): boolean {
  if (!(e instanceof TypeError)) {
    return false;
  }
  // Node and Deno put the reason on `cause`; Bun sets `code` on the error itself.
  const reasons = [(e as { cause?: unknown }).cause, e] as (
    | { code?: string; message?: string }
    | undefined
  )[];
  return reasons.some(
    (reason) =>
      reason?.code === "ECONNRESET" ||
      reason?.code === "EPIPE" ||
      reason?.code === "UND_ERR_SOCKET" ||
      /other side closed|connection (was )?(closed|reset)|closed unexpectedly/i.test(
        reason?.message ?? "",
      ),
  );
}

/**
 * Deepgram speech-to-text service using the pre-recorded API.
 *
 * Transcribes each speech segment with one request to Deepgram's
 * pre-recorded API (`POST /v1/listen`) instead of streaming audio over a
 * WebSocket. It inherits from `SegmentedSTTService`, which uses VAD events to
 * buffer each utterance and calls `runStt()` once per segment with the audio
 * as a WAV container. Transcripts are final only; there are no interim
 * results.
 *
 * Settings are read for every request, so an update applies from the next
 * segment.
 */
export class DeepgramSegmentedSTTService extends SegmentedSTTService {
  static Settings: typeof DeepgramSegmentedSTTSettings = DeepgramSegmentedSTTSettings;
  declare protected _settings: DeepgramSegmentedSTTSettings;

  static {
    installTracedStt(DeepgramSegmentedSTTService.prototype, "_handleTranscription");
  }

  protected _apiKey: string;
  protected _fetch: typeof fetch;
  protected _baseUrl: string;
  protected _tag: string | string[] | null;
  protected _mipOptOut: boolean | null;

  /**
   * Initialize the Deepgram segmented STT service.
   *
   * @param options.apiKey Deepgram API key for authentication.
   * @param options.fetch `fetch` used for HTTP requests (upstream: an aiohttp
   *   session). Defaults to the global `fetch`.
   * @param options.baseUrl Base URL for the Deepgram API. Override for a
   *   regional endpoint (e.g. `https://api.eu.deepgram.com`) or a self-hosted
   *   deployment.
   * @param options.sampleRate Audio sample rate in Hz. If not provided, uses
   *   the pipeline's rate.
   * @param options.tag Custom billing tag (str or list of str).
   * @param options.mipOptOut Opt out of Deepgram's Model Improvement Program.
   * @param options.settings Runtime-updatable settings.
   * @param options.ttfsP99Latency P99 latency from speech end to final
   *   transcript in seconds. Override for your deployment. See
   *   https://github.com/pipecat-ai/stt-benchmark
   *   Other options are passed to SegmentedSTTService.
   */
  constructor(options: DeepgramSegmentedSTTServiceOptions) {
    const defaultSettings = new (new.target as typeof DeepgramSegmentedSTTService).Settings({
      model: "nova-3-general",
      language: Language.EN,
      detectEntities: false,
      detectLanguage: false,
      diarize: false,
      diarizeModel: "latest",
      dictation: false,
      fillerWords: false,
      keyterm: null,
      keywords: null,
      languageHint: null,
      numerals: false,
      profanityFilter: null,
      punctuate: true,
      redact: null,
      redactUsage: null,
      replace: null,
      search: null,
      smartFormat: false,
      version: null,
      speakerFormat: null,
    });
    if (options.settings !== undefined && options.settings !== null) {
      // Sync the delta first: on a delta, an unset field is NOT_GIVEN, so a
      // matching extra key can still be promoted.
      const settings = options.settings.copy();
      settings._syncExtraToFields();
      defaultSettings.applyUpdate(settings);
    }
    defaultSettings._syncExtraToFields();

    super({
      ...options,
      sampleRate: options.sampleRate ?? null,
      ttfsP99Latency:
        options.ttfsP99Latency === undefined ? DEEPGRAM_SEGMENTED_TTFS_P99 : options.ttfsP99Latency,
      settings: defaultSettings,
    });

    this._apiKey = options.apiKey;
    this._fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this._baseUrl = (options.baseUrl ?? "https://api.deepgram.com").replace(/\/+$/, "");
    this._tag = options.tag ?? null;
    this._mipOptOut = options.mipOptOut ?? null;
  }

  /**
   * Whether this service generates processing metrics.
   *
   * @returns True. Each segment is a discrete request, so its duration is
   *   measured and reported.
   */
  override canGenerateMetrics(): boolean {
    return true;
  }

  /** Apply a settings delta, promoting extra keys that name a setting. */
  protected override async _updateSettings(delta: STTSettings): Promise<Record<string, unknown>> {
    let settingsDelta = delta;
    if (delta instanceof DeepgramSegmentedSTTSettings) {
      const copy = delta.copy();
      copy._syncExtraToFields();
      settingsDelta = copy;
    }
    const changed = await super._updateSettings(settingsDelta);
    this._settings._syncExtraToFields();
    return changed;
  }

  /** Build the request's query parameters from the current settings. */
  protected _queryParams(): [string, string][] {
    const self = this._settings as unknown as Record<string, unknown>;
    // A Map keeps insertion order, as the dict it stands in for does; setting
    // a key that was removed adds it at the end.
    const params = new Map<string, unknown>();
    for (const name of ["model", "language", ...this._settings._deepgramFieldNames()]) {
      if (DeepgramSegmentedSTTSettings.LOCAL_FIELDS.has(name)) {
        continue;
      }
      params.set(camelToSnake(name), self[name]);
    }
    const diarize = params.get("diarize");
    params.delete("diarize");
    const diarizeModel = params.get("diarize_model");
    params.delete("diarize_model");
    if (diarize) {
      params.set("diarize_model", diarizeModel);
    }
    params.set("tag", this._tag);
    params.set("mip_opt_out", this._mipOptOut);
    for (const [key, value] of Object.entries(this._settings.extra)) {
      params.set(key, value);
    }

    const pairs: [string, string][] = [];
    for (const [name, value] of params) {
      if (isGiven(value) && value !== null && value !== undefined) {
        for (const encoded of _queryValues(value)) {
          pairs.push([name, encoded]);
        }
      }
    }
    return pairs;
  }

  /**
   * POST an audio segment to the pre-recorded API and return the result.
   *
   * A request that fails on a dropped connection is sent once more. Deepgram
   * closes an idle connection after about 5 s, so a request sent on a pooled
   * connection as it closes can fail. A client retries such a request itself
   * only for idempotent methods (RFC 9112, section 9.3.1), which excludes
   * POST; repeating this POST only transcribes the segment again, so it is
   * retried here the same way. A failure to connect at all is not retried.
   *
   * @param audio Audio bytes in WAV format.
   * @returns The decoded JSON transcription result.
   * @throws ClientResponseError If the API returns a non-200 status.
   */
  protected async _transcribe(audio: Uint8Array): Promise<Dict> {
    try {
      return await this._postSegment(audio);
    } catch (e) {
      rethrowIfCancelled(e);
      if (!isDroppedConnection(e)) {
        throw e;
      }
      logger.debug(`${this}: connection dropped (${errorMessage(e)}), retrying the segment`);
      return await this._postSegment(audio);
    }
  }

  /** Send one request for an audio segment and return the decoded result. */
  protected async _postSegment(audio: Uint8Array): Promise<Dict> {
    const headers = {
      Authorization: `Token ${this._apiKey}`,
      "Content-Type": "audio/wav",
      "User-Agent": USER_AGENT,
    };
    const url = `${this._baseUrl}/v1/listen?${urlencode(this._queryParams())}`;
    const response = await abortable(
      this._fetch(url, {
        method: "POST",
        body: audio as Uint8Array<ArrayBuffer>,
        headers,
        signal: currentSignal(),
      }),
    );
    if (response.status !== 200) {
      // The status rides on the exception so the framework can
      // classify the failure: a rejected key or setting leaves the
      // service unusable, a rate limit or a server error does not.
      throw new ClientResponseError(await this._errorDetail(response), response.status, { url });
    }
    return (await abortable(response.json())) as Dict;
  }

  /**
   * Build a readable message from a non-200 response.
   *
   * Deepgram reports errors as `{"err_code", "err_msg", "request_id"}`; any
   * other body is returned as is.
   */
  protected async _errorDetail(response: Response): Promise<string> {
    const text = await abortable(response.text());
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch (e) {
      rethrowIfCancelled(e);
      body = null;
    }
    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
      const b = body as Dict;
      if (b.err_code || b.err_msg) {
        let detail = [b.err_code, b.err_msg].filter((part) => part).join(" - ");
        if (b.request_id) {
          detail += ` (request_id: ${b.request_id})`;
        }
        return detail;
      }
    }
    return text;
  }

  /**
   * The language of a result: the one Deepgram detected, else the setting.
   *
   * A code that isn't a `Language` (and the setting, which holds Deepgram's
   * code) is returned as the raw string; downstream handles either.
   */
  protected _resultLanguage(channel: Dict, alternative: Dict): Language | null {
    const detected: string | undefined =
      channel.detected_language || (alternative.languages ?? [])[0];
    if (!detected) {
      return assertGiven(this._settings.language) as Language | null;
    }
    return detected as Language;
  }

  /** Handle a transcription result with tracing. */
  protected async _handleTranscription(
    _transcript: string,
    _isFinal: boolean,
    _language: Language | null = null,
  ): Promise<void> {}

  /**
   * Transcribe an audio segment using Deepgram's pre-recorded API.
   *
   * @param audio Audio bytes in WAV format (already converted by the base
   *   class).
   * @returns A TranscriptionFrame with the transcribed text, or an ErrorFrame
   *   on failure. Only non-empty transcriptions are yielded.
   */
  override async *runStt(audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
    try {
      await this.startProcessingMetrics();
      const result = await this._transcribe(audio);
      await this.stopProcessingMetrics();

      // Audio with no samples comes back with no channels at all.
      const channels: Dict[] = result.results?.channels || [];
      const alternatives: Dict[] = channels.length > 0 ? channels[0]?.alternatives || [] : [];
      if (alternatives.length === 0) {
        return;
      }

      const alternative = alternatives[0] as Dict;
      const text = String(alternative.transcript || "").trim();
      if (!text) {
        return;
      }

      const language = this._resultLanguage(channels[0] as Dict, alternative);
      await this._handleTranscription(text, true, language);
      logger.debug(`Transcription: [${text}]`);

      let words: [string, unknown][] | null = null;
      if (this._settings.diarize) {
        // Words carry punctuation only when punctuate or smart_format is on.
        words = ((alternative.words as Dict[] | null) || []).map((word) => [
          (word.punctuated_word || word.word || "") as string,
          word.speaker,
        ]);
      }
      const timestamp = timeNowIso8601();
      for (const [speaker, runText] of this._diarizedRuns(text, words)) {
        yield new TranscriptionFrame({
          text: runText,
          userId: this._userId,
          timestamp,
          language,
          result,
          speaker,
        });
      }
    } catch (e) {
      rethrowIfCancelled(e);
      if (e instanceof ClientResponseError) {
        // The message already names Deepgram's error; the request URL, whose
        // query carries settings such as keyterms, stays out of it.
        yield new ErrorFrame({
          error: `${this} transcription error: ${e.status} ${e.message}`,
          exception: e,
        });
      } else if (e instanceof TimeoutError || (e as Error | null)?.name === "TimeoutError") {
        // A timeout's message can be the request URL, query included; the type
        // says which kind it was (`type(e).__name__` upstream).
        yield new ErrorFrame({
          error: `${this} transcription error: ${(e as Error).name}`,
          exception: e,
        });
      } else {
        yield new ErrorFrame({
          error: `${this} transcription error: ${errorMessage(e)}`,
          exception: e,
        });
      }
    }
  }
}
