// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/deepgram/flux/tts.py

/**
 * Deepgram Flux text-to-speech service implementations (WebSocket and HTTP).
 *
 * This module provides integration with Deepgram's Flux TTS API (`/v2/speak`):
 * the streaming WebSocket transport designed for voice agents, and the batch
 * HTTP transport that returns the audio for a complete text in one response.
 *
 * Porting notes:
 * - Connects with the global `WebSocket` through
 *   `WebsocketService._websocketConnect()`, sending the API key as the
 *   `Authorization: Token <key>` header on the opening handshake (Bun, Node
 *   and Deno; on Cloudflare Workers `websocketConnect` opens the socket through
 *   `fetch` so the header is sent there too).
 * - A standard `WebSocket` does not expose the handshake's response headers,
 *   so the `dg-*` headers upstream logs on connect are not available.
 * - DIVERGENCE: upstream passes `user_agent_header=USER_AGENT` to the `websockets` connect. The
 *   global `WebSocket` has no such option, so the value is sent as a `User-Agent` entry of the
 *   handshake headers (runtimes that forbid setting it ignore it).
 * - `DeepgramFluxHttpTTSService` uses `fetch`. Upstream's required `aiohttp_session` becomes an
 *   optional `fetch` function (defaults to the global `fetch`).
 */

import { abortable, currentSignal, rethrowIfCancelled, type Task } from "@pipedog/asyncio";
import { version as pipecatVersion } from "@pipedog/core";
import { ErrorFrame, type Frame } from "@pipedog/core/frames/frames";
import type { TTSSettings } from "@pipedog/core/services/settings";
import {
  TextAggregationMode,
  TTSService,
  type TTSServiceOptions,
} from "@pipedog/core/services/tts_service";
import {
  State,
  type WebsocketClientConnection,
  type WebsocketConnectOptions,
  WebsocketService,
  type WebsocketServiceOptions,
} from "@pipedog/core/services/websocket_service";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";
import { installTracedTts } from "@pipedog/core/utils/tracing/service_decorators";
import { describeRefusal } from "../_errors.ts";
import {
  DeepgramFluxTTSBase,
  type DeepgramFluxTTSBaseOptions,
  DeepgramFluxTTSSettings,
} from "./tts_base.ts";

// `DeepgramFluxTTSSettings` is defined with the base but belongs to this
// service's public API.
export { DeepgramFluxTTSSettings };

const USER_AGENT = `pipecat/${pipecatVersion()}`;

type Dict = Record<string, any>;

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export interface DeepgramFluxTTSServiceOptions
  extends Omit<DeepgramFluxTTSBaseOptions, "settings">,
    WebsocketServiceOptions {
  /** Deepgram API key for authentication. */
  apiKey: string;
  /** WebSocket URL for the Flux TTS API. Defaults to "wss://api.deepgram.com/v2/speak". */
  url?: string;
  /** Runtime-updatable settings. */
  settings?: DeepgramFluxTTSSettings | null;
  /**
   * Creates the underlying `WebSocket`, to open it some other way (through a
   * proxy, say). Defaults to `websocketConnect`'s, which sends the header on
   * every runtime, Cloudflare Workers included. Not in upstream.
   */
  webSocketFactory?: WebsocketConnectOptions["webSocketFactory"];
}

/**
 * Deepgram Flux WebSocket text-to-speech service.
 *
 * Provides real-time speech synthesis using Deepgram's Flux TTS API at
 * `wss://api.deepgram.com/v2/speak`. Flux keeps acoustic state across turns
 * on a single connection, so prosody and pacing stay consistent throughout a
 * conversation.
 *
 * By default, LLM tokens are streamed to Flux as they arrive
 * (`TextAggregationMode.TOKEN`) — Flux is built to take raw LLM output and
 * places synthesis boundaries internally, so buffering for sentence
 * punctuation only adds latency. Pass
 * `textAggregationMode: TextAggregationMode.SENTENCE` to aggregate text into
 * sentences before synthesis instead.
 *
 * Event handlers:
 *
 * - on_connected: Called when the websocket connection is established.
 * - on_disconnected: Called when the websocket connection is closed.
 * - on_connection_error: Called when a websocket connection error occurs.
 *
 * @example
 * const tts = new DeepgramFluxTTSService({
 *   apiKey: process.env.DEEPGRAM_API_KEY!,
 *   settings: new DeepgramFluxTTSService.Settings({
 *     voice: "flux-alexis-en",
 *     speed: 1.05,
 *     expressivity: 1,
 *   }),
 * });
 */
export class DeepgramFluxTTSService extends WebsocketService(DeepgramFluxTTSBase) {
  static override Settings: typeof DeepgramFluxTTSSettings = DeepgramFluxTTSSettings;
  declare protected _settings: DeepgramFluxTTSSettings;

  protected _apiKey: string;
  protected _url: string;
  protected _webSocketFactory: WebsocketConnectOptions["webSocketFactory"];
  protected _receiveTask: Task<unknown> | null = null;

  /**
   * Initialize the Deepgram Flux WebSocket TTS service.
   *
   * @param options.apiKey Deepgram API key for authentication.
   * @param options.url WebSocket URL for the Flux TTS API. Defaults to
   *   "wss://api.deepgram.com/v2/speak".
   * @param options.sampleRate Audio sample rate in Hz. If null, uses the
   *   pipeline default. Must be one of `SUPPORTED_SAMPLE_RATES`.
   * @param options.mipOptOut Opt out of the Deepgram Model Improvement
   *   Program. See https://dpgr.am/deepgram-mip for pricing impacts before
   *   setting to true.
   * @param options.tag Tags to label requests for identification during
   *   usage reporting.
   * @param options.textAggregationMode How to aggregate incoming text before
   *   synthesis. Defaults to `TextAggregationMode.TOKEN`, streaming LLM
   *   tokens straight to Flux for the lowest latency.
   * @param options.settings Runtime-updatable settings.
   *   Other options are passed to the parent classes.
   */
  constructor(options: DeepgramFluxTTSServiceOptions) {
    const defaultSettings = new (new.target as typeof DeepgramFluxTTSService).Settings({
      model: null,
      voice: "flux-heather-en",
      language: null,
      speed: null,
      expressivity: null,
      normalizeVolume: null,
    });

    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    const baseOptions: DeepgramFluxTTSBaseOptions & WebsocketServiceOptions = {
      ...options,
      sampleRate: options.sampleRate ?? null,
      textAggregationMode: options.textAggregationMode ?? TextAggregationMode.TOKEN,
      settings: defaultSettings,
    };
    super(baseOptions);

    this._apiKey = options.apiKey;
    this._url = options.url ?? "wss://api.deepgram.com/v2/speak";
    this._webSocketFactory = options.webSocketFactory ?? null;
  }

  // ------------------------------------------------------------------
  // Transport interface implementation
  // ------------------------------------------------------------------

  override async _transportSendJson(message: Dict): Promise<void> {
    if (this._websocket === null) {
      // should never happen — caller should gate on _transportIsActive()
      return;
    }
    await this._websocket.send(pyJsonDumps(message));
  }

  override _transportIsActive(): boolean {
    return this._websocket !== null && this._websocket.state === State.OPEN;
  }

  // ------------------------------------------------------------------
  // Connection management
  // ------------------------------------------------------------------

  /** Connect to the Flux websocket and start the receive task. */
  override async _connect(): Promise<void> {
    // `DeepgramFluxTTSBase._connect` is abstract, so this reaches the
    // websocket side (`WebsocketService._connect`).
    await super._connect();

    await this._connectWebsocket();

    if (this._websocket && !this._receiveTask) {
      this._receiveTask = this.createTask(() =>
        this._receiveTaskHandler((error, options) => this._reportError(error, options)),
      );
    }
  }

  /** Disconnect from the Flux websocket and clean up tasks. */
  override async _disconnect(): Promise<void> {
    await super._disconnect();

    if (this._receiveTask) {
      await this.cancelTask(this._receiveTask);
      this._receiveTask = null;
    }

    await this._disconnectWebsocket();
  }

  /** Connect to the Deepgram Flux WebSocket API with configured settings. */
  override async _connectWebsocket(): Promise<void> {
    try {
      if (this._websocket && this._websocket.state === State.OPEN) {
        return;
      }

      logger.debug("Connecting to Deepgram Flux WebSocket");

      this._validateSampleRate();

      const url = `${this._url}?${this._buildQueryString()}`;

      const headers = { Authorization: `Token ${this._apiKey}`, "User-Agent": USER_AGENT };

      this._websocket = await this._websocketConnect(url, {
        additionalHeaders: headers,
        webSocketFactory: this._webSocketFactory,
      });

      logger.debug(`${this}: Websocket connection initialized`);

      await this._callEventHandler("on_connected");
    } catch (e) {
      rethrowIfCancelled(e);
      const refusal = describeRefusal(e);
      await this.pushErrorFrame(
        new ErrorFrame({ error: refusal ?? `${this} error: ${errorMessage(e)}`, exception: e }),
      );
      this._websocket = null;
      await this._callEventHandler("on_connection_error", refusal ?? `${errorMessage(e)}`);
    }
  }

  /** Close WebSocket connection and reset state. */
  override async _disconnectWebsocket(): Promise<void> {
    try {
      await this.stopAllMetrics();

      if (this._websocket) {
        logger.debug(`${this}: Disconnecting from Deepgram Flux WebSocket`);
        // No `Close` message here: in Flux, `Close` asks the server to drain
        // the active turn, generating all of its remaining audio, which a
        // teardown has no use for. Closing the socket ends the session
        // outright.
        await this._websocket.close();
      }
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`${this} exception: ${errorMessage(e)}`);
      await this.pushErrorFrame(new ErrorFrame({ error: `${this} error: ${errorMessage(e)}` }));
    } finally {
      this._websocket = null;
      await this._callEventHandler("on_disconnected");
    }
  }

  /** Get active websocket connection or raise exception. */
  protected _getWebsocket(): WebsocketClientConnection {
    if (this._websocket) {
      return this._websocket;
    }
    throw new Error("Websocket not connected");
  }

  /** Receive and process messages from the Flux WebSocket. */
  override async _receiveMessages(): Promise<void> {
    for await (const message of this._getWebsocket()) {
      if (message instanceof Uint8Array) {
        await this._handleAudio(message);
      } else if (typeof message === "string") {
        let msg: unknown;
        try {
          msg = pyJsonLoads(message);
        } catch (e) {
          rethrowIfCancelled(e);
          logger.error(`Invalid JSON message: ${message}`);
          continue;
        }
        await this._handleMessage(msg as Dict);
      }
    }
  }

  protected async _reportError(
    error: ErrorFrame,
    options: { forceTreatAsPermanent?: boolean } = {},
  ): Promise<void> {
    await this._callEventHandler("on_connection_error", error.error);
    await this.pushErrorFrame(error, {
      forceTreatAsPermanent: options.forceTreatAsPermanent ?? false,
    });
  }
}

/**
 * Yield a body stream's bytes as they arrive, in chunks of at most
 * `chunkSize` bytes (aiohttp's `iter_chunked`).
 */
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

export interface DeepgramFluxHttpTTSServiceOptions extends Omit<TTSServiceOptions, "settings"> {
  /** Deepgram API key for authentication. */
  apiKey: string;
  /**
   * `fetch` used for HTTP requests. Defaults to the global `fetch`.
   *
   * DIVERGENCE: upstream requires a shared `aiohttp_session`.
   */
  fetch?: typeof fetch | null;
  /** Custom base URL for Deepgram API. Defaults to "https://api.deepgram.com". */
  baseUrl?: string;
  /**
   * Opt out of the Deepgram Model Improvement Program. See
   * https://dpgr.am/deepgram-mip for pricing impacts before setting to true.
   */
  mipOptOut?: boolean | null;
  /** Tags to label requests for identification during usage reporting. */
  tag?: string[] | null;
  /** Runtime-updatable settings. */
  settings?: DeepgramFluxTTSSettings | null;
}

/**
 * Deepgram Flux HTTP text-to-speech service.
 *
 * Synthesizes speech with Deepgram's Flux TTS batch API at
 * `https://api.deepgram.com/v2/speak`. Each request is independent, so there
 * is no connection to manage and no acoustic state carried across turns. Use
 * `DeepgramFluxTTSService` for live conversations.
 *
 * @example
 * const tts = new DeepgramFluxHttpTTSService({
 *   apiKey: process.env.DEEPGRAM_API_KEY!,
 *   settings: new DeepgramFluxHttpTTSService.Settings({
 *     voice: "flux-anjali-hi",
 *   }),
 * });
 */
export class DeepgramFluxHttpTTSService extends TTSService {
  static Settings: typeof DeepgramFluxTTSSettings = DeepgramFluxTTSSettings;
  declare protected _settings: DeepgramFluxTTSSettings;

  static {
    installTracedTts(DeepgramFluxHttpTTSService.prototype, "runTts");
  }

  protected _apiKey: string;
  protected _fetch: typeof fetch;
  protected _baseUrl: string;
  protected _mipOptOut: boolean | null;
  protected _tag: string[];

  /**
   * Initialize the Deepgram Flux HTTP TTS service.
   *
   * @param options.apiKey Deepgram API key for authentication.
   * @param options.fetch `fetch` used for HTTP requests (upstream: a shared
   *   aiohttp session). Defaults to the global `fetch`.
   * @param options.baseUrl Custom base URL for Deepgram API. Defaults to
   *   "https://api.deepgram.com".
   * @param options.sampleRate Audio sample rate in Hz. If null, uses the
   *   pipeline default. Flux synthesizes 8000, 16000, 24000, 32000, 44100 and
   *   48000 Hz.
   * @param options.mipOptOut Opt out of the Deepgram Model Improvement
   *   Program. See https://dpgr.am/deepgram-mip for pricing impacts before
   *   setting to true.
   * @param options.tag Tags to label requests for identification during
   *   usage reporting.
   * @param options.settings Runtime-updatable settings.
   *   Other options are passed to the parent TTSService class.
   */
  constructor(options: DeepgramFluxHttpTTSServiceOptions) {
    const defaultSettings = new (new.target as typeof DeepgramFluxHttpTTSService).Settings({
      model: null,
      voice: "flux-heather-en",
      language: null,
      speed: null,
      expressivity: null,
      normalizeVolume: null,
    });

    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    // Deepgram passes the voice identifier as its `model` query parameter,
    // so keep `model` in sync with `voice` for metrics.
    defaultSettings.model = defaultSettings.voice as string | null;

    super({
      ...options,
      sampleRate: options.sampleRate ?? null,
      pushStartFrame: true,
      pushStopFrames: true,
      settings: defaultSettings,
    });

    this._apiKey = options.apiKey;
    this._fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this._baseUrl = options.baseUrl ?? "https://api.deepgram.com";
    this._mipOptOut = options.mipOptOut ?? null;
    this._tag = options.tag ?? [];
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
   * Apply a settings delta, which takes effect on the next request.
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

    return changed;
  }

  /**
   * Generate speech from text using Deepgram's Flux TTS batch API.
   *
   * @param text The text to synthesize into speech.
   * @param contextId The context ID for tracking audio frames.
   * @returns Audio frames containing the synthesized speech, plus start/stop
   *   frames.
   */
  override async *runTts(text: string, contextId: string): AsyncGenerator<Frame | null, void> {
    const url = `${this._baseUrl}/v2/speak`;

    const headers = {
      Authorization: `Token ${this._apiKey}`,
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
    };

    // Audio is always requested as raw linear16 PCM, the format Pipecat
    // pipelines use internally.
    const params = new URLSearchParams();
    params.append("model", String(this._settings.voice));
    params.append("encoding", "linear16");
    params.append("sample_rate", String(this.sampleRate));
    params.append("container", "none");

    if (this._settings.speed !== null) {
      params.append("speed", String(this._settings.speed));
    }

    if (this._settings.expressivity !== null) {
      params.append("expressivity", String(this._settings.expressivity));
    }

    if (this._settings.normalizeVolume !== null) {
      params.append("normalize_volume", String(this._settings.normalizeVolume));
    }

    if (this._mipOptOut !== null) {
      params.append("mip_opt_out", String(this._mipOptOut));
    }

    for (const tagValue of this._tag) {
      params.append("tag", tagValue);
    }

    const payload = {
      text,
    };

    try {
      await this.startTtfbMetrics();

      const response = await abortable(
        this._fetch(`${url}?${params.toString()}`, {
          method: "POST",
          headers,
          body: pyJsonDumps(payload),
          signal: currentSignal(),
        }),
      );
      if (response.status !== 200) {
        const errorText = await abortable(response.text());
        throw new Error(`HTTP ${response.status}: ${errorText}`);
      }

      await this.startTtsUsageMetrics(text);

      // HTTP chunk boundaries can fall mid-sample, so let the iterator helper
      // keep emitted frames sample-aligned.
      for await (const frame of this._streamAudioFramesFromIterator(
        iterChunked(response.body, this.chunkSize),
        { contextId },
      )) {
        await this.stopTtfbMetrics();
        yield frame;
      }
    } catch (e) {
      rethrowIfCancelled(e);
      yield new ErrorFrame({ error: `Error getting audio: ${errorMessage(e)}` });
    }
  }
}
