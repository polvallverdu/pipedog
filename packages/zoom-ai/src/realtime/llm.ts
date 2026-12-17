// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/zoom_ai/realtime/llm.py

/**
 * Zoom Voice Agent speech-to-speech service.
 *
 * The Zoom Voice Agent runs the whole voice loop on Zoom's side: turn detection,
 * speech recognition, the model and speech synthesis. Its events follow the
 * OpenAI Realtime protocol, so `ZoomAIRealtimeLLMService` builds on
 * `OpenAIRealtimeLLMService` for interruptions, function calling and transcripts.
 * The session configuration is Zoom's own (see `./events.ts`).
 *
 * See https://developers.zoom.us/docs/ai-services/voice-agent/live-mode/
 *
 * Porting notes:
 * - The connection is `websocketConnect()` from core (the global `WebSocket`), as in the
 *   OpenAI Realtime port. `max_size=None` has no equivalent: a standard `WebSocket` has no
 *   message size limit to lift.
 * - DIVERGENCE: a standard `WebSocket` hides the handshake's HTTP status and body, so the
 *   check for websockets' `InvalidStatus` became `describeRefusal()`. It duck-types
 *   `e.response` (a `body`, a string or bytes holding JSON, and a status from `status_code`,
 *   `statusCode` or `status`), as `./stt.ts` does.
 * - `openai_events._server_event_types` is `_serverEventTypes`, exported from
 *   `@pipedog/openai/realtime/events` for this service.
 * - The OpenAI service's `_websocket` is typed as core's `WebsocketClientConnection`; this
 *   service stores its `ZoomAIRealtimeWebSocket` adapter there (cast), and reads it back with
 *   `_zoomSocket()`.
 * - `super(OpenAIRealtimeLLMService, self)._update_settings(delta)` (skipping the OpenAI
 *   service's own handling) is `LLMService.prototype._updateSettings.call(this, delta)`.
 * - Pydantic models are `./events.ts` models; assignments that pydantic tracks as "set" are
 *   `update({ ... })` calls there.
 */

import { rethrowIfCancelled, sleep } from "@pipedog/asyncio";
import { createStreamResampler } from "@pipedog/core/audio/utils";
import {
  type InputAudioRawFrame,
  LLMFullResponseEndFrame,
  TTSStoppedFrame,
} from "@pipedog/core/frames/frames";
import type { FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { LLMService } from "@pipedog/core/services/llm_service";
import type { LLMSettings } from "@pipedog/core/services/settings";
import {
  ConnectionClosed,
  type WebsocketClientConnection,
  websocketConnect,
} from "@pipedog/core/services/websocket_service";
import { base64ToBytes, bytesToBase64 } from "@pipedog/core/utils/base64";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";
import { assertGiven, isGiven, NOT_GIVEN, type NotGiven } from "@pipedog/core/utils/types";
import * as openaiEvents from "@pipedog/openai/realtime/events";
import {
  OpenAIRealtimeLLMService,
  type OpenAIRealtimeLLMServiceOptions,
  OpenAIRealtimeLLMSettings,
  type OpenAIRealtimeLLMSettingsOptions,
} from "@pipedog/openai/realtime/llm";
import { newTrackingId, requestHeaders } from "../utils.ts";
import * as events from "./events.ts";

type Dict = Record<string, any>;

/** The default model, hosted by Zoom. */
const ZOOM_MODEL = "gemma-4";

/** The OpenAI Realtime service plays agent audio at 24 kHz; the Voice Agent speaks at 16 kHz. */
const PLAYBACK_SAMPLE_RATE = 24000;
const VOICE_AGENT_OUTPUT_RATE = 16000;

/**
 * Non-terminal errors that are expected during normal turn-taking (an interruption
 * cancelling a response that already finished, a response requested while another
 * runs).
 */
const EXPECTED_ERRORS: readonly string[] = ["no active response", "already has an active response"];

/**
 * Errors that end the session for good, though the server doesn't mark them fatal:
 * the provider refused your own provider key, which no new session would change.
 */
const TERMINAL_ERROR_TYPES: readonly string[] = ["invalid_connection_credentials"];

/** Client messages must stay small; audio is appended in chunks well under the limit. */
const MAX_APPEND_BYTES = 16384;

/**
 * Caller audio that arrives before the session is ready (while connecting or
 * reconnecting) is held and sent once it is, up to this much of the latest audio.
 */
const PENDING_AUDIO_SECS = 3.0;

/**
 * Reconnect attempts, in a row, after a session ends in a way that can be retried
 * (the connection closing, or a session reaching its time limit); the count starts
 * again once a new session has answered.
 */
const MAX_RECONNECTS = 3;
/** Doubled for each attempt in a row. */
const RECONNECT_BACKOFF_SECS = 0.5;

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A plain object: `isinstance(value, Mapping)` for the settings' dicts. */
function isMapping(value: unknown): value is Dict {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Python truthiness for JSON values. */
function pyTruthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (isDict(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

/** Python's `dict.setdefault`: set `key` only when it is absent. */
function setDefault(target: Dict, key: string, value: unknown): void {
  if (!Object.hasOwn(target, key)) {
    target[key] = value;
  }
}

/** Python's `dict.get(key, default)`: the default only when `key` is absent. */
function dictGet(target: Dict, key: string, fallback: unknown): any {
  return Object.hasOwn(target, key) ? target[key] : fallback;
}

/** Python's `str(value)` for the JSON scalars the Voice Agent sends. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  return String(value);
}

/** Concatenate two byte arrays. */
function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export interface ZoomAIRealtimeLLMSettingsOptions extends OpenAIRealtimeLLMSettingsOptions {
  provider?: events.Provider | Dict | null | NotGiven;
  listen?: events.Listen | Dict | null | NotGiven;
  speak?: events.Speak | Dict | null | NotGiven;
}

/**
 * Settings for `ZoomAIRealtimeLLMService`.
 *
 * `model`, `systemInstruction` and the `sessionProperties` fields for
 * tools, `toolChoice`, `maxOutputTokens` and `reasoning` configure the
 * model (`think`), as for other realtime services.
 *
 * - `provider`: Where the model runs: Zoom's own models (`null`, the
 *   default), or your own OpenAI or Anthropic account, with your
 *   provider key in `headers`, e.g. `new Provider({ type: "openai",
 *   headers: { "X-Api-Key": "..." } })`. `model` names the provider's
 *   model unless the provider sets its own. Fixed once the session is
 *   configured.
 * - `listen`: How the agent listens: the caller's language and vocabulary.
 *   Fixed once the session is configured. `null` takes the server's
 *   defaults.
 * - `speak`: How the agent speaks: its voice. `null` takes the server's
 *   default voice.
 *
 * `extra` holds Voice Agent session fields this class has no setting for,
 * shaped like the `session` of `session.update`. It is merged into each
 * session update over the settings above.
 */
export class ZoomAIRealtimeLLMSettings extends OpenAIRealtimeLLMSettings {
  provider: events.Provider | null | NotGiven = NOT_GIVEN;
  listen: events.Listen | null | NotGiven = NOT_GIVEN;
  speak: events.Speak | null | NotGiven = NOT_GIVEN;

  constructor(options: ZoomAIRealtimeLLMSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
    // Accept the settings as plain dicts too, e.g. a Voice Agent session's JSON.
    if (isMapping(this.provider)) {
      this.provider = events.Provider.modelValidate(this.provider);
    }
    if (isMapping(this.listen)) {
      this.listen = events.Listen.modelValidate(this.listen);
    }
    if (isMapping(this.speak)) {
      this.speak = events.Speak.modelValidate(this.speak);
    }
  }
}

/** A model dumped with `exclude_none`, anything else as it is. */
function dump(value: unknown): unknown {
  return value instanceof openaiEvents.BaseModel ? value.modelDump({ excludeNone: true }) : value;
}

/** `base` with `extra` merged in, nested objects merged key by key; `extra` wins. */
function merge(base: Dict, extra: Dict): Dict {
  const merged: Dict = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    if (isDict(value) && isDict(merged[key])) {
      merged[key] = merge(merged[key], value);
    } else {
      merged[key] = structuredClone(value);
    }
  }
  return merged;
}

/** Describe Zoom refusing the handshake (a bad API key, say), if that is what failed. */
function describeRefusal(exception: unknown): string | null {
  const response = (exception as { response?: any } | null)?.response;
  if (!response || typeof response !== "object") {
    return null;
  }
  let reason: unknown = null;
  try {
    let body: unknown = response.body;
    if (body instanceof Uint8Array) {
      body = new TextDecoder().decode(body);
    }
    if (typeof body !== "string") {
      throw new TypeError("no body");
    }
    const parsed = pyJsonLoads(body);
    if (!isDict(parsed)) {
      throw new TypeError("not a JSON object");
    }
    reason = parsed.message;
  } catch (e) {
    // no body, or not a JSON object
    rethrowIfCancelled(e);
    reason = null;
  }
  if (pyTruthy(reason)) {
    const status = response.status_code ?? response.statusCode ?? response.status;
    return `Zoom refused the connection (HTTP ${pyStr(status)}): ${pyStr(reason)}`;
  }
  return null;
}

/** Called with a non-terminal error and the ids of the client events it may answer. */
type ErrorCallback = (error: Dict, eventIds: Set<string>) => Promise<void>;

/**
 * The Voice Agent connection, presented as the OpenAI Realtime service expects.
 *
 * Incoming events are passed on unchanged except where the Voice Agent differs
 * from what the OpenAI Realtime event models accept:
 *
 * - An event wrapped as `{"type", "payload"}` is unwrapped.
 * - `conversation.item.created` (its acknowledgement of a client-created
 *   item) is delivered as `conversation.item.added`.
 * - Fields those models require are filled in when absent (`event_id`,
 *   `response.status_details`, the usage details, `error.type`).
 * - Event types the models don't know are ignored.
 * - Non-terminal errors go to `onError` instead of ending the session; only
 *   terminal errors (marked `fatal`, or a rejected provider key), and failed
 *   `conversation.item.retrieve` requests (which the OpenAI service settles
 *   itself), are passed on.
 * - Agent audio is resampled to 24 kHz as one stream per reply: a reply's audio
 *   arrives in bursts with gaps of up to half a second, so the resampler is never
 *   cleared between deltas (that would drop audio and restart its filter mid-word,
 *   a click), its tail is flushed into the reply's last delta, and it starts afresh
 *   with each reply.
 */
export class ZoomAIRealtimeWebSocket {
  readonly #ws: WebsocketClientConnection;
  readonly #onError: ErrorCallback;
  /** The terminal error that ended the session, if one did. */
  terminalError: Dict | null = null;
  #outputRate = VOICE_AGENT_OUTPUT_RATE;
  // One stream per reply: never cleared on a gap between deltas (see above).
  readonly #resampler = createStreamResampler();
  // A delta can end mid-sample (an odd number of PCM16 bytes): the odd byte is kept
  // for the next one.
  #partialSample: Uint8Array = new Uint8Array(0);

  constructor(websocket: WebsocketClientConnection, options: { onError: ErrorCallback }) {
    this.#ws = websocket;
    this.#onError = options.onError;
  }

  async send(message: string): Promise<void> {
    await this.#ws.send(message);
  }

  async close(): Promise<void> {
    await this.#ws.close();
  }

  [Symbol.asyncIterator](): AsyncGenerator<string, void, unknown> {
    return this.#messages();
  }

  async *#messages(): AsyncGenerator<string, void, unknown> {
    for await (const raw of this.#ws) {
      if (typeof raw !== "string") {
        continue; // the protocol is JSON text frames only
      }
      for (const message of await this.#adapt(raw)) {
        yield message;
      }
    }
  }

  /** The OpenAI-shaped messages a Voice Agent message becomes: usually one, none to skip it. */
  async #adapt(raw: string): Promise<string[]> {
    let event = pyJsonLoads(raw) as Dict;
    if (!isDict(event)) {
      throw new TypeError(`'${typeof event}' object has no attribute 'get'`);
    }
    if (isDict(event.payload)) {
      event = event.payload;
    }
    let kind: unknown = Object.hasOwn(event, "type") ? event.type : "";
    if (kind === "conversation.item.created") {
      kind = event.type = "conversation.item.added";
    }
    if (typeof kind !== "string" || !Object.hasOwn(openaiEvents._serverEventTypes, kind)) {
      logger.trace(
        `Zoom Voice Agent: ignoring ${typeof kind === "string" ? `'${kind}'` : pyStr(kind)} event`,
      );
      return [];
    }
    setDefault(event, "event_id", "");

    if (kind === "error") {
      const error: Dict = pyTruthy(event.error) ? event.error : {};
      event.error = error;
      setDefault(error, "type", "server_error");
      setDefault(
        error,
        "message",
        pyStr(pyTruthy(error.code) ? error.code : "Zoom Voice Agent error"),
      );
      if (pyTruthy(error.fatal) || TERMINAL_ERROR_TYPES.includes(error.type)) {
        this.terminalError = error;
      } else if ((pyTruthy(error.event_id) ? pyStr(error.event_id) : "").startsWith("rci_")) {
        // The error correlates to retrieveConversationItem(), whose
        // caller is waiting for it.
        error.code = "item_retrieve_invalid_item_id";
      } else {
        // The client event it answers may be named in the error or the event.
        const ids = new Set<string>();
        for (const id of [error.event_id, event.event_id]) {
          if (pyTruthy(id)) ids.add(pyStr(id));
        }
        await this.#onError(error, ids);
        return [];
      }
    } else if (kind === "session.updated") {
      const speak = (pyTruthy(event.session?.speak) ? event.session.speak : {}) as Dict;
      const rate = (pyTruthy(speak.format) ? speak.format : {}).rate;
      if (pyTruthy(rate)) {
        this.#outputRate = Math.trunc(Number(rate));
      }
    } else if (kind === "response.created" || kind === "response.done") {
      this.#partialSample = new Uint8Array(0); // a reply's audio never continues into the next one
      if (this.#outputRate !== PLAYBACK_SAMPLE_RATE) {
        await this.#resampler.reset(); // nor does the resampler's history
      }
      ZoomAIRealtimeWebSocket.#fillResponse(event.response, kind === "response.done");
    } else if (kind === "response.output_audio.done" && this.#outputRate !== PLAYBACK_SAMPLE_RATE) {
      // The resampler holds the last few milliseconds back until it's flushed.
      const tail = await this.#resampler.flush();
      if (tail.length > 0) {
        const delta = {
          type: "response.output_audio.delta",
          event_id: "",
          response_id: dictGet(event, "response_id", ""),
          item_id: dictGet(event, "item_id", ""),
          output_index: dictGet(event, "output_index", 0),
          content_index: dictGet(event, "content_index", 0),
          delta: bytesToBase64(tail),
        };
        return [pyJsonDumps(delta), pyJsonDumps(event)];
      }
    } else if (kind === "response.output_audio.delta") {
      let audio = concat(this.#partialSample, base64ToBytes(dictGet(event, "delta", "")));
      const cut = audio.length - (audio.length % 2);
      this.#partialSample = audio.slice(cut);
      audio = audio.slice(0, cut);
      if (this.#outputRate !== PLAYBACK_SAMPLE_RATE && audio.length > 0) {
        audio = await this.#resampler.resample(audio, this.#outputRate, PLAYBACK_SAMPLE_RATE);
      }
      event.delta = bytesToBase64(audio);
    }
    return [pyJsonDumps(event)];
  }

  static #fillResponse(response: unknown, done: boolean): void {
    if (!isDict(response)) {
      return;
    }
    setDefault(response, "object", "realtime.response");
    setDefault(response, "output", []);
    // The reply's audio settings are the Voice Agent's (PCM at 16 kHz), which the
    // OpenAI event model doesn't take; the audio itself is resampled to 24 kHz here.
    delete response.audio;
    if (response.status === "failed" && !pyTruthy(response.status_details)) {
      response.status_details = {
        type: "failed",
        error: { type: "server_error", message: "Zoom Voice Agent response failed" },
      };
    }
    setDefault(response, "status_details", null);
    if (done) {
      const usage: Dict = pyTruthy(response.usage)
        ? response.usage
        : { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
      setDefault(usage, "input_token_details", {});
      setDefault(usage, "output_token_details", {});
      response.usage = usage;
    }
  }
}

export interface ZoomAIRealtimeLLMServiceOptions
  extends Omit<OpenAIRealtimeLLMServiceOptions, "settings"> {
  /**
   * Zoom AI Services API key. It is sent on every connection and reconnect, so
   * it must stay valid for as long as the service runs.
   */
  apiKey: string;
  /** Voice Agent WebSocket URL. */
  baseUrl?: string;
  /** Session settings. Defaults to the `gemma-4` model and the server's default voice. */
  settings?: ZoomAIRealtimeLLMSettings | null;
}

/**
 * Zoom Voice Agent speech-to-speech service.
 *
 * Replaces speech-to-text, the LLM and text-to-speech in a pipeline: the
 * caller's audio goes to the Voice Agent and the agent's audio comes back.
 * Function calling, interruptions and transcripts work as for
 * `OpenAIRealtimeLLMService`. The Voice Agent detects turns and handles
 * barge-in itself.
 *
 * Input audio is sent at the pipeline's input sample rate. Audio that arrives
 * while the session is connecting or reconnecting is held (up to the latest
 * three seconds) and sent once the session is ready, so the caller's first words
 * aren't lost. The agent speaks at 16 kHz, played at 24 kHz. A function call's
 * output is created right after the call in the conversation, where the Voice
 * Agent's model reads it.
 *
 * The model runs on Zoom (`gemma-4` by default), or on your own OpenAI or
 * Anthropic account with `Settings.provider`. The model, provider and listen
 * settings are sent in the first session update only; later updates change the
 * instructions, tools and voice.
 *
 * Errors the Voice Agent reports without ending the session are pushed as
 * non-fatal errors. If it rejects the session's settings (an unknown voice,
 * say) or the provider rejects your provider key, the error is permanent,
 * categorized as an invalid request or an authentication failure. If the
 * session ends unexpectedly (the connection closing, or a session reaching its
 * time limit), the service reconnects and restores the conversation; if
 * reconnecting fails, it pushes a permanent error.
 *
 * @example
 * import { Speak } from "@pipedog/zoom-ai/realtime/events";
 *
 * const llm = new ZoomAIRealtimeLLMService({
 *   apiKey: process.env.ZOOM_AI_API_KEY!,
 *   settings: new ZoomAIRealtimeLLMService.Settings({
 *     systemInstruction: "You are a helpful assistant.",
 *     speak: new Speak({ voice: "jenna" }),
 *   }),
 * });
 */
export class ZoomAIRealtimeLLMService extends OpenAIRealtimeLLMService {
  static override Settings = ZoomAIRealtimeLLMSettings;
  declare protected _settings: ZoomAIRealtimeLLMSettings;

  protected _inputSampleRate = 16000;
  /**
   * The model and listen settings go in the first session update of a
   * connection only; they can't change after that.
   */
  protected _listenConfigured = false;
  /** Whether the connection's first session update awaits session.updated. */
  protected _configuring = false;
  /** The Voice Agent refused the settings; a new session would be refused too. */
  protected _settingsRejected = false;
  /** call_id -> the item id of its function call in the conversation */
  protected _callItems = new Map<string, string>();
  /** event_id of a response.create the server hasn't answered yet */
  protected _pendingResponseCreate: string | null = null;
  protected _terminalMessage: string | null = null;
  protected _reconnects = 0;
  protected _restoreConversationWhenReady = false;
  protected _inputResampler = createStreamResampler();
  /** Caller audio, at the session's input rate, waiting for the session to be ready. */
  protected _pendingAudio: Uint8Array = new Uint8Array(0);
  /** The current session's x-zm-trackingid. */
  protected _trackingId: string | null = null;

  /**
   * Initialize the Zoom Voice Agent service.
   *
   * @param options.apiKey Zoom AI Services API key. It is sent on every
   *   connection and reconnect, so it must stay valid for as long as the service runs.
   * @param options.baseUrl Voice Agent WebSocket URL.
   * @param options.settings Session settings. Defaults to the `gemma-4` model and the
   *   server's default voice.
   *   Other options are passed to the parent `OpenAIRealtimeLLMService`.
   */
  constructor(options: ZoomAIRealtimeLLMServiceOptions) {
    const cls = new.target as typeof ZoomAIRealtimeLLMService;
    const baseUrl = options.baseUrl ?? "wss://api.zoom.us/v2/ws/aiservices/voice-agent/live";
    const defaultSettings = new cls.Settings({
      model: ZOOM_MODEL,
      sessionProperties: new openaiEvents.SessionProperties({}),
      provider: null,
      listen: null,
      speak: null,
    });
    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }
    super({ ...options, apiKey: options.apiKey, baseUrl, settings: defaultSettings });
    const provider = defaultSettings.provider;
    if (
      provider instanceof events.Provider &&
      provider.type !== "zoom" &&
      !provider.model &&
      defaultSettings.model === ZOOM_MODEL
    ) {
      logger.warning(
        `${this}: set \`model\` to a ${provider.type} model; '${ZOOM_MODEL}' is Zoom's own`,
      );
    }
    // The model is part of the session configuration, not the URL.
    this.baseUrl = baseUrl;
  }

  /** The connection, as this service's adapter (see the module's porting notes). */
  protected _zoomSocket(): ZoomAIRealtimeWebSocket | null {
    return this._websocket as unknown as ZoomAIRealtimeWebSocket | null;
  }

  /**
   * Set up the service and connect, sending audio at the pipeline's input rate.
   *
   * @param setup Configuration object containing setup parameters.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    this._inputSampleRate = setup.audioInSampleRate;
    await super.setup(setup);
  }

  protected override _isTurnDetectionDisabled(): boolean {
    // The Voice Agent always detects turns itself.
    return false;
  }

  protected override async _connect(): Promise<void> {
    try {
      if (this._websocket) {
        return;
      }
      this._trackingId = newTrackingId();
      logger.debug(`Connecting to the Zoom Voice Agent (tracking_id=${this._trackingId})`);
      const websocket = await websocketConnect(this.baseUrl, {
        subprotocols: ["voice-agent.zoom.v2"],
        additionalHeaders: requestHeaders(this.apiKey, this._trackingId),
      });
      this._listenConfigured = false;
      this._configuring = false;
      this._callItems = new Map();
      this._pendingResponseCreate = null;
      this._terminalMessage = null;
      this._settingsRejected = false;
      this._websocket = new ZoomAIRealtimeWebSocket(websocket, {
        onError: (error, eventIds) => this._handleServerError(error, eventIds),
      }) as unknown as WebsocketClientConnection;
      this._receiveTask = this.createTask(
        () => this._receiveTaskHandler(),
        "_receive_task_handler",
      );
    } catch (e) {
      rethrowIfCancelled(e);
      this._websocket = null;
      const refusal = describeRefusal(e);
      await this.pushError(
        `${refusal || `Unable to connect to the Zoom Voice Agent: ${errorMessage(e)}`} (tracking_id=${this._trackingId})`,
        { exception: e },
      );
    }
  }

  protected override async _receiveTaskHandler(): Promise<void> {
    let closed: ConnectionClosed | null = null;
    try {
      await super._receiveTaskHandler();
    } catch (e) {
      if (!(e instanceof ConnectionClosed)) throw e;
      closed = e;
    }
    if (this._disconnecting || !this._websocket) {
      return;
    }
    // The session is over: a terminal error, or the connection closed.
    const websocket = this._zoomSocket() as ZoomAIRealtimeWebSocket;
    this._websocket = null;
    const terminal = websocket.terminalError;
    const interruptedReply = this._responseActive;
    await this._endSession();
    try {
      await websocket.close();
    } catch (e) {
      rethrowIfCancelled(e);
    }
    if (this._settingsRejected) {
      return; // already reported
    }

    let reason = this._terminalMessage || (closed ? closed.message : "connection closed");
    const retryable = terminal === null || pyTruthy(terminal.retryable);
    if (retryable) {
      logger.warning(`${this}: Zoom Voice Agent session ended (${reason}); reconnecting`);
      this._llmNeedsConversationSetup = true;
      this._restoreConversationWhenReady = true;
      // A reply the session ended in, or one waiting for it to be ready, is
      // asked for in the new one.
      this._runLlmWhenApiSessionReady = this._runLlmWhenApiSessionReady || interruptedReply;
      while (this._reconnects < MAX_RECONNECTS && !this._disconnecting) {
        this._reconnects += 1;
        await sleep(RECONNECT_BACKOFF_SECS * 2 ** (this._reconnects - 1));
        await this._connect();
        if (this._websocket) {
          return;
        }
      }
      if (this._disconnecting) {
        return;
      }
      reason += "; reconnecting failed";
    }
    const errorMsg = `Zoom Voice Agent session ended: ${reason} (tracking_id=${this._trackingId})`;
    if (terminal !== null && terminal.type === "invalid_connection_credentials") {
      await this.pushError(errorMsg, { category: ErrorCategory.AUTHENTICATION });
    } else {
      await this.pushError(errorMsg, { forceTreatAsPermanent: true });
    }
  }

  /** Settle what the ended session left open. */
  protected async _endSession(): Promise<void> {
    this._apiSessionReady = false;
    if (this._currentAudioResponse !== null) {
      this._currentAudioResponse = null;
      await this.pushFrame(new TTSStoppedFrame());
    }
    if (this._responseActive || this._currentAssistantResponse) {
      await this.pushFrame(new LLMFullResponseEndFrame());
    }
    this._currentAssistantResponse = null;
    await this.stopAllMetrics();
    // A new session knows none of the old call ids, and no response runs in it.
    this._openFunctionCalls = new Set();
    this._pendingFunctionCalls = new Map();
    this._callItems = new Map();
    this._messagesAddedManually = new Map();
    this._responseActive = false;
    this._responseCreateOwed = false;
    this._pendingResponseCreate = null;
    const futures = this._retrieveConversationItemFutures;
    this._retrieveConversationItemFutures = new Map();
    for (const waiting of futures.values()) {
      for (const future of waiting) {
        if (!future.done()) {
          future.setException(new Error("Zoom Voice Agent session ended"));
        }
      }
    }
  }

  protected override async _handleEvtError(evt: openaiEvents.ErrorEvent): Promise<void> {
    // A terminal error: the receive loop ends, and the session with it.
    this._terminalMessage = evt.error.message;
    logger.debug(`${this}: terminal error: ${evt.error.message}`);
  }

  /** Recreate the conversation so far in a new session. */
  protected async _restoreConversation(): Promise<void> {
    if (!this._context || !this._llmNeedsConversationSetup) {
      return;
    }
    const params = await this.getLlmAdapter().getLlmInvocationParams(this._context);
    for (const item of params.messages) {
      const evt = new openaiEvents.ConversationItemCreateEvent({ item });
      this._messagesAddedManually.set(evt.item.id as string, true);
      await this.sendClientEvent(evt);
    }
    this._llmNeedsConversationSetup = false;
  }

  /**
   * Send a client event to the Voice Agent.
   *
   * @param event The client event to send.
   */
  override async sendClientEvent(event: openaiEvents.ClientEvent): Promise<void> {
    if (event instanceof openaiEvents.ResponseCreateEvent) {
      this._pendingResponseCreate = event.eventId;
      // The Voice Agent's response.create takes no response object: a reply's
      // content comes from the session's settings.
      await this._wsSend({ type: "response.create", event_id: event.eventId });
      return;
    }
    await super.sendClientEvent(event);
  }

  protected override async _handleEvtResponseCreated(
    evt: openaiEvents.ResponseCreated,
  ): Promise<void> {
    this._pendingResponseCreate = null;
    await super._handleEvtResponseCreated(evt);
  }

  /** Handle a non-terminal error; the session continues. */
  protected async _handleServerError(error: Dict, eventIds: Set<string>): Promise<void> {
    const message = pyTruthy(error.message) ? pyStr(error.message) : "";
    // An error that doesn't name the client event it answers is matched by
    // what it says.
    if (
      this._pendingResponseCreate &&
      (eventIds.has(this._pendingResponseCreate) ||
        message.startsWith("invalid client event: response.") ||
        message.toLowerCase().includes("already has an active response"))
    ) {
      await this._handleResponseCreateRejected(message);
    }
    if (EXPECTED_ERRORS.some((expected) => message.toLowerCase().includes(expected))) {
      logger.debug(`${this}: ${message}`);
      return;
    }
    if (this._configuring && error.type === "invalid_request_error") {
      // The Voice Agent refused the session's settings (an unknown voice, say)
      // and waits for a corrected update, which the same settings can't give.
      this._configuring = false;
      this._settingsRejected = true;
      await this.pushError(
        `Zoom Voice Agent rejected the session settings: ${message} ` +
          `(tracking_id=${this._trackingId})`,
        { category: ErrorCategory.INVALID_REQUEST },
      );
      if (this._websocket) {
        await this._websocket.close(); // ends the receive loop, without reconnecting
      }
      return;
    }
    await this.pushError(`Zoom Voice Agent error: ${message} (tracking_id=${this._trackingId})`);
  }

  /** The server refused a response.create; no response.done will follow it. */
  protected async _handleResponseCreateRejected(message: string): Promise<void> {
    this._pendingResponseCreate = null;
    if (message.toLowerCase().includes("already has an active response")) {
      // Ask again once that response is done, if it's still needed then.
      this._responseCreateOwed = true;
      return;
    }
    this._responseActive = false;
    await this.stopAllMetrics();
    await this.pushFrame(new LLMFullResponseEndFrame());
  }

  protected override async _handleEvtFunctionCallArgumentsDone(
    evt: openaiEvents.ResponseFunctionCallArgumentsDone,
  ): Promise<void> {
    // A call without arguments may come with none at all; it still needs a
    // result, or the session waits for one.
    if (!evt.arguments.trim()) {
      evt.arguments = "{}";
    }
    await super._handleEvtFunctionCallArgumentsDone(evt);
  }

  protected override async _handleEvtConversationItemAdded(
    evt: openaiEvents.ConversationItemAdded,
  ): Promise<void> {
    if (evt.item.type === "function_call" && evt.item.callId && evt.item.id) {
      this._callItems.set(evt.item.callId, evt.item.id);
    }
    await super._handleEvtConversationItemAdded(evt);
  }

  protected override async _sendToolResult(
    toolCallId: string,
    result: string | null,
  ): Promise<void> {
    const previous = this._callItems.get(toolCallId);
    this._callItems.delete(toolCallId);
    if (previous === undefined) {
      await super._sendToolResult(toolCallId, result);
      return;
    }
    this._openFunctionCalls.delete(toolCallId);
    const item = new openaiEvents.ConversationItem({
      type: "function_call_output",
      callId: toolCallId,
      output: result,
    });
    await this.sendClientEvent(
      new openaiEvents.ConversationItemCreateEvent({ previousItemId: previous, item }),
    );
  }

  protected override async _handleEvtSessionUpdated(
    evt: openaiEvents.SessionUpdatedEvent,
  ): Promise<void> {
    this._listenConfigured = true;
    this._configuring = false;
    if (this._restoreConversationWhenReady) {
      this._restoreConversationWhenReady = false;
      await this._restoreConversation();
    }
    await super._handleEvtSessionUpdated(evt);
    if (this._apiSessionReady && this._pendingAudio.length > 0) {
      const audio = this._pendingAudio;
      this._pendingAudio = new Uint8Array(0);
      await this._appendAudio(audio);
    }
  }

  protected override async _handleEvtResponseDone(evt: openaiEvents.ResponseDone): Promise<void> {
    if (evt.response.status === "completed") {
      this._reconnects = 0; // the session works
    }
    await super._handleEvtResponseDone(evt);
  }

  protected override async _updateSettings(delta: LLMSettings): Promise<Record<string, unknown>> {
    // The OpenAI service's own handling covers OpenAI-only fields; the session
    // update below is built from this service's settings.
    const changed: Record<string, unknown> = await (
      LLMService.prototype as unknown as {
        _updateSettings(this: unknown, delta: LLMSettings): Promise<Record<string, unknown>>;
      }
    )._updateSettings.call(this, delta);
    const handled = new Set([
      "sessionProperties",
      "systemInstruction",
      "model",
      "provider",
      "listen",
      "speak",
      "extra",
    ]);
    const changedKeys = Object.keys(changed);
    if (this._listenConfigured) {
      if (changedKeys.includes("listen")) {
        logger.warning(`${this}: listen settings apply to the next session, not this one`);
      }
      if (changedKeys.includes("model") || changedKeys.includes("provider")) {
        logger.warning(`${this}: the model applies to the next session, not this one`);
      }
    }
    if (changedKeys.some((key) => handled.has(key))) {
      await this._sendSessionUpdate();
    }
    this._warnUnhandledUpdatedSettings(changedKeys.filter((key) => !handled.has(key)));
    return changed;
  }

  protected override async _sendSessionUpdate(): Promise<void> {
    const properties = assertGiven(this._settings.sessionProperties);
    const adapter = this.getLlmAdapter();
    let instructions: string | null = properties.instructions;
    let tools: Dict[] | null;
    if (this._context) {
      const params = await adapter.getLlmInvocationParams(this._context, {
        systemInstruction: assertGiven(this._settings.systemInstruction),
        serviceTools: properties.tools,
      });
      instructions = params.system_instruction || instructions;
      tools = params.tools as Dict[];
    } else {
      tools = adapter.fromStandardTools(properties.tools) as unknown as Dict[];
    }

    const update = new events.SessionUpdateEvent({
      session: this._buildSession({ instructions, tools }),
    }).toWire();
    const extra: Dict = { ...(this._settings.extra ?? {}) };
    if (this._listenConfigured) {
      delete extra.listen; // fixed once the session is configured
    }
    update.session = merge(update.session, extra);
    await this._wsSend(update);
    this._configuring = this._configuring || !this._listenConfigured;
    this._listenConfigured = true;
  }

  /** The Zoom session for the current settings. */
  protected _buildSession(options: {
    instructions: string | null;
    tools: Dict[] | null;
  }): events.SessionProperties {
    const { instructions, tools } = options;
    const properties = assertGiven(this._settings.sessionProperties);

    // The model and the listen settings are part of the first configuration
    // only; later updates may not change them.
    const first = !this._listenConfigured;
    const think: events.ThinkOptions = {};
    if (first) {
      const configured = this._settings.provider;
      let provider = configured instanceof events.Provider ? configured.modelCopy() : null;
      const model = isGiven(this._settings.model) ? this._settings.model : null;
      if (provider === null && model) {
        provider = new events.Provider({ model });
      } else if (provider !== null && !provider.model && model) {
        provider.update({ model });
      }
      if (provider !== null) {
        think.provider = provider;
      }
    }
    if (instructions !== null && instructions !== undefined) {
      think.instructions = instructions;
    }
    if (tools !== null && tools !== undefined) {
      think.tools = tools;
    }
    if (properties.toolChoice !== null && properties.toolChoice !== undefined) {
      think.toolChoice = dump(properties.toolChoice) as string | Dict;
    }
    if (properties.maxOutputTokens !== null && properties.maxOutputTokens !== undefined) {
      think.responseTokenLimit = properties.maxOutputTokens as number | "inf";
    }
    if (properties.reasoning !== null && properties.reasoning !== undefined) {
      think.reasoning = dump(properties.reasoning) as Dict;
    }
    const session: events.SessionPropertiesOptions = { think: new events.Think(think) };

    if (first) {
      const configured = this._settings.listen;
      const listen =
        configured instanceof events.Listen ? configured.modelCopy() : new events.Listen();
      listen.update({ format: new events.AudioFormat({ rate: this._inputSampleRate }) });
      session.listen = listen;
    }

    if (!this._isModalityEnabled("audio")) {
      if (first) {
        session.speak = null; // text-only replies
      }
      return new events.SessionProperties(session);
    }

    const configuredSpeak = this._settings.speak;
    let speak =
      configuredSpeak instanceof events.Speak ? configuredSpeak.modelCopy() : new events.Speak();
    const output = properties.audio ? properties.audio.output : null;
    if (output?.voice && !speak.fieldsSet.has("voice")) {
      speak.update({ voice: output.voice });
    }
    if (first) {
      speak.update({ format: new events.AudioFormat({ rate: VOICE_AGENT_OUTPUT_RATE }) });
    } else if (speak.fieldsSet.has("format")) {
      speak = events.Speak.modelValidate(
        speak.modelDump({ excludeUnset: true, exclude: ["format"] }),
      );
    }
    if (speak.fieldsSet.size > 0) {
      session.speak = speak;
    }

    return new events.SessionProperties(session);
  }

  protected override async _sendUserAudio(frame: InputAudioRawFrame): Promise<void> {
    // The Voice Agent takes audio at the rate the session was configured with,
    // and only once the session is configured; until then the latest audio is held.
    if (this._disconnecting) {
      return;
    }
    let audio = frame.audio;
    if (frame.sampleRate !== this._inputSampleRate) {
      audio = await this._inputResampler.resample(audio, frame.sampleRate, this._inputSampleRate);
    }
    if (!this._apiSessionReady) {
      const held = concat(this._pendingAudio, audio);
      const limit = Math.trunc(this._inputSampleRate * 2 * PENDING_AUDIO_SECS);
      this._pendingAudio = held.length > limit ? held.slice(held.length - limit) : held;
      return;
    }
    await this._appendAudio(audio);
  }

  protected async _appendAudio(audio: Uint8Array): Promise<void> {
    for (let start = 0; start < audio.length; start += MAX_APPEND_BYTES) {
      const payload = bytesToBase64(audio.subarray(start, start + MAX_APPEND_BYTES));
      await this.sendClientEvent(new openaiEvents.InputAudioBufferAppendEvent({ audio: payload }));
    }
  }
}
