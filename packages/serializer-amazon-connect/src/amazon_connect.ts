// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/serializers/amazon_connect.py

/**
 * Amazon Connect agent-to-agent (A2A) serializer for Pipecat.
 *
 * This module lets a Pipecat pipeline act as an external AI agent that Amazon Connect
 * hands a contact to, using Connect's A2A protocol over a secure WebSocket. It supports
 * voice contacts with audio streaming and chat contacts.
 *
 * Amazon Connect opens the WebSocket to the agent's server and exchanges A2A JSON-RPC
 * frames over it. On voice, caller audio arrives as base64 linear PCM and the agent streams
 * its spoken response back as audio artifacts. On chat, Connect opens a new connection for
 * each customer message, re-sends the conversation history in `INIT_SESSION`, and the agent
 * replies with text artifacts. Every response is a task: an artifact, a tracing span, then a
 * terminal status update.
 *
 * An agent can also work for Connect's own AI agent instead of talking to the customer
 * (`interaction_mode` `"DELEGATE"`): Connect sends one text request, with no readiness event,
 * and the agent's reply is the result it returns to the orchestrator.
 *
 * Usage:
 * - Run a WebSocket server. Reject the upgrade unless the bearer token
 *   Connect sends matches your API key, and echo the `A2A-Extensions` header on accept.
 * - Create a `ConnectA2ASerializer` and feed it the first frame (`INIT_SESSION`).
 *   `isAudioSession` then tells you whether to build a voice or a chat pipeline.
 * - Pass the serializer to a WebSocket transport. It follows the response from the frames
 *   the transport writes, so the pipeline needs no extra processor. The traces record the
 *   customer's words from the `LLMContextUserTurnFrame` that the user aggregator broadcasts.
 * - Output is dropped until Connect sends `CHANNEL_STATE: READY`, so start the conversation
 *   (for example the greeting) from the `on_ready` event handler.
 * - To end the conversation, push `finishMessage` (`COMPLETE` or `ESCALATE`); to
 *   fail it, push `errorMessage`. Close the socket with code 1012 when restarting the
 *   server so Connect reconnects a voice session once, and never close it mid-session to end a
 *   conversation.
 *
 * Protocol Reference:
 * - https://docs.aws.amazon.com/connect/latest/devguide/a2a-developer-guide.html
 * - https://docs.aws.amazon.com/connect/latest/adminguide/a2a-external-server.html
 *
 * Audio Format:
 * - Linear PCM, 16-bit, mono, at 8, 16 or 24 kHz. The rates are negotiated in
 *   `INIT_SESSION` and the serializer resamples to and from the pipeline's rates.
 */

import { monotonic, rethrowIfCancelled } from "@pipedog/asyncio";
import { KeypadEntry } from "@pipedog/core/audio/dtmf/types";
import { createStreamResampler } from "@pipedog/core/audio/utils";
import {
  type Frame,
  FunctionCallCancelFrame,
  FunctionCallInProgressFrame,
  FunctionCallResultFrame,
  FunctionCallsStartedFrame,
  InputAudioRawFrame,
  InputDTMFFrame,
  InterruptionFrame,
  LLMContextUserTurnFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMMessagesAppendFrame,
  LLMTextFrame,
  OutputAudioRawFrame,
  OutputTransportMessageFrame,
  OutputTransportMessageUrgentFrame,
  TTSStoppedFrame,
  TTSTextFrame,
  UserTurnResponseCancelFrame,
} from "@pipedog/core/frames/frames";
import type { LLMContextMessage } from "@pipedog/core/processors/aggregators/llm_context";
import {
  FrameSerializer,
  FrameSerializerInputParams,
  type FrameSerializerInputParamsOptions,
  type FrameSerializerOptions,
  type SerializedData,
} from "@pipedog/core/serializers/base_serializer";
import { base64ToBytes, bytesToBase64 } from "@pipedog/core/utils/base64";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";

/** A JSON object, as Python's `dict[str, Any]`. */
export type JsonDict = Record<string, any>;

/** Value of the `A2A-Extensions` header; echo it on the WebSocket upgrade. */
export const EXTENSION_URI = "https://docs.aws.amazon.com/connect/a2a/ext/v1";

const _EVENT_TYPE = `${EXTENSION_URI}/eventType`;
const _SUPPORTED_RATES = [8000, 16000, 24000];
const _EMPTY_USER_INPUT = "<EMPTY_USER_INPUT>";
const _HANDOFF = "HANDOFF";
const _DELEGATE = "DELEGATE";
const _KEYPAD_ENTRIES = new Set<string>(Object.values(KeypadEntry));

// Keys of transport messages that carry serializer commands through the pipeline.
const _RAW = "connect_a2a_raw";
const _FINISH = "connect_a2a_finish";
const _FAIL = "connect_a2a_fail";

// Python's KeyError / IndexError, for the malformed-request handling: a JS lookup of a
// missing key yields `undefined` instead of raising, so lookups that upstream does with
// `d[key]` go through `_get` / `_at`.
class KeyError extends Error {
  override name = "KeyError";
}
class IndexError extends Error {
  override name = "IndexError";
}

function _isDict(value: unknown): value is JsonDict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `obj[key]` on a dict: TypeError when it is not one, KeyError when the key is missing. */
function _get(obj: unknown, key: string): any {
  if (!_isDict(obj)) {
    throw new TypeError(`${typeof obj} indices must be integers or slices, not str`);
  }
  if (!Object.hasOwn(obj, key)) {
    throw new KeyError(`'${key}'`);
  }
  return obj[key];
}

/** `obj.get(key)`: AttributeError (a TypeError here) when `obj` is not a dict. */
function _opt(obj: unknown, key: string): any {
  if (!_isDict(obj)) {
    throw new TypeError(`'${typeof obj}' object has no attribute 'get'`);
  }
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

/** `obj.get(key, default)`: the default only when the key is missing, not when it is null. */
function _optDefault(obj: unknown, key: string, fallback: unknown): any {
  if (!_isDict(obj)) {
    throw new TypeError(`'${typeof obj}' object has no attribute 'get'`);
  }
  return Object.hasOwn(obj, key) ? obj[key] : fallback;
}

/** `arr[index]` on a list. */
function _at(arr: unknown, index: number): any {
  if (!Array.isArray(arr)) {
    throw new TypeError("list indices must be integers or slices");
  }
  if (index >= arr.length) {
    throw new IndexError("list index out of range");
  }
  return arr[index];
}

/** Python truthiness of a JSON value. */
function _truthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === "") {
    return false;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (_isDict(value)) {
    return Object.keys(value).length > 0;
  }
  return true;
}

/** `str(value)` for the values a trace reports. */
function _pyStr(value: unknown): string {
  if (value === null || value === undefined) {
    return "None";
  }
  if (typeof value === "boolean") {
    return value ? "True" : "False";
  }
  return String(value);
}

const _B64_ALPHABET = /^[A-Za-z0-9+/]*={0,2}$/;

/** Python's `base64.b64decode(s, validate=...)`: throws where Python raises `ValueError`. */
function _b64decode(text: string, validate = false): Uint8Array {
  if (/[\u0080-\uffff]/.test(text)) {
    throw new Error("string argument should contain only ASCII characters");
  }
  const cleaned = validate ? text : text.replace(/[^A-Za-z0-9+/=]/g, "");
  if (validate && !_B64_ALPHABET.test(cleaned)) {
    throw new Error("Non-base64 digit found");
  }
  if (cleaned.length % 4 !== 0 || !_B64_ALPHABET.test(cleaned)) {
    throw new Error("Incorrect padding");
  }
  return base64ToBytes(cleaned);
}

function _uuidHex(length: number): string {
  return crypto.randomUUID().replaceAll("-", "").slice(0, length);
}

/** `time.time_ns()`. */
function _timeNs(): bigint {
  return BigInt(Date.now()) * 1_000_000n;
}

/**
 * Build a frame that hands the conversation back to the orchestrating Connect AI agent.
 *
 * Push the returned frame downstream to the transport output. `finishType` must be one of
 * the serializer's `supportedFinishTypes`, typically `COMPLETE` or `ESCALATE`. The
 * serializer sends nothing else on the session afterwards.
 *
 * @param finishType `COMPLETE` when the request is fulfilled, `ESCALATE` when a human is needed.
 * @param reason Why the agent is finishing. The orchestrator uses it to continue the contact.
 */
export function finishMessage(finishType = "COMPLETE", reason = ""): OutputTransportMessageFrame {
  return new OutputTransportMessageFrame({
    message: { [_FINISH]: { type: finishType, reason } },
  });
}

/**
 * Build a frame that fails the current task with a structured error.
 *
 * A failed task ends the collaboration, and the contact returns to the error branch of the
 * contact flow.
 *
 * @param code HTTP-style code: 408 timeout, 424 dependency failure, 400 bad request, 500 internal.
 * @param reason Human-readable reason.
 * @param category `DEPENDENCY_FAILURE`, `INTERNAL_ERROR`, `TIMEOUT` or `BAD_REQUEST`.
 */
export function errorMessage(
  code = 500,
  reason = "",
  category = "INTERNAL_ERROR",
): OutputTransportMessageFrame {
  return new OutputTransportMessageFrame({
    message: { [_FAIL]: { errorCode: code, errorReason: reason, errorCategory: category } },
  });
}

/**
 * Whether a decoded JSON-RPC message is Connect's `INIT_SESSION` request.
 *
 * @param message The decoded WebSocket frame.
 */
export function isInitSession(message: JsonDict): boolean {
  try {
    const params = _get(_get(message, "params"), "message");
    return (
      _get(message, "method") === "SendMessage" &&
      _get(_get(params, "metadata"), _EVENT_TYPE) === "INIT_SESSION" &&
      _isDict(_get(_get(_at(_get(params, "parts"), 0), "data"), "initSession"))
    );
  } catch (e) {
    rethrowIfCancelled(e);
    if (e instanceof KeyError || e instanceof IndexError || e instanceof TypeError) {
      return false;
    }
    throw e;
  }
}

/**
 * Convert the conversation history from `INIT_SESSION` to LLM context messages.
 *
 * @param history The serializer's `history`: A2A messages, oldest first.
 * @returns `user` and `assistant` messages with the text of each A2A message.
 */
export function historyToMessages(history: JsonDict[]): LLMContextMessage[] {
  const messages: JsonDict[] = [];
  for (const item of history) {
    const text = ((item.parts ?? []) as JsonDict[]).map((part) => part.text ?? "").join("");
    if (text) {
      const role = item.role === "ROLE_USER" ? "user" : "assistant";
      messages.push({ role, content: text });
    }
  }
  return messages as LLMContextMessage[];
}

function _attr(key: string, value: string): JsonDict {
  return { key, value: { stringValue: value } };
}

function _jsonText(value: unknown): string {
  return typeof value === "string" ? value : pyJsonDumps(value, { default: (v) => String(v) });
}

/** A message event of a tracing span. */
function _messageEvent(
  role: string,
  messageType: string,
  participant: string,
  text: string,
  timestamp: bigint,
  toolId: string | null = null,
): JsonDict {
  const attributes = [
    _attr("aws.connect.span.message.role", role),
    _attr("aws.connect.span.message.type", messageType),
    _attr("aws.connect.span.message.participant", participant),
    _attr("aws.connect.span.message.content", text || "(no transcript)"),
  ];
  if (toolId) {
    attributes.push(_attr("aws.connect.span.message.tool_id", toolId));
  }
  return {
    name: "aws.connect.span.message",
    timeUnixNano: String(timestamp),
    attributes,
  };
}

/** A tool call that a response's trace reports. */
interface ToolCall {
  id: string;
  name: string;
  arguments: unknown;
  startNs: bigint;
  result?: unknown;
  error?: string | null;
  endNs?: bigint;
}

/**
 * One agent response: the A2A task that carries it and what its trace reports.
 *
 * It is created with the first frame of a response and dropped when the response ends, is
 * interrupted or fails, so nothing of it outlives the response.
 */
class _Response {
  taskId: string | null = null;
  artifactId = "";
  artifactStarted = false;
  startedNs = 0n;
  pendingText: string | null = null;
  llmText: string[] = [];
  ttsText: string[] = [];
  tools: ToolCall[] = [];
  pendingCalls = new Set<string>();
  followupExpected = false;
  endDeferred = false;

  /** Whether the response has started its task. */
  get isOpen(): boolean {
    return this.taskId !== null;
  }

  /** Start the task if it has not started. */
  open(kind: string): void {
    if (this.taskId === null) {
      this.taskId = `task-${_uuidHex(8)}`;
      this.artifactId = `resp-${_uuidHex(8)}-${kind}`;
      this.startedNs = _timeNs();
    }
  }

  /** What the agent said: the LLM's text, or the spoken words when no LLM wrote it. */
  get agentText(): string {
    return this.llmText.join("") || this.ttsText.join(" ");
  }
}

export interface ConnectA2ASerializerInputParamsOptions extends FrameSerializerInputParamsOptions {
  /** Agent name reported in tracing spans. */
  agentName?: string;
  /** Model name reported in tracing spans, if any. */
  model?: string | null;
  /**
   * Counter-propose this sample rate (8000, 16000 or 24000 Hz) for the audio sent to
   * Connect. `null` accepts the rate Connect proposes.
   */
  preferredOutputRate?: number | null;
  /**
   * User message added when Connect reports extended silence on chat, so the agent can
   * re-prompt the customer.
   */
  silenceMessage?: string;
  /**
   * Largest audio payload per frame. Audio is not fragmented, so each chunk must fit one
   * WebSocket frame.
   */
  maxAudioChunkBytes?: number;
}

/**
 * Configuration parameters for ConnectA2ASerializer.
 *
 * - `agentName`: Agent name reported in tracing spans.
 * - `model`: Model name reported in tracing spans, if any.
 * - `preferredOutputRate`: Counter-propose this sample rate (8000, 16000 or 24000 Hz)
 *   for the audio sent to Connect. `null` accepts the rate Connect proposes.
 * - `silenceMessage`: User message added when Connect reports extended silence on chat,
 *   so the agent can re-prompt the customer.
 * - `maxAudioChunkBytes`: Largest audio payload per frame. Audio is not fragmented,
 *   so each chunk must fit one WebSocket frame.
 */
export class ConnectA2ASerializerInputParams extends FrameSerializerInputParams {
  agentName: string;
  model: string | null;
  preferredOutputRate: number | null;
  silenceMessage: string;
  maxAudioChunkBytes: number;

  constructor(options: ConnectA2ASerializerInputParamsOptions = {}) {
    super(options);
    this.agentName = options.agentName ?? "pipecat-agent";
    this.model = options.model ?? null;
    this.preferredOutputRate = options.preferredOutputRate ?? null;
    this.silenceMessage =
      options.silenceMessage ??
      "(The customer has been silent. Check whether they are still there.)";
    const chunk = options.maxAudioChunkBytes ?? 8000;
    // The chunk holds whole samples.
    if (chunk <= 0 || chunk % 2) {
      throw new Error("max_audio_chunk_bytes must be a positive even number of bytes");
    }
    this.maxAudioChunkBytes = chunk;
  }
}

export interface ConnectA2ASerializerOptions extends FrameSerializerOptions {
  /** Configuration parameters. */
  params?: ConnectA2ASerializerInputParams | null;
}

/**
 * Serializer for Amazon Connect's A2A protocol, for voice (audio streaming) and chat.
 *
 * Handles session initialization and audio-format negotiation, drops output until Connect
 * reports the channel ready, converts audio in both directions, closes interrupted and
 * completed responses, and emits the tracing span that Connect requires for each response,
 * with a child span for every tool call the response made.
 *
 * Event handlers available:
 *
 * - on_init_session(serializer, init): Connect sent `INIT_SESSION`; `init` is its payload
 * - on_ready(serializer): the customer channel is live and the agent may start speaking
 * - on_text(serializer, text, silence): the customer sent a chat message, or `silence` is true
 *   when the customer said nothing and `text` is Connect's empty-input marker
 * - on_interruption(serializer, interruption): Connect reported a barge-in or keypress
 * - on_error(serializer, error): Connect sent an informational error
 *
 * @example
 * ```ts
 * const serializer = new ConnectA2ASerializer();
 * const replies = await serializer.deserialize(await socket.receiveText()); // INIT_SESSION
 * await socket.sendText(ConnectA2ASerializer.takeRawReply(replies)!);
 * const pipeline = serializer.isAudioSession ? buildVoicePipeline() : buildChatPipeline();
 * ```
 */
export class ConnectA2ASerializer extends FrameSerializer {
  /** Upstream's nested `ConnectA2ASerializer.InputParams`. */
  static override InputParams = ConnectA2ASerializerInputParams;

  declare protected _params: ConnectA2ASerializerInputParams;

  #contextId: string | null = null;
  #instanceArn: string | null = null;
  #contactArn: string | null = null;
  #supportedFinishTypes: string[] = [];
  #interactionMode: string = _HANDOFF;
  #contactContext: JsonDict | null = null;
  #history: JsonDict[] = [];
  #audioSession = false;
  #ready = false;
  #finished = false;
  #traceparent: string | null = null;
  #userText = "";
  #cancelledThrough = 0; // Id of the newest withdrawn eager turn's cancel frame.
  #runningTools = new Map<string, ToolCall>();
  #response: _Response | null = null;
  #playbackEnd = 0.0; // Monotonic time at which the caller finishes hearing the audio.
  #fragments = new Map<string, Map<number, string>>();

  /**
   * Initialize the ConnectA2ASerializer.
   *
   * @param options Configuration parameters and BaseObject arguments (e.g., name).
   */
  constructor(options: ConnectA2ASerializerOptions = {}) {
    // Negotiated sample rates are written to the params, so each session keeps its own copy.
    const source = options.params ?? new ConnectA2ASerializerInputParams();
    const params = Object.assign(
      Object.create(Object.getPrototypeOf(source)),
      source,
    ) as ConnectA2ASerializerInputParams;
    super({ ...options, params });

    this._registerEventHandler("on_init_session");
    this._registerEventHandler("on_ready");
    this._registerEventHandler("on_text");
    this._registerEventHandler("on_interruption");
    this._registerEventHandler("on_error");
  }

  /** The A2A session (context) ID, set by `INIT_SESSION`. */
  get contextId(): string | null {
    return this.#contextId;
  }

  /** ARN of the Connect instance the session belongs to. */
  get instanceArn(): string | null {
    return this.#instanceArn;
  }

  /** ARN of the Connect contact the session belongs to. */
  get contactArn(): string | null {
    return this.#contactArn;
  }

  /** Customer address, system address and channel, when Connect shares them. */
  get contactContext(): JsonDict | null {
    return this.#contactContext;
  }

  /** Prior conversation turns sent in `INIT_SESSION`, oldest first, as A2A messages. */
  get history(): JsonDict[] {
    return this.#history;
  }

  /** The finish types the orchestrator can route on. */
  get supportedFinishTypes(): string[] {
    return this.#supportedFinishTypes;
  }

  /** `"HANDOFF"` when the agent talks to the customer, `"DELEGATE"` when it works for the orchestrator. */
  get interactionMode(): string {
    return this.#interactionMode;
  }

  /**
   * Whether the agent handles actions behind the scenes for Connect's own AI agent.
   *
   * The customer then never reaches the agent: each request is one text message, and the
   * reply is the result returned to the orchestrator.
   */
  get isDelegated(): boolean {
    return this.#interactionMode === _DELEGATE;
  }

  /** Whether Connect negotiated audio streaming (voice) rather than text (chat). */
  get isAudioSession(): boolean {
    return this.#audioSession;
  }

  /** Whether Connect reported the customer channel live. */
  get isReady(): boolean {
    return this.#ready;
  }

  /**
   * Set the W3C `traceparent` header Connect sent on the WebSocket upgrade.
   *
   * @param traceparent The header value, or null to generate trace IDs locally.
   */
  setTraceContext(traceparent: string | null): void {
    this.#traceparent = traceparent;
  }

  /**
   * Extract the JSON text of a protocol reply returned by `deserialize`.
   *
   * `deserialize` answers `INIT_SESSION` with an urgent transport message in its list. When the
   * application feeds the first frame itself, it sends this text on the socket directly.
   *
   * @param frames The frames returned by `deserialize`.
   * @returns The reply text, or null if none of the frames is a protocol reply.
   */
  static takeRawReply(frames: Frame[]): string | null {
    for (const frame of frames) {
      if (frame instanceof OutputTransportMessageUrgentFrame && _isDict(frame.message)) {
        const raw = frame.message[_RAW];
        if (raw) {
          return raw;
        }
      }
    }
    return null;
  }

  // ------------------------------------------------------------------ outbound

  /**
   * Serialize a Pipecat frame to A2A JSON-RPC frames.
   *
   * The serializer follows each response from the frames the transport writes: it opens a
   * task with the first audio or text, closes it when the speech or the LLM response ends,
   * and adds the tracing span and the terminal status. One frame can produce several
   * A2A frames.
   *
   * @param frame The frame to serialize.
   * @returns The JSON frames to send, in order; empty if the frame produces no output.
   */
  override async serialize(frame: Frame): Promise<SerializedData[]> {
    this.#observe(frame);
    const out: SerializedData[] = [];
    await this.#serialize(frame, out);
    return out;
  }

  async #serialize(frame: Frame, out: SerializedData[]): Promise<void> {
    if (
      frame instanceof OutputTransportMessageFrame ||
      frame instanceof OutputTransportMessageUrgentFrame
    ) {
      const message: unknown = frame.message;
      if (!_isDict(message)) {
        return;
      }
      if (_RAW in message) {
        out.push(message[_RAW]);
      } else if (this.#finished) {
        return;
      } else if (_FAIL in message) {
        this.#close(out, "TASK_STATE_FAILED", null, message[_FAIL]);
        this.#finished = true; // A failed task ends the collaboration.
      } else if (_FINISH in message) {
        this.#finish(message[_FINISH], out);
      }
      return;
    }

    if (this.#finished) {
      return;
    }
    if (frame instanceof OutputAudioRawFrame) {
      await this.#serializeAudio(frame, out);
    } else if (frame instanceof InterruptionFrame && this.#audioSession) {
      await this._resetAudioOut();
      this.#interrupt(out);
    } else if (frame instanceof TTSTextFrame) {
      // Words are written on the transport's clock, so those that trail the end of the
      // speech belong to a response that is already closed.
      if (this.#response !== null && this.#response.isOpen) {
        this.#response.ttsText.push(frame.text);
      }
    } else if (frame instanceof LLMTextFrame) {
      if (this.#ready) {
        this.#current().llmText.push(frame.text);
      }
      if (!this.#audioSession) {
        this.#text(frame.text, out);
      }
    } else if (frame instanceof TTSStoppedFrame && this.#audioSession) {
      this.#close(out);
    } else if (frame instanceof FunctionCallsStartedFrame) {
      const response = this.#current();
      for (const call of frame.functionCalls) {
        response.pendingCalls.add(call.toolCallId);
      }
    } else if (frame instanceof LLMFullResponseStartFrame) {
      if (this.#response !== null) {
        this.#response.followupExpected = this.#response.endDeferred = false;
      }
    } else if (frame instanceof LLMFullResponseEndFrame && !this.#audioSession) {
      this.#endTextResponse(out);
    } else if (
      frame instanceof FunctionCallResultFrame ||
      frame instanceof FunctionCallCancelFrame
    ) {
      this.#closeIfSettled(out);
    }
  }

  #current(): _Response {
    if (this.#response === null) {
      this.#response = new _Response();
    }
    return this.#response;
  }

  #endTextResponse(out: SerializedData[]): void {
    const response = this.#response;
    if (response !== null && (response.pendingCalls.size > 0 || response.followupExpected)) {
      // The LLM answers again once its tool calls return, and that answer belongs to
      // this response: Connect ends the conversation turn when the response closes.
      response.endDeferred = true;
      if (response.llmText.length > 0) {
        response.llmText.push(" ");
        this.#text(" ", out);
      }
      return;
    }
    this.#close(out);
  }

  /** Close a response whose end waited for tool calls that no longer have an answer. */
  #closeIfSettled(out: SerializedData[]): void {
    const response = this.#response;
    if (
      response !== null &&
      response.endDeferred &&
      response.pendingCalls.size === 0 &&
      !response.followupExpected
    ) {
      this.#close(out);
    }
  }

  /** Record the customer's words and the tool calls that the response's trace reports. */
  #observe(frame: Frame): void {
    if (frame instanceof LLMContextUserTurnFrame) {
      // The cancel frame is a system frame and can be written before the eager turn it
      // withdraws; frame ids grow in creation order, so an older turn is withdrawn.
      if (!(frame.speculation && frame.id < this.#cancelledThrough)) {
        // A later turn replaces an eager one that was answered speculatively.
        this.#userText = frame.text;
      }
    } else if (frame instanceof UserTurnResponseCancelFrame) {
      this.#userText = ""; // The eager turn it came from was withdrawn.
      this.#cancelledThrough = frame.id;
    } else if (frame instanceof FunctionCallInProgressFrame) {
      this.#runningTools.set(frame.toolCallId, {
        id: frame.toolCallId,
        name: frame.functionName,
        arguments: frame.arguments,
        startNs: _timeNs(),
      });
    } else if (frame instanceof FunctionCallCancelFrame) {
      const tool = this.#runningTools.get(frame.toolCallId);
      this.#runningTools.delete(frame.toolCallId);
      if (this.#response !== null) {
        this.#response.pendingCalls.delete(frame.toolCallId);
      }
      if (frame.runLlm && this.#ready) {
        // The call timed out: its trace reports the timeout, and the LLM answers
        // in this response.
        const response = this.#current();
        response.followupExpected = true;
        if (tool !== undefined) {
          Object.assign(tool, { result: null, error: "Tool call timed out", endNs: _timeNs() });
          response.tools.push(tool);
        }
      }
    } else if (frame instanceof FunctionCallResultFrame) {
      if (!(frame.properties?.isFinal ?? true)) {
        return; // An intermediate update of an asynchronous call.
      }
      const now = _timeNs();
      let tool = this.#runningTools.get(frame.toolCallId);
      this.#runningTools.delete(frame.toolCallId);
      tool ??= {
        id: frame.toolCallId,
        name: frame.functionName,
        arguments: frame.arguments,
        startNs: now,
      };
      Object.assign(tool, { result: frame.result, error: frame.error, endNs: now });
      const response = this.#current();
      if (this.#ready) {
        response.tools.push(tool);
      }
      response.pendingCalls.delete(frame.toolCallId);
      response.followupExpected = response.followupExpected || this.#runsLlm(frame);
    }
  }

  /** Whether the assistant aggregator answers this tool result with another inference. */
  #runsLlm(frame: FunctionCallResultFrame): boolean {
    if (frame.result === null || frame.result === undefined) {
      return false; // Completes the call without running the LLM.
    }
    const propertiesRunLlm = frame.properties?.runLlm;
    if (propertiesRunLlm !== null && propertiesRunLlm !== undefined) {
      return propertiesRunLlm;
    }
    return frame.runLlm !== false;
  }

  async #serializeAudio(frame: OutputAudioRawFrame, out: SerializedData[]): Promise<void> {
    if (!this.#ready || !this.#audioSession) {
      return;
    }
    const data = await this._resampleAudioOut(frame);
    if (!data.length) {
      return;
    }
    const response = this.#current();
    response.open("audio");
    // Audio is sent faster than it plays; the caller hears it until all of it has played.
    const rate = this.audioOutSampleRate;
    const duration = rate ? data.length / (2 * rate) : 0;
    this.#playbackEnd = Math.max(this.#playbackEnd, monotonic()) + duration;
    const size = this._params.maxAudioChunkBytes;
    for (let i = 0; i < data.length; i += size) {
      out.push(this.#audioChunk(data.subarray(i, i + size)));
    }
  }

  #text(text: string, out: SerializedData[]): void {
    if (!this.#ready || !text) {
      return;
    }
    const response = this.#current();
    response.open("text");
    // Hold the newest chunk back so the final one can carry lastChunk without being empty.
    const previous = response.pendingText;
    response.pendingText = text;
    if (previous !== null) {
      out.push(this.#textChunk(previous, false));
    }
  }

  #audioChunk(pcm: Uint8Array): string {
    return this.#chunk(
      [{ raw: bytesToBase64(pcm), mediaType: "audio/lpcm" }],
      "AUDIO_RESPONSE_CHUNK",
      false,
    );
  }

  #textChunk(text: string, last: boolean): string {
    return this.#chunk([{ text, mediaType: "text/plain" }], "TEXT_RESPONSE_CHUNK", last);
  }

  #chunk(parts: JsonDict[], eventType: string, last: boolean): string {
    const response = this.#current();
    const append = response.artifactStarted;
    response.artifactStarted = true;
    return this.#artifact(parts, eventType, append, last);
  }

  /** End the response: its last chunk, its trace, then the terminal status. */
  #close(
    out: SerializedData[],
    state = "TASK_STATE_COMPLETED",
    finish: Record<string, string> | null = null,
    error: JsonDict | null = null,
  ): void {
    let response = this.#response;
    if (response === null || !response.isOpen) {
      if (finish === null && error === null && !(response && response.tools.length > 0)) {
        this.#response = null; // Nothing was sent for it.
        return;
      }
      // A finish, a failure, or tool calls without text need a task to carry their trace
      // and status.
      response = this.#response = response ?? new _Response();
      response.open(_truthy(finish) ? "finish" : _truthy(error) ? "error" : "tools");
    }
    if (error === null) {
      if (this.#audioSession && response.artifactStarted) {
        out.push(
          this.#artifact(
            [{ raw: "", mediaType: "audio/lpcm" }],
            "AUDIO_RESPONSE_CHUNK",
            true,
            true,
          ),
        );
      } else if (response.pendingText !== null) {
        out.push(this.#textChunk(response.pendingText, true));
      }
    }
    // Traces follow the response and precede the terminal status.
    out.push(
      this.#trace(this.#userText, response.agentText, response.startedNs, response.tools, error),
    );
    out.push(this.#status(state, finish, error));
    if (!(response.tools.length > 0 || response.pendingCalls.size > 0)) {
      // The answer to a tool result reports the customer's last message; any other
      // response ends the turn it answered.
      this.#userText = "";
    }
    this.#response = null;
  }

  #interrupt(out: SerializedData[]): void {
    const playing = monotonic() < this.#playbackEnd;
    const response = this.#response;
    if (response !== null) {
      response.llmText = [];
      response.ttsText = [];
    }
    if ((response === null || !response.isOpen) && !playing) {
      return;
    }
    // Connect flushes buffered playback on this event, including audio from a response
    // whose task already closed.
    out.push(
      this.#rpcResult({
        message: this.#message(
          { interruption: { type: "USER_AUDIO_INPUT", reason: "user_speech" } },
          "INTERRUPTION",
        ),
      }),
    );
    this.#playbackEnd = 0.0;
    if (response === null || !response.isOpen) {
      return;
    }
    // The interrupted artifact is left without a final chunk, as the protocol requires.
    out.push(this.#trace(this.#userText, "", response.startedNs, response.tools));
    out.push(this.#status("TASK_STATE_COMPLETED"));
    this.#userText = "";
    this.#response = null;
  }

  #finish(spec: JsonDict, out: SerializedData[]): void {
    const finishType = spec.type;
    if (this.isDelegated) {
      logger.warning(`${this}: FINISH is not used when handling actions behind the scenes`);
      return;
    }
    if (this.#supportedFinishTypes.length > 0 && !this.#supportedFinishTypes.includes(finishType)) {
      logger.warning(
        `${this}: FINISH ${finishType} is not in supported types ` +
          `[${this.#supportedFinishTypes.map((t) => `'${t}'`).join(", ")}]`,
      );
      return;
    }
    this.#close(out, "TASK_STATE_COMPLETED", { type: finishType, reason: spec.reason });
    this.#finished = true; // No further messages after FINISH.
  }

  // ------------------------------------------------------------------- inbound

  /**
   * Deserialize an A2A JSON-RPC frame from Connect.
   *
   * @param data The WebSocket text frame.
   * @returns Audio frames for caller audio, an `LLMMessagesAppendFrame` that runs the LLM for a
   *   chat customer message, one DTMF frame per key of a keypad entry, an urgent transport message
   *   carrying a protocol reply, or an empty list for events handled internally.
   */
  override async deserialize(data: SerializedData): Promise<Frame[]> {
    let request: JsonDict;
    try {
      const text =
        typeof data === "string" ? data : new TextDecoder("utf-8", { fatal: true }).decode(data);
      const parsed = pyJsonLoads(text);
      if (!_isDict(parsed)) {
        throw new Error("not an object");
      }
      request = parsed;
    } catch (e) {
      rethrowIfCancelled(e);
      return [this.#errorReply(null, -32700, "PARSE_ERROR", "Frame is not a JSON object")];
    }
    if ("method" in request && request.method !== "SendMessage") {
      return [
        this.#errorReply(
          request.id ?? null,
          -32601,
          "METHOD_NOT_FOUND",
          `Unknown method ${_pyStr(request.method)}`,
        ),
      ];
    }
    try {
      return await this.#handle(request);
    } catch (e) {
      rethrowIfCancelled(e);
      if (e instanceof KeyError || e instanceof IndexError || e instanceof TypeError) {
        logger.warning(
          `${this}: malformed request from Connect: ${e.constructor.name} (${e.message})`,
        );
        return [
          this.#errorReply(
            request.id ?? null,
            -32602,
            "INVALID_PARAMS",
            "Request fields are malformed",
          ),
        ];
      }
      throw e;
    }
  }

  async #handle(request: JsonDict): Promise<Frame[]> {
    const params = _opt(request, "params");
    const message = _opt(_truthy(params) ? params : {}, "message");
    if (message === null || message === undefined) {
      if ("error" in request) {
        logger.error(`${this}: JSON-RPC error from Connect: ${pyJsonDumps(request.error)}`);
      }
      return [];
    }
    if (_truthy(_opt(message, "contextId"))) {
      this.#contextId = message.contextId;
    }
    const metadata = _opt(message, "metadata");
    const event = _opt(_truthy(metadata) ? metadata : {}, _EVENT_TYPE);
    const parts = _opt(message, "parts");
    const part = _at(_truthy(parts) ? parts : [{}], 0);

    if (event === "FRAGMENT") {
      return await this.#handleFragment(_get(_get(part, "data"), "fragment"));
    }
    if (event === "INIT_SESSION") {
      return await this.#handleInit(_get(_get(part, "data"), "initSession"), request.id ?? null);
    }
    if (event === "CHANNEL_STATE") {
      if (_opt(_get(_get(part, "data"), "channelState"), "state") === "READY") {
        this.#ready = true;
        await this._callEventHandler("on_ready");
      }
      return [];
    }
    if (event === "INTERRUPTION") {
      await this._callEventHandler("on_interruption", _get(_get(part, "data"), "interruption"));
      return [];
    }
    if (event === "DTMF_INPUT_COMPLETE") {
      const digits = _get(_get(_get(part, "data"), "dtmfInputComplete"), "inputString");
      if (typeof digits !== "string") {
        throw new TypeError("inputString is not a string");
      }
      this.#userText = digits;
      const frames: Frame[] = [];
      for (const digit of digits) {
        if (_KEYPAD_ENTRIES.has(digit)) {
          frames.push(new InputDTMFFrame({ button: digit as KeypadEntry }));
        }
      }
      return frames;
    }
    if (event === "ERROR") {
      const errorData = _opt(part, "data");
      logger.warning(
        `${this}: informational error from Connect: ${pyJsonDumps(errorData ?? null, { default: (v) => String(v) })}`,
      );
      await this._callEventHandler("on_error", errorData ?? null);
      return [];
    }
    if ("raw" in part) {
      const mediaType = _optDefault(part, "mediaType", "");
      if (typeof mediaType !== "string") {
        throw new TypeError("mediaType is not a string");
      }
      if (mediaType.startsWith("audio/")) {
        if (typeof part.raw !== "string") {
          throw new TypeError("argument should be a bytes-like object or ASCII string");
        }
        let pcm: Uint8Array;
        try {
          pcm = _b64decode(part.raw);
        } catch (e) {
          rethrowIfCancelled(e);
          // Includes non-ASCII text and bad padding.
          return [
            this.#errorReply(
              request.id ?? null,
              -32602,
              "INVALID_PARAMS",
              "Audio is not valid base64",
            ),
          ];
        }
        const audio = await this._resampleAudioIn(pcm);
        if (audio.length > 0) {
          return [new InputAudioRawFrame({ audio, sampleRate: this._sampleRate, numChannels: 1 })];
        }
        return [];
      }
    }
    if ("text" in part) {
      // A silence event starts a turn with no customer words.
      const silence = part.text === _EMPTY_USER_INPUT;
      this.#userText = silence ? "" : part.text;
      await this._callEventHandler("on_text", part.text, silence);
      const content = silence ? this._params.silenceMessage : part.text;
      return [
        new LLMMessagesAppendFrame({
          messages: [{ role: "user", content }] as LLMContextMessage[],
          runLlm: true,
        }),
      ];
    }
    return [];
  }

  async #handleInit(init: JsonDict, rpcId: string | null): Promise<Frame[]> {
    this.#instanceArn = _opt(init, "instanceArn") ?? null;
    this.#contactArn = init.contactArn ?? null;
    this.#supportedFinishTypes = _optDefault(init, "supportedFinishTypes", []);
    this.#contactContext = init.contactContext ?? null;
    this.#history = _optDefault(init, "history", []);
    this.#interactionMode = _optDefault(init, "interactionMode", _HANDOFF);
    // A reconnect re-initializes the session and is followed by a new READY. A delegated
    // session has no customer channel, so Connect never sends one.
    this.#ready = this.isDelegated;

    const response: JsonDict = { statusCode: "200" };
    const inputRate = this.audioInSampleRate;
    const outputRate = this.audioOutSampleRate;
    const inputConfig = init.audioInputConfiguration;
    const outputConfig = init.audioOutputConfiguration;
    this.#audioSession = _truthy(inputConfig) || _truthy(outputConfig);
    if (_truthy(inputConfig)) {
      this._params.audioInSampleRate = _get(inputConfig, "sampleRateHertz");
    }
    if (_truthy(outputConfig)) {
      const rate = this._params.preferredOutputRate || _get(outputConfig, "sampleRateHertz");
      if (!_SUPPORTED_RATES.includes(rate)) {
        throw new Error(
          `Unsupported audio sample rate ${rate}; use one of (${_SUPPORTED_RATES.join(", ")})`,
        );
      }
      this._params.audioOutSampleRate = rate;
      if (rate !== _get(outputConfig, "sampleRateHertz")) {
        // A counter-proposal re-declares the whole configuration.
        response.audioOutputConfiguration = { ...outputConfig, sampleRateHertz: rate };
      }
    }

    // A stream resampler converts from one rate pair, so a changed rate starts a new one.
    if (this.audioInSampleRate !== inputRate) {
      this._inputResampler = createStreamResampler();
    }
    if (this.audioOutSampleRate !== outputRate) {
      this._outputResampler = createStreamResampler();
      this._outputResamplerRate = 0;
    }

    await this._callEventHandler("on_init_session", init);
    const reply = this.#rpcResult(
      { message: this.#message({ initSessionResponse: response }, "INIT_SESSION_RESPONSE") },
      rpcId,
    );
    return [new OutputTransportMessageUrgentFrame({ message: { [_RAW]: reply } })];
  }

  async #handleFragment(fragment: JsonDict): Promise<Frame[]> {
    const fragmentId = _get(fragment, "fragmentId");
    let parts = this.#fragments.get(fragmentId);
    if (parts === undefined) {
      parts = new Map();
      this.#fragments.set(fragmentId, parts);
    }
    parts.set(_get(fragment, "partNumber"), _get(fragment, "payload"));
    const totalParts = _get(fragment, "totalParts");
    if (parts.size < totalParts) {
      return [];
    }
    this.#fragments.delete(fragmentId);
    const pieces: string[] = [];
    for (let i = 0; i < totalParts; i++) {
      const piece = parts.get(i);
      if (piece === undefined) {
        throw new KeyError(String(i));
      }
      pieces.push(piece);
    }
    const payload = pieces.join("");
    let request: Uint8Array;
    try {
      request = _b64decode(payload, true);
    } catch (e) {
      rethrowIfCancelled(e);
      return [this.#errorReply(null, -32700, "PARSE_ERROR", "Fragments are not base64")];
    }
    // The reassembled request is validated and dispatched like any other.
    return await this.deserialize(request);
  }

  #errorReply(
    rpcId: string | null,
    code: number,
    reason: string,
    message: string,
  ): OutputTransportMessageUrgentFrame {
    const reply = pyJsonDumps({
      jsonrpc: "2.0",
      id: rpcId,
      error: {
        code,
        message,
        data: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason,
            domain: "a2a-protocol.org",
          },
        ],
      },
    });
    return new OutputTransportMessageUrgentFrame({ message: { [_RAW]: reply } });
  }

  // ------------------------------------------------------------- frame builders

  #rpcResult(result: JsonDict, rpcId: string | null = null): string {
    return pyJsonDumps({
      jsonrpc: "2.0",
      id: rpcId !== null && rpcId !== undefined ? rpcId : _uuidHex(8),
      result,
    });
  }

  #message(data: JsonDict, eventType: string): JsonDict {
    return {
      messageId: `m-${_uuidHex(8)}`,
      contextId: this.#contextId,
      role: "ROLE_AGENT",
      parts: [{ data, mediaType: "application/json" }],
      extensions: [EXTENSION_URI],
      metadata: { [_EVENT_TYPE]: eventType },
    };
  }

  #artifact(
    parts: JsonDict[],
    eventType: string,
    append: boolean,
    last: boolean,
    artifactId: string | null = null,
  ): string {
    return this.#rpcResult({
      artifactUpdate: {
        taskId: this.#current().taskId,
        contextId: this.#contextId,
        artifact: {
          artifactId: artifactId || this.#current().artifactId,
          parts,
          metadata: { [_EVENT_TYPE]: eventType },
        },
        append,
        lastChunk: last,
      },
    });
  }

  #status(
    state: string,
    finish: Record<string, string> | null = null,
    error: JsonDict | null = null,
  ): string {
    // ISO 8601 with milliseconds, UTC: "2026-01-01T00:00:00.000Z".
    const status: JsonDict = { state, timestamp: new Date().toISOString() };
    if (_truthy(finish) || _truthy(error)) {
      const [data, eventType] = _truthy(finish) ? [{ finish }, "FINISH"] : [{ error }, "ERROR"];
      status.message = {
        messageId: `m-${_uuidHex(8)}`,
        role: "ROLE_AGENT",
        parts: [{ data, mediaType: "application/json" }],
        metadata: { [_EVENT_TYPE]: eventType },
      };
    }
    return this.#rpcResult({
      statusUpdate: {
        taskId: this.#current().taskId,
        contextId: this.#contextId,
        status,
      },
    });
  }

  /** A child span for one tool call, carrying its input and its result. */
  #toolSpan(tool: ToolCall, traceId: string, parentSpanId: string): JsonDict {
    const { name, id: toolId } = tool;

    const error = tool.error;
    const attributes = [
      _attr("gen_ai.operation.name", "execute_tool"),
      _attr("gen_ai.tool.name", name),
      _attr("aws.connect.span.message.tool_id", toolId),
      _attr("aws.connect.span.message.tool_type", "function"),
    ];
    let status: JsonDict = { code: 1 };
    if (error) {
      attributes.push(_attr("aws.connect.error.type", "TOOL_ERROR"));
      status = { code: 2, message: error };
    }
    return {
      traceId,
      spanId: _uuidHex(16),
      parentSpanId,
      name: `execute_tool ${name}`,
      kind: 3,
      startTimeUnixNano: String(tool.startNs),
      endTimeUnixNano: String(tool.endNs),
      attributes,
      events: [
        _messageEvent(
          "input",
          "TOOL_USE",
          "assistant",
          _jsonText(tool.arguments),
          tool.startNs,
          toolId,
        ),
        _messageEvent(
          "output",
          "TOOL_RESULT",
          "tool",
          _jsonText(tool.result),
          tool.endNs as bigint,
          toolId,
        ),
      ],
      status,
    };
  }

  #trace(
    userText: string,
    agentText: string,
    startNs: bigint,
    tools: ToolCall[] | null = null,
    error: JsonDict | null = null,
  ): string {
    const endNs = _timeNs();
    let traceId = _uuidHex(32);
    let parentSpanId: string | null = null;
    if (this.#traceparent) {
      const fields = this.#traceparent.split("-");
      if (fields.length >= 3) {
        traceId = fields[1] as string;
        parentSpanId = fields[2] as string;
      }
    }

    const agentName = this._params.agentName;
    const attributes = [
      _attr("gen_ai.agent.name", agentName),
      _attr("gen_ai.operation.name", "invoke_agent"),
    ];
    if (this._params.model) {
      attributes.push(_attr("gen_ai.request.model", this._params.model));
    }
    let status: JsonDict = { code: 1 };
    if (error !== null && _truthy(error)) {
      attributes.push(_attr("aws.connect.error.type", _pyStr(error.errorCategory)));
      status = { code: 2, message: _pyStr(error.errorReason) };
    }
    const span: JsonDict = {
      traceId,
      spanId: _uuidHex(16),
      name: `invoke_agent ${agentName}`,
      kind: 2,
      startTimeUnixNano: String(startNs),
      endTimeUnixNano: String(endNs),
      attributes,
      events: [
        _messageEvent("input", "TEXT_MESSAGE", "user", userText, startNs),
        _messageEvent("output", "TEXT_MESSAGE", "assistant", agentText, endNs),
      ],
      status,
    };
    if (parentSpanId) {
      span.parentSpanId = parentSpanId;
    }
    const spans = [
      span,
      ...(tools ?? []).map((tool) => this.#toolSpan(tool, traceId, span.spanId)),
    ];
    const tracingSpan = {
      otlp: {
        resourceSpans: [
          {
            resource: { attributes: [_attr("service.name", agentName)] },
            scopeSpans: [
              {
                scope: { name: "pipecat.amazon_connect", version: "1" },
                spans,
              },
            ],
          },
        ],
      },
    };
    return this.#artifact(
      [{ data: { tracingSpan }, mediaType: "application/json" }],
      "TRACING_SPAN",
      false,
      true,
      `trace-${_uuidHex(6)}`,
    );
  }
}
