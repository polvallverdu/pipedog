// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/runner/utils.py

/**
 * Transport utility functions.
 *
 * `parseTelephonyWebsocket` detects the telephony provider (Twilio, Telnyx,
 * Plivo, Exotel), or an eval harness's `eval-connect`, from its first
 * WebSocket messages; `telephonyHandshake` (a
 * pipedog addition) reports the same parse as a typed outcome, including a
 * call that hung up before its handshake completed. `createTransport` builds
 * the transport the runner arguments ask for, and `smallwebrtcSdpMunging`
 * adapts SDP for ESP32 peers. Not ported: the deprecated
 * `get_transport_client_id` and `maybe_capture_participant_*`.
 *
 * Nothing here depends on a runtime or a web framework: the socket is
 * anything with Starlette's `receive()` (a `WebsocketConnection` from
 * `@pipedog/transport-websocket`, as a fetch handler or any of its server
 * adapters hands you), so it works from fetch handlers on Bun, Node, Deno and
 * Cloudflare Workers.
 *
 * @example
 * import { parseTelephonyWebsocket } from "@pipedog/runner/utils";
 *
 * const handler = websocketFetchHandler(async (websocket) => {
 *   const [transportType, callData] = await parseTelephonyWebsocket(websocket);
 * });
 */

import { rethrowIfCancelled } from "@pipedog/asyncio";
import type {
  BaseTransport,
  TransportParamsOptions,
} from "@pipedog/core/transports/base_transport";
import { TransportParams } from "@pipedog/core/transports/base_transport";
import { getEnv } from "@pipedog/core/utils/env";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonLoads, pyNumberRepr } from "@pipedog/core/utils/py_json";

import { isInitSession } from "@pipedog/serializer-amazon-connect/amazon_connect";
import type { FastAPIWebsocketParams } from "@pipedog/transport-websocket/fastapi";

import {
  AmazonConnectCallData,
  CallData,
  DailyDialinRequest,
  DailyRunnerArguments,
  ExotelCallData,
  type JsonDict,
  LiveKitRunnerArguments,
  MOQRunnerArguments,
  type RunnerArguments,
  type RunnerWebSocket,
  SIPRunnerArguments,
  SmallWebRTCRunnerArguments,
  TelnyxCallData,
  VonageRunnerArguments,
  WebSocketRunnerArguments,
} from "./types.ts";

/** A telephony provider `parseTelephonyWebsocket` can detect, or `"unknown"`. */
export type TelephonyTransportType =
  | "twilio"
  | "telnyx"
  | "plivo"
  | "exotel"
  | "amazon_connect"
  | "eval"
  | "unknown";

/** A message from `receive()`, shaped like Starlette's (ASGI) WebSocket messages. */
export interface TelephonyWebsocketMessage {
  type: string;
  text?: string | null;
  bytes?: Uint8Array | null;
}

/**
 * The socket `parseTelephonyWebsocket` reads from: anything with Starlette's
 * `receive()`. `WebsocketConnection` from `@pipedog/transport-websocket`
 * satisfies it.
 */
export interface TelephonyWebsocket {
  receive(): Promise<TelephonyWebsocketMessage>;
  /**
   * Starlette's per-connection `state`; the runner sets `pipecatGenericTelephony`
   * on it. Typed `unknown` because a `WebsocketConnection`'s own `state` is its
   * connection state, which the runner shadows with this object.
   */
  readonly state?: unknown;
}

function isRecord(value: unknown): value is JsonDict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Python truthiness: `None`, `False`, `0`, `""`, and empty lists and dicts are falsy. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

function pyTypeName(value: unknown): string {
  if (value === null || value === undefined) return "NoneType";
  if (Array.isArray(value)) return "list";
  if (typeof value === "string") return "str";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
  if (typeof value === "boolean") return "bool";
  return typeof value;
}

/** Python's `repr()` of a parsed JSON value (for log lines that print a dict). */
function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "number") return pyNumberRepr(value);
  if (typeof value === "string") {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
    let out = "";
    for (const ch of value) {
      if (ch === "\\") out += "\\\\";
      else if (ch === quote) out += `\\${quote}`;
      else if (ch === "\n") out += "\\n";
      else if (ch === "\r") out += "\\r";
      else if (ch === "\t") out += "\\t";
      else if (ch < " " || ch === "\x7f") {
        out += `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`;
      } else out += ch;
    }
    return `${quote}${out}${quote}`;
  }
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`;
  if (isRecord(value)) {
    return `{${Object.entries(value)
      .map(([k, v]) => `${pyRepr(k)}: ${pyRepr(v)}`)
      .join(", ")}}`;
  }
  return String(value);
}

/**
 * Python `obj.get(key, default)`: raises when `obj` is not a dict. Returns `any` because the
 * provider's websocket handshake JSON is untyped (genuinely dynamic in upstream).
 */
function dictGet(obj: unknown, key: string, defaultValue: unknown = null): any {
  if (!isRecord(obj)) {
    throw new TypeError(`'${pyTypeName(obj)}' object has no attribute 'get'`);
  }
  return key in obj ? obj[key] : defaultValue;
}

/** Python `key in obj`: raises when `obj` is not a container. */
function pyIn(key: string, obj: unknown): boolean {
  if (isRecord(obj)) return key in obj;
  if (Array.isArray(obj)) return obj.includes(key);
  if (typeof obj === "string") return obj.includes(key);
  throw new TypeError(`argument of type '${pyTypeName(obj)}' is not iterable`);
}

/** Attempt to auto-detect transport type from WebSocket message structure. */
export function _detectTransportTypeFromMessage(messageData: JsonDict): TelephonyTransportType {
  logger.trace("=== Auto-Detection Analysis ===");

  // Twilio detection
  if (
    dictGet(messageData, "event") === "start" &&
    "start" in messageData &&
    pyIn("streamSid", dictGet(messageData, "start", {})) &&
    pyIn("callSid", dictGet(messageData, "start", {}))
  ) {
    logger.trace("Auto-detected: TWILIO");
    return "twilio";
  }

  // Telnyx detection
  if (
    "stream_id" in messageData &&
    "start" in messageData &&
    pyIn("call_control_id", dictGet(messageData, "start", {}))
  ) {
    logger.trace("Auto-detected: TELNYX");
    return "telnyx";
  }

  // Plivo detection
  if (
    "start" in messageData &&
    pyIn("streamId", dictGet(messageData, "start", {})) &&
    pyIn("callId", dictGet(messageData, "start", {}))
  ) {
    logger.trace("Auto-detected: PLIVO");
    return "plivo";
  }

  // Exotel detection
  if (
    dictGet(messageData, "event") === "start" &&
    "start" in messageData &&
    pyIn("stream_sid", dictGet(messageData, "start", {})) &&
    pyIn("call_sid", dictGet(messageData, "start", {})) &&
    pyIn("account_sid", dictGet(messageData, "start", {}))
  ) {
    logger.trace("Auto-detected: EXOTEL");
    return "exotel";
  }

  // Amazon Connect detection (a JSON-RPC INIT_SESSION request)
  if (isInitSession(messageData)) {
    logger.trace("Auto-detected: AMAZON_CONNECT");
    return "amazon_connect";
  }

  logger.trace("Auto-detection failed - unknown format");
  return "unknown";
}

/** The eval flags of an `eval-connect` message, or `null` for any other message. */
async function _parseEvalConnect(
  message: unknown,
): Promise<import("@pipedog/evals/serializer").EvalConnectionFlags | null> {
  // A cheap check first, so non-eval connections don't import the evals package.
  if (!isRecord(message) || message.type !== "client-message") {
    return null;
  }
  const { parseEvalConnect } = await import("@pipedog/evals/serializer");
  return parseEvalConnect(message);
}

/** Raised when the socket closes before the first message. */
export class TelephonyHandshakeError extends Error {
  override name = "ValueError";
}

/** The end of Starlette's `iter_text()`. */
const STOP = Symbol("StopAsyncIteration");

/** One step of Starlette's `websocket.iter_text()`: the next text message, or STOP on disconnect. */
async function nextText(websocket: TelephonyWebsocket): Promise<string | typeof STOP> {
  const message = await websocket.receive();
  if (message.type === "websocket.disconnect") return STOP;
  if (typeof message.text !== "string") {
    // Starlette's `receive_text()` reads `message["text"]`, a KeyError for a
    // binary message.
    throw new TypeError("KeyError: 'text' (expected a text WebSocket message)");
  }
  return message.text;
}

/** `json.loads(raw) if raw else {}`, with JSONDecodeError leaving `{}`. */
function parseMessage(raw: string): unknown {
  if (!raw) return {};
  try {
    return pyJsonLoads(raw);
  } catch (e) {
    rethrowIfCancelled(e);
    // json.JSONDecodeError: pass
    return {};
  }
}

/** The parse of each socket, so the single-use message stream is read once. */
const parsedTelephony = new WeakMap<object, [TelephonyTransportType, CallData]>();

/** Sockets that closed after their first message, before a second one. */
const closedAfterOneMessage = new WeakSet<object>();

/**
 * Parse telephony WebSocket messages and return transport type and call data.
 *
 * `callData` is a `CallData` model with typed attribute access
 * (`callData.toNumber`) that is also dict-compatible with the provider's keys
 * (`callData.getItem("call_id")`, `callData.get("body", {})`). Fields populated
 * per provider:
 *
 * - Twilio: `stream_id`, `call_id`, `body` (the TwiML stream's custom
 *   parameters), and `from`/`to` promoted from the `from_number`/`to_number`
 *   custom parameters.
 * - Telnyx (`TelnyxCallData`): `stream_id`, `call_id` (normalized from Telnyx's
 *   `call_control_id`), `outbound_encoding`, `from`, `to`.
 * - Plivo: `stream_id`, `call_id`.
 * - Exotel (`ExotelCallData`): `stream_id`, `call_id`, `account_sid`, `from`,
 *   `to`, `custom_parameters`.
 * - Amazon Connect (the `INIT_SESSION` request, sent first; no second message
 *   is read) (`AmazonConnectCallData`): `stream_id` (the A2A session ID),
 *   `call_id` (the contact ARN), `context_id`, `instance_arn`, `contact_arn`,
 *   `is_audio` (voice rather than chat), `interaction_mode`,
 *   `supported_finish_types`, `history`, `contact_context`, `init_message`.
 * - Eval (the harness's `eval-connect` message, sent first): `body` (the
 *   connection's eval flags).
 *
 * An eval or Amazon Connect session is recognized from the first message alone; no second message is
 * read, so the harness's next message reaches the eval transport.
 *
 * The parsed result is cached per socket, so this is idempotent: the
 * underlying message stream is single-use, but calling this function again
 * (e.g. once in a helper and once in bot code) returns the same
 * `[transportType, callData]` without reading more messages.
 *
 * @param websocket The WebSocket connection from the telephony provider.
 * @returns `[transportType, callData]`.
 * @throws TelephonyHandshakeError (upstream's `ValueError`) If the WebSocket
 *   closes before sending any messages.
 *
 * @example
 * const [transportType, callData] = await parseTelephonyWebsocket(websocket);
 * const caller = callData.fromNumber; // typed attribute access
 * const userId = callData.body.user_id; // custom params are still a dict
 * // dict-style access also works: callData.getItem("call_id")
 */
export async function parseTelephonyWebsocket(
  websocket: TelephonyWebsocket,
): Promise<[TelephonyTransportType, CallData]> {
  // Return the cached parse if this websocket has already been parsed — the
  // message stream below can only be consumed once.
  const cached = parsedTelephony.get(websocket);
  if (cached) return cached;

  // Read first two messages
  let firstMessage: unknown = {};
  let secondMessage: unknown = {};

  // First message - required
  const firstMessageRaw = await nextText(websocket);
  if (firstMessageRaw === STOP) {
    throw new TelephonyHandshakeError(
      "WebSocket closed before receiving telephony handshake messages",
    );
  }
  logger.trace(`First message: ${firstMessageRaw}`);
  firstMessage = parseMessage(firstMessageRaw);

  const evalFlags = await _parseEvalConnect(firstMessage);
  if (evalFlags !== null) {
    logger.debug("Detected transport: eval (from first message)");
    const result: [TelephonyTransportType, CallData] = [
      "eval",
      new CallData({ body: evalFlags.modelDump() }),
    ];
    parsedTelephony.set(websocket, result);
    return result;
  }

  if (_detectTransportTypeFromMessage(firstMessage as JsonDict) === "amazon_connect") {
    // INIT_SESSION is recognized from the first message alone. The next message
    // (CHANNEL_STATE) is left for the transport's serializer.
    const state = websocket.state;
    if (isRecord(state) && state.pipecatGenericTelephony === true) {
      throw new TransportParamsError(
        "Amazon Connect sessions must connect with the Connect bearer token, " +
          "which this socket was not admitted with",
      );
    }
    const message = (firstMessage as any).params.message;
    const init = message.parts[0].data.initSession;
    logger.debug("Detected transport: amazon_connect (from first message)");
    const result: [TelephonyTransportType, CallData] = [
      "amazon_connect",
      AmazonConnectCallData.modelValidate({
        stream_id: dictGet(message, "contextId"),
        call_id: dictGet(init, "contactArn"),
        context_id: dictGet(message, "contextId"),
        instance_arn: dictGet(init, "instanceArn"),
        contact_arn: dictGet(init, "contactArn"),
        is_audio:
          pyTruthy(dictGet(init, "audioInputConfiguration")) ||
          pyTruthy(dictGet(init, "audioOutputConfiguration")),
        interaction_mode: dictGet(init, "interactionMode", "HANDOFF"),
        supported_finish_types: dictGet(init, "supportedFinishTypes", []),
        history: dictGet(init, "history", []),
        contact_context: dictGet(init, "contactContext"),
        init_message: firstMessageRaw,
      }),
    ];
    parsedTelephony.set(websocket, result);
    return result;
  }

  // Second message - optional, some providers may only send one
  const secondMessageRaw = await nextText(websocket);
  if (secondMessageRaw === STOP) {
    closedAfterOneMessage.add(websocket);
    logger.warning("Only received one WebSocket message, expected two");
  } else {
    logger.trace(`Second message: ${secondMessageRaw}`);
    secondMessage = parseMessage(secondMessageRaw);
  }

  try {
    // Try auto-detection on both messages
    const detectedTypeFirst = _detectTransportTypeFromMessage(firstMessage as JsonDict);
    const detectedTypeSecond = _detectTransportTypeFromMessage(secondMessage as JsonDict);

    // Use the successful detection
    let transportType: TelephonyTransportType;
    let callDataRaw: unknown;
    if (detectedTypeFirst !== "unknown") {
      transportType = detectedTypeFirst;
      callDataRaw = firstMessage;
      logger.debug(`Detected transport: ${transportType} (from first message)`);
    } else if (detectedTypeSecond !== "unknown") {
      transportType = detectedTypeSecond;
      callDataRaw = secondMessage;
      logger.debug(`Detected transport: ${transportType} (from second message)`);
    } else {
      transportType = "unknown";
      callDataRaw = secondMessage;
      logger.warning("Could not auto-detect transport type");
    }

    // Extract provider-specific data
    let callData: JsonDict;
    if (transportType === "twilio") {
      const startData = dictGet(callDataRaw, "start", {});
      const bodyData = dictGet(startData, "customParameters", {});
      callData = {
        stream_id: dictGet(startData, "streamSid"),
        call_id: dictGet(startData, "callSid"),
        // All custom parameters
        body: bodyData,
        // Promote common custom params so the typed API is uniform across
        // providers (Twilio carries from/to as TwiML stream parameters).
        from: dictGet(bodyData, "from_number"),
        to: dictGet(bodyData, "to_number"),
      };
    } else if (transportType === "telnyx") {
      callData = {
        stream_id: dictGet(callDataRaw, "stream_id"),
        // Telnyx's call identifier is its call_control_id; normalize it onto
        // the common `call_id` field.
        call_id: dictGet(dictGet(callDataRaw, "start", {}), "call_control_id"),
        outbound_encoding: dictGet(
          dictGet(dictGet(callDataRaw, "start", {}), "media_format", {}),
          "encoding",
        ),
        from: dictGet(dictGet(callDataRaw, "start", {}), "from", ""),
        to: dictGet(dictGet(callDataRaw, "start", {}), "to", ""),
      };
    } else if (transportType === "plivo") {
      const startData = dictGet(callDataRaw, "start", {});
      callData = {
        stream_id: dictGet(startData, "streamId"),
        call_id: dictGet(startData, "callId"),
      };
    } else if (transportType === "exotel") {
      const startData = dictGet(callDataRaw, "start", {});
      callData = {
        stream_id: dictGet(startData, "stream_sid"),
        call_id: dictGet(startData, "call_sid"),
        account_sid: dictGet(startData, "account_sid"),
        from: dictGet(startData, "from", ""),
        to: dictGet(startData, "to", ""),
        custom_parameters: dictGet(startData, "custom_parameters", ""),
      };
    } else {
      callData = {};
    }

    logger.debug(`Parsed - Type: ${transportType}, Data: ${pyRepr(callData)}`);
    // Return a typed, dict-compatible CallData model. modelValidate maps the
    // wire keys (e.g. "from"/"to") onto the aliased fields. Providers with
    // extra fields get a specific subclass so those fields are typed, not
    // just extras.
    const callDataType =
      transportType === "telnyx"
        ? TelnyxCallData
        : transportType === "exotel"
          ? ExotelCallData
          : CallData;
    const result: [TelephonyTransportType, CallData] = [
      transportType,
      callDataType.modelValidate(callData),
    ];
    // Cache per socket so subsequent calls don't re-consume the stream. Only
    // successful parses are cached; the raising paths stay retryable.
    parsedTelephony.set(websocket, result);
    return result;
  } catch (e) {
    rethrowIfCancelled(e);
    logger.error(`Error parsing telephony WebSocket: ${e instanceof Error ? e.message : e}`);
    throw e;
  }
}

/**
 * The outcome of a telephony handshake, as `telephonyHandshake` reports it.
 *
 * - `started`: the provider was detected and its call data parsed.
 * - `closed`: the socket closed before the provider's `start` message, e.g.
 *   the caller hung up while the call was connecting. `messagesReceived` is
 *   how many messages arrived first (0, or 1 such as Telnyx's `connected`).
 * - `unrecognized`: two messages arrived, but neither is a known provider's
 *   handshake.
 */
export type TelephonyHandshake =
  | {
      status: "started";
      transportType: Exclude<TelephonyTransportType, "unknown">;
      callData: CallData;
    }
  | { status: "closed"; messagesReceived: 0 | 1 }
  | { status: "unrecognized"; callData: CallData };

/**
 * `parseTelephonyWebsocket` as a typed outcome instead of an exception or an
 * `"unknown"` transport type, so a call that hangs up before its handshake
 * completes is an ordinary result. A pipedog addition, not in upstream Pipecat.
 *
 * Shares `parseTelephonyWebsocket`'s per-socket cache, so either can be called
 * first, and both return the same parse. Malformed messages (JSON that is not
 * an object) still throw, as they do there.
 *
 * @example
 * const handshake = await telephonyHandshake(websocket);
 * if (handshake.status !== "started") return; // hung up early, or not a phone call
 * const { transportType, callData } = handshake;
 */
export async function telephonyHandshake(
  websocket: TelephonyWebsocket,
): Promise<TelephonyHandshake> {
  let transportType: TelephonyTransportType;
  let callData: CallData;
  try {
    [transportType, callData] = await parseTelephonyWebsocket(websocket);
  } catch (e) {
    rethrowIfCancelled(e);
    if (e instanceof TelephonyHandshakeError) return { status: "closed", messagesReceived: 0 };
    throw e;
  }
  if (transportType !== "unknown") return { status: "started", transportType, callData };
  if (closedAfterOneMessage.has(websocket)) return { status: "closed", messagesReceived: 1 };
  return { status: "unrecognized", callData };
}

// ---------------------------------------------------------------------------
// Transport creation from runner arguments.
// ---------------------------------------------------------------------------

/**
 * Raised by `createTransport` when the caller hangs up before the telephony
 * provider's handshake completes (the socket closes before its `start`
 * message). A pipedog addition: upstream raises a `ValueError` when no message
 * arrived, and fails to find transport params for `"unknown"` when only a
 * first message (such as Telnyx's `connected`) did. `handshake` is the typed
 * outcome, also set on `runnerArgs.handshake`.
 *
 * It extends `TelephonyHandshakeError` (upstream's `ValueError`), so code that
 * catches that keeps working.
 *
 * @example
 * try {
 *   transport = await createTransport(runnerArgs, transportParams);
 * } catch (e) {
 *   if (e instanceof TelephonyCallEndedError) return; // the caller hung up
 *   throw e;
 * }
 */
export class TelephonyCallEndedError extends TelephonyHandshakeError {
  /** The handshake's outcome. */
  readonly handshake: Extract<TelephonyHandshake, { status: "closed" }>;

  constructor(handshake: Extract<TelephonyHandshake, { status: "closed" }>) {
    super(
      handshake.messagesReceived === 0
        ? "WebSocket closed before receiving telephony handshake messages"
        : "WebSocket closed after the provider's first message, before its start message",
    );
    this.handshake = handshake;
  }
}

/**
 * A function returning the transport params for one transport. Returns `any` because upstream's
 * `transport_params` is `Dict[str, Callable]`: each factory returns a different params class.
 */
export type TransportParamsFactory = () => any;

/**
 * Transport params factories by transport name: `"daily"`, `"webrtc"`,
 * `"websocket"`, `"twilio"`, `"telnyx"`, `"plivo"`, `"exotel"`,
 * `"amazon_connect"`, `"livekit"`, `"eval"`, `"sip"`, `"vonage"`, `"moq"`.
 */
export type TransportParamsMap = Record<string, TransportParamsFactory>;

/**
 * Settings that every transport's parameters share, which `createTransport`
 * applies on top of whichever transport a session uses: the `TransportParams`
 * options.
 */
export type TransportOverrides = TransportParamsOptions;

/**
 * Build parameters with audio in and out enabled for a transport.
 *
 * @param transportKey The transport key, as used in a `transportParams` map.
 * @returns The transport's parameter class, with audio input and output enabled.
 */
export async function _defaultTransportParams(transportKey: string): Promise<any> {
  const audio = { audioInEnabled: true, audioOutEnabled: true };
  // Optional transports are loaded by name, so bundles don't pull them in.
  if (transportKey === "daily") {
    const moduleName = "@pipedog/transport-daily/transport";
    const { DailyParams } = (await import(
      moduleName
    )) as typeof import("@pipedog/transport-daily/transport");
    return new DailyParams(audio);
  }
  if (transportKey === "livekit") {
    const moduleName = "@pipedog/transport-livekit/transport";
    const { LiveKitParams } = (await import(
      moduleName
    )) as typeof import("@pipedog/transport-livekit/transport");
    return new LiveKitParams(audio);
  }
  if (transportKey === "eval") {
    const { EvalTransportParams } = await import("@pipedog/evals/transport");
    return new EvalTransportParams(audio);
  }
  if (transportKey === "sip") {
    const moduleName = "@pipedog/transport-sip/transport";
    const { SIPParams } = (await import(
      moduleName
    )) as typeof import("@pipedog/transport-sip/transport");
    return new SIPParams(audio);
  }
  if (transportKey === "vonage") {
    const moduleName = "@pipedog/transport-vonage/video_connector";
    const { VonageVideoConnectorTransportParams } = (await import(
      moduleName
    )) as typeof import("@pipedog/transport-vonage/video_connector");
    return new VonageVideoConnectorTransportParams(audio);
  }
  if (transportKey === "websocket") {
    const { ProtobufFrameSerializer } = await import("@pipedog/serializer-protobuf/protobuf");
    const { FastAPIWebsocketParams } = await import("@pipedog/transport-websocket/fastapi");
    // A plain websocket client speaks Pipecat's protobuf frames; telephony
    // transports get their provider's serializer when they're created.
    return new FastAPIWebsocketParams({
      ...audio,
      addWavHeader: false,
      serializer: new ProtobufFrameSerializer(),
    });
  }
  if (["twilio", "telnyx", "plivo", "exotel", "amazon_connect"].includes(transportKey)) {
    const { FastAPIWebsocketParams } = await import("@pipedog/transport-websocket/fastapi");
    return new FastAPIWebsocketParams(audio);
  }
  if (transportKey === "moq") {
    const moduleName = "@pipedog/transport-moq/transport";
    const { MOQParams } = (await import(
      moduleName
    )) as typeof import("@pipedog/transport-moq/transport");
    return new MOQParams(audio);
  }
  return new TransportParams(audio);
}

/**
 * The settings every transport's parameters share. `videoOutBitrate` is
 * deprecated in favor of provider-specific settings, so it isn't one of them.
 */
const _TRANSPORT_OVERRIDE_FIELDS: ReadonlySet<string> = new Set(
  Object.keys(new TransportParams()).filter((name) => name !== "videoOutBitrate"),
);

/**
 * Raise when an override names a field outside the shared transport settings.
 *
 * @throws TransportParamsError (upstream's `ValueError`) If any override isn't a shared
 *   `TransportParams` field.
 */
export function _checkTransportOverrides(overrides: Record<string, unknown>): void {
  const unknown = Object.keys(overrides)
    .filter((name) => !_TRANSPORT_OVERRIDE_FIELDS.has(name))
    .sort();
  if (unknown.length > 0) {
    throw new TransportParamsError(
      `Unknown transport setting(s) for createTransport(): ${unknown.join(", ")}. ` +
        "It takes TransportParams fields; set transport-specific ones in transportParams.",
    );
  }
}

/**
 * Apply `overrides` to transport parameters.
 *
 * DIVERGENCE: upstream rebuilds the pydantic model from its explicitly set
 * fields so the class's validators check the result. TypeScript has no such
 * field tracking: the overrides are assigned onto `params` and its class
 * constructor is not re-run.
 *
 * @param params The transport parameters to start from.
 * @param overrides Shared `TransportParams` fields and their values.
 * @returns `params` with the overrides applied.
 */
export function _applyTransportOverrides(params: any, overrides?: TransportOverrides | null): any {
  if (!overrides || Object.keys(overrides).length === 0) {
    return params;
  }
  const defaults = new TransportParams() as unknown as Record<string, unknown>;
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    // Upstream's pydantic model rejects a value of the wrong type.
    const expected = defaults[name];
    if (expected != null && typeof expected !== "object" && typeof value !== typeof expected) {
      throw new TransportParamsError(
        `Invalid transport setting ${name}: expected ${typeof expected}, got ${JSON.stringify(value)}.`,
      );
    }
    params[name] = value;
  }
  // The class's own validator, as upstream re-runs it on the rebuilt model.
  if (Object.keys(params.videoInSources ?? {}).length > 0 && !params.videoInEnabled) {
    throw new TransportParamsError("video_in_sources requires video_in_enabled=True");
  }
  return params;
}

/**
 * Get transport parameters from factory function.
 *
 * @param transportKey The transport key to look up.
 * @param transportParams Transport names mapped to parameter factory
 *   functions, or `null` for audio in and out on every transport.
 * @param overrides Shared `TransportParams` fields applied on top of the parameters.
 * @returns Transport parameters from the factory function.
 * @throws Error (upstream's `ValueError`) If the key is missing from `transportParams`.
 */
export async function _getTransportParams(
  transportKey: string,
  transportParams: TransportParamsMap | null | undefined,
  overrides?: TransportOverrides | null,
): Promise<any> {
  if (transportParams == null) {
    logger.debug(`Using default audio transport params for ${transportKey}`);
    return _applyTransportOverrides(await _defaultTransportParams(transportKey), overrides);
  }
  if (!Object.hasOwn(transportParams, transportKey)) {
    throw new TransportParamsError(
      `Missing transport params for '${transportKey}'. ` +
        `Please add '${transportKey}' key to your transport_params dict.`,
    );
  }
  const params = transportParams[transportKey]!();
  logger.debug(`Using transport params for ${transportKey}`);
  return _applyTransportOverrides(params, overrides);
}

/**
 * Get the eval transport's parameters, with its serializer defaulted.
 *
 * Defaulting the serializer to `EvalSerializer` means a bot only has to opt
 * into audio input.
 *
 * @throws TransportParamsError (upstream's `ValueError`) If the `"eval"` entry
 *   is missing or doesn't build an `EvalTransportParams`.
 */
export async function _getEvalTransportParams(
  transportParams: TransportParamsMap | null | undefined,
  overrides?: TransportOverrides | null,
): Promise<import("@pipedog/evals/transport").EvalTransportParams> {
  const { EvalSerializer } = await import("@pipedog/evals/serializer");
  const { EvalTransportParams } = await import("@pipedog/evals/transport");

  const params = await _getTransportParams("eval", transportParams, overrides);
  if (!(params instanceof EvalTransportParams)) {
    throw new TransportParamsError(
      "Eval transport params must be an EvalTransportParams instance. " +
        "Set transportParams.eval to a function returning " +
        "new EvalTransportParams({ audioInEnabled: true }).",
    );
  }
  if (params.serializer === null) {
    params.serializer = new EvalSerializer();
  }
  return params;
}

/** Upstream's `ValueError` for missing transport params or unsupported runner arguments. */
export class TransportParamsError extends Error {
  override name = "ValueError";
}

/**
 * Create a telephony transport with pre-parsed WebSocket data.
 *
 * @param websocket The WebSocket connection from the telephony provider.
 * @param params `FastAPIWebsocketParams` (required).
 * @param transportType Pre-detected provider type ("twilio", "telnyx", "plivo", "exotel", "amazon_connect").
 * @param callData Pre-parsed `CallData` with provider-specific fields.
 * @returns A `FastAPIWebsocketTransport` ready for telephony use.
 */
export async function _createTelephonyTransport(
  websocket: RunnerWebSocket,
  params: FastAPIWebsocketParams,
  transportType: string,
  callData: CallData,
): Promise<BaseTransport> {
  const { FastAPIWebsocketTransport } = await import("@pipedog/transport-websocket/fastapi");

  // Always set add_wav_header to False for telephony
  params.addWavHeader = false;

  logger.info(`Using pre-detected telephony provider: ${transportType}`);

  // Build serializers from the raw wire values via subscript access (the
  // detected provider guarantees these identifier fields are present). Bots use
  // the typed attribute API instead: callData.fromNumber, callData.callId, etc.
  const wire = (key: string) => callData.getItem(key) as string;
  if (transportType === "twilio") {
    const { TwilioFrameSerializer } = await import("@pipedog/serializer-twilio/twilio");
    params.serializer = new TwilioFrameSerializer({
      streamSid: wire("stream_id"),
      callSid: wire("call_id"),
      accountSid: getEnv("TWILIO_ACCOUNT_SID") ?? "",
      authToken: getEnv("TWILIO_AUTH_TOKEN") ?? "",
      apiKeySid: getEnv("TWILIO_API_KEY") || undefined,
      apiKeySecret: getEnv("TWILIO_API_SECRET") || undefined,
      region: getEnv("TWILIO_REGION") || undefined,
      edge: getEnv("TWILIO_EDGE") || undefined,
    });
  } else if (transportType === "telnyx") {
    const { TelnyxFrameSerializer } = await import("@pipedog/serializer-telnyx/telnyx");
    params.serializer = new TelnyxFrameSerializer({
      streamId: wire("stream_id"),
      callControlId: wire("call_id"),
      outboundEncoding: wire("outbound_encoding"),
      inboundEncoding: "PCMU", // Standard default
      apiKey: getEnv("TELNYX_API_KEY") ?? "",
    });
  } else if (transportType === "plivo") {
    const { PlivoFrameSerializer } = await import("@pipedog/serializer-plivo/plivo");
    params.serializer = new PlivoFrameSerializer({
      streamId: wire("stream_id"),
      callId: wire("call_id"),
      authId: getEnv("PLIVO_AUTH_ID") ?? "",
      authToken: getEnv("PLIVO_AUTH_TOKEN") ?? "",
    });
  } else if (transportType === "exotel") {
    const { ExotelFrameSerializer } = await import("@pipedog/serializer-exotel/exotel");
    params.serializer = new ExotelFrameSerializer({
      streamSid: wire("stream_id"),
      callSid: wire("call_id"),
    });
  } else if (transportType === "amazon_connect") {
    const { ConnectA2ASerializer } = await import(
      "@pipedog/serializer-amazon-connect/amazon_connect"
    );
    const serializer = new ConnectA2ASerializer();
    serializer.setTraceContext(websocket.headers.get("traceparent") ?? null);
    // INIT_SESSION decides voice or chat; the serializer answers it before the transport
    // starts reading, and the pipeline then starts on the next message.
    const reply = ConnectA2ASerializer.takeRawReply(
      await serializer.deserialize((callData as AmazonConnectCallData).initMessage),
    );
    if (reply === null || reply === undefined) {
      throw new TransportParamsError(
        "The Amazon Connect serializer produced no INIT_SESSION reply",
      );
    }
    await websocket.sendText(reply);
    if ("error" in (pyJsonLoads(reply) as JsonDict)) {
      throw new TransportParamsError(
        "Amazon Connect rejected the INIT_SESSION request as malformed",
      );
    }
    params.serializer = serializer;
    params.audioInEnabled = params.audioOutEnabled = serializer.isAudioSession;
    // Silence filler would open response tasks that never close, and Connect needs audio
    // delivered at or ahead of realtime.
    params.audioOutAutoSilence = false;
    params.audioOutEndSilenceSecs = 0;
    params.audioOutSkipPacing = true;
  } else {
    throw new TransportParamsError(
      `Unsupported telephony provider: ${transportType}. ` +
        "Supported providers: twilio, telnyx, plivo, exotel, amazon_connect",
    );
  }

  return new FastAPIWebsocketTransport(websocket, params);
}

/**
 * Wire Daily PSTN dial-in settings from `runnerArgs.body` into `DailyParams`.
 *
 * The dev runner places a `DailyDialinRequest` in `runnerArgs.body` for
 * inbound PSTN calls. When present, merge its dial-in settings (and the Daily
 * API key/url it carries, which are load-bearing for the pinless handshake)
 * into the `DailyParams` the bot's factory produced. No-op when `body` doesn't
 * carry dial-in, so non-dial-in Daily bots are unaffected.
 *
 * @param params The `DailyParams` instance from the bot's transport factory.
 * @param body `runnerArgs.body`: a `DailyDialinRequest`, its wire dict, or
 *   unrelated content.
 */
const isOptionalString = (v: unknown): boolean => v == null || typeof v === "string";

export async function _maybeApplyDailyDialin(params: any, body: unknown): Promise<void> {
  if (!pyTruthy(body)) {
    return;
  }

  let request: DailyDialinRequest;
  if (body instanceof DailyDialinRequest) {
    request = body;
  } else if (isRecord(body) && "dialin_settings" in body) {
    // DailyDialinRequest.model_validate(body): the required fields must be there.
    const settings = body.dialin_settings;
    const invalid =
      !isRecord(settings) ||
      typeof settings.call_id !== "string" ||
      typeof settings.call_domain !== "string" ||
      typeof body.daily_api_key !== "string" ||
      typeof body.daily_api_url !== "string" ||
      !isOptionalString(settings.To) ||
      !isOptionalString(settings.From) ||
      !(
        settings.sip_headers == null ||
        (isRecord(settings.sip_headers) &&
          Object.values(settings.sip_headers).every((v) => typeof v === "string"))
      );
    if (invalid) {
      logger.debug(
        "runner_args.body present but not a Daily dial-in request, skipping: " +
          "invalid DailyDialinRequest",
      );
      return;
    }
    request = DailyDialinRequest.fromDict(body);
  } else {
    return;
  }

  const moduleName = "@pipedog/transport-daily/transport";
  const { DailyDialinSettings } = (await import(
    moduleName
  )) as typeof import("@pipedog/transport-daily/transport");

  params.dialinSettings = new DailyDialinSettings({
    callId: request.dialinSettings.callId,
    callDomain: request.dialinSettings.callDomain,
  });
  // The dial-in request is authoritative for these (matches the inbound flow).
  params.apiKey = request.dailyApiKey;
  params.apiUrl = request.dailyApiUrl;
}

/**
 * Whether plain runner arguments can be served by the SIP transport.
 *
 * True when the body carries a `sip_client` block (a Daily SIP-trunk
 * notification) or the environment holds an account. Never true for the
 * provisioning case alone: a bot that passes plain arguments by mistake must
 * not silently create a Daily SIP client.
 */
export function _sipAccountAvailable(runnerArgs: unknown): boolean {
  const body = (runnerArgs as { body?: unknown } | null | undefined)?.body;
  if (isRecord(body) && isRecord(body.sip_client)) {
    return true;
  }
  return Boolean(getEnv("SIP_USER") && getEnv("SIP_DOMAIN"));
}

/** Create the SIP transport for `SIPRunnerArguments`. */
export async function _createSipTransport(
  runnerArgs: SIPRunnerArguments,
  transportParams: TransportParamsMap | null | undefined,
  overrides?: TransportOverrides | null,
): Promise<BaseTransport> {
  const params = await _getTransportParams("sip", transportParams, overrides);

  const connectionModule = "@pipedog/transport-sip/connection";
  const transportModule = "@pipedog/transport-sip/transport";
  const { SIPConnection } = (await import(
    connectionModule
  )) as typeof import("@pipedog/transport-sip/connection");
  const { SIPTransport } = (await import(
    transportModule
  )) as typeof import("@pipedog/transport-sip/transport");

  const copy = <T>(items: readonly T[] | null): T[] | null => (items === null ? null : [...items]);
  const connection = new SIPConnection({
    user: runnerArgs.user,
    domain: runnerArgs.domain,
    password: runnerArgs.password,
    transport: runnerArgs.transport,
    audioCodecs: copy(runnerArgs.audioCodecs),
    authUser: runnerArgs.authUser,
    extraParams: copy(runnerArgs.extraParams),
    regInterval: runnerArgs.regInterval,
    rtpTimeout: runnerArgs.rtpTimeout,
    instanceId: runnerArgs.instanceId,
    nativeLogLevel: runnerArgs.nativeLogLevel,
    sipTrace: runnerArgs.sipTrace,
    netInterface: runnerArgs.netInterface,
    sipPort: runnerArgs.sipPort,
    jitterBufferMode: runnerArgs.jitterBufferMode,
    jitterBufferMs:
      runnerArgs.jitterBufferMs === null
        ? null
        : [runnerArgs.jitterBufferMs[0], runnerArgs.jitterBufferMs[1]],
    mediaEncryption: runnerArgs.mediaEncryption,
    extraConfig: copy(runnerArgs.extraConfig),
  });
  return new SIPTransport(connection, params);
}

/**
 * The fields of `params` that differ from the `TransportParams` defaults: an
 * approximation of pydantic's `model_dump(exclude_unset=True)`, which
 * TypeScript can't track.
 */
function _explicitFields(params: object): Record<string, unknown> {
  const defaults = new TransportParams() as unknown as Record<string, unknown>;
  const isEmpty = (v: unknown) =>
    (Array.isArray(v) && v.length === 0) || (isRecord(v) && Object.keys(v).length === 0);
  const fields: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(params)) {
    if (name in defaults) {
      const fallback = defaults[name];
      if (value === fallback || (isEmpty(value) && isEmpty(fallback))) continue;
    }
    fields[name] = value;
  }
  return fields;
}

/**
 * Create a transport from runner arguments using factory functions.
 *
 * The runner arguments decide the transport, so one bot serves every
 * transport the runner or Pipecat Cloud starts it with. Without
 * `transportParams`, each transport gets its own parameter class with audio in
 * and out enabled. `overrides` sets any `TransportParams` field on top of that,
 * on whichever transport the session uses: a noise filter, video input or
 * output. `transportParams` maps transport names to functions that build each
 * transport's parameters, for transport-specific settings; it must then name
 * every transport the bot runs on, and `overrides` still apply on top.
 *
 * SIP needs no transport-specific arguments from the bot. Plain
 * `RunnerArguments` whose body carries a `sip_client` block (a Daily
 * SIP-trunk notification, what Pipecat Cloud passes through) or whose
 * environment holds `SIP_USER`/`SIP_PASS`/`SIP_DOMAIN` build the SIP
 * transport too: the account is resolved with `configure()` from
 * `@pipedog/runner/sip` and converted with `sipRunnerArguments()`, the same
 * path the development runner takes. A temporary Daily SIP client is never
 * provisioned here; call `configure()` yourself for that.
 *
 * For a telephony connection (`WebSocketRunnerArguments` without
 * `transportType: "websocket"`) it reads the provider's handshake, exposes it
 * on `runnerArgs` (`transportType`, `callData`, and pipedog's `handshake`) and
 * builds the provider's serializer. A caller who hangs up before the handshake
 * completes is reported as `TelephonyCallEndedError`.
 *
 * @param runnerArgs Arguments from the runner.
 * @param transportParams Transport names mapped to parameter factory functions
 *   ("daily", "webrtc", "twilio", "telnyx", "plivo", "exotel", "amazon_connect").
 *   When `null`, every transport gets audio in and out enabled.
 * @param overrides `TransportParams` fields to set on the transport's
 *   parameters, such as `audioInFilter` or `videoInEnabled`. Filters and mixers
 *   are objects a session owns, so create them in `bot()` for each call rather
 *   than once at module level.
 * @returns Configured transport instance.
 * @throws TransportParamsError If the transport key is missing from `transportParams`,
 *   the runner arguments type is unsupported, or an override names an unknown field.
 * @throws TelephonyCallEndedError If the caller hung up before the telephony handshake.
 *
 * @example
 * const transportParams = {
 *   webrtc: () => new TransportParams({ audioInEnabled: true, audioOutEnabled: true }),
 *   telnyx: () =>
 *     new FastAPIWebsocketParams({
 *       audioInEnabled: true,
 *       audioOutEnabled: true,
 *       // addWavHeader and serializer will be set automatically
 *     }),
 * };
 *
 * const transport = await createTransport(runnerArgs, transportParams);
 *
 * // Audio in and out on every transport, with video input:
 * const transport = await createTransport(runnerArgs, null, { videoInEnabled: true });
 */
export async function createTransport(
  runnerArgs: RunnerArguments,
  transportParams: TransportParamsMap | null = null,
  overrides: TransportOverrides = {},
): Promise<BaseTransport> {
  _checkTransportOverrides(overrides as Record<string, unknown>);

  // Create transport based on runner args type
  if (runnerArgs instanceof DailyRunnerArguments) {
    const params = await _getTransportParams("daily", transportParams, overrides);

    // Transparently wire PSTN dial-in (no-op when body has none).
    await _maybeApplyDailyDialin(params, runnerArgs.body);

    const moduleName = "@pipedog/transport-daily/transport";
    const { DailyTransport } = (await import(
      moduleName
    )) as typeof import("@pipedog/transport-daily/transport");

    return new DailyTransport({
      roomUrl: runnerArgs.roomUrl,
      token: runnerArgs.token,
      botName: "Pipecat Bot",
      params,
    });
  }
  if (runnerArgs instanceof SmallWebRTCRunnerArguments) {
    const params = await _getTransportParams("webrtc", transportParams, overrides);
    // Loaded by name, so bundles for Cloudflare Workers (where WebRTC can't run)
    // don't pull in the WebRTC stack.
    const moduleName = "@pipedog/transport-smallwebrtc/transport";
    const { SmallWebRTCTransport } = (await import(
      moduleName
    )) as typeof import("@pipedog/transport-smallwebrtc/transport");
    return new SmallWebRTCTransport(runnerArgs.webrtcConnection, params);
  }
  if (runnerArgs instanceof WebSocketRunnerArguments) {
    if (runnerArgs.transportType === "websocket") {
      const params = await _getTransportParams("websocket", transportParams, overrides);
      const { FastAPIWebsocketTransport } = await import("@pipedog/transport-websocket/fastapi");
      return new FastAPIWebsocketTransport(runnerArgs.websocket, params);
    }

    // Parse once to determine the provider and get data. pipedog reads it as a
    // typed outcome, so a caller who hung up mid-handshake is told apart from a
    // provider that isn't recognized.
    const handshake = await telephonyHandshake(runnerArgs.websocket);
    runnerArgs.handshake = handshake;
    if (handshake.status === "closed") {
      // DIVERGENCE: upstream raises ValueError("WebSocket closed before receiving
      // telephony handshake messages") with no message, and "Missing transport
      // params for 'unknown'" after one. Both are a hang-up, reported as such.
      throw new TelephonyCallEndedError(handshake);
    }
    const [transportType, callData] = await parseTelephonyWebsocket(runnerArgs.websocket);

    // Expose the parsed handshake to the bot so it can personalize the call
    // (caller lookup, routing, etc.) without re-parsing the single-use stream.
    runnerArgs.transportType = transportType;
    runnerArgs.callData = callData;

    if (transportType === "eval") {
      const { EvalFastAPIWebsocketTransport } = await import("@pipedog/evals/fastapi_transport");
      const { EvalConnectionFlags } = await import("@pipedog/evals/serializer");

      return new EvalFastAPIWebsocketTransport(
        runnerArgs.websocket,
        await _getEvalTransportParams(transportParams, overrides),
        EvalConnectionFlags.modelValidate(callData.body),
      );
    }

    const params = await _getTransportParams(transportType, transportParams, overrides);

    // Create telephony transport with pre-parsed data
    return await _createTelephonyTransport(runnerArgs.websocket, params, transportType, callData);
  }
  if (runnerArgs instanceof LiveKitRunnerArguments) {
    const params = await _getTransportParams("livekit", transportParams, overrides);
    // Loaded by name: @pipedog/transport-livekit is an optional peer, and its
    // media SDK is a native addon that doesn't run everywhere.
    const moduleName = "@pipedog/transport-livekit/transport";
    const { LiveKitTransport } = (await import(
      moduleName
    )) as typeof import("@pipedog/transport-livekit/transport");
    return new LiveKitTransport({
      url: runnerArgs.url,
      token: runnerArgs.token,
      roomName: runnerArgs.roomName,
      params,
    });
  }
  if (runnerArgs instanceof SIPRunnerArguments) {
    return _createSipTransport(runnerArgs, transportParams, overrides);
  }
  if (runnerArgs instanceof VonageRunnerArguments) {
    const moduleName = "@pipedog/transport-vonage/video_connector";
    const { VonageVideoConnectorTransport, VonageVideoConnectorTransportParams } = (await import(
      moduleName
    )) as typeof import("@pipedog/transport-vonage/video_connector");

    let params: InstanceType<typeof VonageVideoConnectorTransportParams>;
    try {
      params = await _getTransportParams("vonage", transportParams);
    } catch (e) {
      rethrowIfCancelled(e);
      if (!(e instanceof TransportParamsError)) throw e;
      const webrtcParams: TransportParams = await _getTransportParams("webrtc", transportParams);
      params = new VonageVideoConnectorTransportParams({
        ...webrtcParams,
        videoInAutoSubscribe: true,
      });
    }
    params = _applyTransportOverrides(params, overrides);

    return new VonageVideoConnectorTransport(
      runnerArgs.applicationId,
      runnerArgs.vonageSessionId,
      runnerArgs.token,
      params,
    );
  }
  if (runnerArgs instanceof MOQRunnerArguments) {
    let params = await _getTransportParams("moq", transportParams, overrides);

    const moduleName = "@pipedog/transport-moq/transport";
    const { MOQParams, MOQTransport } = (await import(
      moduleName
    )) as typeof import("@pipedog/transport-moq/transport");

    // Convert TransportParams to MOQParams if needed, applying runner args.
    // Only the fields that were set carry over, so MOQParams keeps its own
    // defaults, such as its sample rates, for the rest.
    if (!(params instanceof MOQParams)) {
      params = new MOQParams(_explicitFields(params));
    }
    if (runnerArgs.relayUrl !== null) {
      params.relayUrl = runnerArgs.relayUrl;
    }
    params.verifySsl = runnerArgs.verifySsl;
    params.namespace = runnerArgs.namespace;
    params.participantId = runnerArgs.participantId;
    params.peerId = runnerArgs.peerId;
    params.serve = runnerArgs.serve;
    params.bind = runnerArgs.bind;
    params.serveTlsHost = runnerArgs.serveTlsHost;
    params.serveTlsCert = runnerArgs.serveTlsCert;
    params.serveTlsKey = runnerArgs.serveTlsKey;

    // Host and port only matter when the URL is composed from them (and,
    // in serve mode, for the default bind); when the runner arguments
    // carry a URL instead, the transport's defaults stay in place.
    const transportOptions: { path: string; host?: string; port?: number } = {
      path: runnerArgs.path,
    };
    if (runnerArgs.host !== null) {
      transportOptions.host = runnerArgs.host;
    }
    if (runnerArgs.port !== null) {
      transportOptions.port = runnerArgs.port;
    }
    const transport = new MOQTransport(params, transportOptions);

    // Auto-wire the runner back-channel: when the transport finishes
    // MOQ bring-up, copy out the cert fingerprints (serve mode) and
    // signal the runner's readyEvent so /start can return. This used
    // to require boilerplate in every bot example.
    if (runnerArgs.readyEvent !== null) {
      transport.addEventHandler("on_connected", async (t) => {
        runnerArgs.certFingerprints = [...t.certFingerprints];
        if (runnerArgs.readyEvent !== null) {
          runnerArgs.readyEvent.set();
        }
      });
    }

    return transport;
  }
  if (_sipAccountAvailable(runnerArgs)) {
    // Plain arguments with a SIP account in the body or the environment: resolve and
    // convert them here so the bot writes the same line it would under the runner.
    const moduleName = "./sip.ts";
    const { configure, sipRunnerArguments } = (await import(
      moduleName
    )) as typeof import("./sip.ts");
    const config = await configure({ body: (runnerArgs as { body?: unknown }).body });
    return _createSipTransport(sipRunnerArguments(config, runnerArgs), transportParams, overrides);
  }
  throw new TransportParamsError(
    `Unsupported runner arguments type: ${(runnerArgs as object)?.constructor?.name ?? typeof runnerArgs}`,
  );
}

// ---------------------------------------------------------------------------
// SmallWebRTC SDP munging.
// ---------------------------------------------------------------------------

/** Python's `str.splitlines()`: no trailing empty line. */
function splitlines(text: string): string[] {
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/**
 * Clean up ICE candidates in SDP text for SmallWebRTC.
 *
 * @param text SDP text to clean up.
 * @param pattern Pattern to match for candidate filtering.
 * @returns Cleaned SDP text with filtered ICE candidates.
 */
export function _smallwebrtcSdpCleanupIceCandidates(text: string, pattern: string): string {
  logger.debug("Removing unsupported ICE candidates from SDP");
  const result: string[] = [];
  for (const line of splitlines(text)) {
    if (/a=candidate/.test(line)) {
      if (new RegExp(pattern).test(line) && !/raddr/.test(line)) result.push(line);
    } else {
      result.push(line);
    }
  }
  return `${result.join("\r\n")}\r\n`;
}

/**
 * Remove unsupported fingerprint algorithms from SDP text.
 *
 * @returns SDP text with sha-384 and sha-512 fingerprints removed.
 */
export function _smallwebrtcSdpCleanupFingerprints(text: string): string {
  logger.debug("Removing unsupported fingerprints from SDP");
  const result = splitlines(text).filter((line) => !/sha-384/.test(line) && !/sha-512/.test(line));
  return `${result.join("\r\n")}\r\n`;
}

/**
 * Apply SDP modifications for SmallWebRTC compatibility.
 *
 * @param sdp Original SDP string.
 * @param host Host address for ICE candidate filtering.
 * @returns Modified SDP string with fingerprint and ICE candidate cleanup.
 */
export function smallwebrtcSdpMunging(sdp: string, host: string | null): string {
  let result = _smallwebrtcSdpCleanupFingerprints(sdp);
  if (host) {
    result = _smallwebrtcSdpCleanupIceCandidates(result, host);
  }
  return result;
}
