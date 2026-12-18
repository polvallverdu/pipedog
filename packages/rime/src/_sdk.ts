// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause

/**
 * Interfaces for Rime's speech-to-text and Prism realtime client.
 *
 * Upstream imports these from `rimelabs_sdk` (a Python package, `rimelabs-sdk==0.1.0a31`).
 * There is no JavaScript counterpart: `@rimelabs/api` holds only the protocol messages. So this
 * file declares the part of the SDK's surface the ported services use, and the services take the
 * client as an injectable option. Nothing here talks to the network.
 *
 * PORTING: no default client is shipped; {@link createRimeClient} throws "not ported yet".
 */

// --- errors ---------------------------------------------------------------------------------

/** Stand-in for Python's `ValueError`: a rejected value, not a fault of the service. */
export class ValueError extends Error {
  override name = "ValueError";
}

/** Base class of the errors the Rime client raises. */
export class RimeError extends Error {
  override name = "RimeError";
  /** The request the error belongs to, if known. */
  requestId: string | null = null;
  /** The HTTP status of a refused request, if any. */
  statusCode: number | null = null;
  /** Seconds the service asked the caller to wait, if any. */
  retryAfterS: number | null = null;

  constructor(
    message?: string,
    options: {
      requestId?: string | null;
      statusCode?: number | null;
      retryAfterS?: number | null;
    } & ErrorOptions = {},
  ) {
    super(message, options);
    this.requestId = options.requestId ?? null;
    this.statusCode = options.statusCode ?? null;
    this.retryAfterS = options.retryAfterS ?? null;
  }
}

export class RimeAudioFormatError extends RimeError {
  override name = "RimeAudioFormatError";
}
export class RimeAuthenticationError extends RimeError {
  override name = "RimeAuthenticationError";
}
export class RimeBillingError extends RimeError {
  override name = "RimeBillingError";
}
export class RimeCancelledError extends RimeError {
  override name = "RimeCancelledError";
}
export class RimeInputError extends RimeError {
  override name = "RimeInputError";
}
export class RimePermissionError extends RimeError {
  override name = "RimePermissionError";
}
export class RimeResourceLimitError extends RimeError {
  override name = "RimeResourceLimitError";
}
export class RimeStreamError extends RimeError {
  override name = "RimeStreamError";
}
export class RimeTimeoutError extends RimeError {
  override name = "RimeTimeoutError";
}
export class RimeUnavailableError extends RimeError {
  override name = "RimeUnavailableError";
}

// --- speech-to-text -------------------------------------------------------------------------

export type TranscriptionMode = "written" | "verbatim";
export type TranscriptionOutputContract = "revised_hypotheses" | "append_fragments";

/** The PCM format of the audio streamed to Rime. */
export interface PCMFormat {
  sampleRate: 8000 | 16000 | 24000 | 48000;
  channels: number;
}

/** One update from a transcription stream. */
export interface TranscriptionUpdate {
  /** `"delta"` appends to the text so far, `"revision"` replaces it, `"final"` ends the stream. */
  kind: "delta" | "revision" | "final";
  text: string;
  language: string;
}

/** A transcription stream: an async iterable of updates, closed with `close()`. */
export interface RimeSTTStream extends AsyncIterable<TranscriptionUpdate> {
  close(): Promise<void>;
}

export interface RimeSTTStreamOptions {
  language: string;
  mode: TranscriptionMode;
  contextTerms: readonly string[];
  outputContract: TranscriptionOutputContract;
  inputFormat: PCMFormat;
}

/** The speech-to-text part of the client. */
export interface RimeSTTClient {
  /** Stream `audio` to Rime and return the transcription stream. */
  stream(audio: AsyncIterable<Uint8Array>, options: RimeSTTStreamOptions): RimeSTTStream;
}

// --- Prism realtime -------------------------------------------------------------------------

export interface ResponseRef {
  responseId: string;
}
export interface OutputRef {
  response: ResponseRef;
  itemId: string;
}
export interface ToolCallRef {
  responseId: string;
  callId: string;
}
export interface ResponseHold {
  release(): void;
}

export interface HistoryMessage {
  type: "message";
  role: "user" | "assistant" | "system";
  text: string;
}
export interface HistoryFunctionCall {
  type: "function_call";
  callId: string;
  name: string;
  arguments: string;
}
export interface HistoryFunctionResult {
  type: "function_call_result";
  callId: string;
  output: string;
}
export type HistoryItem = HistoryMessage | HistoryFunctionCall | HistoryFunctionResult;

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** The filler Prism says while the tool runs. */
  prismFiller?: PrismFiller | null;
}

/** A filler Prism says while a tool runs. */
export class PrismFiller {
  [key: string]: unknown;

  constructor(options: Record<string, unknown> = {}) {
    Object.assign(this, options);
  }
}

/** The history capacity policy of a conversation. */
export interface Truncation {
  [key: string]: unknown;
}

export interface TurnDetectionOptions {
  interruptMinWords?: number | null;
  interruptPhrases?: readonly string[] | null;
  acknowledgmentPhrases?: readonly string[] | null;
  [key: string]: unknown;
}

/** SDK server turn detection settings, such as eagerness and interruption rules. */
export class TurnDetection {
  [key: string]: unknown;
  interruptMinWords: number | null;
  interruptPhrases: readonly string[] | null;
  acknowledgmentPhrases: readonly string[] | null;

  constructor(options: TurnDetectionOptions = {}) {
    Object.assign(this, options);
    this.interruptMinWords = options.interruptMinWords ?? null;
    this.interruptPhrases = options.interruptPhrases ?? null;
    this.acknowledgmentPhrases = options.acknowledgmentPhrases ?? null;
  }
}

/** A sparse update of the server's interruption rules. */
export class TurnDetectionUpdate {
  interruptMinWords: number | null;
  interruptPhrases: readonly string[] | null;
  acknowledgmentPhrases: readonly string[] | null;

  /** @throws RimeInputError For a value the SDK refuses. */
  constructor(options: TurnDetectionOptions = {}) {
    const words = options.interruptMinWords ?? null;
    if (words !== null && (!Number.isInteger(words) || words < 1 || words > 10)) {
      throw new RimeInputError("interrupt_min_words must be an integer from 1 to 10");
    }
    for (const [name, value] of [
      ["interrupt_phrases", options.interruptPhrases],
      ["acknowledgment_phrases", options.acknowledgmentPhrases],
    ] as const) {
      if (value != null && (!Array.isArray(value) || value.some((x) => typeof x !== "string"))) {
        throw new RimeInputError(`${name} must be a list of strings`);
      }
    }
    this.interruptMinWords = words;
    this.interruptPhrases = options.interruptPhrases ?? null;
    this.acknowledgmentPhrases = options.acknowledgmentPhrases ?? null;
  }
}

/** SDK connection, readiness and acknowledgment limits, in seconds. */
export class RealtimeTimeouts {
  [key: string]: unknown;

  constructor(options: Record<string, unknown> = {}) {
    Object.assign(this, options);
  }
}

/** Raised when a request is not admitted before its deadline. */
export class RealtimeAdmissionTimeout extends RimeError {
  override name = "RealtimeAdmissionTimeout";
}

/** The format of an audio chunk. */
export interface AudioFormat {
  sampleRate: number;
  channels: number;
}

/** A chunk of microphone audio. */
export interface AudioChunk {
  data: Uint8Array;
  format?: AudioFormat;
}

/** A provider fault delivered on a session. */
export interface Fault {
  scope: string;
  code?: string;
  message?: string;
  requestId?: string | null;
  callIds?: readonly string[];
  [key: string]: unknown;
}

/** The model asked for a tool call. */
export class ToolCall {
  call!: ToolCallRef;
  name = "";
  arguments: Record<string, unknown> = {};
}
/** A response began. */
export class ResponseStarted {
  response!: ResponseRef;
  parent: ResponseRef | null = null;
  cause: string | null = null;
  inputItemIds: readonly string[] = [];
  settingsRevision: number | null = null;
  metadata: Record<string, string> = {};
  instructionItemId: string | null = null;
}
export interface SessionInfo {
  requestId: string | null;
  settingsRevision: number | null;
  [key: string]: unknown;
}
export interface PlaybackFinished {
  response: ResponseRef;
  playedMs: number;
}
export interface PlaybackInterrupted {
  output: OutputRef;
  audioEndMs: number;
}

// Session events. The service tells them apart with `instanceof`.
export class SpeechStarted {}
export class SpeechStopped {}
export class TranscriptDelta {
  itemId!: string;
  delta = "";
  /** A full transcript that replaces the partial text, revisions included. */
  transcript: string | null = null;
}
export class TranscriptFinal {
  itemId!: string;
  text = "";
}
export class TranscriptFailed {
  itemId!: string;
  error!: Fault;
}
export class ResponseAbandoned {
  response!: ResponseRef;
}
export class MessageStarted {
  output!: OutputRef;
}
export class TextDelta {
  output!: OutputRef;
  delta = "";
}
export class TextDone {
  output!: OutputRef;
  text = "";
}
export class AudioDelta {
  output!: OutputRef;
  audio!: { data: Uint8Array; format: AudioFormat };
}
export class AudioDone {
  output!: OutputRef;
}
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}
export class ResponseEnded {
  response!: ResponseRef;
  usage: Usage | null = null;
}
export class FaultEvent {
  error!: Fault;
}

export type SessionPayload =
  | SpeechStarted
  | SpeechStopped
  | TranscriptDelta
  | TranscriptFinal
  | TranscriptFailed
  | ResponseStarted
  | ResponseAbandoned
  | MessageStarted
  | TextDelta
  | TextDone
  | AudioDelta
  | AudioDone
  | ToolCall
  | ResponseEnded
  | FaultEvent;

export interface SessionEvent {
  payload: SessionPayload;
}

/** What `RealtimeSession.update()` can change. */
export interface SessionUpdate {
  instructions?: string;
  voice?: string | null;
  interruptOnSpeech?: boolean;
  truncation?: Truncation | null;
  speed?: number | null;
  tools?: ToolDefinition[];
  turnDetection?: TurnDetectionUpdate;
}

/** Raised for a fault the realtime service reports; `fault.scope` is `"event"` or wider. */
export class RimeRealtimeError extends RimeError {
  override name = "RimeRealtimeError";
  fault: Fault;

  constructor(message: string, fault: Fault) {
    super(message);
    this.fault = fault;
  }
}

/** One open Prism conversation. */
export interface RealtimeSession {
  /** Acknowledged session information. */
  readonly info: SessionInfo;
  readonly events: AsyncIterable<SessionEvent>;
  update(options: SessionUpdate): Promise<SessionInfo>;
  setResponseMetadata(metadata: Record<string, string>): Promise<void>;
  createItem(item: HistoryItem): Promise<unknown>;
  submitToolResult(call: ToolCallRef, output: string): Promise<void>;
  sendAudio(chunk: AudioChunk): Promise<void>;
  requestReply(options: {
    instruction?: string | null;
    toolCall?: ToolCallRef | null;
  }): Promise<ResponseRef>;
  continueReply(parent: ResponseRef): Promise<ResponseRef>;
  cancel(ref: ResponseRef): Promise<void>;
  holdResponse(response: ResponseRef): ResponseHold;
  reportPlayback(event: PlaybackFinished | PlaybackInterrupted): Promise<void>;
}

/** An unopened connection: entering it yields the session, exiting it closes the session. */
export interface RealtimeConnection {
  enter(): Promise<RealtimeSession>;
  exit(): Promise<void>;
}

export interface RimeRealtimeClient {
  connect(settings: Record<string, unknown>): RealtimeConnection;
}

/** The Rime client. */
export interface Rime {
  stt: RimeSTTClient;
  realtime: RimeRealtimeClient;
  close(): Promise<void>;
}

export interface RimeClientOptions {
  apiKey?: string | null;
}

/**
 * Create the Rime client. Upstream's `Rime(api_key=...)`.
 *
 * PORTING: stub. Pass your own `Rime` implementation to the services instead.
 */
export function createRimeClient(_options: RimeClientOptions = {}): Rime {
  throw new Error("not ported yet: the rimelabs_sdk client has no JavaScript counterpart");
}
