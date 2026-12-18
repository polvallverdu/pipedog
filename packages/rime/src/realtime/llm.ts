// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/rime/realtime/llm.py

/**
 * Rime Prism conversations through Pipecat's standard realtime frame interface.
 *
 * Porting notes:
 * - The Rime SDK (`rimelabs_sdk`) has no JavaScript counterpart. The service talks to the
 *   interfaces in `../_sdk.ts` and takes the client as the `client` option; without one,
 *   `createRimeClient()` throws "not ported yet".
 * - `connect()` is an async context manager upstream; `_conversation.ts` takes the body as a
 *   callback instead. The connection task runs that body and holds the connection open until
 *   it is cancelled, which is what closes it.
 * - Settings fields and SDK members are camelCase (`interrupt_on_speech` is `interruptOnSpeech`);
 *   the `response_metadata` and `provider_request_id` keys that reach the wire or frame metadata
 *   are unchanged.
 * - `numpy` channel mixing is done on an `Int16Array`.
 */

import {
  abortable,
  CancelledError,
  currentTask,
  Event,
  Lock,
  monotonic,
  Queue,
  QueueFull,
  rethrowIfCancelled,
  shield,
  sleep,
  type Task,
  TimeoutError,
  timeout,
} from "@pipedog/asyncio";
import { createStreamResampler } from "@pipedog/core/audio/utils";
import {
  BotStoppedSpeakingFrame,
  type CancelFrame,
  type EndFrame,
  type Frame,
  FunctionCallCancelFrame,
  FunctionCallFromLLM,
  FunctionCallResultFrame,
  InputAudioRawFrame,
  InputImageRawFrame,
  InterimTranscriptionFrame,
  InterruptionFrame,
  LLMContextFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMMessagesAppendFrame,
  LLMServiceMetadataFrame,
  LLMSetToolChoiceFrame,
  LLMSetToolsFrame,
  LLMTextFrame,
  LLMUpdateSettingsFrame,
  ProposedUserStartedSpeakingFrame,
  ProposedUserStoppedSpeakingFrame,
  type StartFrame,
  TranscriptionFrame,
  TTSAudioRawFrame,
  TTSStartedFrame,
  TTSStoppedFrame,
  TTSTextFrame,
} from "@pipedog/core/frames/frames";
import { LLMTokenUsage } from "@pipedog/core/metrics/metrics";
import * as asyncToolMessages from "@pipedog/core/processors/aggregators/async_tool_messages";
import type { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { FrameDirection } from "@pipedog/core/processors/frame_processor";
import { LLMService, type LLMServiceOptions } from "@pipedog/core/services/llm_service";
import {
  LLMSettings,
  type LLMSettingsOptions,
  settingsValuesEqual,
} from "@pipedog/core/services/settings";
import { ExternalUserTurnStrategies } from "@pipedog/core/turns/user_turn_strategies";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps } from "@pipedog/core/utils/py_json";
import { TextType } from "@pipedog/core/utils/text/base_text_aggregator";
import { timeNowIso8601 } from "@pipedog/core/utils/time";
import { assertGiven, isGiven, NOT_GIVEN, type NotGiven } from "@pipedog/core/utils/types";
import {
  type AudioChunk,
  AudioDelta,
  AudioDone,
  createRimeClient,
  type Fault,
  FaultEvent,
  MessageStarted,
  PrismFiller,
  RealtimeAdmissionTimeout,
  type RealtimeSession,
  RealtimeTimeouts,
  ResponseAbandoned,
  ResponseEnded,
  type ResponseRef,
  ResponseStarted,
  type Rime,
  RimeInputError,
  RimeRealtimeError,
  type SessionEvent,
  type SessionInfo,
  SpeechStarted,
  SpeechStopped,
  TextDelta,
  TextDone,
  ToolCall,
  type ToolCallRef,
  type ToolDefinition,
  TranscriptDelta,
  TranscriptFailed,
  TranscriptFinal,
  type Truncation,
  TurnDetection,
  TurnDetectionUpdate,
} from "../_sdk.ts";
import { RimeRealtimeLLMAdapter, ValueError } from "./_adapter.ts";
import {
  Conversation,
  connect,
  Output,
  type Output as OutputType,
  type Response as ResponseType,
  RimeStartupParams,
  Tool,
} from "./_conversation.ts";
import { History, PrismHistoryUpdateError } from "./_history.ts";
import { DiscardPlayback } from "./_playback.ts";

type Dict = Record<string, unknown>;

class ConnectionError extends Error {
  override name = "ConnectionError";
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Python's `len(text)`: code points, not UTF-16 units. */
function pyLen(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

/** `copy.deepcopy` for messages and other plain data. */
function deepCopy<T>(value: T, memo = new Map<unknown, unknown>()): T {
  if (value === null || typeof value !== "object") return value;
  if (memo.has(value)) return memo.get(value) as T;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    memo.set(value, out);
    for (const v of value) out.push(deepCopy(v, memo));
    return out as T;
  }
  if (value instanceof Map) {
    const out = new Map();
    memo.set(value, out);
    for (const [k, v] of value) out.set(deepCopy(k, memo), deepCopy(v, memo));
    return out as T;
  }
  if (value instanceof Set) {
    const out = new Set();
    memo.set(value, out);
    for (const v of value) out.add(deepCopy(v, memo));
    return out as T;
  }
  if (value instanceof Date) return new Date(value.getTime()) as T;
  if (ArrayBuffer.isView(value)) return (value as unknown as { slice(): T }).slice();
  const out = Object.create(Object.getPrototypeOf(value)) as Dict;
  memo.set(value, out);
  for (const [k, v] of Object.entries(value)) out[k] = deepCopy(v, memo);
  return out as T;
}

/** An error from a provider fault, as the SDK raises it. */
function faultError(fault: Fault): RimeRealtimeError {
  return new RimeRealtimeError(fault.message ?? fault.code ?? "Prism fault", fault);
}

export interface RimeRealtimeSettingsOptions extends LLMSettingsOptions {
  tools?: unknown;
  voice?: string | null | NotGiven;
  interruptOnSpeech?: boolean | NotGiven;
  toolFillers?: Record<string, PrismFiller> | NotGiven;
  truncation?: Truncation | null | NotGiven;
  responseMetadata?: Record<string, string> | null | NotGiven;
  speed?: number | null | NotGiven;
  interruptMinWords?: number | null | NotGiven;
  interruptPhrases?: string[] | null | NotGiven;
  acknowledgmentPhrases?: string[] | null | NotGiven;
}

/**
 * Prism configuration and sparse settings deltas.
 *
 * - `tools`: advertised tools. An empty list removes all tools.
 * - `voice`: Prism voice.
 * - `interruptOnSpeech`: server interruption setting. Local turn strategies
 *   control Pipecat interruptions independently.
 * - `toolFillers`: SDK fillers keyed by the resulting tool names.
 * - `truncation`: future model history capacity policy.
 * - `responseMetadata`: labels applied through a separate SDK operation.
 * - `speed`: speech speed from 0.85 to 1.3. `null` uses the server default.
 * - `interruptMinWords`: words, from 1 to 10, the user says over a reply
 *   before Prism interrupts it. `null` uses the server default.
 * - `interruptPhrases`: phrases that interrupt a reply regardless of
 *   `interruptMinWords`. An empty list clears them.
 * - `acknowledgmentPhrases`: phrases, such as "uh huh", that do not
 *   interrupt a reply. An empty list clears them.
 */
export class RimeRealtimeSettings extends LLMSettings {
  tools: unknown = NOT_GIVEN;
  voice: string | null | NotGiven = NOT_GIVEN;
  interruptOnSpeech: boolean | NotGiven = NOT_GIVEN;
  toolFillers: Record<string, PrismFiller> | NotGiven = NOT_GIVEN;
  truncation: Truncation | null | NotGiven = NOT_GIVEN;
  responseMetadata: Record<string, string> | null | NotGiven = NOT_GIVEN;
  speed: number | null | NotGiven = NOT_GIVEN;
  interruptMinWords: number | null | NotGiven = NOT_GIVEN;
  interruptPhrases: string[] | null | NotGiven = NOT_GIVEN;
  acknowledgmentPhrases: string[] | null | NotGiven = NOT_GIVEN;

  constructor(options: RimeRealtimeSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

const INTERRUPTION_RULES = ["interruptMinWords", "interruptPhrases", "acknowledgmentPhrases"];
// Settings sent to Prism under the same value, by their SDK names.
const SESSION_FIELDS: readonly (readonly [string, string])[] = [
  ["voice", "voice"],
  ["interruptOnSpeech", "interruptOnSpeech"],
  ["truncation", "truncation"],
  ["speed", "speed"],
];
// Settings an update can't set to None, which the SDK reads as keeping the value.
const REQUIRED_FIELDS = [
  "systemInstruction",
  ...SESSION_FIELDS.map(([name]) => name),
  ...INTERRUPTION_RULES,
];

// The SDK refuses more than 128 pending operations of its own.
const MAX_PENDING_OPERATIONS = 128;
// 20 s of 48 kHz mono PCM16 waiting to be sent.
const MAX_INPUT_AUDIO_BYTES = 1_920_000;
const SHUTDOWN_TIMEOUT_S = 5.0;

const SUPPORTED_SETTINGS = new Set([
  "model",
  "systemInstruction",
  "tools",
  "voice",
  "interruptOnSpeech",
  "toolFillers",
  "truncation",
  "responseMetadata",
  "speed",
  ...INTERRUPTION_RULES,
  "filterIncompleteUserTurns",
  "useProviderThinkingDefault",
  "extensions",
]);

function settingValue(settings: object, name: string): unknown {
  return (settings as Dict)[name];
}

function interruptionRules(settings: object, names: readonly string[]): TurnDetectionUpdate {
  const rules: Dict = {};
  for (const name of names) {
    const value = settingValue(settings, name);
    if (value !== null && isGiven(value)) rules[name] = value;
  }
  try {
    return new TurnDetectionUpdate(rules);
  } catch (error) {
    rethrowIfCancelled(error);
    if (error instanceof RimeInputError) throw new ValueError(error.message);
    throw error;
  }
}

function validateSettings(settings: RimeRealtimeSettings): void {
  for (const [name, value] of Object.entries(settings.givenFields())) {
    if (!SUPPORTED_SETTINGS.has(name) && value !== null) {
      throw new ValueError(`Prism does not support setting ${name}`);
    }
  }
  if (
    settings.model !== "prism" ||
    (isGiven(settings.filterIncompleteUserTurns) && settings.filterIncompleteUserTurns)
  ) {
    throw new ValueError("Prism requires its own model and server turn detection");
  }
  if (settings.systemInstruction !== null && typeof settings.systemInstruction !== "string") {
    throw new ValueError("Prism instructions must be a string");
  }
  if (typeof settings.interruptOnSpeech !== "boolean") {
    throw new ValueError("interrupt_on_speech must be a boolean");
  }
  const speed = settings.speed;
  if (speed !== null && (typeof speed !== "number" || !(speed >= 0.85 && speed <= 1.3))) {
    throw new ValueError("Prism speed must be a number from 0.85 to 1.3");
  }
  interruptionRules(settings, INTERRUPTION_RULES);
}

export interface OperationOptions {
  append?: unknown[] | null;
  tools?: unknown;
  toolChoice?: unknown;
  delta?: LLMSettings | null;
  runLlm?: boolean;
  audioResponse?: boolean;
  tool?: Tool | null;
  toolOutput?: string;
  toolFinal?: boolean;
  toolMessage?: string;
  answerable?: boolean;
  answersContent?: boolean;
}

class Operation {
  append: unknown[] | null;
  tools: unknown;
  toolChoice: unknown;
  delta: LLMSettings | null;
  runLlm: boolean;
  audioResponse: boolean;
  tool: Tool | null;
  toolOutput: string;
  toolFinal: boolean;
  /** The async-tool message that settles the call after progress was written. */
  toolMessage: string;
  /** The write is content a reply can answer: appended messages or a tool update. */
  answerable: boolean;
  /**
   * The reply answers earlier content and is skipped if none since the last
   * reply was written.
   */
  answersContent: boolean;

  constructor(options: OperationOptions = {}) {
    this.append = options.append ?? null;
    this.tools = options.tools === undefined ? NOT_GIVEN : options.tools;
    this.toolChoice = options.toolChoice === undefined ? NOT_GIVEN : options.toolChoice;
    this.delta = options.delta ?? null;
    this.runLlm = options.runLlm ?? false;
    this.audioResponse = options.audioResponse ?? true;
    this.tool = options.tool ?? null;
    this.toolOutput = options.toolOutput ?? "";
    this.toolFinal = options.toolFinal ?? false;
    this.toolMessage = options.toolMessage ?? "";
    this.answerable = options.answerable ?? false;
    this.answersContent = options.answersContent ?? false;
  }
}

export interface RimeRealtimeLLMServiceOptions extends LLMServiceOptions {
  /** Optional caller-owned SDK client. */
  client?: Rime | null;
  /** Optional SDK-validated Prism WebSocket endpoint. */
  endpoint?: string | null;
  /** Initial settings and advertised tools. */
  settings?: RimeRealtimeSettings | null;
  /**
   * SDK server turn settings for the opening, such as eagerness and the end-of-turn
   * silence floor. Its interruption rules may instead be given in `settings`, which
   * can also change them later.
   */
  turnDetection?: TurnDetection | null;
  /** SDK connection, readiness, and acknowledgment limits. */
  timeouts?: RealtimeTimeouts | null;
  /** Requested provider correlation ID. */
  requestId?: string | null;
  /** Bounded connection retry policy. */
  startup?: RimeStartupParams | null;
  /** Estimated normal output or discard all audio with zero-played receipts. */
  playback?: "estimated" | "discard";
}

/**
 * One Prism conversation using standard context aggregators and transports.
 *
 * Use it with `LLMContextAggregatorPair`. The first context frame opens the
 * conversation with the context's messages and starts a reply. Messages from an
 * `LLMMessagesAppendFrame` are added to Prism history as they arrive; with
 * `runLlm: true`, Prism replies when the assistant aggregator asks for a
 * response, unless a Prism response that started after the write already took
 * them in. The service only appends to Prism history: replacing or transforming
 * context messages mid-conversation does not change it, and an `LLMRunFrame` or
 * a replacement with `runLlm: true` after the opening starts no reply. Use
 * `new LLMMessagesAppendFrame({ messages, runLlm: true })` to ask for one.
 * Rejected provider writes do not roll back the local context.
 *
 * Tool results reach Prism as they are produced. An intermediate result is a
 * history message beside the call, which stays open until its final result
 * is submitted. Prism answers results when the assistant aggregator asks for
 * a response, continuing the tool round when it is still current. Prism
 * mentions an async call's result that arrives after its round closed only
 * when asked, so the service asks for a reply that reports it.
 *
 * Playback positions are estimates and completion receipts are not sent.
 * Speech hints do not change output volume.
 *
 * Use one instance per conversation. An injected client remains caller-owned.
 * There is no automatic reconnect or replay. Start a fresh instance with known
 * valid, completed history after an unknown or partially applied operation.
 *
 * Events:
 * - on_session_updated: acknowledged SDK session information.
 * - on_rime_event: SDK events, including provider diagnostics.
 */
export class RimeRealtimeLLMService extends LLMService<RimeRealtimeLLMAdapter> {
  static Settings = RimeRealtimeSettings;
  declare protected _settings: RimeRealtimeSettings;

  protected _startup: RimeStartupParams;
  protected _playbackMode: "estimated" | "discard";
  protected _playback: DiscardPlayback | null = null;
  protected _conversation = new Conversation();
  protected _toolChoice: string = "auto";
  protected _replyOwed = false;
  protected _owedAudioResponse = true;
  protected _writesUnwritten = 0;
  protected _contentWritten = false;
  /** Calls whose final results were written since the last reply. */
  protected _owedCalls: Tool[] = [];
  protected _earlyAppends: unknown[][] = [];
  protected _interruptionEpoch = 0;
  protected _replyEpoch = 0;
  protected _responseSeen = new Event();
  protected _requestPending = false;
  protected _admittedResponse: ResponseType | null = null;
  protected _client: Rime | null;
  protected _ownsClient: boolean;
  protected _endpoint: string | null;
  protected _turnDetection: TurnDetection | null;
  protected _timeouts: RealtimeTimeouts;
  protected _requestId: string | null;
  protected _shutdownTimeout = SHUTDOWN_TIMEOUT_S;
  protected _pendingAudioBytes = 0;
  protected _convertedInputRate: number | null = null;
  protected _inputResampler = createStreamResampler({ clearAfterSecs: null });
  protected _controls = new Queue<Operation>(MAX_PENDING_OPERATIONS);
  // Bounded by MAX_INPUT_AUDIO_BYTES.
  protected _audio = new Queue<InputAudioRawFrame>();
  protected _ready = new Event();
  protected _closing = false;
  protected _failure: unknown = null;
  protected _session: RealtimeSession | null = null;
  protected _connectionTask: Task<unknown> | null = null;
  protected _tasks: Task<unknown>[] = [];
  protected _requests = new Set<Task<unknown>>();
  protected _context: LLMContext | null = null;
  /** The instructions and tools Prism last accepted. */
  protected _prismInstructions: string | null = null;
  protected _prismTools: ToolDefinition[] = [];
  protected _history: History | null = null;
  protected _transcripts = new Map<string, string>();
  protected _replyLock = new Lock();
  protected _replyAudioResponse = true;
  /** The requested reply reports a late tool result and survives interruptions. */
  protected _replyReports = false;
  /** Audio outputs in the order the transport plays them; the first is playing. */
  protected _playing: OutputType[] = [];

  /**
   * Configure the SDK connection and bounded background work.
   *
   * @param options See `RimeRealtimeLLMServiceOptions`; the rest is passed to `LLMService`.
   */
  constructor(options: RimeRealtimeLLMServiceOptions = {}) {
    if (options.turnDetection != null && !(options.turnDetection instanceof TurnDetection)) {
      throw new ValueError("Prism requires SDK server turn detection");
    }
    const given = new Set([
      "extra",
      "model",
      "filterIncompleteUserTurns",
      "useProviderThinkingDefault",
      "extensions",
    ]);
    const unset: Dict = {};
    for (const name of Object.keys(new LLMSettings())) {
      if (!given.has(name)) unset[name] = null;
    }
    const defaultSettings = new RimeRealtimeSettings({
      ...unset,
      model: "prism",
      filterIncompleteUserTurns: false,
      useProviderThinkingDefault: false,
      tools: null,
      voice: null,
      interruptOnSpeech: true,
      toolFillers: {},
      truncation: null,
      responseMetadata: null,
      speed: null,
      interruptMinWords: null,
      interruptPhrases: null,
      acknowledgmentPhrases: null,
    });
    if (options.settings != null) {
      defaultSettings.applyUpdate(options.settings.copy());
    }
    const turnDetection = options.turnDetection ?? null;
    if (turnDetection !== null) {
      for (const name of INTERRUPTION_RULES) {
        const value = settingValue(turnDetection, name);
        if (value === null || value === undefined) continue;
        if (settingValue(defaultSettings, name) !== null) {
          throw new ValueError(`Set ${name} in turn_detection or settings, not both`);
        }
        (defaultSettings as unknown as Dict)[name] = Array.isArray(value) ? [...value] : value;
      }
    }
    validateSettings(defaultSettings);
    super({ ...options, settings: defaultSettings });
    const playback = options.playback ?? "estimated";
    if (playback !== "estimated" && playback !== "discard") {
      throw new ValueError("playback must be estimated or discard");
    }
    this._startup = options.startup ?? new RimeStartupParams();
    this._playbackMode = playback;
    this._client = options.client ?? null;
    this._ownsClient = this._client === null;
    this._endpoint = options.endpoint ?? null;
    this._turnDetection = turnDetection;
    this._timeouts = options.timeouts ?? new RealtimeTimeouts();
    this._requestId = options.requestId ?? null;
    for (const event of ["on_session_updated", "on_rime_event"]) {
      this._registerEventHandler(event);
    }
  }

  protected get _responses(): Map<string, ResponseType> {
    return this._conversation.responses;
  }

  protected get _calls(): Map<string, Tool> {
    return this._conversation.calls;
  }

  static override _resolveAdapterClass() {
    return RimeRealtimeLLMAdapter;
  }

  protected get _sdk(): RealtimeSession {
    if (this._session === null) {
      throw new Error("Prism session is not open");
    }
    return this._session;
  }

  protected get _ledger(): History {
    if (this._history === null) {
      throw new Error("Prism history is not initialized");
    }
    return this._history;
  }

  /** Acknowledged session information, including the provider request ID. */
  get sessionInfo(): SessionInfo | null {
    return this._session ? this._sdk.info : null;
  }

  /**
   * Intermediate results reach Prism as history messages beside the open call.
   *
   * Prism keeps one result per call, so only the final result answers it.
   */
  override get acceptsIntermediateFunctionCallResults(): boolean {
    return true;
  }

  /** Emit standard turn-to-first-output metrics. */
  override canGenerateMetrics(): boolean {
    return true;
  }

  /** Use the existing realtime aggregation and external turn strategies. */
  override serviceMetadataFrame(): LLMServiceMetadataFrame {
    return new LLMServiceMetadataFrame({
      serviceName: this.name,
      isRealtimeService: true,
      userTurnStrategies: new ExternalUserTurnStrategies(),
    });
  }

  protected override _serviceTools(): ReturnType<LLMService["_serviceTools"]> {
    const tools = this._settings.tools;
    return (isGiven(tools) ? tools : null) as ReturnType<LLMService["_serviceTools"]>;
  }

  protected _validateSettings(settings: RimeRealtimeSettings): void {
    validateSettings(settings);
  }

  protected static _interruptionRules(
    settings: RimeRealtimeSettings,
    names: readonly string[],
  ): TurnDetectionUpdate {
    return interruptionRules(settings, names);
  }

  protected _sdkTools(settings: RimeRealtimeSettings): ToolDefinition[] {
    const tools = this._adapter.tools(settings.tools);
    const fillers = settings.toolFillers;
    if (
      !isGiven(fillers) ||
      fillers === null ||
      typeof fillers !== "object" ||
      Array.isArray(fillers)
    ) {
      throw new ValueError("Prism fillers must name advertised tools");
    }
    if (Object.values(fillers).some((filler) => !(filler instanceof PrismFiller))) {
      throw new ValueError("Prism fillers must be SDK PrismFiller values");
    }
    return tools.map((tool) => ({
      ...tool,
      prismFiller: Object.hasOwn(fillers, tool.name) ? (fillers[tool.name] as PrismFiller) : null,
    }));
  }

  /** Start independent control and audio consumers. */
  override async start(frame: StartFrame): Promise<void> {
    await super.start(frame);
    for (const run of [() => this._controlLoop(), () => this._audioLoop()]) {
      this._tasks.push(this.createTask(run));
    }
  }

  protected _bindContext(context: LLMContext): void {
    if (this._context !== null && context !== this._context) {
      throw new ValueError("A Prism conversation requires one shared LLMContext");
    }
    this._context = context;
    if (this._connectionTask === null) {
      this._connectionTask = this.createTask(() => this._open(), "open");
    }
  }

  protected _openingTurnDetection(): TurnDetection | null {
    const rules = interruptionRules(this._settings, INTERRUPTION_RULES);
    const given: Dict = {};
    for (const name of INTERRUPTION_RULES) {
      const value = settingValue(rules, name);
      if (value !== null && value !== undefined) given[name] = value;
    }
    if (Object.keys(given).length === 0) {
      return this._turnDetection;
    }
    return new TurnDetection({ ...(this._turnDetection ?? new TurnDetection()), ...given });
  }

  protected async _open(): Promise<void> {
    try {
      if (this._client === null) {
        this._client = createRimeClient();
      }
      this._syncRegisteredToolHandlers(this._settings.tools);
      const [instructions, tools] = this._prismView();
      await connect(
        this._client,
        this._startup,
        {
          endpoint: this._endpoint,
          instructions,
          voice: assertGiven(this._settings.voice),
          tools,
          interruptOnSpeech: assertGiven(this._settings.interruptOnSpeech),
          turnDetection: this._openingTurnDetection(),
          speed: assertGiven(this._settings.speed),
          timeouts: this._timeouts,
          requestId: this._requestId,
          responseMetadata: assertGiven(this._settings.responseMetadata),
          truncation: assertGiven(this._settings.truncation),
        },
        async (session) => {
          // Upstream keeps the entered connection open after a failure here, until close.
          try {
            this._session = session;
            this._prismInstructions = instructions;
            this._prismTools = tools;
            this._history = new History(session);
            if (this._playbackMode === "discard") {
              this._playback = new DiscardPlayback(session);
            }
            this._tasks.push(this.createTask(() => this._eventLoop()));
            await this._callEventHandler("on_session_updated", this._sdk.info);
          } catch (error) {
            rethrowIfCancelled(error);
            await this._fail(error);
          } finally {
            this._ready.set();
          }
          // The connection stays open until this task is cancelled at close.
          await new Event().wait();
        },
      );
    } catch (error) {
      rethrowIfCancelled(error);
      await this._fail(error);
    } finally {
      this._ready.set();
    }
  }

  protected async _enqueue(operation: Operation): Promise<void> {
    if (this._closing || !this.isUsable) {
      return;
    }
    try {
      this._controls.putNowait(operation);
    } catch (error) {
      if (error instanceof QueueFull) {
        await this._fail(new Error("Prism pending operation limit exceeded"));
      } else {
        throw error;
      }
    }
  }

  /** Queue network work without holding up audio and control frames. */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    try {
      await super.processFrame(frame, direction);
      if (frame instanceof LLMContextFrame) {
        await this._handleContext(frame, direction);
      } else if (frame instanceof LLMMessagesAppendFrame) {
        if (this._context === null) {
          // The assistant aggregator adds these to the context, which
          // may happen after the opening context frame is read.
          this._earlyAppends.push(frame.messages as unknown[]);
        } else {
          await this._enqueue(
            new Operation({ append: deepCopy(frame.messages as unknown[]), answerable: true }),
          );
          this._writesUnwritten += 1;
          this._replyOwed = true;
          // Output settings apply to the reply as of the append.
          this._owedAudioResponse = !this._skipTts;
        }
        await this.pushFrame(frame, direction);
      } else if (frame instanceof LLMSetToolChoiceFrame) {
        await this._enqueue(new Operation({ toolChoice: frame.toolChoice }));
        await this.pushFrame(frame, direction);
      } else if (frame instanceof LLMUpdateSettingsFrame) {
        // LLMService passes it to _updateSettings or pushes it on.
      } else if (frame instanceof LLMSetToolsFrame) {
        await this._enqueue(
          new Operation({ delta: new RimeRealtimeSettings({ tools: frame.tools }) }),
        );
        await this.pushFrame(frame, direction);
      } else if (frame instanceof InputAudioRawFrame) {
        if (!this._closing && this.isUsable) {
          this._pendingAudioBytes += frame.audio.length;
          if (this._pendingAudioBytes > MAX_INPUT_AUDIO_BYTES) {
            this._pendingAudioBytes -= frame.audio.length;
            await this._fail(new Error("Prism microphone buffer limit exceeded"));
          } else {
            this._audio.putNowait(frame);
          }
        }
        await this.pushFrame(frame, direction);
      } else if (frame instanceof BotStoppedSpeakingFrame) {
        // Stops name no output but arrive in playback order, one per
        // output. A stop while the oldest output still streams is a
        // pause in it.
        if (this._playing.length > 0 && (this._playing[0] as OutputType).closed) {
          this._playing.shift();
          if (this._playing.length > 0) {
            (this._playing[0] as OutputType).startedAt = monotonic();
          }
        }
        await this.pushFrame(frame, direction);
      } else if (frame instanceof InterruptionFrame) {
        this._interruptionEpoch += 1;
        // The assistant aggregator drops a held reply request on interruption.
        this._replyOwed = false;
        this._contentWritten = false;
        this._settleOwedCalls();
        const playing = this._playing[0] ?? null;
        this._playing = [];
        this._spawnRequest(() => this._interrupt(playing));
        await this.pushFrame(frame, direction);
      } else if (frame instanceof InputImageRawFrame) {
        await this.pushError("Prism does not support images or video");
      } else {
        await this.pushFrame(frame, direction);
      }
    } catch (error) {
      rethrowIfCancelled(error);
      await this._operationError(error);
    }
  }

  protected async _handleContext(frame: LLMContextFrame, direction: FrameDirection): Promise<void> {
    const initial = this._context === null;
    this._bindContext(frame.context);
    let append: unknown[] | null;
    let runLlm: boolean;
    let audioResponse: boolean;
    if (initial) {
      // The opening context becomes the conversation's history, followed
      // by earlier appends the assistant aggregator has not added yet.
      const messages = frame.context.getMessages() as unknown[];
      const present = new Set<unknown>(messages);
      const missing = this._earlyAppends.flatMap((batch) =>
        batch.filter((message) => !present.has(message)),
      );
      this._earlyAppends = [];
      append = deepCopy([...messages, ...missing]);
      runLlm = true;
      audioResponse = !this._skipTts;
    } else {
      // Appended messages and tool results are already in Prism. A context
      // frame travelling upstream comes from the assistant aggregator,
      // asking for a reply to them.
      append = null;
      runLlm = direction === FrameDirection.UPSTREAM && this._replyOwed;
      audioResponse = this._owedAudioResponse;
    }
    if (runLlm && !initial) {
      this._replyOwed = false;
    }
    await this._enqueue(
      new Operation({
        append,
        tools: frame.context.tools,
        toolChoice: frame.context.toolChoice,
        runLlm,
        audioResponse,
        answersContent: runLlm && !initial,
      }),
    );
  }

  protected async _controlLoop(): Promise<void> {
    while (true) {
      const operation = await this._controls.get();
      let unwritten = operation.answerable;
      try {
        await this._ready.wait();
        if (this._closing || !this.isUsable) {
          continue;
        }
        if (isGiven(operation.toolChoice)) {
          if (
            operation.toolChoice !== "auto" &&
            operation.toolChoice !== "none" &&
            operation.toolChoice !== null
          ) {
            throw new ValueError("Prism supports automatic or disabled tool selection");
          }
          this._toolChoice = (operation.toolChoice as string | null) || "auto";
        }
        if ((operation.append && operation.append.length > 0) || operation.tool !== null) {
          try {
            if (operation.tool !== null) {
              await this._writeToolUpdate(operation.tool, operation.toolOutput, {
                final: operation.toolFinal,
                message: operation.toolMessage,
              });
            } else if (operation.append && operation.append.length > 0) {
              await this._ledger.append(operation.append);
            }
          } finally {
            if (unwritten) {
              unwritten = false;
              this._writesUnwritten -= 1;
            }
          }
          if (operation.answerable) {
            this._contentWritten = true;
          }
        }
        if (
          isGiven(operation.tools) &&
          !settingsValuesEqual(operation.tools, this._settings.tools)
        ) {
          await this._settingsOperation(new RimeRealtimeSettings({ tools: operation.tools }));
        }
        if (operation.delta !== null) {
          await this._settingsOperation(operation.delta);
        }
        if (operation.runLlm && (!operation.answersContent || this._contentWritten)) {
          let parent: ResponseRef | null = null;
          let toolCall: ToolCallRef | null = null;
          if (operation.answersContent) {
            this._contentWritten = false;
            const target = this._toolReplyTarget();
            if (target === null) {
              continue;
            }
            [parent, toolCall] = target;
          }
          const audioResponse = operation.audioResponse;
          const disableTools = this._toolChoice === "none";
          this._spawnRequest(() => this._reply(audioResponse, { parent, toolCall, disableTools }));
        }
      } catch (error) {
        rethrowIfCancelled(error);
        await this._operationError(error);
      } finally {
        if (unwritten) {
          this._writesUnwritten -= 1;
        }
        this._controls.taskDone();
      }
    }
  }

  /**
   * Choose how a reply answers tool results written since the last one.
   *
   * @returns The tool round to continue and the call to report, or null when
   *   a requested continuation already covers them.
   */
  protected _toolReplyTarget(): [ResponseRef | null, ToolCallRef | null] | null {
    const calls = [...this._owedCalls];
    if (calls.length === 0) {
      return [null, null];
    }
    const latest = (calls[calls.length - 1] as Tool).event.call;
    const response = this._responses.get(latest.responseId);
    if (response !== undefined) {
      // The reply holds the reference while it reports the call.
      response.operations += 1;
    }
    this._settleOwedCalls();
    if (response === undefined || response.stopped) {
      return [null, latest];
    }
    if (
      response.continuing &&
      calls.every((tool) => tool.event.call.responseId === latest.responseId)
    ) {
      // Prism's continuation waits for every result in the round.
      response.operations -= 1;
      this._conversation.release(response);
      return null;
    }
    let openCalls = false;
    for (const tool of this._calls.values()) {
      if (tool.event.call.responseId === latest.responseId && !tool.submitted) {
        openCalls = true;
        break;
      }
    }
    if (response.continued || openCalls) {
      return [null, latest];
    }
    response.continued = true;
    response.continuing = true;
    return [response.ref, latest];
  }

  /** Release the references held for results that need no reply of their own. */
  protected _settleOwedCalls(): void {
    const calls = this._owedCalls;
    this._owedCalls = [];
    for (const tool of calls) {
      const response = this._responses.get(tool.event.call.responseId);
      if (response !== undefined) {
        response.operations -= 1;
        this._conversation.release(response);
      }
    }
  }

  protected _spawnRequest(run: () => Promise<unknown>): void {
    if (this._closing || !this.isUsable) {
      return;
    }
    if (this._requests.size >= MAX_PENDING_OPERATIONS) {
      this._tasks.push(
        this.createTask(() => this._fail(new Error("Prism request limit exceeded"))),
      );
      return;
    }
    const task: Task<unknown> = this.createTask(async () => {
      try {
        await run();
      } catch (error) {
        rethrowIfCancelled(error);
        await this._operationError(error);
      }
    });
    this._requests.add(task);
    task.addDoneCallback(() => {
      this._requests.delete(task);
    });
  }

  protected async _reply(
    audioResponse: boolean,
    options: {
      toolCall?: ToolCallRef | null;
      instruction?: string | null;
      disableTools?: boolean;
      parent?: ResponseRef | null;
    } = {},
  ): Promise<void> {
    const toolCall = options.toolCall ?? null;
    const parent = options.parent ?? null;
    try {
      await this._lockedReply(audioResponse, {
        toolCall,
        instruction: options.instruction ?? null,
        disableTools: options.disableTools ?? false,
        parent,
      });
    } finally {
      const held = parent ?? toolCall;
      const response = held ? this._responses.get(held.responseId) : undefined;
      if (response !== undefined) {
        response.continuing = false;
        response.operations -= 1;
        this._conversation.release(response);
      }
    }
  }

  protected async _lockedReply(
    audioResponse: boolean,
    options: {
      toolCall: ToolCallRef | null;
      instruction: string | null;
      disableTools: boolean;
      parent: ResponseRef | null;
      report?: boolean;
    },
  ): Promise<void> {
    const { toolCall, instruction, disableTools, parent } = options;
    const report = options.report ?? false;
    const epoch = this._interruptionEpoch;
    await this._replyLock.run(async () => {
      if (epoch !== this._interruptionEpoch && !report) {
        return;
      }
      if (this._playback) {
        await this._playback.settle();
      }
      if (epoch !== this._interruptionEpoch && !report) {
        return;
      }
      this._replyEpoch = epoch;
      this._replyReports = report;
      this._replyAudioResponse = audioResponse;
      await this.startTtfbMetrics();
      if (!disableTools) {
        await this._requestReply(toolCall, instruction, parent);
        return;
      }
      await this._conversation.settingsLock.run(async () => {
        this._conversation.suppressingTools = true;
        try {
          const info = await this._sdk.update({ tools: [] });
          this._conversation.suppress(info);
          const task = this.createTask(() => this._requestReply(toolCall, instruction, parent));
          try {
            await shield(task);
          } catch (error) {
            if (error instanceof CancelledError) {
              // Upstream's `finally: raise` re-raises an error from here instead, if any.
              const ref = (await shield(task)) as ResponseRef;
              await this._sdk.cancel(ref);
            }
            throw error;
          }
        } finally {
          if (!this._closing && this._failure === null) {
            try {
              const tools = this._sdkTools(this._settings);
              await this._sdk.update({ tools });
              this._prismTools = tools;
            } catch (error) {
              rethrowIfCancelled(error);
              await this._fail(error);
            }
          }
          this._conversation.suppressingTools = false;
        }
      });
    });
  }

  protected async _requestReply(
    toolCall: ToolCallRef | null,
    instruction: string | null,
    parent: ResponseRef | null,
  ): Promise<ResponseRef> {
    this._requestPending = true;
    try {
      return await this._createReply(toolCall, instruction, parent);
    } finally {
      this._requestPending = false;
      if (this._admittedResponse !== null) {
        this._admittedResponse.operations -= 1;
        this._conversation.release(this._admittedResponse);
        this._admittedResponse = null;
      }
    }
  }

  protected async _createReply(
    toolCall: ToolCallRef | null,
    instruction: string | null,
    parent: ResponseRef | null,
  ): Promise<ResponseRef> {
    if (parent !== null) {
      try {
        const ref = await this._sdk.continueReply(parent);
        return await this._createdReply(ref);
      } catch (error) {
        rethrowIfCancelled(error);
        if (!(error instanceof RimeInputError || error instanceof RimeRealtimeError)) {
          throw error;
        }
        if (
          error instanceof RimeRealtimeError &&
          (error.fault.scope !== "event" || error.fault.code !== "tool_continuation_unavailable")
        ) {
          throw error;
        }
      }
    }
    if (toolCall !== null && instruction === null) {
      instruction =
        "Continue according to the agent's instructions using this tool result. Reply or call a tool as appropriate.";
    }
    const ref = await this._sdk.requestReply({ instruction, toolCall });
    return await this._createdReply(ref);
  }

  protected async _createdReply(ref: ResponseRef): Promise<ResponseRef> {
    while (!this._responses.has(ref.responseId)) {
      this._responseSeen.clear();
      await this._responseSeen.wait();
    }
    if ((this._responses.get(ref.responseId) as ResponseType).stopped) {
      await this._sdk.cancel(ref);
    }
    return ref;
  }

  /**
   * Queue a settings delta behind earlier operations.
   *
   * The delta is applied by `_applySettings` once earlier operations
   * have been written.
   *
   * @param delta An LLM settings delta.
   * @returns An empty dict, since nothing has changed yet.
   */
  protected override async _updateSettings(delta: LLMSettings): Promise<Record<string, unknown>> {
    await this._enqueue(new Operation({ delta: delta.copy() }));
    return {};
  }

  protected async _settingsOperation(delta: LLMSettings): Promise<void> {
    await this._conversation.settingsLock.run(() => this._applySettings(delta));
  }

  /**
   * Copy the settings for a delta to change without touching them.
   *
   * `applyUpdate` replaces fields and merges `extra` in place, so a
   * shallow copy with its own `extra` is enough. A deep copy would also
   * copy tools, and with them the objects their bound methods belong to.
   */
  protected _copySettings(): RimeRealtimeSettings {
    const settings = Object.assign(
      Object.create(Object.getPrototypeOf(this._settings)),
      this._settings,
    ) as RimeRealtimeSettings;
    settings.extra = { ...this._settings.extra };
    return settings;
  }

  /**
   * The instructions and tools Prism should hold.
   *
   * The instructions are the full system instruction `LLMService` composes,
   * and the tools include the built-in ones, such as cancel tools.
   */
  protected _prismView(): [string | null, ToolDefinition[]] {
    return [assertGiven(this._settings.systemInstruction), this._sdkTools(this._settings)];
  }

  /**
   * Apply a settings delta, keeping local settings matched to Prism's.
   *
   * `LLMService` applies the delta and recomposes the system instruction
   * and tools, and Prism receives whatever then differs from what it holds.
   * Prism can refuse an update, so a refusal restores the previous settings.
   */
  protected async _applySettings(delta: LLMSettings): Promise<void> {
    const supplied = delta.givenFields();
    const proposal = this._copySettings();
    proposal.applyUpdate(RimeRealtimeSettings.fromMapping(supplied));
    validateSettings(proposal);
    this._sdkTools(proposal); // Raises for invalid tools or fillers.
    for (const name of REQUIRED_FIELDS) {
      if (name in supplied && settingValue(proposal, name) === null) {
        throw new ValueError(`Prism cannot reset ${name} to None`);
      }
    }

    // Response metadata is sent apart from the session update, below.
    const sessionDelta = RimeRealtimeSettings.fromMapping(
      Object.fromEntries(Object.entries(supplied).filter(([name]) => name !== "responseMetadata")),
    );
    const previousSettings = this._copySettings();
    const previousBase = this._baseSystemInstruction;
    const previousUnregistered = new Set(this._explicitlyUnregisteredFunctionNames);
    let changed: Dict = {};
    let instructions: string | null = null;
    let tools: ToolDefinition[] = [];
    const update: Dict = {};
    try {
      changed = await super._updateSettings(sessionDelta);
      // The base service syncs handlers to the context's tools on every
      // context frame, so the context changes with the handlers.
      if (this._context !== null && "tools" in changed) {
        this._context.setTools(this.#settingsTools());
      }
      this._syncRegisteredToolHandlers(this._settings.tools);
      [instructions, tools] = this._prismView();
      for (const [name, sdkName] of SESSION_FIELDS) {
        if (name in changed) {
          update[sdkName] = settingValue(this._settings, name);
        }
      }
      if (instructions !== this._prismInstructions) {
        update.instructions = instructions ?? "";
      }
      if (!settingsValuesEqual(tools, this._prismTools)) {
        update.tools = tools;
      }
      const rules = INTERRUPTION_RULES.filter((name) => name in changed);
      if (rules.length > 0) {
        update.turnDetection = interruptionRules(this._settings, rules);
      }
      if (Object.keys(update).length > 0) {
        await this._sdk.update(update);
      }
    } catch (error) {
      rethrowIfCancelled(error);
      this._settings = previousSettings;
      this._baseSystemInstruction = previousBase;
      this._explicitlyUnregisteredFunctionNames = previousUnregistered;
      // The user aggregator may have set the refused tools on the context.
      if (this._context !== null && "tools" in changed) {
        this._context.setTools(this.#settingsTools());
      }
      this._syncRegisteredToolHandlers(this._settings.tools);
      throw error;
    }
    if (Object.keys(update).length > 0) {
      this._prismInstructions = instructions;
      this._prismTools = tools;
      await this._callEventHandler("on_session_updated", this._sdk.info);
    }
    if ("responseMetadata" in supplied) {
      const metadata = supplied.responseMetadata as Record<string, string> | null;
      await this._sdk.setResponseMetadata(metadata ?? {});
      this._settings.responseMetadata = deepCopy(metadata);
      await this._callEventHandler("on_session_updated", this._sdk.info);
    }
  }

  /** `self._settings.tools or []`. */
  #settingsTools(): Parameters<LLMContext["setTools"]>[0] {
    const tools = this._settings.tools;
    return (isGiven(tools) && tools ? tools : []) as Parameters<LLMContext["setTools"]>[0];
  }

  protected async _audioLoop(): Promise<void> {
    while (true) {
      const frame = await this._audio.get();
      try {
        await this._ready.wait();
        if (!this.isUsable || this._closing) {
          continue;
        }
        let audio = frame.audio;
        let sampleRate = frame.sampleRate;
        let channels = frame.numChannels;
        if (
          !(channels >= 1 && channels <= 32) ||
          !(sampleRate >= 8000 && sampleRate <= 192000) ||
          audio.length % (channels * 2) !== 0
        ) {
          throw new ValueError(
            "Prism input requires complete PCM16 frames, 1 to 32 channels, and 8 to 192 kHz",
          );
        }
        if (channels > 2 || (![8000, 16000, 24000, 48000].includes(sampleRate) && channels > 1)) {
          audio = downmixToMono(audio, channels);
          channels = 1;
        }
        if (this._convertedInputRate !== null && sampleRate !== this._convertedInputRate) {
          const tail = await this._inputResampler.flush();
          if (tail.length > 0) {
            await this._sdk.sendAudio({ data: tail });
          }
          this._inputResampler = createStreamResampler({ clearAfterSecs: null });
          this._convertedInputRate = null;
        }
        if (![8000, 16000, 24000, 48000].includes(sampleRate)) {
          this._convertedInputRate = sampleRate;
          audio = await this._inputResampler.resample(audio, sampleRate, 16000);
          sampleRate = 16000;
        }
        const size = 192000 - (192000 % (channels * 2));
        for (let offset = 0; offset < audio.length; offset += size) {
          const chunk: AudioChunk = {
            data: audio.slice(offset, offset + size),
            format: { sampleRate, channels: channels === 1 ? 1 : 2 },
          };
          await this._sdk.sendAudio(chunk);
        }
      } catch (error) {
        rethrowIfCancelled(error);
        await this._fail(error);
      } finally {
        this._pendingAudioBytes -= frame.audio.length;
        this._audio.taskDone();
      }
    }
  }

  protected async _eventLoop(): Promise<void> {
    const iterator = this._sdk.events[Symbol.asyncIterator]();
    try {
      try {
        while (true) {
          const next = await abortable(iterator.next());
          if (next.done) break;
          if (this._closing || this._failure) {
            break;
          }
          await this._event(next.value);
        }
        if (!this._closing && this._failure === null) {
          throw new ConnectionError("Prism event stream ended");
        }
      } finally {
        await iterator.return?.();
      }
    } catch (caught) {
      rethrowIfCancelled(caught);
      let error = caught;
      if (!this._closing) {
        if (this._history !== null && this._history.lock.locked()) {
          error = new PrismHistoryUpdateError("uncertain", { cause: error });
        }
        await this._fail(error);
      }
    }
  }

  protected _response(responseId: string): ResponseType {
    const response = this._responses.get(responseId);
    if (response === undefined) {
      throw new Error(`KeyError: ${responseId}`);
    }
    return response;
  }

  protected async _event(event: SessionEvent): Promise<void> {
    const payload = event.payload;
    await this._callEventHandler("on_rime_event", event);
    if (payload instanceof SpeechStarted) {
      await this.broadcastFrame(ProposedUserStartedSpeakingFrame, {});
    } else if (payload instanceof SpeechStopped) {
      await this.startTtfbMetrics();
      await this.broadcastFrame(ProposedUserStoppedSpeakingFrame, {});
    } else if (payload instanceof TranscriptDelta || payload instanceof TranscriptFinal) {
      const final = payload instanceof TranscriptFinal;
      let text: string;
      if (payload instanceof TranscriptFinal) {
        text = payload.text;
      } else if (payload.transcript !== null) {
        // A full transcript replaces the partial text, revisions included.
        text = payload.transcript;
      } else {
        text = (this._transcripts.get(payload.itemId) ?? "") + payload.delta;
      }
      if (pyLen(text) > 65536 || this._transcripts.size >= 128) {
        throw new Error("Prism transcript retention limit exceeded");
      }
      if (final) {
        this._transcripts.delete(payload.itemId);
      } else {
        this._transcripts.set(payload.itemId, text);
      }
      await this.broadcastFrameInstance(
        final
          ? new TranscriptionFrame({ text, userId: "", timestamp: timeNowIso8601() })
          : new InterimTranscriptionFrame({ text, userId: "", timestamp: timeNowIso8601() }),
      );
    } else if (payload instanceof TranscriptFailed) {
      this._transcripts.delete(payload.itemId);
      const error = faultError(payload.error);
      await this.pushError(error.message, { exception: error });
    } else if (payload instanceof ResponseStarted) {
      const response = this._conversation.start(this._sdk, payload);
      this._supersedeOpenCalls(payload.response.responseId);
      // A response that starts while content is being written may not
      // take it in, so the reply stays owed.
      if (!this._writesUnwritten) {
        this._replyOwed = false;
        this._contentWritten = false;
        this._settleOwedCalls();
      }
      if (this._requestPending && (payload.cause === "proactive" || payload.cause === "tools")) {
        if (this._admittedResponse !== null) {
          throw new Error("Prism created multiple responses for one request");
        }
        response.operations += 1;
        this._admittedResponse = response;
      }
      if (this._playback) {
        this._playback.start(payload.response);
      }
      if (payload.cause === "proactive") {
        response.audioResponse = this._replyAudioResponse;
        response.stopped = !this._replyReports && this._replyEpoch !== this._interruptionEpoch;
      }
      if (payload.parent) {
        const parent = this._responses.get(payload.parent.responseId);
        response.stopped = parent !== undefined && parent.stopped;
        if (parent !== undefined) {
          response.audioResponse = parent.audioResponse;
        }
      }
      if (this._playbackMode === "discard") {
        response.audioResponse = false;
      }
      this._responseSeen.set();
      const started = new LLMFullResponseStartFrame();
      started.metadata.rime = {
        provider_request_id: this._sdk.info.requestId,
        response_id: payload.response.responseId,
        input_item_ids: response.inputIds,
        settings_revision: payload.settingsRevision,
        response_metadata: { ...payload.metadata },
        instruction_item_id: payload.instructionItemId,
      };
      await this.pushFrame(started);
      if (response.stopped) {
        this._spawnRequest(() => this._sdk.cancel(response.ref));
      }
    } else if (payload instanceof ResponseAbandoned) {
      const response = this._response(payload.response.responseId);
      response.stopped = true;
      await this.broadcastInterruption();
    } else if (payload instanceof MessageStarted) {
      const response = this._response(payload.output.response.responseId);
      if (response.outputs.size >= 128) {
        throw new Error("Prism output retention limit exceeded");
      }
      const output = new Output({ ref: payload.output });
      response.outputs.set(payload.output.itemId, output);
      if (!response.stopped) {
        await this.pushFrame(new TTSStartedFrame({ contextId: output.contextId }));
      }
    } else if (
      payload instanceof TextDelta ||
      payload instanceof TextDone ||
      payload instanceof AudioDelta ||
      payload instanceof AudioDone
    ) {
      const response = this._response(payload.output.response.responseId);
      const output = response.outputs.get(payload.output.itemId);
      if (output === undefined) {
        throw new Error(`KeyError: ${payload.output.itemId}`);
      }
      if (response.stopped || output.closed) {
        return;
      }
      if (payload instanceof TextDelta) {
        await this.stopTtfbMetrics();
        output.text += payload.delta;
        if (pyLen(output.text) > 65536) {
          throw new Error("Prism output text retention limit exceeded");
        }
        const text = new LLMTextFrame({ text: payload.delta });
        text.appendToContext = false;
        await this.pushFrame(text);
      } else if (payload instanceof TextDone) {
        output.text = payload.text;
        await this.pushFrame(new TTSTextFrame({ text: payload.text, textType: TextType.SENTENCE }));
      } else if (payload instanceof AudioDelta) {
        if (response.audioResponse) {
          const audio = payload.audio;
          if (this._playing.length === 0 || this._playing[this._playing.length - 1] !== output) {
            this._playing.push(output);
          }
          output.audioMs +=
            (audio.data.length * 1000) / (audio.format.sampleRate * audio.format.channels * 2);
          if (output.startedAt === null) {
            output.startedAt = monotonic();
          }
          const frame = new TTSAudioRawFrame({
            audio: audio.data,
            sampleRate: audio.format.sampleRate,
            numChannels: audio.format.channels,
            contextId: output.contextId,
          });
          await this.stopTtfbMetrics();
          await this.processTtfaMetrics(frame);
          await this.pushFrame(frame);
        }
      } else {
        await this._endOutput(output);
      }
    } else if (payload instanceof ToolCall) {
      if (this._calls.has(payload.call.callId)) {
        return;
      }
      if (this._calls.size >= 1024) {
        throw new Error("Prism tool retention limit exceeded");
      }
      const response = this._response(payload.call.responseId);
      if (response.stopped) {
        return;
      }
      if (response.toolsDisabled) {
        throw new Error("Prism emitted a tool call during a tool-disabled reply");
      }
      this._calls.set(payload.call.callId, new Tool({ event: payload }));
      response.calls.add(payload.call.callId);
      await this.runFunctionCalls([
        new FunctionCallFromLLM({
          functionName: payload.name,
          toolCallId: payload.call.callId,
          arguments: payload.arguments,
          context: this._context,
        }),
      ]);
    } else if (payload instanceof ResponseEnded) {
      const response = this._response(payload.response.responseId);
      response.ended = true;
      response.done.set();
      for (const output of response.outputs.values()) {
        await this._endOutput(output);
      }
      if (payload.usage !== null) {
        await this.startLlmUsageMetrics(
          new LLMTokenUsage({
            promptTokens: payload.usage.inputTokens,
            completionTokens: payload.usage.outputTokens,
            totalTokens: payload.usage.totalTokens,
          }),
        );
      }
      if (this._playback) {
        const playback = this._playback;
        playback.end(payload.response);
        this._spawnRequest(() => playback.settle());
      }
      this._conversation.release(response);
      await this.pushFrame(new LLMFullResponseEndFrame());
    } else if (payload instanceof FaultEvent && (payload.error.requestId ?? null) === null) {
      const error = faultError(payload.error);
      const callIds = payload.error.callIds ?? [];
      if (payload.error.scope === "session") {
        await this._fail(error);
      } else if (
        payload.error.code === "tool_result_timeout" &&
        callIds.some((id) => {
          const tool = this._calls.get(id);
          return tool !== undefined && !tool.final;
        })
      ) {
        // The application tool is still running. Prism records its
        // result when it arrives, and a reply can still report it.
        for (const id of callIds) {
          const tool = this._calls.get(id);
          if (tool !== undefined) {
            tool.superseded = true;
          }
        }
        logger.debug(`${this}: ${error.message}`);
      } else {
        await this.pushError(error.message, { exception: error });
      }
    }
  }

  protected async _endOutput(output: OutputType): Promise<void> {
    if (!output.closed) {
      output.closed = true;
      await this.pushFrame(new TTSStoppedFrame({ contextId: output.contextId }));
    }
  }

  protected async _interrupt(output: OutputType | null): Promise<void> {
    if (this._session === null) {
      return;
    }
    for (const response of [...this._responses.values()]) {
      if (
        response.stopped ||
        (response.ended &&
          response.calls.size === 0 &&
          (output === null || output.ref.response.responseId !== response.ref.responseId))
      ) {
        continue;
      }
      response.stopped = true;
      if (!response.ended) {
        await this._sdk.cancel(response.ref);
      }
      for (const current of response.outputs.values()) {
        await this._endOutput(current);
      }
    }
    // Standard transports do not return output identities or device clocks.
    // Report one elapsed-time estimate for the output playing now only.
    if (output !== null && output.startedAt !== null) {
      const elapsed = (monotonic() - output.startedAt) * 1000;
      await this._sdk.reportPlayback({
        output: output.ref,
        audioEndMs: Math.trunc(Math.min(elapsed, output.audioMs)),
      });
    }
  }

  /**
   * Write each tool result to Prism as it is produced.
   *
   * The frames travel on to the assistant aggregator, which records them in
   * the context and decides when Prism should reply.
   */
  override async pushFrame(
    frame: Frame,
    direction: FrameDirection = FrameDirection.DOWNSTREAM,
  ): Promise<void> {
    if (
      direction === FrameDirection.DOWNSTREAM &&
      (frame instanceof FunctionCallResultFrame || frame instanceof FunctionCallCancelFrame) &&
      this._calls.has(frame.toolCallId)
    ) {
      const tool = this._calls.get(frame.toolCallId) as Tool;
      if (!tool.final) {
        const final =
          !(frame instanceof FunctionCallResultFrame) ||
          !frame.properties ||
          frame.properties.isFinal;
        tool.final = final;
        tool.report = final && this._reportsLateResult(tool, frame);
        await this._enqueue(
          new Operation({
            tool,
            toolOutput: this._toolOutput(tool, frame, { final }),
            toolFinal: final,
            toolMessage: tool.progress ? this._settlingMessage(tool, frame) : "",
            answerable: !tool.report,
          }),
        );
        tool.progress = tool.progress || !final;
        if (!tool.report) {
          this._writesUnwritten += 1;
          this._replyOwed = true;
          const response = this._responses.get(tool.event.call.responseId);
          this._owedAudioResponse =
            response !== undefined ? response.audioResponse : !this._skipTts;
        }
      }
    }
    await super.pushFrame(frame, direction);
  }

  protected _toolOutput(
    tool: Tool,
    frame: FunctionCallResultFrame | FunctionCallCancelFrame,
    options: { final: boolean },
  ): string {
    if (frame instanceof FunctionCallCancelFrame) {
      return "CANCELLED";
    }
    const result =
      frame.result !== null && frame.result !== undefined
        ? pyJsonDumps(frame.result, { ensureAscii: false })
        : "COMPLETED";
    if (options.final) {
      return result;
    }
    const message = asyncToolMessages.buildIntermediateResultMessage(
      tool.event.call.callId,
      result,
    ) as Dict;
    return String(message.content ?? "");
  }

  protected _settlingMessage(
    tool: Tool,
    frame: FunctionCallResultFrame | FunctionCallCancelFrame,
  ): string {
    const callId = tool.event.call.callId;
    let message: Dict;
    if (frame instanceof FunctionCallCancelFrame) {
      message = asyncToolMessages.buildCancelledMessage(callId) as Dict;
    } else {
      const output = this._toolOutput(tool, frame, { final: true });
      message = asyncToolMessages.buildFinalResultMessage(callId, output) as Dict;
    }
    return String(message.content ?? "");
  }

  /**
   * Whether an async call's final result needs a reply of its own.
   *
   * A round closes when a later reply starts or Prism's result deadline
   * passes. Prism keeps a result that arrives after that in its history but
   * mentions it only when asked, and the assistant aggregator drops the
   * reply it holds for the result when the user interrupts.
   */
  protected _reportsLateResult(
    tool: Tool,
    frame: FunctionCallResultFrame | FunctionCallCancelFrame,
  ): boolean {
    if (
      !(frame instanceof FunctionCallResultFrame) ||
      frame.result === null ||
      frame.result === undefined
    ) {
      return false;
    }
    let runLlm = frame.runLlm;
    if (frame.properties && frame.properties.runLlm !== null) {
      runLlm = frame.properties.runLlm;
    }
    const entry = this._functions.get(tool.event.name) ?? this._functions.get(null);
    if (runLlm === false || entry === undefined || entry.cancelOnInterruption) {
      return false;
    }
    const response = this._responses.get(tool.event.call.responseId);
    return tool.superseded || response === undefined || response.stopped;
  }

  protected _supersedeOpenCalls(responseId: string): void {
    for (const tool of this._calls.values()) {
      if (!tool.final && tool.event.call.responseId !== responseId) {
        tool.superseded = true;
      }
    }
  }

  protected async _writeToolUpdate(
    tool: Tool,
    output: string,
    options: { final: boolean; message?: string },
  ): Promise<void> {
    const call = tool.event.call;
    const message = options.message ?? "";
    if (!options.final) {
      // Prism keeps one result per call, so progress goes in beside the open call.
      await this._ledger.append([{ role: "developer", content: output }]);
      return;
    }
    try {
      await this._ledger.lock.run(() => this._sdk.submitToolResult(call, output));
    } catch (error) {
      rethrowIfCancelled(error);
      // An unsettled call leaves the conversation in an unknown state.
      await this._fail(error);
      throw error;
    }
    tool.submitted = true;
    const response = this._responses.get(call.responseId);
    if (response !== undefined) {
      response.calls.delete(call.callId);
      // A reply that reports the call needs the response reference.
      response.operations += 1;
    }
    if (message) {
      // Prism files the result beside its call, ahead of progress written
      // since, so the result is stated again after that progress.
      try {
        await this._ledger.append([{ role: "developer", content: message }]);
      } catch (error) {
        rethrowIfCancelled(error);
        await this._operationError(error);
      }
    }
    if (tool.report) {
      this._spawnRequest(() => this._reportLateResult(tool));
    } else {
      this._owedCalls.push(tool);
    }
  }

  protected async _reportLateResult(tool: Tool): Promise<void> {
    const call = tool.event.call;
    const response = this._responses.get(call.responseId);
    const audioResponse = response !== undefined ? response.audioResponse : !this._skipTts;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await this._lockedReply(audioResponse, {
            toolCall: call,
            instruction: null,
            disableTools: this._toolChoice === "none",
            parent: null,
            report: true,
          });
          return;
        } catch (error) {
          rethrowIfCancelled(error);
          if (!(error instanceof RimeRealtimeError || error instanceof RealtimeAdmissionTimeout)) {
            throw error;
          }
          // The caller's speech, or a reply that stays busy, can push
          // the report aside. It waits for Prism to be idle again.
          if (attempt || (error instanceof RimeRealtimeError && error.fault.scope === "session")) {
            throw error;
          }
          logger.debug(`${this}: requesting the tool result report again: ${error.message}`);
        }
      }
    } finally {
      if (response !== undefined) {
        response.operations -= 1;
        this._conversation.release(response);
      }
    }
  }

  protected async _operationError(error: unknown): Promise<void> {
    if (error instanceof PrismHistoryUpdateError && error.recoverable) {
      await this.pushError(errorMessage(error), { exception: error });
    } else if (
      error instanceof ValueError ||
      error instanceof TypeError ||
      error instanceof RimeInputError ||
      error instanceof RealtimeAdmissionTimeout
    ) {
      await this.pushError(errorMessage(error), { exception: error });
    } else if (error instanceof RimeRealtimeError && error.fault.scope === "event") {
      await this.pushError(errorMessage(error), { exception: error });
    } else {
      await this._fail(error);
    }
  }

  protected async _fail(error: unknown): Promise<void> {
    if (this._failure !== null) {
      return;
    }
    this._failure = error;
    await this.broadcastInterruption();
    await this.pushError(errorMessage(error), { exception: error, forceTreatAsPermanent: true });
  }

  /** Drain queued requests, then close the SDK with a bounded deadline. */
  override async stop(frame: EndFrame): Promise<void> {
    try {
      await timeout(this._shutdownTimeout, async () => {
        if (this._connectionTask !== null) {
          await this._controls.join();
          await this._audio.join();
          if (this._session && this.isUsable) {
            const tail = await this._inputResampler.flush();
            if (tail.length > 0) {
              await this._sdk.sendAudio({ data: tail });
            }
          }
          while (
            this._requests.size > 0 ||
            [...this._responses.values()].some((response) => !response.ended)
          ) {
            await sleep(0.005);
          }
        }
      });
    } catch (error) {
      if (error instanceof TimeoutError) {
        logger.warning(`${this}: Prism shutdown drain deadline expired`);
      } else {
        throw error;
      }
    } finally {
      this._closing = true;
      await this._closeResources();
      await super.stop(frame);
    }
  }

  /** Cancel owned work without waiting for playback completion. */
  override async cancel(frame: CancelFrame): Promise<void> {
    this._closing = true;
    await this._closeResources();
    await super.cancel(frame);
  }

  protected async _closeResources(): Promise<void> {
    const current = currentTask();
    const connectionTask = this._connectionTask;
    // An open connection is closed after the conversation releases its references:
    // cancelling the task that holds it exits the connection.
    const opening = this._session === null;
    for (const task of [...this._requests, ...this._tasks, ...(opening ? [connectionTask] : [])]) {
      if (task !== null && task !== current && !task.done()) {
        await this.cancelTask(task);
      }
    }
    if (this._playback) {
      this._playback.close();
    }
    this._conversation.close();
    if (
      !opening &&
      connectionTask !== null &&
      connectionTask !== current &&
      !connectionTask.done()
    ) {
      await this.cancelTask(connectionTask);
    }
    if (this._ownsClient && this._client !== null) {
      const client = this._client;
      this._client = null;
      await client.close();
    }
  }

  /** Close resources after startup failure or worker cleanup. */
  override async cleanup(): Promise<void> {
    this._closing = true;
    await this._closeResources();
    await super.cleanup();
  }
}

/** Average the channels of interleaved PCM16 audio (`numpy`'s `mean(axis=1)`, truncated). */
function downmixToMono(audio: Uint8Array, channels: number): Uint8Array {
  const samples = new Int16Array(
    audio.byteOffset % 2 === 0
      ? audio.buffer.slice(audio.byteOffset, audio.byteOffset + audio.length)
      : audio.slice().buffer,
  );
  const frames = samples.length / channels;
  const mono = new Int16Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += samples[i * channels + c] as number;
    mono[i] = Math.trunc(sum / channels);
  }
  return new Uint8Array(mono.buffer);
}
