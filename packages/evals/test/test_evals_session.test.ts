// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_evals_session.py

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTask, monotonic, sleep, TimeoutError } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import { PerceptionSignal } from "@pipedog/core/expressive/perception";
import {
  ErrorFrame,
  type Frame,
  FunctionCallFromLLM,
  FunctionCallInProgressFrame,
  InputAudioRawFrame,
  InputTransportMessageFrame,
  InterruptionFrame,
  LLMContextFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
  OutputTransportMessageUrgentFrame,
  TextType,
  TranscriptionFrame,
  TranscriptionSpeaker,
  TTSAudioRawFrame,
  TTSSpeakFrame,
  TTSStartedFrame,
  TTSStoppedFrame,
  TTSTextFrame,
  UserStartedSpeakingFrame,
  UserStoppedSpeakingFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import { Pipeline } from "@pipedog/core/pipeline/pipeline";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import {
  LLMUserAggregator,
  LLMUserAggregatorParams,
} from "@pipedog/core/processors/aggregators/llm_response_universal";
import {
  FrameDirection,
  FrameProcessor,
  FrameProcessorSetup,
} from "@pipedog/core/processors/frame_processor";
import * as RTVI from "@pipedog/core/processors/frameworks/rtvi/models";
import { LLMService } from "@pipedog/core/services/llm_service";
import { LLMSettings } from "@pipedog/core/services/settings";
import { SegmentedSTTService, STTService } from "@pipedog/core/services/stt_service";
import { TTSService } from "@pipedog/core/services/tts_service";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import { BaseTransport } from "@pipedog/core/transports/base_transport";
import { LLMTurnCompletionUserTurnStopStrategy } from "@pipedog/core/turns/user_stop/llm_turn_completion/llm_turn_completion_user_turn_stop_strategy";
import { SpeechTimeoutUserTurnStopStrategy } from "@pipedog/core/turns/user_stop/speech_timeout_user_turn_stop_strategy";
import { FilterIncompleteUserTurnStrategies } from "@pipedog/core/turns/user_turn_strategies";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { base64ToBytes } from "@pipedog/core/utils/base64";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";
import { loadUserAudio } from "../src/audio.ts";
import {
  _BotFrameSink,
  _BotSegmentTranscribedFrame,
  _BotSegmentTranscriptionFrame,
  _BotSpeechGate,
  _PersonaTurnRelay,
  _tagBotSegments,
  EvalClient,
  EvalClientParams,
  HARNESS_ERROR_EVENT,
} from "../src/client.ts";
import { EvalClientInputTransport } from "../src/client_transport.ts";
import {
  EvalBotEndedError,
  type EvalEvent,
  EvalEventStream,
  EvalHarnessError,
} from "../src/events.ts";
import { JudgeVerdict, RunVerdicts } from "../src/judge.ts";
import { ExpectationMatcher } from "../src/matcher.ts";
import { EvalPersona } from "../src/persona.ts";
import { type EvalAssertionFailure, type EvalScriptResult, EvalTrace } from "../src/results.ts";
import {
  EvalExpectation,
  type EvalExpectationOptions,
  EvalFunctionCall,
  EvalScriptScenario,
  EvalScriptTurn,
  EvalSendAfter,
} from "../src/script.ts";
import { EvalScriptDriver } from "../src/script_driver.ts";
import { EvalScriptSession } from "../src/script_session.ts";
import { EVAL_CANCEL_MESSAGE_TYPE, EVAL_CONFIGURE_MESSAGE_TYPE } from "../src/serializer.ts";
import { EvalSession, EvalSessionParams } from "../src/session.ts";
import { EvalSimulationMetric, EvalSimulationScenario } from "../src/simulation.ts";
import { EvalSimulationSession } from "../src/simulation_session.ts";
import { CachingTTSService } from "../src/tts.ts";

type Dict = Record<string, any>;

function _rtvi(msgType: string, data: Dict | null = null): string {
  return pyJsonDumps({ label: RTVI.MESSAGE_LABEL, type: msgType, data });
}

function _stream(botAudio = false): EvalEventStream {
  return new EvalEventStream({ botAudio, trace: new EvalTrace() });
}

/** One of the bot's RTVI messages. */
function _botMessage(msgType: string, data: Dict | null = null): Dict {
  const message: Dict = { label: RTVI.MESSAGE_LABEL, type: msgType };
  if (data !== null) {
    message.data = data;
  }
  return message;
}

/** One of the bot's RTVI messages, as the frame the client receives it in. */
function _botReport(msgType: string, data: Dict | null = null): InputTransportMessageFrame {
  return new InputTransportMessageFrame({ message: _botMessage(msgType, data) });
}

/** A matcher and the stream it reads the bot's events from. */
function _matcher(judge: any = null, botAudio = false): [ExpectationMatcher, EvalEventStream] {
  const stream = _stream(botAudio);
  return [new ExpectationMatcher({ stream, judge, trace: new EvalTrace() }), stream];
}

/** A client for a text or audio run, reporting to `stream` when given. */
function _client(
  botAudio = false,
  options: {
    stream?: EvalEventStream | null;
    botStt?: STTService | null;
    persona?: EvalPersona | null;
    userTts?: CachingTTSService | null;
  } = {},
): EvalClient {
  return new EvalClient("ws://localhost:0", {
    params: new EvalClientParams({ botAudio }),
    stream: options.stream ?? _stream(botAudio),
    trace: new EvalTrace(),
    botStt: options.botStt ?? null,
    persona: options.persona ?? null,
    userTts: options.userTts ?? null,
  });
}

/** One end of a stand-in bot connection: records the frames that reach it. */
class _Edge extends FrameProcessor {
  frames: Frame[] = [];

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    this.frames.push(frame);
    await this.pushFrame(frame, direction);
  }
}

/** Stands in for the client's connection to the bot, recording what the user's side sends. */
class _FakeBotConnection extends BaseTransport {
  _input = new _Edge();
  _output = new _Edge();

  constructor() {
    super();
    this._registerEventHandler("on_bot_ready");
    this._registerEventHandler("on_disconnected");
  }

  override input(): _Edge {
    return this._input;
  }

  override output(): _Edge {
    return this._output;
  }
}

// The frames a user's turn reaches the bot's side as.
const _USER_TURN_FRAMES = [
  TTSSpeakFrame,
  TTSStartedFrame,
  TTSAudioRawFrame,
  TTSStoppedFrame,
  InterruptionFrame,
];

/**
 * Start `client` against a stand-in bot, await `send`, and stop it.
 *
 * @returns The frames of the user's turns that reached the client's output, in order.
 */
async function _sentBy(
  client: EvalClient,
  send: (() => Promise<unknown>) | null = null,
): Promise<Frame[]> {
  const connections: _FakeBotConnection[] = [];
  (client as any)._transport = () => {
    connections.push(new _FakeBotConnection());
    return connections[connections.length - 1];
  };
  await client.start();
  try {
    if (send !== null) {
      await send();
    }
  } finally {
    await client.stop();
  }
  return connections[0]!
    .output()
    .frames.filter((f) => _USER_TURN_FRAMES.some((cls) => f instanceof cls));
}

/** What the bot-turn aggregator a client built was built with, and how often its turn was reset. */
interface _RecordedAggregator {
  builtWith: LLMUserAggregatorParams;
  resets: number;
}

/**
 * Record the aggregators that the clients started in `body` build for the bot's turns.
 *
 * Upstream swaps in a recording subclass of `LLMUserAggregator`; here the
 * client's `_botTurnAggregator` is wrapped for the duration of `body`, and the
 * aggregator it returns is instrumented in place.
 */
async function _botTurnAggregators<T>(
  body: (built: _RecordedAggregator[]) => Promise<T>,
): Promise<T> {
  const built: _RecordedAggregator[] = [];
  const original = (EvalClient.prototype as any)._botTurnAggregator;
  (EvalClient.prototype as any)._botTurnAggregator = async function (
    this: unknown,
    context: LLMContext,
    options: { persona: boolean },
  ) {
    const aggregator = await original.call(this, context, options);
    const record: _RecordedAggregator = { builtWith: aggregator._params, resets: 0 };
    const reset = aggregator.reset.bind(aggregator);
    aggregator.reset = async () => {
      record.resets += 1;
      await reset();
    };
    built.push(record);
    return aggregator;
  };
  try {
    return await body(built);
  } finally {
    (EvalClient.prototype as any)._botTurnAggregator = original;
  }
}

/** A setup for a processor used outside a pipeline (upstream's `frame_processor_setup`). */
function frameProcessorSetup(taskManager: TaskManager): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    taskManager,
    pipelineWorker: null,
  });
}

/** Returns queued verdicts without calling a real LLM. */
class _FakeJudge {
  _verdicts: string[];
  calls: string[] = [];
  segments: string[] = [];
  // The calls judged.
  callAsks: [string, Dict | null, string][] = [];
  closed = false;

  constructor(verdicts: string[]) {
    this._verdicts = [...verdicts];
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  addUserMessage(_text: string): void {}

  addAssistantMessage(text: string): void {
    this.segments.push(text);
  }

  async evaluate(criterion: string): Promise<JudgeVerdict> {
    this.calls.push(criterion);
    return this._nextVerdict();
  }

  async evaluateCall(name: string, args: Dict | null, criterion: string): Promise<JudgeVerdict> {
    this.callAsks.push([name, args, criterion]);
    return this._nextVerdict();
  }

  _nextVerdict(): JudgeVerdict {
    const v = this._verdicts.shift()!;
    return new JudgeVerdict({ verdict: v, reason: `(${v})`, rawResponse: "" });
  }
}

function _call(name: string, args: Dict | null = null, stopped = false): Dict {
  return {
    type: stopped ? "function_call_stopped" : "function_call",
    name,
    args,
  };
}

/** Records what the processor before it pushes, without a running pipeline. */
class _Collector extends FrameProcessor {
  frames: Frame[] = [];

  override async queueFrame(
    frame: Frame,
    _direction: FrameDirection = FrameDirection.DOWNSTREAM,
    _callback: unknown = null,
  ): Promise<void> {
    this.frames.push(frame);
  }
}

/** One of the bot's LLM responses, as the raw reports the serializer keeps them as. */
function _botResponse(texts: string[]): Frame[] {
  return [
    _botReport("bot-llm-started"),
    ...texts.map((t) => _botReport("bot-llm-text", { text: t })),
    _botReport("bot-llm-stopped"),
  ];
}

/** The frames of one LLM response, as the persona's LLM emits them. */
function _personaResponse(texts: string[], options: { skipTts?: boolean } = {}): Frame[] {
  const frames: Frame[] = [
    new LLMFullResponseStartFrame(),
    ...texts.map((t) => new LLMTextFrame({ text: t })),
  ];
  frames.push(new LLMFullResponseEndFrame());
  for (const frame of frames) {
    (frame as any).skipTts = options.skipTts ?? false;
  }
  return frames;
}

/** A persona whose LLM is a stub: the sink tests only need its context and its hearing. */
function _persona(): EvalPersona {
  return new EvalPersona("A caller.", "A goal.", { registerFunction: () => {} } as any);
}

/** The events without the arrival time the stream stamps on them. */
function _untimed(events: Dict[]): Dict[] {
  return events.map((e) => Object.fromEntries(Object.entries(e).filter(([k]) => k !== "at")));
}

/** A port nothing listens on. */
function _freePort(): number {
  const probe = Bun.listen({ hostname: "localhost", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
}

type _WS = import("bun").ServerWebSocket<unknown>;

/**
 * A minimal RTVI WebSocket server with scripted replies.
 *
 * Auto-replies `bot-ready` to `client-ready`. For each `send-text`, it sends
 * the list of RTVI server messages registered for that content string. Records
 * every message it receives for assertions.
 */
class _FakeRTVIServer {
  port: number;
  received: Dict[] = [];
  // The path of each connection, its query string with it.
  paths: string[] = [];
  script: Map<string, string[]> = new Map();
  // Sent right after bot-ready, like a bot that greets on connect.
  greeting: string[] = [];
  // After replying to this send-text content, close the connection, like a
  // bot that ends the call.
  closeAfter: string | null = null;
  _server: ReturnType<typeof Bun.serve> | null = null;
  _speaking = new WeakMap<_WS, boolean>();

  constructor(port: number) {
    this.port = port;
  }

  onText(content: string, ...messages: string[]): void {
    this.script.set(content, [...messages]);
  }

  _handle(ws: _WS, raw: string | Uint8Array): void {
    const msg = pyJsonLoads(typeof raw === "string" ? raw : new TextDecoder().decode(raw)) as Dict;
    this.received.push(msg);
    switch (msg.type) {
      case "client-ready":
        ws.send(_rtvi("bot-ready", { version: RTVI.PROTOCOL_VERSION }));
        for (const out of this.greeting) ws.send(out);
        break;
      case "send-text":
        for (const out of this.script.get(msg.data.content) ?? []) ws.send(out);
        if (msg.data.content === this.closeAfter) {
          ws.close();
        }
        break;
      case "raw-audio": {
        // The harness streams the user's side continuously (silence around
        // each utterance). A real bot transcribes the audio and answers once
        // the user stops speaking; the fake one answers the single scripted
        // reply on the first silent frame after speech.
        const audio = base64ToBytes(msg.data.base64Audio);
        if (audio.some((b) => b !== 0)) {
          this._speaking.set(ws, true);
        } else if (this._speaking.get(ws)) {
          this._speaking.set(ws, false);
          const first = this.script.values().next();
          for (const out of first.done ? [] : first.value) ws.send(out);
        }
        break;
      }
    }
  }

  async start(): Promise<void> {
    this._server = Bun.serve({
      hostname: "localhost",
      port: this.port,
      fetch: (req, server) => {
        const url = new URL(req.url);
        this.paths.push(url.pathname + url.search);
        if (server.upgrade(req, { data: undefined })) return undefined;
        return new Response("expected a websocket", { status: 400 });
      },
      websocket: {
        message: (ws, raw) => this._handle(ws, raw as string | Uint8Array),
      },
    });
  }

  async stop(): Promise<void> {
    if (this._server !== null) {
      await this._server.stop(true);
    }
  }

  get url(): string {
    return `ws://localhost:${this.port}`;
  }
}

/**
 * Record the deadline every expectation matched in `body` is matched against.
 *
 * A deadline is `anchor + withinMs`, so expectations anchored together
 * produce one identical float rather than a float per expectation.
 */
async function _captureDeadlines<T>(body: (deadlines: number[]) => Promise<T>): Promise<T> {
  const deadlines: number[] = [];
  const match = ExpectationMatcher.prototype.match;
  ExpectationMatcher.prototype.match = async function (
    this: ExpectationMatcher,
    expectation: EvalExpectation,
    anchor: number,
    budgetMs: number,
    turnIdx: number,
    expIdx: number,
  ) {
    deadlines.push(anchor + budgetMs / 1000.0);
    return await match.call(this, expectation, anchor, budgetMs, turnIdx, expIdx);
  };
  try {
    return await body(deadlines);
  } finally {
    ExpectationMatcher.prototype.match = match;
  }
}

/** A user voice whose synthesis fails, reporting it as a service does. */
class _FailingTTS extends TTSService {
  constructor() {
    super({ sampleRate: 16000 });
  }

  override canGenerateMetrics(): boolean {
    return false;
  }

  override async *runTts(_text: string, _contextId: string): AsyncGenerator<Frame | null, void> {
    yield new ErrorFrame({ error: `${this} error: synthesis failed` });
  }
}

/** A user voice that connects to its provider as it starts, as websocket TTSs do. */
class _VoiceThatConnects extends CachingTTSService {
  _providerUrl: string;
  _failure: Error | null;

  constructor(providerUrl: string, failure: Error | null = null) {
    super(new _FailingTTS(), { cacheKey: "unused", useCache: false });
    this._providerUrl = providerUrl;
    this._failure = failure;
  }

  override async start(frame: any): Promise<void> {
    await super.start(frame);
    try {
      if (this._failure !== null) {
        throw this._failure;
      }
      // DIVERGENCE: the global `WebSocket` does not expose the HTTP status of a
      // refused upgrade, so the provider is asked for the upgrade over `fetch`,
      // which does, and a refusal is reported as `websockets` words it.
      const response = await fetch(this._providerUrl.replace(/^ws/, "http"), {
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        },
      });
      if (response.status !== 101) {
        throw new Error(`server rejected WebSocket connection: HTTP ${response.status}`);
      }
    } catch (e) {
      await this.pushError(`${this} connection failed: ${e}`, { exception: e });
    }
  }
}

/**
 * A persona LLM that answers the bot's last message from a script.
 *
 * A script entry is the persona's reply text, or `["end_call", arguments]`
 * to call the tool the way a real model would.
 */
class _ScriptedPersonaLLM extends LLMService {
  _script: Record<string, string | [string, Dict]>;
  seen: string[] = [];

  constructor(script: Record<string, string | [string, Dict]>) {
    super({ settings: new LLMSettings({ model: "scripted" }) });
    this._script = script;
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (!(frame instanceof LLMContextFrame)) {
      await this.pushFrame(frame, direction);
      return;
    }
    const users = frame.context
      .getMessages()
      .filter((m: any) => m !== null && typeof m === "object" && m.role === "user");
    const last = (users[users.length - 1] as any).content as string;
    this.seen.push(last);
    const reply = this._script[last]!;
    if (Array.isArray(reply)) {
      const [, args] = reply;
      await this.runFunctionCalls([
        new FunctionCallFromLLM({
          functionName: "end_call",
          toolCallId: "c1",
          arguments: args,
          context: frame.context,
        }),
      ]);
      return;
    }
    await this.pushFrame(new LLMFullResponseStartFrame());
    await this.pushFrame(new LLMTextFrame({ text: reply }));
    await this.pushFrame(new LLMFullResponseEndFrame());
  }
}

class _YesJudge {
  transcript: { role: string; content: string }[] = [];
  criteria: string[] = [];
  runCriteria: Record<string, string> = {};

  async close(): Promise<void> {}

  addUserMessage(text: string): void {
    this.transcript.push({ role: "user", content: text });
  }

  addAssistantMessage(text: string): void {
    this.transcript.push({ role: "assistant", content: text });
  }

  addToolCall(text: string): void {
    this.transcript.push({ role: "tool", content: text });
  }

  async evaluateRun(criteria: Record<string, string>, success: string): Promise<RunVerdicts> {
    this.criteria.push(success);
    this.runCriteria = { ...criteria };
    const turns = this.transcript.filter((e) => e.role === "assistant").length;
    const yes = new JudgeVerdict({ verdict: "yes", reason: "", rawResponse: "" });
    const byName: Record<string, JudgeVerdict[]> = {};
    for (const name of Object.keys(criteria)) byName[name] = Array(turns).fill(yes);
    return new RunVerdicts({ goal: yes, turns: byName });
  }
}

describe("TestRTVIMessagesToEvents", () => {
  // The bot's RTVI messages map to the scenario's events.

  const _bare = (event: EvalEvent | null): Dict => {
    expect(event).not.toBeNull();
    // The timing a reply carries for the measures is not what these tests map.
    return Object.fromEntries(Object.entries(event!).filter(([k]) => k !== "started_at"));
  };

  test("test_a_reply_carries_the_time_of_its_first_token", () => {
    const s = _stream(false);
    s.rtviMessageToEvent(_botMessage("bot-llm-started"));
    s.rtviMessageToEvent(_botMessage("bot-llm-text", { text: "Hello " }));
    s.rtviMessageToEvent(_botMessage("bot-llm-text", { text: "world" }));
    let event = s.rtviMessageToEvent(_botMessage("bot-llm-stopped"))!;
    expect("started_at" in event).toBe(true);
    expect(event.started_at as number).toBeLessThanOrEqual(s.elapsed());
    // A response with no text carries no time.
    s.rtviMessageToEvent(_botMessage("bot-llm-started"));
    event = s.rtviMessageToEvent(_botMessage("bot-llm-stopped"))!;
    expect("started_at" in event).toBe(false);
  });

  test("test_llm_marker_is_its_own_event", () => {
    const s = _stream(false);
    s.rtviMessageToEvent(_botMessage("bot-llm-started"));
    s.rtviMessageToEvent(_botMessage("bot-llm-text", { text: "Hello" }));
    expect(
      s.rtviMessageToEvent(
        _botMessage("bot-llm-marker", {
          raw: "● Hello",
          text: "●",
          kind: "complete",
          markers: ["●", "◐", "○"],
        }),
      ),
    ).toEqual({
      type: "llm_marker",
      text: "●",
      kind: "complete",
      raw: "● Hello",
      markers: ["●", "◐", "○"],
    });
    // The marker is not part of the reply's text.
    expect(_bare(s.rtviMessageToEvent(_botMessage("bot-llm-stopped")))).toEqual({
      type: "llm_response",
      text: "Hello",
    });
  });

  test("test_llm_marker_before_the_reply_starts_is_dropped", () => {
    const s = _stream(false);
    s.inputSent();
    expect(s.rtviMessageToEvent(_botMessage("bot-llm-marker", { raw: "◐", text: "◐" }))).toBeNull();
    s.rtviMessageToEvent(_botMessage("bot-llm-started"));
    expect(
      s.rtviMessageToEvent(_botMessage("bot-llm-marker", { raw: "◐", text: "◐", kind: "short" })),
    ).toEqual({ type: "llm_marker", text: "◐", kind: "short", raw: "◐", markers: [] });
  });

  test("test_llm_lifecycle_aggregates_text", () => {
    const s = _stream(false);
    expect(s.rtviMessageToEvent(_botMessage("bot-llm-started"))).toEqual({ type: "llm_started" });
    expect(s.rtviMessageToEvent(_botMessage("bot-llm-text", { text: "Hello " }))).toBeNull();
    expect(s.rtviMessageToEvent(_botMessage("bot-llm-text", { text: "world" }))).toBeNull();
    expect(_bare(s.rtviMessageToEvent(_botMessage("bot-llm-stopped")))).toEqual({
      type: "llm_response",
      text: "Hello world",
    });
  });

  test("test_interruption_suppresses_straggler", () => {
    const s = _stream(false);
    const interrupt = _botMessage("bot-interrupted");
    s.rtviMessageToEvent(_botMessage("bot-llm-started"));
    s.rtviMessageToEvent(_botMessage("bot-llm-text", { text: "Tell me about Paris" }));
    expect(s.rtviMessageToEvent(interrupt)).toEqual({ type: "bot_interrupted" });
    // Straggler from the interrupted response is dropped.
    expect(s.rtviMessageToEvent(_botMessage("bot-llm-text", { text: " what would" }))).toBeNull();
    expect(s.rtviMessageToEvent(_botMessage("bot-llm-stopped"))).toBeNull();
    // The genuinely new response.
    s.rtviMessageToEvent(_botMessage("bot-llm-started"));
    s.rtviMessageToEvent(_botMessage("bot-llm-text", { text: "Tokyo" }));
    expect(_bare(s.rtviMessageToEvent(_botMessage("bot-llm-stopped")))).toEqual({
      type: "llm_response",
      text: "Tokyo",
    });
  });

  test("test_raw_text_messages_are_no_events", () => {
    // A bot that turned raw text on sends it alongside the bot-llm-text and
    // bot-tts-text the stream reads, so its text isn't counted twice.
    const s = _stream(true);
    s.rtviMessageToEvent(_botMessage("bot-llm-started"));
    expect(s.rtviMessageToEvent(_botMessage("llm-raw-text", { text: "Hello" }))).toBeNull();
    s.rtviMessageToEvent(_botMessage("bot-llm-text", { text: "Hello" }));
    expect(_bare(s.rtviMessageToEvent(_botMessage("bot-llm-stopped")))).toEqual({
      type: "llm_response",
      text: "Hello",
    });
    expect(s.rtviMessageToEvent(_botMessage("tts-raw-text", { text: "Hello" }))).toBeNull();
  });

  test("test_the_deprecated_user_transcription_is_no_event", () => {
    // user-input carries the same transcriptions.
    const s = _stream();
    expect(
      s.rtviMessageToEvent(_botMessage("user-transcription", { text: "hello", final: true })),
    ).toBeNull();
  });

  test("test_user_transcription_from_message", () => {
    // The bot's reported user-input arrives as a raw RTVI message frame,
    // not a TranscriptionFrame (which the eval reserves for the bot's response).
    const s = _stream();
    const msg = (data: Dict) => _botMessage("user-input", data);

    expect(
      s.rtviMessageToEvent(msg({ text: "hello", input_type: "transcription", final: true })),
    ).toEqual({ type: "user_transcription", transcript: "hello" });
    // Interim transcriptions and chat text are ignored.
    expect(
      s.rtviMessageToEvent(msg({ text: "hel", input_type: "transcription", final: false })),
    ).toBeNull();
    expect(
      s.rtviMessageToEvent(msg({ text: "hello", input_type: "chat", final: true })),
    ).toBeNull();
  });

  test("test_backchannels_from_messages", () => {
    // The bot's backchannel counts once it was spoken to the end; the user's
    // counts as soon as the bot reports it.
    const s = _stream(true);
    const msg = (msgType: string, data: Dict) => _botMessage(msgType, data);
    const botOutput = (outputType: string, status: string, accumulated = "Mm-hmm.") =>
      msg("bot-output", {
        text: "Mm-hmm.",
        output_type: outputType,
        spoken_status: status,
        spoken_progress: { accumulated_text: accumulated, remaining_text: "" },
      });

    expect(s.rtviMessageToEvent(botOutput("backchannel", "new", ""))).toBeNull();
    expect(s.rtviMessageToEvent(botOutput("backchannel", "completed"))).toEqual({
      type: "bot_backchannel",
      text: "Mm-hmm.",
    });
    expect(s.rtviMessageToEvent(botOutput("sentence", "completed"))).toBeNull();
    expect(
      s.rtviMessageToEvent(msg("user-input", { text: "mhm", input_type: "backchannel" })),
    ).toEqual({
      type: "user_backchannel",
      text: "mhm",
    });
    expect(
      s.rtviMessageToEvent(msg("user-input", { text: "hello", input_type: "transcription" })),
    ).toBeNull();
  });

  test("test_expression_from_messages", () => {
    // Expressive conversation reports what the TTS performed: where the delivery
    // of the spoken text change, and each event and pause.
    const s = _stream(true);

    const botOutput = (
      segmentId: number,
      options: {
        textType?: string;
        text?: string;
        delivery?: string[] | null;
        status?: string;
      } = {},
    ) => {
      const data: Dict = {
        text: options.text ?? "words",
        text_type: options.textType ?? "sentence",
        segment_id: segmentId,
        will_be_spoken: true,
        spoken_status: options.status ?? "in-progress",
      };
      if (options.delivery !== undefined && options.delivery !== null) {
        data.delivery = options.delivery;
      }
      return _botMessage("bot-output", data);
    };

    const expression = (message: Dict) => {
      const event = s.rtviMessageToEvent(message);
      return event ? event.text : event;
    };

    s.rtviMessageToEvent(_botMessage("bot-llm-started"));
    // Spoken text counts as it is spoken, not when it is announced.
    expect(expression(botOutput(1, { delivery: ["excited"], status: "new" }))).toBeNull();
    expect(expression(botOutput(1, { delivery: ["excited"] }))).toBe("<<excited>>");
    expect(expression(botOutput(1, { delivery: ["excited"], status: "completed" }))).toBeNull();
    expect(expression(botOutput(2, { delivery: ["excited", "emphasis"] }))).toBe(
      "<<excited, emphasis>>",
    );
    // Delivery can change within a segment, word by word.
    expect(expression(botOutput(2, { delivery: ["calm"] }))).toBe("<<calm>>");
    // An event counts when it is heard, once.
    expect(
      expression(botOutput(3, { textType: "expression_sound", text: "laughter", status: "new" })),
    ).toBeNull();
    expect(
      expression(
        botOutput(3, { textType: "expression_sound", text: "laughter", status: "completed" }),
      ),
    ).toBe("[[laughter]]");
    expect(
      expression(
        botOutput(3, { textType: "expression_sound", text: "laughter", status: "completed" }),
      ),
    ).toBeNull();
    expect(
      expression(botOutput(4, { textType: "expression_pause", text: "600", status: "completed" })),
    ).toBe("[[pause 600]]");
    expect(expression(botOutput(5, { delivery: ["excited"] }))).toBe("<<excited>>");
    expect(expression(botOutput(6, { delivery: ["excited"] }))).toBeNull();
    expect(expression(botOutput(7, { delivery: [] }))).toBe("<<neutral>>");
    // Without expressive conversation, spoken text carries no delivery.
    expect(expression(botOutput(8))).toBeNull();
    // Each response starts from the baseline.
    s.rtviMessageToEvent(_botMessage("bot-llm-started"));
    expect(expression(botOutput(9, { delivery: [] }))).toBeNull();
  });

  test("test_reported_speaking_and_vad_events_from_messages", () => {
    // The bot's reports about the harness (its raw VAD and turn-level speaking)
    // arrive as raw messages and map to the matching scenario events.
    const s = _stream(true);
    const msg = (msgType: string) => _botMessage(msgType);

    expect(s.rtviMessageToEvent(msg("user-started-speaking"))).toEqual({
      type: "user_started_speaking",
    });
    expect(s.rtviMessageToEvent(msg("user-stopped-speaking"))).toEqual({
      type: "user_stopped_speaking",
    });
    expect(s.rtviMessageToEvent(msg("vad-user-started-speaking"))).toEqual({
      type: "vad_user_started_speaking",
    });
    expect(s.rtviMessageToEvent(msg("vad-user-stopped-speaking"))).toEqual({
      type: "vad_user_stopped_speaking",
    });
    expect(s.rtviMessageToEvent(msg("bot-interrupted"))).toEqual({ type: "bot_interrupted" });
  });

  test("test_user_started_speaking_message_discards_the_unfinished_response", () => {
    // A new user turn drops the bot's response in progress, and what the
    // bot still says of it is not its reply. The queue is left as it is.
    const s = _stream(true);
    s.rtviMessageToEvent(_botMessage("bot-llm-started"));
    s.rtviMessageToEvent(_botMessage("bot-llm-text", { text: "greeting" }));
    const msg = _botMessage("user-started-speaking");
    expect(s.rtviMessageToEvent(msg)).toEqual({ type: "user_started_speaking" });
    expect(s.rtviMessageToEvent(_botMessage("bot-llm-text", { text: " and welcome" }))).toBeNull();
    expect(s.rtviMessageToEvent(_botMessage("bot-llm-stopped"))).toBeNull();
    // The bot's next response holds none of the dropped one's text.
    s.rtviMessageToEvent(_botMessage("bot-llm-started"));
    s.rtviMessageToEvent(_botMessage("bot-llm-text", { text: "Hi!" }));
    expect(_bare(s.rtviMessageToEvent(_botMessage("bot-llm-stopped")))).toEqual({
      type: "llm_response",
      text: "Hi!",
    });
  });

  test("test_function_call", () => {
    const s = _stream();
    const event = _bare(
      s.rtviMessageToEvent(
        _botMessage("llm-function-call-in-progress", {
          function_name: "get_weather",
          tool_call_id: "c",
          arguments: { city: "Paris" },
        }),
      ),
    );
    expect(event).toEqual({ type: "function_call", name: "get_weather", args: { city: "Paris" } });
  });

  test("test_tts_text_only_in_audio_mode", () => {
    const tts = (text: string) => _botMessage("bot-tts-text", { text });
    expect(_stream(false).rtviMessageToEvent(tts("x"))).toBeNull();
    expect(_stream(true).rtviMessageToEvent(tts("spoken"))).toEqual({
      type: "tts_response",
      text: "spoken",
    });
  });

  test("test_empty_response_still_emitted", () => {
    // An interrupted response (no text) emits an empty llm_response; the
    // matcher's aggregation decides whether that should pass or fail.
    const s = _stream(false);
    expect(s.rtviMessageToEvent(_botMessage("bot-llm-started"))).toEqual({ type: "llm_started" });
    expect(_bare(s.rtviMessageToEvent(_botMessage("bot-llm-stopped")))).toEqual({
      type: "llm_response",
      text: "",
    });
  });

  test("test_unmapped_message_ignored", () => {
    const msg = _botMessage("bot-ready", {});
    expect(_stream().rtviMessageToEvent(msg)).toBeNull();
  });
});

describe("TestBotSpeaking", () => {
  // The stream follows the bot's own report of whether it is speaking.

  test("test_the_bots_speaking_frames_become_events_and_a_wait", async () => {
    const stream = _stream();
    expect(stream.botSpeaking).toBe(false);
    expect(await stream.waitBotQuiet(0.01)).toBe(true);

    expect(stream.rtviMessageToEvent(_botMessage("bot-started-speaking"))).toEqual({
      type: "bot_started_speaking",
    });
    expect(stream.botSpeaking).toBe(true);
    expect(await stream.waitBotQuiet(0.05)).toBe(false);

    expect(stream.rtviMessageToEvent(_botMessage("bot-stopped-speaking"))).toEqual({
      type: "bot_stopped_speaking",
    });
    expect(stream.botSpeaking).toBe(false);
    expect(await stream.waitBotQuiet(0.01)).toBe(true);
  });

  test("test_an_interruption_counts_as_the_bot_going_quiet", () => {
    const stream = _stream();
    stream.rtviMessageToEvent(_botMessage("bot-started-speaking"));
    stream.rtviMessageToEvent(_botMessage("bot-interrupted"));
    expect(stream.botSpeaking).toBe(false);
  });
});

/** A client that notes when each user turn went out, and sends nothing anywhere. */
class _SendsClient {
  hasUserTts = false;
  sentAt: number[] = [];

  async sendText(_text: string): Promise<void> {
    this.sentAt.push(monotonic());
  }
}

/** A driver playing `turns` over `stream`, sending through `client`. */
function _driver(
  stream: EvalEventStream,
  turns: EvalScriptTurn[],
  options: { client?: any; progress?: any[] | null } = {},
): EvalScriptDriver {
  const progress = options.progress ?? null;
  const onProgress = async (p: unknown) => {
    if (progress !== null) {
      progress.push(p);
    }
  };

  return new EvalScriptDriver({
    scenario: new EvalScriptScenario({ name: "t", turns }),
    defaultTimeoutMs: 5000,
    client: options.client ?? null,
    stream,
    judge: null,
    trace: new EvalTrace(),
    progress: onProgress,
  });
}

describe("TestSendWaitsForTheBot", () => {
  // A turn is not sent over a speaking bot.

  /** How long after the run began the driver sent its one turn. */
  const _sendDelay = async (stream: EvalEventStream): Promise<number> => {
    const client = new _SendsClient();
    const driver = _driver(stream, [new EvalScriptTurn({ user: "hi" })], { client });
    const started = monotonic();
    await driver.run();
    return client.sentAt[0]! - started;
  };

  /** Run an observing turn after a first one while `finish` ends the bot's previous reply. */
  const _observeAfterReply = async (
    stream: EvalEventStream,
    finish: () => Promise<void>,
  ): Promise<void> => {
    const driver = _driver(stream, [
      new EvalScriptTurn({ user: null }),
      new EvalScriptTurn({ user: null }),
    ]);
    const task = createTask(() => finish());
    await driver.run();
    await task;
  };

  test("test_the_send_waits_until_the_bot_stops_speaking", async () => {
    const stream = _stream();
    stream.rtviMessageToEvent(_botMessage("bot-started-speaking"));

    const task = createTask(async () => {
      await sleep(0.15);
      stream.rtviMessageToEvent(_botMessage("bot-stopped-speaking"));
    });
    const delay = await _sendDelay(stream);
    await task;
    expect(delay).toBeGreaterThanOrEqual(0.15);
  });

  test("test_the_send_waits_until_the_bot_speech_is_transcribed", async () => {
    const stream = _stream(true);
    // The bot is quiet, but the last segment of what it said is still with the STT.
    stream.botSegmentEnded();

    const task = createTask(async () => {
      await sleep(0.15);
      stream.botSegmentTranscribed();
    });
    const delay = await _sendDelay(stream);
    await task;
    expect(delay).toBeGreaterThanOrEqual(0.15);
  });

  test("test_an_observing_turn_lets_the_previous_reply_end_first", async () => {
    // The bot is still speaking turn 1's reply when turn 2, which only
    // listens for the bot's next move, begins: the rest of that reply,
    // however late its transcription lands, is not turn 2's response.
    const stream = _stream(true);
    stream.rtviMessageToEvent(_botMessage("bot-started-speaking"));
    await stream.append({ type: "response", text: "Spring in Japan is gorgeous." });

    const finishReply = async () => {
      await sleep(0.1);
      stream.rtviMessageToEvent(_botMessage("bot-stopped-speaking"));
    };

    await _observeAfterReply(stream, finishReply);
    // The queued tail is gone, and one transcribed after the wait is stale.
    await expect(stream.nextEvent("response", monotonic() + 0.05)).rejects.toBeInstanceOf(
      TimeoutError,
    );
    await stream.botTurnStopped("Do you have cities in mind?");
    await expect(stream.nextEvent("response", monotonic() + 0.05)).rejects.toBeInstanceOf(
      TimeoutError,
    );
  });

  test("test_an_observing_turn_takes_the_bots_next_speech_without_its_llm", async () => {
    // Once the previous reply is over, what the bot says next is the
    // observing turn's, even when its LLM did not produce it.
    const stream = _stream(true);
    stream.rtviMessageToEvent(_botMessage("bot-started-speaking"));

    const finishReply = async () => {
      await sleep(0.1);
      stream.rtviMessageToEvent(_botMessage("bot-stopped-speaking"));
    };

    await _observeAfterReply(stream, finishReply);
    stream.rtviMessageToEvent(_botMessage("bot-started-speaking"));
    await stream.botTurnStopped("Are you still there?");
    const event = await stream.nextEvent("response", monotonic() + 0.05);
    expect(event.text).toBe("Are you still there?");
  });

  test("test_an_observing_turn_lets_the_previous_reply_finish_transcribing", async () => {
    // The bot has finished turn 1's reply when turn 2, which only listens
    // for the bot's next move, begins, but the reply's last sentence is
    // still being transcribed: it is not turn 2's response.
    const stream = _stream(true);
    stream.botTurnStarted();
    stream.botSegmentEnded();

    const transcribeSoon = async () => {
      await sleep(0.1);
      stream.botSegmentTranscribed();
      await stream.botTurnStopped("Spring in Japan is gorgeous.");
    };

    await _observeAfterReply(stream, transcribeSoon);
    await expect(stream.nextEvent("response", monotonic() + 0.05)).rejects.toBeInstanceOf(
      TimeoutError,
    );
  });

  test("test_a_quiet_bot_holds_nothing_up", async () => {
    expect(await _sendDelay(_stream())).toBeLessThan(0.05);
  });
});

describe("TestJudgeNoIsProvisional", () => {
  // A judge's "no" fails the reply only once the reply is over.

  const exp = () => new EvalExpectation({ event: "response", eval: "gives the weather" });
  const _match = async (s: ExpectationMatcher, budgetMs = 5000) =>
    await s.match(exp(), monotonic(), budgetMs, 0, 0);

  test("test_a_no_while_the_bot_speaks_waits_for_the_rest", async () => {
    const judge = new _FakeJudge(["no", "yes"]);
    const [s, stream] = _matcher(judge, true);
    stream.rtviMessageToEvent(_botMessage("bot-started-speaking"));
    await stream.append({ type: "response", text: "Sure. Why don't skeletons fight?" });

    const task = createTask(async () => {
      await sleep(0.1);
      await stream.append({ type: "response", text: "The weather is 75 degrees." });
    });
    expect(await _match(s)).toBeNull();
    await task;
    expect(judge.calls).toEqual(["gives the weather", "gives the weather"]);
  });

  test("test_a_no_after_the_bot_stopped_waits_out_the_transcription", async () => {
    const judge = new _FakeJudge(["no", "yes"]);
    const [s, stream] = _matcher(judge, true);
    await stream.append({ type: "response", text: "Transferring you now." });

    const task = createTask(async () => {
      await sleep(0.1);
      await stream.append({ type: "response", text: "The boots cost $299." });
    });
    expect(await _match(s)).toBeNull();
    await task;
  });

  // NOTE: upstream patches `matcher.JUDGE_NO_GRACE_S` down to 0.1s; an ES
  // module's exported const cannot be patched, so this waits out the real
  // 2s grace (still well inside the 5s budget) with the same assertions.
  test("test_a_no_on_a_finished_reply_fails", async () => {
    const judge = new _FakeJudge(["no"]);
    const [s, stream] = _matcher(judge, true);
    await stream.append({ type: "response", text: "I like turtles." });
    const failure = await _match(s);
    expect(failure).not.toBeNull();
    expect(failure!.kind).toBe("judge_no");
  });

  test("test_a_failed_judge_call_is_no_verdict_at_once", async () => {
    // A provider out of credits, say: nothing was decided about the reply.
    const judge = new _FakeJudge(["none"]);
    const [s, stream] = _matcher(judge, true);
    await stream.append({ type: "response", text: "I like turtles." });
    const failure = await _match(s);
    expect(failure).not.toBeNull();
    expect(failure!.kind).toBe("judge_no_verdict");
    expect(failure!.reason).toContain("judge said none: (none)");
  });

  test("test_a_failed_judge_call_on_a_single_event_is_no_verdict", async () => {
    const judge = new _FakeJudge(["none"]);
    const [s, stream] = _matcher(judge);
    await stream.append({ type: "user_transcription", text: "hello" });
    const expectation = new EvalExpectation({ event: "user_transcription", eval: "says hello" });
    const failure = await s.match(expectation, monotonic(), 1000, 0, 0);
    expect(failure).not.toBeNull();
    expect(failure!.kind).toBe("judge_no_verdict");
    expect(failure!.reason).toContain("judge said none — (none)");
  });
});

describe("TestBotTurnStrategies", () => {
  // A persona's LLM also judges whether the bot finished; a scripted run's turns are smart turn's.

  /** The turn strategies the client cuts the bot's transcribed speech into turns with. */
  const _strategies = async (persona: EvalPersona | null) => {
    const client = _client(true, { botStt: new _TwoSpeakerSTT(), persona });
    return await _botTurnAggregators(async (built) => {
      await _sentBy(client);
      expect(built.length).toBe(1);
      return built[0]!.builtWith.userTurnStrategies;
    });
  };

  test("test_a_simulation_waits_for_the_persona_to_judge_the_bot_done", async () => {
    // Smart turn hears a finished turn at the end of each sentence the bot's
    // TTS speaks; the turn ends once the persona's LLM marks it complete.
    const persona = new EvalPersona("A caller.", "A goal.", new _ScriptedPersonaLLM({}));
    expect(await _strategies(persona)).toBeInstanceOf(FilterIncompleteUserTurnStrategies);
  });

  test("test_a_scripted_run_keeps_the_default_strategies", async () => {
    expect(await _strategies(null)).toBeNull();
  });
});

describe("TestClosingBotTurn", () => {
  // The bot's turn after the persona hangs up ends once the bot stopped speaking.

  /** The strategy and text of each turn the aggregator ends after the persona hung up. */
  const _closingTurns = async (framesToSend: Frame[]): Promise<[unknown, string][]> => {
    const persona = _persona();
    persona.hangUp();
    // A speech timeout stands in for smart turn, hearing an end at every sentence.
    const strategies = new FilterIncompleteUserTurnStrategies({
      stop: [new SpeechTimeoutUserTurnStopStrategy({ userSpeechTimeout: 0.1 })],
    });
    const aggregator = new LLMUserAggregator(persona.context, {
      params: new LLMUserAggregatorParams({ userTurnStrategies: strategies }),
    });
    const turns: [unknown, string][] = [];

    aggregator.eventHandler(
      "on_user_turn_stopped",
      async (_aggregator: unknown, strategy: unknown, message: { content: string }) => {
        turns.push([strategy, message.content]);
      },
    );

    const sink = new _BotFrameSink(_stream(true), { persona });
    await runTest(new Pipeline([aggregator, sink]), {
      // Well short of the controller's 5 s stop timeout.
      framesToSend: [...framesToSend, new SleepFrame({ sleep: 1.0 })],
    });
    return turns;
  };

  test("test_the_closing_turn_ends_when_the_bot_stopped_speaking", async () => {
    const turns = await _closingTurns([
      _botReport("bot-started-speaking"),
      new VADUserStartedSpeakingFrame(),
      new TranscriptionFrame({ text: "Goodbye!", userId: "bot", timestamp: "t" }),
      new VADUserStoppedSpeakingFrame(),
      _botReport("bot-stopped-speaking"),
    ]);
    // The completion gate ended the turn, not the stop timeout or the EndFrame.
    expect(turns.length).toBe(1);
    expect(turns[0]![0]).toBeInstanceOf(LLMTurnCompletionUserTurnStopStrategy);
  });

  test("test_a_pause_between_sentences_does_not_end_the_closing_turn", async () => {
    const turns = await _closingTurns([
      _botReport("bot-started-speaking"),
      new VADUserStartedSpeakingFrame(),
      new TranscriptionFrame({
        text: "Your table for two is booked.",
        userId: "bot",
        timestamp: "t",
      }),
      new VADUserStoppedSpeakingFrame(),
      // Past the speech timeout, with the bot still speaking.
      new SleepFrame({ sleep: 0.3 }),
      new VADUserStartedSpeakingFrame(),
      new TranscriptionFrame({ text: "See you Friday at seven.", userId: "bot", timestamp: "t" }),
      new VADUserStoppedSpeakingFrame(),
      new SleepFrame({ sleep: 0.3 }),
      _botReport("bot-stopped-speaking"),
    ]);
    expect(turns.length).toBe(1);
    const [strategy, text] = turns[0]!;
    expect(strategy).toBeInstanceOf(LLMTurnCompletionUserTurnStopStrategy);
    expect(text).toBe("Your table for two is booked. See you Friday at seven.");
  });
});

describe("TestBotTurn", () => {
  // The bot's finished spoken turn is the reply only once its LLM has answered the input.

  /** The responses an expectation can match, in order. */
  const _responses = async (s: EvalEventStream): Promise<string[]> => {
    const out: string[] = [];
    while (true) {
      try {
        const event = await s.nextEvent("response", monotonic() + 0.01);
        out.push(event.text as string);
      } catch (e) {
        if (e instanceof TimeoutError) {
          return out;
        }
        throw e;
      }
    }
  };

  test("test_turn_after_input_and_llm_restart_is_the_reply", async () => {
    const s = _stream(true);
    s.inputSent();
    s.rtviMessageToEvent(_botMessage("bot-llm-started")); // the bot's new response
    await s.botTurnStopped("Tokyo.");
    expect(await _responses(s)).toEqual(["Tokyo."]);
  });

  test("test_turn_before_llm_restart_is_dropped", async () => {
    const s = _stream(true);
    s.inputSent();
    await s.botTurnStopped("straggler");
    expect(await _responses(s)).toEqual([]);
  });

  test("test_bot_first_turn_needs_no_input", async () => {
    const s = _stream(true);
    await s.botTurnStopped("Hello there!");
    expect(await _responses(s)).toEqual(["Hello there!"]);
  });

  test("test_empty_turn_is_not_a_response", async () => {
    const s = _stream(true);
    await s.botTurnStopped("");
    expect(await _responses(s)).toEqual([]);
  });

  const _bot = (s: EvalEventStream, ...msgTypes: string[]): void => {
    for (const msgType of msgTypes) {
      s.rtviMessageToEvent(_botMessage(msgType));
    }
  };

  test("test_a_send_that_cuts_into_a_reply_drops_its_tail", async () => {
    // The rest of the reply the send talked over is not the reply to it,
    // however late its turn ends.
    const s = _stream(true);
    _bot(s, "bot-llm-started", "bot-started-speaking");
    s.botTurnStarted();
    s.inputSent();
    _bot(s, "user-started-speaking", "bot-interrupted", "bot-stopped-speaking");
    await s.botTurnStopped("We're open Monday to Friday, nine to");
    _bot(s, "bot-llm-started", "bot-started-speaking");
    s.botTurnStarted();
    await s.botTurnStopped("On weekends we're open ten to four.");
    expect(await _responses(s)).toEqual(["On weekends we're open ten to four."]);
  });

  test("test_a_reply_the_bot_cuts_short_itself_is_matched_from_its_next_response", async () => {
    // The bot's turn detection starts a user turn while nobody speaks, and
    // the bot starts its reply over: the scripted turn's reply is the new one.
    const s = _stream(true);
    s.inputSent();
    _bot(s, "bot-llm-started", "bot-started-speaking");
    s.botTurnStarted();
    _bot(s, "user-started-speaking", "bot-interrupted", "bot-stopped-speaking");
    await s.botTurnStopped("Yes, on Fridays we're open a bit later, from");
    _bot(s, "user-stopped-speaking", "bot-llm-started", "bot-started-speaking");
    s.botTurnStarted();
    await s.botTurnStopped("Sorry, I missed that. On Fridays we're open until eleven.");
    expect(await _responses(s)).toEqual([
      "Sorry, I missed that. On Fridays we're open until eleven.",
    ]);
  });
});

describe("TestInterruptionKeepsTheUsersTurn", () => {
  // The bot's reports of the user's turn starting survive the interruption sent right behind them.

  /** Feed the bot's messages as the sink does, back to back, to a turn waiting for `event`. */
  const _expect = async (messages: string[], event: string): Promise<EvalEvent> => {
    const s = _stream(true);
    s.inputSent();
    const waiting = createTask(() => s.nextEvent(event, monotonic() + 1));
    await sleep(0);
    for (const msgType of messages) {
      const message = { label: RTVI.MESSAGE_LABEL, type: msgType };
      const reported = s.rtviMessageToEvent(message);
      if (reported !== null) {
        await s.append(reported);
      }
    }
    return await waiting;
  };

  test("test_user_started_speaking_survives_the_interruption_behind_it", async () => {
    const matched = await _expect(
      ["user-started-speaking", "bot-interrupted"],
      "user_started_speaking",
    );
    expect(matched.type).toBe("user_started_speaking");
  });

  test("test_vad_user_started_speaking_survives_both_reports_behind_it", async () => {
    const matched = await _expect(
      ["vad-user-started-speaking", "user-started-speaking", "bot-interrupted"],
      "vad_user_started_speaking",
    );
    expect(matched.type).toBe("vad_user_started_speaking");
  });

  test("test_bot_interrupted_still_matches", async () => {
    const matched = await _expect(["user-started-speaking", "bot-interrupted"], "bot_interrupted");
    expect(matched.type).toBe("bot_interrupted");
  });

  test("test_a_send_still_drops_the_turn_befores_reports", async () => {
    // Left queued, they would match the next turn's expectation.
    const s = _stream(true);
    for (const kind of ["vad_user_started_speaking", "user_started_speaking", "bot_interrupted"]) {
      await s.append({ type: kind });
    }
    s.dropPendingBotOutput("before send");
    await expect(s.nextAny(monotonic() + 0.05)).rejects.toBeInstanceOf(TimeoutError);
  });
});

describe("TestInterruptingSendDropsOpenBotTurn", () => {
  // A send over a speaking bot drops what its open turn holds of the bot's earlier speech.

  /** How often saying `text` resets the bot's turn. */
  const _resets = async (text: string, options: { botSpeaking: boolean }): Promise<number> => {
    const stream = _stream(true);
    const client = _client(true, { stream, botStt: new _TwoSpeakerSTT() });
    if (options.botSpeaking) {
      stream.rtviMessageToEvent(_botMessage("bot-started-speaking"));
    }
    return await _botTurnAggregators(async (built) => {
      await _sentBy(client, () => client.say(text));
      return built[0]!.resets;
    });
  };

  test("test_a_send_over_a_speaking_bot_resets_its_turn", async () => {
    expect(await _resets("Actually, tell me a joke instead.", { botSpeaking: true })).toBe(1);
  });

  test("test_a_send_to_a_quiet_bot_leaves_its_turn_alone", async () => {
    expect(await _resets("What is the capital of Germany?", { botSpeaking: false })).toBe(0);
  });
});

describe("TestBotSpeechGate", () => {
  // After a send that talked over the bot, its speech from before its reply is
  // dropped by the time its audio began.

  const _run = async (
    gate: FrameProcessor,
    frames: any[],
    direction: FrameDirection = FrameDirection.DOWNSTREAM,
  ) => await runTest(gate, { framesToSend: frames, framesToSendDirection: direction });

  const _texts = (down: any[]) =>
    down.filter((f) => f instanceof TranscriptionFrame).map((f) => f.text);

  test("test_a_segment_from_before_an_interrupting_send_is_dropped_however_late_it_lands", async () => {
    const stream = _stream(true);
    const gate = new _BotSpeechGate(stream, new EvalTrace(), []);
    const before = monotonic();
    stream.rtviMessageToEvent(_botMessage("bot-started-speaking")); // the send talks over the bot
    stream.inputSent();
    stream.rtviMessageToEvent(_botMessage("bot-stopped-speaking"));
    stream.rtviMessageToEvent(_botMessage("bot-started-speaking")); // the reply
    const after = monotonic();
    const stale = new _BotSegmentTranscriptionFrame({
      text: "He had seen sunken,",
      userId: "",
      timestamp: "",
      segmentStartedAt: before,
    });
    const fresh = new _BotSegmentTranscriptionFrame({
      text: "Why don't scientists trust atoms?",
      userId: "",
      timestamp: "",
      segmentStartedAt: after,
    });
    const [down] = await _run(gate, [stale, fresh]);
    expect(_texts(down)).toEqual([fresh.text]);
  });

  test("test_a_segment_the_bot_began_after_the_send_but_before_its_reply_is_dropped", async () => {
    // The bot goes on speaking until it notices the user talking over it.
    const stream = _stream(true);
    const gate = new _BotSpeechGate(stream, new EvalTrace(), []);
    stream.rtviMessageToEvent(_botMessage("bot-started-speaking"));
    stream.inputSent();
    const stillSpeaking = monotonic();
    stream.rtviMessageToEvent(_botMessage("bot-stopped-speaking"));
    stream.rtviMessageToEvent(_botMessage("bot-started-speaking")); // the reply
    const reply = monotonic();
    const stale = new _BotSegmentTranscriptionFrame({
      text: "She swam past",
      userId: "",
      timestamp: "",
      segmentStartedAt: stillSpeaking,
    });
    const fresh = new _BotSegmentTranscriptionFrame({
      text: "Why don't oysters donate to charity?",
      userId: "",
      timestamp: "",
      segmentStartedAt: reply,
    });
    const [down] = await _run(gate, [stale, fresh]);
    expect(_texts(down)).toEqual([fresh.text]);
  });

  test("test_a_segment_from_before_an_observing_turn_is_dropped", async () => {
    // The previous reply's last segment is transcribed after the observing
    // turn began; what the bot says once it speaks again gets through.
    const stream = _stream(true);
    const gate = new _BotSpeechGate(stream, new EvalTrace(), []);
    const before = monotonic();
    stream.observingBoundary();
    stream.rtviMessageToEvent(_botMessage("bot-started-speaking")); // a presence check
    const after = monotonic();
    const stale = new _BotSegmentTranscriptionFrame({
      text: "Do you have cities in mind?",
      userId: "",
      timestamp: "",
      segmentStartedAt: before,
    });
    const fresh = new _BotSegmentTranscriptionFrame({
      text: "Are you still there?",
      userId: "",
      timestamp: "",
      segmentStartedAt: after,
    });
    const [down] = await _run(gate, [stale, fresh]);
    expect(_texts(down)).toEqual([fresh.text]);
  });

  test("test_an_ordinary_send_drops_nothing", async () => {
    // The bot was quiet at the send, which waited for its speech to be
    // transcribed; a transcript of earlier audio arriving anyway is kept.
    const stream = _stream(true);
    const gate = new _BotSpeechGate(stream, new EvalTrace(), []);
    const before = monotonic();
    stream.inputSent();
    const old = new _BotSegmentTranscriptionFrame({
      text: "earlier audio",
      userId: "",
      timestamp: "",
      segmentStartedAt: before,
    });
    const [down] = await _run(gate, [old]);
    expect(_texts(down)).toEqual(["earlier audio"]);
  });

  test("test_a_plain_transcript_passes", async () => {
    const stream = _stream(true);
    stream.rtviMessageToEvent(_botMessage("bot-started-speaking"));
    stream.inputSent();
    const gate = new _BotSpeechGate(stream, new EvalTrace(), []);
    const plain = new TranscriptionFrame({ text: "untagged", userId: "", timestamp: "" });
    const [down] = await _run(gate, [plain]);
    expect(_texts(down)).toEqual(["untagged"]);
  });

  test("test_the_gate_records_when_each_segment_began_as_it_ends", async () => {
    const starts: number[] = [];
    const stream = _stream(true);
    const gate = new _BotSpeechGate(stream, new EvalTrace(), starts);
    const t0 = monotonic();
    await _run(
      gate,
      [new VADUserStartedSpeakingFrame(), new VADUserStoppedSpeakingFrame()],
      FrameDirection.UPSTREAM,
    );
    expect(starts.length).toBe(1);
    expect(starts[0]!).toBeGreaterThanOrEqual(t0);
    // The ended segment awaits transcription, so the bot's speech is not
    // yet fully accounted for.
    expect(await stream.waitBotTranscribed(0.01)).toBe(false);
  });
});

describe("TestTagBotSegments", () => {
  // Each transcription run takes the start of the segment it transcribes, yield or not.

  test("test_runs_pair_with_starts_in_order_even_when_one_yields_nothing", async () => {
    const decoder = new TextDecoder();
    const stt = {
      async *runStt(audio: Uint8Array) {
        const text = decoder.decode(audio);
        if (text === "silence") {
          return;
        }
        yield new TranscriptionFrame({ text, userId: "", timestamp: "" });
      },
    };
    const starts = [1.0, 2.0, 3.0];
    _tagBotSegments(stt as any, starts);

    const collect = async (audio: string) => {
      const out: any[] = [];
      for await (const f of stt.runStt(new TextEncoder().encode(audio))) out.push(f);
      return out;
    };

    const first = await collect("first");
    const none = await collect("silence");
    const third = await collect("third");
    expect([first[0].text, first[0].segmentStartedAt]).toEqual(["first", 1.0]);
    expect([third[0].text, third[0].segmentStartedAt]).toEqual(["third", 3.0]);
    expect(starts.length).toBe(0);
    // Every run, the empty one included, ends by closing its segment.
    for (const frames of [first, none, third]) {
      expect(frames[frames.length - 1]).toBeInstanceOf(_BotSegmentTranscribedFrame);
    }
  });

  test("test_the_sink_reports_a_closed_segment_as_transcribed", async () => {
    const stream = _stream(true);
    stream.botSegmentEnded();
    const sink = new _BotFrameSink(stream);
    const [down] = await runTest(sink, { framesToSend: [new _BotSegmentTranscribedFrame()] });
    expect(await stream.waitBotTranscribed(0.01)).toBe(true);
    expect(down.some((f) => f instanceof _BotSegmentTranscribedFrame)).toBe(false);
  });
});

class _StreamingSTT extends STTService {
  override async *runStt(_audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
    yield null;
  }
}

/** A `judge.transcription` factory that returns a streaming STT. */
export function _streamingSttFactory(_config: Dict): STTService {
  return new _StreamingSTT();
}

/** A segmented STT whose every segment holds two diarized speaker runs. */
class _TwoSpeakerSTT extends SegmentedSTTService {
  override async *runStt(_audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
    yield new TranscriptionFrame({
      text: "Hi there.",
      userId: "",
      timestamp: "",
      speaker: new TranscriptionSpeaker({ label: "0", number: 1 }),
    });
    yield new TranscriptionFrame({
      text: "Hello.",
      userId: "",
      timestamp: "",
      speaker: new TranscriptionSpeaker({ label: "1", number: 2 }),
    });
  }
}

describe("TestBotSTTMustBeSegmented", () => {
  // The bot's speech is transcribed by a segmented STT or not at all.

  const _clientWith = (botStt: STTService | null) =>
    new EvalClient("ws://localhost:0", {
      stream: _stream(),
      trace: new EvalTrace(),
      botStt,
    });

  test("test_a_streaming_stt_is_refused_by_name", () => {
    expect(() => _clientWith(new _StreamingSTT())).toThrow(/_StreamingSTT is not one/);
  });

  test("test_a_segmented_stt_or_none_is_accepted", () => {
    _clientWith(new _TwoSpeakerSTT());
    _clientWith(null);
  });

  test("test_a_transcription_factory_returning_a_streaming_stt_is_refused", async () => {
    const scenario = new EvalScriptScenario({
      name: "t",
      turns: [
        new EvalScriptTurn({ user: "hi", expect: [new EvalExpectation({ event: "response" })] }),
      ],
      botAudio: true,
      transcriber: { factory: `${import.meta.path}._streamingSttFactory` },
    });
    await expect(EvalSession.fromScenario(scenario, "ws://localhost:0")).rejects.toThrow(
      /_StreamingSTT is not one/,
    );
  });

  test("test_a_session_given_a_streaming_stt_is_refused_before_it_runs", async () => {
    const scenario = new EvalScriptScenario({ name: "t", turns: [], botAudio: true });
    await expect(
      EvalSession.fromScenario(scenario, "ws://localhost:0", { botStt: new _StreamingSTT() }),
    ).rejects.toThrow(Error);
  });
});

describe("TestTagBotSegmentsKeepsSpeakers", () => {
  // A tagged segment's speaker runs keep their speakers, so only the last is finalized.

  test("test_two_speaker_runs_keep_their_speakers_and_only_the_last_is_finalized", async () => {
    const stt = new _TwoSpeakerSTT();
    _tagBotSegments(stt, [1.0]);

    const [pushed] = await runTest(stt, {
      framesToSend: [
        new VADUserStartedSpeakingFrame(),
        new InputAudioRawFrame({
          audio: Uint8Array.from({ length: 320 }, (_, i) => (i % 2 === 0 ? 1 : 0)),
          sampleRate: 16000,
          numChannels: 1,
        }),
        new VADUserStoppedSpeakingFrame(),
      ],
    });

    const runs = pushed.filter((f) => f instanceof TranscriptionFrame) as TranscriptionFrame[];
    expect(runs.map((f) => [f.text, f.speaker ? f.speaker.label : null, f.finalized])).toEqual([
      ["Hi there.", "0", false],
      ["Hello.", "1", true],
    ]);
  });

  test("test_a_tagged_transcript_keeps_every_field_it_was_built_with", async () => {
    const original = new TranscriptionFrame({
      text: "Hi there.",
      userId: "bot",
      timestamp: "2026-11-14T00:00:00Z",
      language: Language.EN,
      result: { raw: true },
      finalized: true,
      speaker: new TranscriptionSpeaker({ label: "0", number: 1 }),
      perception: [new PerceptionSignal({ name: "tone", labels: [["calm", 0.9]] })],
    });

    class _OneFrameSTT extends SegmentedSTTService {
      override async *runStt(_audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
        yield original;
      }
    }

    const stt = new _OneFrameSTT();
    _tagBotSegments(stt, [1.0]);
    const frames: any[] = [];
    for await (const f of stt.runStt(new TextEncoder().encode("audio"))) frames.push(f);
    const tagged = frames[0];

    expect(tagged).toBeInstanceOf(_BotSegmentTranscriptionFrame);
    expect(tagged.segmentStartedAt).toBe(1.0);
    // Every field `TranscriptionFrame` is built with (upstream's `init` fields).
    for (const field of [
      "text",
      "userId",
      "timestamp",
      "language",
      "result",
      "finalized",
      "speaker",
      "perception",
    ]) {
      expect(tagged[field], field).toEqual((original as any)[field]);
    }
  });
});

describe("TestBotTranscribed", () => {
  // The bot's speech is accounted for once nothing awaits transcription and no turn is open.

  test("test_segments_and_turns_hold_the_wait", async () => {
    const s = _stream(true);
    expect(await s.waitBotTranscribed(0.01)).toBe(true);
    // A segment the VAD still hears is speech not yet accounted for.
    s.botSegmentStarted();
    expect(await s.waitBotTranscribed(0.01)).toBe(false);
    s.botSegmentEnded();
    expect(await s.waitBotTranscribed(0.01)).toBe(false);
    s.botTurnStarted();
    s.botSegmentTranscribed();
    // The transcript is in, but the turn it feeds is still open.
    expect(await s.waitBotTranscribed(0.01)).toBe(false);
    await s.botTurnStopped("Hello there!");
    expect(await s.waitBotTranscribed(0.01)).toBe(true);
  });
});

describe("TestBotEnded", () => {
  // Once the bot ends the call, a wait for its next event fails at once, after
  // anything still on its way.

  test("test_a_wait_fails_at_once_once_the_bot_ended_the_call", async () => {
    const s = _stream();
    s.rtviMessageToEvent(_botMessage("bot-started-speaking"));
    s.botEnded();
    await s.append({ type: "bot_ended" });
    expect(s.botSpeaking).toBe(false);
    const started = monotonic();
    await expect(s.nextEvent("llm_response", monotonic() + 5)).rejects.toBeInstanceOf(
      EvalBotEndedError,
    );
    expect(monotonic() - started).toBeLessThan(1);
  });

  test("test_an_event_queued_before_the_bot_ended_still_matches", async () => {
    const s = _stream();
    await s.append({ type: "llm_response", text: "Goodbye!" });
    s.botEnded();
    await s.append({ type: "bot_ended" });
    const event = await s.nextEvent("llm_response", monotonic() + 5);
    expect(event.text).toBe("Goodbye!");
  });

  test("test_a_transcript_landing_after_the_bot_ended_still_matches", async () => {
    const s = _stream(true);
    s.botTurnStarted();
    s.botEnded();
    const wait = createTask(() => s.nextEvent("response", monotonic() + 5));
    await sleep(0.05);
    expect(wait.done()).toBe(false);
    await s.botTurnStopped("Goodbye!");
    expect((await wait).text).toBe("Goodbye!");
  });

  test("test_dropping_the_queued_bot_ended_event_keeps_the_call_ended", async () => {
    const s = _stream();
    s.botEnded();
    await s.append({ type: "bot_ended" });
    s.dropPendingBotOutput("before send");
    await expect(s.nextEvent("llm_response", monotonic() + 5)).rejects.toBeInstanceOf(
      EvalBotEndedError,
    );
  });

  test("test_an_empty_reply_then_the_bot_ending_fails_at_once", async () => {
    const [m, stream] = _matcher();
    await stream.append({ type: "llm_response", text: "" });
    stream.botEnded();
    const expectation = new EvalExpectation({ event: "llm_response", textContains: "Berlin" });
    await expect(m.match(expectation, monotonic(), 5000, 0, 0)).rejects.toBeInstanceOf(
      EvalBotEndedError,
    );
  });

  test("test_the_driver_fails_the_turn_as_the_bot_ended_it", async () => {
    const progress: any[] = [];
    const stream = _stream();
    const turn = new EvalScriptTurn({
      user: "hi",
      expect: [new EvalExpectation({ event: "llm_response" })],
    });
    const driver = _driver(stream, [turn], { client: new _SendsClient(), progress });
    stream.botEnded();

    const failures = await driver.run();

    expect(failures.map((f: any) => f.kind)).toEqual(["bot_ended"]);
    expect(failures[0]!.reason).toContain("the bot ended the call");
    expect(driver.turns[0]!.expectations[0]!.passed).toBe(false);
    expect(progress[progress.length - 1].status).toBe("failed");
  });

  test("test_a_send_after_wait_fails_at_once_once_the_bot_ended_the_call", async () => {
    const progress: any[] = [];
    const stream = _stream();
    const sendAfter = new EvalSendAfter({ event: "bot_started_speaking", delayMs: 0 });
    const turn = new EvalScriptTurn({ user: "hi", sendAfter });
    const driver = _driver(stream, [turn], { client: new _SendsClient(), progress });
    stream.botEnded();

    const started = monotonic();
    const failures = await driver.run();

    expect(failures.length).toBe(1);
    const failure = failures[0]!;
    expect(monotonic() - started).toBeLessThan(1);
    expect(failure.kind).toBe("bot_ended");
    expect(failure.reason).toContain("the bot ended the call");
    expect(progress[progress.length - 1].status).toBe("failed");
  });
});

/** A client whose bot answers each line sent with the events listed for it. */
class _RepliesClient {
  hasUserTts = false;
  _stream: EvalEventStream;
  _replies: Record<string, Dict[]>;

  constructor(stream: EvalEventStream, replies: Record<string, Dict[]>) {
    this._stream = stream;
    this._replies = replies;
  }

  async sendText(text: string): Promise<void> {
    for (const event of this._replies[text] ?? []) {
      // As the client reports its own pipeline's errors.
      if (event.type === HARNESS_ERROR_EVENT) {
        this._stream.harnessFailed(event.text);
      }
      await this._stream.append(event as EvalEvent);
    }
  }
}

describe("TestHarnessError", () => {
  // A failure in the harness's own pipeline fails the run as an error, not the bot.

  const _harnessDriver = (
    turns: EvalScriptTurn[],
    replies: Record<string, Dict[]>,
  ): EvalScriptDriver => {
    const stream = _stream();
    return new EvalScriptDriver({
      scenario: new EvalScriptScenario({ name: "t", turns }),
      defaultTimeoutMs: 5000,
      client: new _RepliesClient(stream, replies) as any,
      stream,
      judge: null,
      trace: new EvalTrace(),
      progress: async () => {},
    });
  };

  test("test_a_harness_error_fails_the_turn_at_once_as_an_error", async () => {
    const turn = new EvalScriptTurn({
      user: "hi",
      expect: [new EvalExpectation({ event: "llm_response", withinMs: 5000 })],
    });
    const error = { type: HARNESS_ERROR_EVENT, text: "TTS failed" };
    const driver = _harnessDriver([turn], { hi: [error] });

    const started = monotonic();
    const failures = await driver.run();

    expect(monotonic() - started).toBeLessThan(1);
    expect(failures.map((f) => [f.kind, f.reason])).toEqual([["error", "TTS failed"]]);
  });

  test("test_dropping_the_queued_harness_error_keeps_the_run_failed", async () => {
    // A send drops the bot's queued output, a queued harness_error with it.
    const s = _stream();
    s.harnessFailed("STT failed");
    await s.append({ type: HARNESS_ERROR_EVENT, text: "STT failed" });
    s.dropPendingBotOutput("before send");
    await expect(s.nextEvent("llm_response", monotonic() + 5)).rejects.toBeInstanceOf(
      EvalHarnessError,
    );
  });

  test("test_a_send_after_wait_fails_at_once_as_an_error", async () => {
    const sendAfter = new EvalSendAfter({ event: "bot_started_speaking", delayMs: 0 });
    const stream = _stream();
    const turn = new EvalScriptTurn({ user: "hi", sendAfter });
    const driver = _driver(stream, [turn], { client: new _RepliesClient(stream, {}) });
    stream.harnessFailed("TTS failed");

    const started = monotonic();
    const failures = await driver.run();

    expect(failures.length).toBe(1);
    const failure = failures[0]!;
    expect(monotonic() - started).toBeLessThan(1);
    expect([failure.kind, failure.reason]).toEqual(["error", "TTS failed"]);
  });
});

describe("TestMatchAbsent", () => {
  // An `absent: true` expectation passes on a quiet window, fails on arrival.

  test("test_absent_passes_when_no_event_arrives", async () => {
    const [s] = _matcher();
    const expectation = new EvalExpectation({ event: "llm_response", absent: true });
    const failure = await s.match(expectation, monotonic(), 100, 0, 0);
    expect(failure).toBeNull();
    expect(s.lastMatchText).toContain("no 'llm_response'");
  });

  test("test_absent_passes_when_the_bot_ends_the_call", async () => {
    const [s, stream] = _matcher();
    stream.botEnded();
    const expectation = new EvalExpectation({ event: "llm_response", absent: true });
    const failure = await s.match(expectation, monotonic(), 5000, 0, 0);
    expect(failure).toBeNull();
    expect(s.lastMatchText).toContain("before the bot ended the call");
  });

  test("test_absent_fails_when_event_arrives", async () => {
    const [s, stream] = _matcher();
    await stream.append({ type: "llm_response", text: "I repeat myself" });
    const expectation = new EvalExpectation({ event: "llm_response", absent: true });
    const failure = await s.match(expectation, monotonic(), 100, 3, 2);
    expect(failure).not.toBeNull();
    expect(failure!.turnIndex).toBe(3);
    expect(failure!.expectationIndex).toBe(2);
    expect(failure!.reason).toContain("I repeat myself");
  });

  test("test_absent_ignores_the_rest_of_the_matched_reply", async () => {
    const stream = _stream();
    const s = new ExpectationMatcher({ stream, judge: null, trace: new EvalTrace() });
    // The bot began one reply, and the previous expectation matched its
    // first segment; a later segment of the same reply is not a new response.
    await stream.append({ type: "bot_started_speaking" });
    await stream.append({ type: "response", text: "first sentence" });
    expect(
      await s.match(new EvalExpectation({ event: "response" }), monotonic(), 100, 0, 0),
    ).toBeNull();
    await stream.append({ type: "response", text: "second sentence" });
    const expectation = new EvalExpectation({ event: "response", absent: true });
    const failure = await s.match(expectation, monotonic(), 100, 0, 1);
    expect(failure).toBeNull();
  });

  test("test_absent_fails_on_a_reply_begun_after_the_match", async () => {
    const stream = _stream();
    const s = new ExpectationMatcher({ stream, judge: null, trace: new EvalTrace() });
    await stream.append({ type: "response", text: "first sentence" });
    expect(
      await s.match(new EvalExpectation({ event: "response" }), monotonic(), 100, 0, 0),
    ).toBeNull();
    await stream.append({ type: "bot_started_speaking" });
    await stream.append({ type: "response", text: "I repeat myself" });
    const expectation = new EvalExpectation({ event: "response", absent: true });
    const failure = await s.match(expectation, monotonic(), 100, 0, 1);
    expect(failure).not.toBeNull();
    expect(failure!.reason).toContain("I repeat myself");
  });

  test("test_absent_ignores_other_event_types", async () => {
    const [s, stream] = _matcher();
    // Unrelated events in the window must not trip the absence check.
    await stream.append({ type: "user_stopped_speaking" });
    await stream.append({ type: "tts_response", text: "spoken" });
    const expectation = new EvalExpectation({ event: "llm_response", absent: true });
    const failure = await s.match(expectation, monotonic(), 100, 0, 0);
    expect(failure).toBeNull();
  });
});

describe("TestFunctionCallEval", () => {
  // `eval:` on a function call puts each matched call to the judge.
  const CRITERION = "the suggestion is about tracing, for Jennifer Smith";
  const ARGS = { title: "OpenTelemetry tracing", speaker: "Jennifer Smith" };

  const _exp = (names: string[], event = "function_call"): EvalExpectation => {
    const calls = names.length > 0 ? names.map((n) => new EvalFunctionCall({ name: n })) : null;
    return new EvalExpectation({ event, calls, eval: CRITERION });
  };

  const _match = async (s: ExpectationMatcher, exp: EvalExpectation, budgetMs = 1000) =>
    await s.match(exp, monotonic(), budgetMs, 0, 0);

  test("test_yes_passes_and_the_ask_carries_the_args", async () => {
    const judge = new _FakeJudge(["yes"]);
    const [s, stream] = _matcher(judge);
    await stream.append(_call("submit_session_suggestion", ARGS));
    expect(await _match(s, _exp(["submit_session_suggestion"]))).toBeNull();
    expect(judge.callAsks).toEqual([["submit_session_suggestion", ARGS, CRITERION]]);
    expect(s.lastMatchText).toBe("submit_session_suggestion");
  });

  test("test_no_fails_with_the_judges_reason", async () => {
    const judge = new _FakeJudge(["no"]);
    const [s, stream] = _matcher(judge);
    await stream.append(_call("submit_session_suggestion", ARGS));
    const failure = await _match(s, _exp(["submit_session_suggestion"]));
    expect(failure).not.toBeNull();
    expect(failure!.kind).toBe("judge_no");
    expect(failure!.reason).toContain("judge said no — (no)");
    expect(failure!.reason).toContain("submit_session_suggestion(");
  });

  test("test_continue_counts_as_no", async () => {
    const judge = new _FakeJudge(["continue"]);
    const [s, stream] = _matcher(judge);
    await stream.append(_call("submit_session_suggestion", ARGS));
    const failure = await _match(s, _exp(["submit_session_suggestion"]));
    expect(failure).not.toBeNull();
    expect(failure!.kind).toBe("judge_no");
    expect(failure!.reason).toContain("judge said continue");
  });

  test("test_a_failed_judge_call_is_no_verdict", async () => {
    const judge = new _FakeJudge(["none"]);
    const [s, stream] = _matcher(judge);
    await stream.append(_call("submit_session_suggestion", ARGS));
    const failure = await _match(s, _exp(["submit_session_suggestion"]));
    expect(failure).not.toBeNull();
    expect(failure!.kind).toBe("judge_no_verdict");
    expect(failure!.reason).toContain("judge said none — (none)");
  });

  test("test_every_listed_call_is_judged", async () => {
    const judge = new _FakeJudge(["yes", "no"]);
    const [s, stream] = _matcher(judge);
    await stream.append(_call("lookup", { q: "a" }));
    await stream.append(_call("submit", { q: "b" }));
    const failure = await _match(s, _exp(["lookup", "submit"]));
    expect(failure).not.toBeNull();
    expect(failure!.kind).toBe("judge_no");
    expect(judge.callAsks.map((ask) => ask[0])).toEqual(["lookup", "submit"]);
  });

  test("test_verbatim_args_are_checked_before_the_judge", async () => {
    const judge = new _FakeJudge([]); // would fail if the judge were asked
    const [s, stream] = _matcher(judge);
    await stream.append(_call("submit", { speaker: "someone else" }));
    const exp = new EvalExpectation({
      event: "function_call",
      calls: [new EvalFunctionCall({ name: "submit", args: { speaker: "Jennifer Smith" } })],
      eval: CRITERION,
    });
    const failure = await _match(s, exp, 200);
    expect(failure).not.toBeNull();
    expect(failure!.kind).toBe("function_args_mismatch");
    expect(judge.callAsks).toEqual([]);
  });

  test("test_no_judge_fails_before_matching", async () => {
    const [s, stream] = _matcher(null);
    await stream.append(_call("submit", ARGS));
    const failure = await _match(s, _exp(["submit"]));
    expect(failure).not.toBeNull();
    expect(failure!.kind).toBe("no_judge");
  });
});

describe("TestEvaluateAggregate", () => {
  // The pass/fail/continue decision over accumulated response text.

  /** Match `exp` against the bot's reply arriving as `texts`. */
  const _match = async (
    exp: EvalExpectation,
    texts: string[],
    options: { judge?: any; budgetMs?: number } = {},
  ): Promise<[EvalAssertionFailure | null, ExpectationMatcher]> => {
    const stream = _stream();
    for (const text of texts) {
      await stream.append({ type: "llm_response", text });
    }
    const matcher = new ExpectationMatcher({
      stream,
      judge: options.judge ?? null,
      trace: new EvalTrace(),
    });
    return [await matcher.match(exp, monotonic(), options.budgetMs ?? 100, 0, 0), matcher];
  };

  test("test_text_contains_present_passes", async () => {
    const exp = new EvalExpectation({ event: "llm_response", textContains: "Paris" });
    const [failure, matcher] = await _match(exp, ["The capital is Paris."]);
    expect(failure).toBeNull();
    expect(matcher.lastMatchText).toBe("The capital is Paris.");
  });

  test("test_text_contains_absent_continues", async () => {
    // A reply without the text waits for more, and the rest completes it.
    const exp = new EvalExpectation({ event: "llm_response", textContains: "Paris" });
    let [failure] = await _match(exp, ["Let me check on that.", "It's Paris."]);
    expect(failure).toBeNull();
    [failure] = await _match(exp, ["Let me check on that."]);
    expect(failure).not.toBeNull();
    expect(failure!.kind).toBe("text_mismatch");
  });

  test("test_text_excludes_fails_the_reply_as_soon_as_it_appears", async () => {
    const exp = new EvalExpectation({
      event: "llm_response",
      textContains: "Germany",
      textExcludes: "●",
    });
    const [failure] = await _match(exp, ["Berlin.●", "The capital of Germany."]);
    expect(failure).not.toBeNull();
    expect(failure!.kind).toBe("text_present");
    expect(failure!.reason).toContain("'Berlin.●'");
  });

  test("test_text_matches_checks_the_accumulated_reply", async () => {
    const exp = new EvalExpectation({
      event: "llm_response",
      textContains: "Germany",
      textMatches: ["^●"],
    });
    for (const [first, kind] of [
      ["● Berlin.", null],
      ["Berlin. ●", "text_unmatched"],
    ] as const) {
      const [failure] = await _match(exp, [first, "The capital of Germany."]);
      expect(failure ? failure.kind : null).toBe(kind);
    }
  });

  test("test_eval_yes_passes", async () => {
    const exp = new EvalExpectation({ event: "llm_response", eval: "describes the weather" });
    const [failure, matcher] = await _match(exp, ["It's 75 and sunny."], {
      judge: new _FakeJudge(["yes"]),
    });
    expect(failure).toBeNull();
    expect(matcher.lastMatchText).toBe("It's 75 and sunny.");
  });

  // NOTE: upstream patches `matcher.JUDGE_NO_GRACE_S` down to 0.05s; an ES
  // module's exported const cannot be patched. The 100 ms budget is shorter
  // than the real grace, and the grace never outlasts the deadline, so the
  // reply fails at the deadline all the same.
  test("test_eval_no_fails", async () => {
    const exp = new EvalExpectation({ event: "llm_response", eval: "describes the weather" });
    const [failure] = await _match(exp, ["I like turtles."], { judge: new _FakeJudge(["no"]) });
    expect(failure).not.toBeNull();
    expect(failure!.kind).toBe("judge_no");
    expect(failure!.reason).toContain("judge said no");
  });

  test("test_eval_continue_waits_for_more", async () => {
    const judge = new _FakeJudge(["continue", "yes"]);
    const exp = new EvalExpectation({ event: "llm_response", eval: "describes the weather" });
    const [failure, matcher] = await _match(exp, ["Let me check on that.", "It's 75 and sunny."], {
      judge,
    });
    expect(failure).toBeNull();
    expect(judge.calls).toEqual(["describes the weather", "describes the weather"]);
    expect(matcher.lastMatchText).toBe("Let me check on that. It's 75 and sunny.");
  });

  test("test_eval_empty_aggregate_skips_judge", async () => {
    const judge = new _FakeJudge(["yes"]);
    const exp = new EvalExpectation({ event: "llm_response", eval: "describes the weather" });
    const [failure, matcher] = await _match(exp, ["   ", "It's 75 and sunny."], { judge });
    expect(failure).toBeNull();
    expect(judge.calls).toEqual(["describes the weather"]);
    expect(matcher.lastMatchText).toContain("It's 75 and sunny.");
  });
});

describe("TestRequiredReportLevel", () => {
  // The minimal function-call report level the harness asks the bot for.
  const _level = (...expects: EvalExpectation[]): string | null => {
    const scenario = new EvalScriptScenario({
      name: "t",
      botAudio: false,
      turns: [new EvalScriptTurn({ user: "x", expect: [...expects] })],
    });
    return scenario.requiredReportLevel();
  };

  test("test_none_without_function_call", () => {
    expect(_level(new EvalExpectation({ event: "llm_response" }))).toBeNull();
  });

  test("test_none_for_bare_function_call", () => {
    // Just asserting the call happened needs no name/args, so no elevation.
    expect(_level(new EvalExpectation({ event: "function_call" }))).toBeNull();
  });

  test("test_name_when_only_name_asserted", () => {
    expect(
      _level(
        new EvalExpectation({
          event: "function_call",
          calls: [new EvalFunctionCall({ name: "get_weather" })],
        }),
      ),
    ).toBe("name");
  });

  test("test_full_when_args_asserted", () => {
    expect(
      _level(
        new EvalExpectation({
          event: "function_call",
          calls: [new EvalFunctionCall({ name: "get_weather", args: { city: "P" } })],
        }),
      ),
    ).toBe("full");
  });

  test("test_full_when_a_call_is_judged", () => {
    // The judge reads the call's arguments, so names alone are not enough.
    expect(
      _level(
        new EvalExpectation({
          event: "function_call",
          calls: [new EvalFunctionCall({ name: "submit" })],
          eval: "submitted for the right person",
        }),
      ),
    ).toBe("full");
  });

  test("test_a_judged_reply_after_a_call_does_not_need_args", () => {
    // A reply is judged on the spoken conversation only, so the call
    // needs no more than a name to be matched.
    expect(
      _level(
        new EvalExpectation({
          event: "function_call",
          calls: [new EvalFunctionCall({ name: "submit" })],
        }),
        new EvalExpectation({ event: "llm_response", eval: "confirms what it submitted" }),
      ),
    ).toBe("name");
  });
});

/** What the harness asked the fake bot to report, empty when it asked nothing. */
function _configured(server: _FakeRTVIServer): Dict {
  for (const message of server.received) {
    const data = message.data ?? {};
    if (message.type === "client-message" && data.t === EVAL_CONFIGURE_MESSAGE_TYPE) {
      return data.d;
    }
  }
  return {};
}

/** Run the session `build` makes for a fake bot's URL; return its result and the bot. */
async function _runAgainstFakeBot(
  build: (url: string) => { run(): Promise<EvalScriptResult> },
): Promise<[EvalScriptResult, _FakeRTVIServer]> {
  const server = new _FakeRTVIServer(_freePort());
  await server.start();
  try {
    const result = await build(server.url).run();
    return [result, server];
  } finally {
    await server.stop();
  }
}

describe("TestFunctionCallReportLevelParam", () => {
  // A run can ask for more function-call detail than its expectations need.

  const _asked = async (
    level: "name" | "full" | null,
    ...expects: EvalExpectation[]
  ): Promise<string | null> => {
    const scenario = new EvalScriptScenario({
      name: "t",
      turns: [new EvalScriptTurn({ user: "x", expect: [...expects] })],
    });
    // The fake bot never answers, so a short timeout ends the turn soon.
    const params = new EvalSessionParams({ defaultTimeoutMs: 50, functionCallReportLevel: level });
    const [, server] = await _runAgainstFakeBot(
      (url) => new EvalScriptSession(scenario, url, { params }),
    );
    return _configured(server).function_call_report_level?.["*"] ?? null;
  };

  test("test_nothing_asked_by_default", async () => {
    expect(await _asked(null, new EvalExpectation({ event: "llm_response" }))).toBeNull();
  });

  test("test_the_run_asks_without_a_function_call_expectation", async () => {
    for (const level of ["name", "full"] as const) {
      expect(await _asked(level, new EvalExpectation({ event: "llm_response" }))).toBe(level);
    }
  });

  test("test_the_more_detailed_of_the_run_and_the_expectations_wins", async () => {
    const named = new EvalExpectation({
      event: "function_call",
      calls: [new EvalFunctionCall({ name: "f" })],
    });
    const withArgs = new EvalExpectation({
      event: "function_call",
      calls: [new EvalFunctionCall({ name: "f", args: { a: 1 } })],
    });
    expect(await _asked("full", named)).toBe("full");
    expect(await _asked("name", withArgs)).toBe("full");
    expect(await _asked(null, named)).toBe("name");
  });

  test("test_an_unknown_level_is_rejected", () => {
    for (const level of ["none", "arguments"]) {
      expect(() => new EvalSessionParams({ functionCallReportLevel: level as any })).toThrow(Error);
    }
  });
});

describe("TestNeedsVadEvents", () => {
  // The harness enables raw VAD events only when a scenario references them.
  const _needs = (turn: EvalScriptTurn): boolean =>
    new EvalScriptScenario({ name: "t", turns: [turn] }).needsVadEvents();

  test("test_false_without_vad_events", () => {
    expect(
      _needs(
        new EvalScriptTurn({ user: "x", expect: [new EvalExpectation({ event: "response" })] }),
      ),
    ).toBe(false);
  });

  test("test_true_when_expected", () => {
    expect(
      _needs(
        new EvalScriptTurn({
          user: "x",
          expect: [new EvalExpectation({ event: "vad_user_started_speaking" })],
        }),
      ),
    ).toBe(true);
  });

  test("test_true_when_used_as_send_after_anchor", () => {
    expect(
      _needs(
        new EvalScriptTurn({
          user: "x",
          expect: [new EvalExpectation({ event: "response" })],
          sendAfter: new EvalSendAfter({ event: "vad_user_stopped_speaking", delayMs: 2000 }),
        }),
      ),
    ).toBe(true);
  });
});

describe("TestNeedsMarkerEvents", () => {
  // The harness asks for the LLM's markers only when a scenario asserts on one.
  const _needs = (...expects: EvalExpectation[]): boolean =>
    new EvalScriptScenario({
      name: "t",
      turns: [new EvalScriptTurn({ user: "x", expect: [...expects] })],
    }).needsMarkerEvents();

  test("test_false_without_marker_expectation", () => {
    expect(_needs(new EvalExpectation({ event: "response" }))).toBe(false);
  });

  test("test_true_when_expected", () => {
    expect(_needs(new EvalExpectation({ event: "llm_marker", marker: "complete" }))).toBe(true);
  });
});

describe("TestNeedsBotImages", () => {
  // The harness asks for the bot's images only when a scenario expects one.
  const _needs = (...expects: EvalExpectation[]): boolean =>
    new EvalScriptScenario({
      name: "t",
      turns: [new EvalScriptTurn({ user: null, expect: [...expects] })],
    }).needsBotImages();

  test("test_false_without_image_expectation", () => {
    expect(_needs(new EvalExpectation({ event: "response" }))).toBe(false);
  });

  test("test_true_when_expected", () => {
    expect(_needs(new EvalExpectation({ event: "image" }))).toBe(true);
  });
});

describe("TestConnectURL", () => {
  // The harness signals skip-TTS via the connect URL in text mode.

  /** The path and query the session connected to the bot with. */
  const _path = async (scenario: EvalScriptScenario, query = ""): Promise<string> => {
    const [, server] = await _runAgainstFakeBot(
      (url) => new EvalScriptSession(scenario, url + query),
    );
    return server.paths[0]!;
  };

  const _barePath = async (botAudio: boolean, query = ""): Promise<string> =>
    await _path(new EvalScriptScenario({ name: "t", turns: [], botAudio }), query);

  test("test_text_mode_adds_skip_tts", async () => {
    expect(await _barePath(false)).toBe("/?skip_tts=true");
  });

  test("test_audio_mode_is_plain", async () => {
    expect(await _barePath(true)).toBe("/");
  });

  test("test_appends_to_existing_query", async () => {
    expect(await _barePath(false, "/?x=1")).toBe("/?x=1&skip_tts=true");
  });

  test("test_response_adds_capture_audio", async () => {
    const scenario = new EvalScriptScenario({
      name: "t",
      botAudio: true,
      turns: [
        new EvalScriptTurn({
          user: "x",
          expect: [new EvalExpectation({ event: "response", eval: "ok" })],
        }),
      ],
    });
    const path = await _path(scenario);
    expect(path).toContain("capture_bot_audio=true");
    expect(path).not.toContain("skip_tts"); // audio mode, so no skip
  });

  test("test_image_expectation_adds_capture_images", async () => {
    const scenario = new EvalScriptScenario({
      name: "t",
      turns: [
        new EvalScriptTurn({
          user: null,
          expect: [new EvalExpectation({ event: "image", withinMs: 100 })],
        }),
      ],
    });
    expect(await _path(scenario)).toContain("capture_bot_images=true");
  });

  test("test_skip_tts_flag_in_text_mode", async () => {
    // Text-mode scenarios silence the bot (skip_tts before any greeting);
    // audio-mode scenarios let it speak.
    expect(await _barePath(false)).toContain("skip_tts=true");
    expect(await _barePath(true)).not.toContain("skip_tts");
  });
});

describe("TestResponseTranscriptionSkip", () => {
  const _responseScenario = () =>
    new EvalScriptScenario({
      name: "t",
      botAudio: false,
      turns: [
        new EvalScriptTurn({
          user: "x",
          expect: [new EvalExpectation({ event: "response", eval: "ok" })],
        }),
      ],
    });

  test("test_skipped_without_audio_mode", async () => {
    // The `response` transcription needs the bot's audio; without audio mode,
    // skip (don't run a guaranteed failure).
    const result = await new EvalScriptSession(_responseScenario(), "ws://localhost:0").run();
    expect(result.skipped).not.toBeNull();
    expect(result.passed).toBe(false);
    expect(result.skipped).toContain("response");
    expect(result.turns.map((t) => t.status)).toEqual(["not_run"]);
  });

  test("test_a_skipped_run_closes_its_judge", async () => {
    const judge = new _FakeJudge([]);
    const result = await new EvalScriptSession(_responseScenario(), "ws://localhost:0", {
      judge: judge as any,
    }).run();
    expect(result.skipped).not.toBeNull();
    expect(judge.closed).toBe(true);
  });
});

/** Match `exp` against the bot sending only `event`, within 100 ms. */
async function _matchEvent(
  event: Dict,
  exp: EvalExpectation,
): Promise<EvalAssertionFailure | null> {
  const stream = _stream();
  await stream.append(event as EvalEvent);
  const matcher = new ExpectationMatcher({ stream, judge: null, trace: new EvalTrace() });
  return await matcher.match(exp, monotonic(), 100, 0, 0);
}

describe("TestTextContainsResolution", () => {
  // text_contains resolves against whichever event carries the text.
  const _check = async (event: Dict, exp: EvalExpectation): Promise<any> =>
    await _matchEvent(event, exp);

  test("test_on_one_event_text", async () => {
    const exp = new EvalExpectation({ event: "llm_response", textContains: "Paris" });
    expect(await _check({ type: "llm_response", text: "It's Paris." }, exp)).toBeNull();
    expect(await _check({ type: "llm_response", text: "London." }, exp)).not.toBeNull();
  });

  test("test_on_user_transcription_ignores_spacing", async () => {
    const exp = new EvalExpectation({
      event: "user_transcription",
      textContains: "the capital of",
    });
    const ok = { type: "user_transcription", transcript: " What  is the  capital  of Germany?" };
    expect(await _check(ok, exp)).toBeNull();
  });

  test("test_on_user_transcription_transcript", async () => {
    const exp = new EvalExpectation({ event: "user_transcription", textContains: "hello" });
    const ok = { type: "user_transcription", transcript: "hello world" };
    expect(await _check(ok, exp)).toBeNull();
    const failure = await _check({ type: "user_transcription", transcript: "bye" }, exp);
    expect(failure).not.toBeNull();
    expect(failure.reason).toContain("does not contain");
  });

  test("test_text_excludes", async () => {
    let exp = new EvalExpectation({ event: "llm_response", textExcludes: "●" });
    expect(await _check({ type: "llm_response", text: "Berlin." }, exp)).toBeNull();
    const failure = await _check({ type: "llm_response", text: "Berlin.● The capital." }, exp);
    expect(failure.kind).toBe("text_present");
    expect(failure.reason).toContain("contains '●'");
    // Spacing is ignored, as for text_contains.
    exp = new EvalExpectation({ event: "llm_response", textExcludes: "not sure" });
    expect(await _check({ type: "llm_response", text: "I'm not  sure." }, exp)).not.toBeNull();
  });

  test("test_text_matches", async () => {
    const exp = new EvalExpectation({
      event: "llm_response",
      textMatches: [String.raw`^\[\[voice:[^\]]*\]\]`, String.raw`\]\]\s*\S`],
    });
    const ok = { type: "llm_response", text: "[[voice: emotion=warm]] Sure thing." };
    expect(await _check(ok, exp)).toBeNull();
    let failure = await _check({ type: "llm_response", text: "Sure. [[voice: x]]" }, exp);
    expect(failure.kind).toBe("text_unmatched");
    expect(failure.reason).toContain("does not match '^");
    // Each pattern must match; the failure names the first that did not.
    failure = await _check({ type: "llm_response", text: "[[voice: emotion=warm]]" }, exp);
    expect(failure.kind).toBe("text_unmatched");
    // repr(r"\]\]\s*\S")
    expect(failure.reason).toContain(String.raw`'\\]\\]\\s*\\S'`);
  });
});

describe("TestMarkerCheck", () => {
  // `marker:` matches the kind the bot stamped on the marker, not its text.
  const _check = async (kind: string | null, exp: EvalExpectation): Promise<any> => {
    const event = { type: "llm_marker", text: "?", kind };
    return await _matchEvent(event, exp);
  };

  test("test_exact_kind", async () => {
    const exp = new EvalExpectation({ event: "llm_marker", marker: "complete" });
    expect(await _check("complete", exp)).toBeNull();
    const failure = await _check("short", exp);
    expect(failure).not.toBeNull();
    expect(failure.kind).toBe("marker_mismatch");
  });

  test("test_incomplete_accepts_short_or_long", async () => {
    const exp = new EvalExpectation({ event: "llm_marker", marker: "incomplete" });
    expect(await _check("short", exp)).toBeNull();
    expect(await _check("long", exp)).toBeNull();
    expect(await _check("complete", exp)).not.toBeNull();
  });

  test("test_marker_of_no_kind_fails", async () => {
    const exp = new EvalExpectation({ event: "llm_marker", marker: "complete" });
    const failure = await _check(null, exp);
    expect(failure).not.toBeNull();
    expect(failure.reason).toContain("no known kind");
  });
});

describe("TestMarkerFormatChecks", () => {
  // Checks on how the raw LLM text was laid out around its markers.
  const _check = async (
    raw: string,
    fields: Partial<EvalExpectationOptions> = {},
  ): Promise<any> => {
    const event = {
      type: "llm_marker",
      text: "●",
      kind: "complete",
      raw,
      markers: ["●", "◐", "○"],
    };
    return await _matchEvent(event, new EvalExpectation({ event: "llm_marker", ...fields }));
  };

  test("test_no_format_fields_means_no_check", async () => {
    expect(await _check("Hi ● there ○")).toBeNull();
  });

  test("test_marker_first", async () => {
    expect(await _check("● Hi", { markerFirst: true })).toBeNull();
    expect(await _check("  ● Hi", { markerFirst: true })).toBeNull();
    const failure = await _check("Hi ●", { markerFirst: true });
    expect(failure.kind).toBe("marker_format");
    expect(failure.reason).toContain("does not start");
    expect(await _check("Hi ●", { markerFirst: false })).toBeNull();
    expect(await _check("● Hi", { markerFirst: false })).not.toBeNull();
    // No marker at all cannot be marker-first.
    expect(await _check("Hi", { markerFirst: true })).not.toBeNull();
  });

  test("test_marker_count", async () => {
    expect(await _check("● Hi", { markers: 1 })).toBeNull();
    expect(await _check("Hi", { markers: 0 })).toBeNull();
    expect(await _check("● Hi ◐ ○", { markers: 3 })).toBeNull();
    const failure = await _check("● Hi ●", { markers: 1 });
    expect(failure.kind).toBe("marker_format");
    expect(failure.reason).toContain("holds 2 marker(s)");
  });

  test("test_text_after", async () => {
    expect(await _check("● Hi", { textAfter: true })).toBeNull();
    expect(await _check("●", { textAfter: false })).toBeNull();
    expect(await _check("● ", { textAfter: false })).toBeNull();
    expect(await _check("● Hi", { textAfter: false })).not.toBeNull();
    expect(await _check("●", { textAfter: true })).not.toBeNull();
    // No marker means nothing follows one.
    expect(await _check("Hi", { textAfter: true })).not.toBeNull();
  });
});

describe("TestBotFrameSink", () => {
  // The sink is the boundary between the bot's side of the pipeline and the user's.
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) {
      await cleanup();
    }
  });

  const _sink = async (
    options: ConstructorParameters<typeof _BotFrameSink>[1] = {},
    stream: EvalEventStream | null = null,
  ): Promise<[_BotFrameSink, _Collector]> => {
    const sink = new _BotFrameSink(stream ?? _stream(true), options);
    await sink.setup(frameProcessorSetup(new TaskManager()));
    cleanups.push(() => sink.cleanup());
    const nxt = new _Collector();
    sink.link(nxt);
    return [sink, nxt];
  };

  const _push = async (sink: _BotFrameSink, ...frames: Frame[]) => {
    for (const frame of frames) {
      await sink.processFrame(frame, FrameDirection.DOWNSTREAM);
    }
  };

  test("test_frames_that_are_not_the_bots_messages_make_no_events", async () => {
    // The STT's transcriptions build the bot's turn in the aggregator, and the
    // aggregator's own VAD, speaking and interruption frames, computed from the
    // bot's audio, are internal plumbing: none of them is a scenario event.
    const stream = _stream(true);
    const [sink] = await _sink({}, stream);
    await _push(
      sink,
      new TranscriptionFrame({ text: "Paris", userId: "bot", timestamp: "t" }),
      new VADUserStartedSpeakingFrame(),
      new VADUserStoppedSpeakingFrame(),
      new UserStartedSpeakingFrame(),
      new UserStoppedSpeakingFrame(),
      new InterruptionFrame(),
    );
    expect(stream.eventsSeen).toEqual([]);
  });

  test("test_inject_pushes_downstream", async () => {
    const [sink, nxt] = await _sink();
    const frame = new TTSSpeakFrame({ text: "hello" });
    await sink.inject(frame);
    expect(nxt.frames).toEqual([frame]);
  });

  test("test_the_bots_frames_stop_at_the_sink", async () => {
    const [sink, nxt] = await _sink();
    await _push(
      sink,
      ..._botResponse(["Hello"]),
      _botReport("bot-tts-text", { text: "Hello" }),
      _botReport("bot-started-speaking"),
      _botReport("llm-function-call-in-progress", { function_name: "f", tool_call_id: "c" }),
      new InputTransportMessageFrame({ message: { label: RTVI.MESSAGE_LABEL, type: "x" } }),
    );
    expect(nxt.frames).toEqual([]);
  });

  test("test_a_scripted_run_swallows_the_computed_interruption", async () => {
    const [sink, nxt] = await _sink();
    await _push(sink, new InterruptionFrame(), new LLMContextFrame({ context: new LLMContext() }));
    expect(nxt.frames).toEqual([]); // no persona: nothing to interrupt or run
  });

  test("test_a_persona_is_interrupted_and_runs_per_context_frame", async () => {
    const persona = _persona();
    const context = persona.context;
    const [sink, nxt] = await _sink({ persona });
    const interruption = new InterruptionFrame();
    const run = new LLMContextFrame({ context });
    await _push(sink, interruption, run);
    expect(nxt.frames.length).toBe(2);
    expect(nxt.frames[0]).toBe(interruption);
    expect(nxt.frames[1]).toBe(run);
  });

  test("test_handing_the_persona_a_turn_notes_the_reply_it_owes", async () => {
    const persona = _persona();
    const stream = _stream(true);
    const [sink] = await _sink({ persona }, stream);
    await _push(sink, new LLMContextFrame({ context: persona.context }));
    expect(stream.personaAskedAt).not.toBeNull();
  });

  test("test_hang_up_silences_the_persona", async () => {
    const persona = _persona();
    const context = persona.context;
    const [sink, nxt] = await _sink({ persona, personaHears: true });
    persona.hangUp();
    await _push(sink, new LLMContextFrame({ context }), ..._botResponse(["Anything else?"]));
    expect(nxt.frames).toEqual([]);
    expect(context.getMessages()).toEqual([]);
  });

  test("test_text_feed_hands_the_bots_response_to_the_persona", async () => {
    const persona = _persona();
    const context = persona.context;
    const [sink, nxt] = await _sink({ persona, personaHears: true });
    await _push(sink, ..._botResponse(["Hello ", "there"]));
    expect(context.getMessages()).toEqual([{ role: "user", content: "Hello there" }]);
    expect(nxt.frames.length).toBe(1);
    expect(nxt.frames[0]).toBeInstanceOf(LLMContextFrame);
    expect((nxt.frames[0] as LLMContextFrame).context).toBe(context);
  });

  test("test_text_feed_waits_for_the_bots_function_call", async () => {
    const persona = _persona();
    const context = persona.context;
    const [sink, nxt] = await _sink({ persona, personaHears: true });
    await _push(
      sink,
      _botReport("bot-llm-started"),
      _botReport("bot-llm-text", { text: "Let me check." }),
      _botReport("llm-function-call-in-progress", { function_name: "f", tool_call_id: "c" }),
      _botReport("bot-llm-stopped"),
    );
    expect(context.getMessages()).toEqual([]); // held: the call is still running
    await _push(
      sink,
      _botReport("llm-function-call-stopped", { function_name: "f", tool_call_id: "c" }),
      ..._botResponse(["It's sunny."]),
    );
    expect(context.getMessages()).toEqual([{ role: "user", content: "Let me check. It's sunny." }]);
    expect(nxt.frames.length).toBe(1);
  });

  test("test_upstream_frames_are_not_the_bots", async () => {
    // The persona's own function call travels upstream through the sink; it
    // is neither an event nor held back.
    const stream = _stream(true);
    const [sink] = await _sink({}, stream);
    const prev = new _Collector();
    prev.link(sink);
    const call = new FunctionCallInProgressFrame({
      functionName: "end_call",
      toolCallId: "c",
      arguments: {},
    });
    await sink.processFrame(call, FrameDirection.UPSTREAM);
    expect(prev.frames.length).toBe(1);
    expect(prev.frames[0]).toBe(call);
    expect(stream.eventsSeen).toEqual([]);
  });

  test("test_text_feed_ignores_an_empty_response", async () => {
    const persona = _persona();
    const context = persona.context;
    const [sink, nxt] = await _sink({ persona, personaHears: true });
    await _push(sink, ..._botResponse([]));
    expect(context.getMessages()).toEqual([]);
    expect(nxt.frames).toEqual([]);
  });
});

describe("TestPersonaTurnRelay", () => {
  // The persona's text-mode responses become one send-text each.
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) {
      await cleanup();
    }
  });

  const _relay = async (): Promise<[_PersonaTurnRelay, _Collector, EvalTrace, EvalEventStream]> => {
    const trace = new EvalTrace();
    const stream = _stream(true);
    const relay = new _PersonaTurnRelay((text) => ({ type: "send-text", text }), trace, stream);
    await relay.setup(frameProcessorSetup(new TaskManager()));
    cleanups.push(() => relay.cleanup());
    const nxt = new _Collector();
    relay.link(nxt);
    return [relay, nxt, trace, stream];
  };

  const _feed = async (relay: _PersonaTurnRelay, ...frames: Frame[]) => {
    for (const frame of frames) {
      await relay.processFrame(frame, FrameDirection.DOWNSTREAM);
    }
  };

  test("test_skip_tts_response_is_sent_as_one_text_turn", async () => {
    const [relay, nxt, trace, stream] = await _relay();
    const frames = _personaResponse(["Hi ", "there."], { skipTts: true });
    await _feed(relay, ...frames);
    const messages = nxt.frames.filter(
      (f) => f instanceof OutputTransportMessageUrgentFrame,
    ) as OutputTransportMessageUrgentFrame[];
    expect(messages.map((m) => m.message)).toEqual([{ type: "send-text", text: "Hi there." }]);
    // The response's own frames go on, for the assistant aggregator.
    const passed = nxt.frames.filter((f) => frames.includes(f));
    expect(passed.length).toBe(frames.length);
    for (const [i, f] of passed.entries()) expect(f).toBe(frames[i]!);
    expect(trace.lines.some((line) => line.includes("'Hi there.' (persona, text)"))).toBe(true);
    expect(_untimed(stream.eventsSeen)).toEqual([{ type: "persona_turn", text: "Hi there." }]);
  });

  test("test_spoken_response_is_only_traced", async () => {
    const [relay, nxt, trace, stream] = await _relay();
    // In audio mode the TTS speaks the text and forwards the end frame after it.
    await _feed(
      relay,
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Hi" }),
      new TTSTextFrame({ text: "Hi", textType: TextType.SENTENCE }),
      new LLMFullResponseEndFrame(),
    );
    expect(nxt.frames.some((f) => f instanceof OutputTransportMessageUrgentFrame)).toBe(false);
    expect(trace.lines.some((line) => line.includes("'Hi' (persona, audio)"))).toBe(true);
    expect(_untimed(stream.eventsSeen)).toEqual([{ type: "persona_turn", text: "Hi" }]);
  });

  test("test_a_response_without_words_is_not_a_turn", async () => {
    // An end_call-only response, or one cut off before any word went out.
    const [relay, , , stream] = await _relay();
    await _feed(relay, new LLMFullResponseStartFrame(), new LLMFullResponseEndFrame());
    await _feed(
      relay,
      new LLMFullResponseStartFrame(),
      new InterruptionFrame(),
      new LLMFullResponseEndFrame(),
    );
    expect(stream.eventsSeen).toEqual([]);
  });

  test("test_a_finished_or_cut_off_response_is_no_longer_owed", async () => {
    const [relay, , , stream] = await _relay();
    stream.personaAsked();
    await _feed(relay, ..._personaResponse(["Hi."], { skipTts: true }));
    expect(stream.personaAskedAt).toBeNull();
    stream.personaAsked();
    await _feed(relay, new LLMFullResponseStartFrame(), new InterruptionFrame());
    expect(stream.personaAskedAt).toBeNull();
  });

  test("test_an_end_call_made_while_the_response_is_spoken_follows_its_turn", async () => {
    // In audio mode the persona calls end_call before the TTS has spoken
    // the response it came with.
    const [relay, , , stream] = await _relay();
    await relay.processFrame(new LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM);
    await relay.endCall({ type: "end_call", text: "done" });
    expect(stream.eventsSeen).toEqual([]);
    await _feed(
      relay,
      new TTSTextFrame({ text: "Goodbye!", textType: TextType.SENTENCE }),
      new LLMFullResponseEndFrame(),
    );
    expect(_untimed(stream.eventsSeen)).toEqual([
      { type: "persona_turn", text: "Goodbye!" },
      { type: "end_call", text: "done" },
    ]);
  });

  test("test_an_end_call_with_no_response_going_out_is_appended_at_once", async () => {
    const [relay, , , stream] = await _relay();
    // The response already went out.
    await _feed(relay, new LLMFullResponseStartFrame(), new LLMFullResponseEndFrame());
    await relay.endCall({ type: "end_call", text: "first" });
    // The bot's speech cut the response off.
    await relay.processFrame(new LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM);
    await relay.endCall({ type: "end_call", text: "second" });
    await relay.processFrame(new InterruptionFrame(), FrameDirection.DOWNSTREAM);
    expect(stream.eventsSeen.map((e) => e.text)).toEqual(["first", "second"]);
  });

  test("test_a_response_interrupted_before_a_word_went_out_is_not_a_turn", async () => {
    const [relay, , , stream] = await _relay();
    await _feed(
      relay,
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Could you" }),
      new InterruptionFrame(),
    );
    expect(stream.eventsSeen).toEqual([]);
  });

  test("test_an_interrupted_response_is_a_turn_of_the_words_that_went_out", async () => {
    const [relay, , , stream] = await _relay();
    await relay.processFrame(new LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM);
    await relay.endCall({ type: "end_call", text: "done" });
    await _feed(
      relay,
      new TTSTextFrame({ text: "No thanks,", textType: TextType.SENTENCE }),
      new InterruptionFrame(),
    );
    expect(_untimed(stream.eventsSeen)).toEqual([
      { type: "persona_turn", text: "No thanks," },
      { type: "end_call", text: "done" },
    ]);
  });
});

describe("TestCutOffPersona", () => {
  // The end of a simulation cancels a reply the persona's LLM still owes, and nothing else.

  /** What cutting off the persona sends the bot's way. */
  const _cutOff = async (options: { owed: boolean }): Promise<Frame[]> => {
    const stream = _stream();
    const persona = new EvalPersona("A caller.", "A goal.", new _ScriptedPersonaLLM({}));
    const client = _client(false, { stream, persona });
    if (options.owed) {
      stream.personaAsked();
    }
    return await _sentBy(client, () => client.cutOffPersona());
  };

  test("test_a_reply_still_owed_is_interrupted", async () => {
    const frames = await _cutOff({ owed: true });
    expect(frames.map((f) => f.constructor)).toEqual([InterruptionFrame]);
  });

  test("test_no_reply_owed_pushes_nothing", async () => {
    expect(await _cutOff({ owed: false })).toEqual([]);
  });
});

describe("TestAudioSender", () => {
  // User audio is spoken by pushing a TTSSpeakFrame into the pipeline at the sink.
  test("test_send_user_audio_injects_tts_speak_frame", async () => {
    const s = _client(true);
    const injected = await _sentBy(s, () => s.say("hello world"));

    expect(injected.length).toBe(1);
    expect(injected[0]).toBeInstanceOf(TTSSpeakFrame);
    expect((injected[0] as TTSSpeakFrame).text).toBe("hello world");
  });
});

/** A fresh temporary directory (`tempfile.mkdtemp()`). */
async function _sessionPartBTempDir(): Promise<string> {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  return await mkdtemp(join(tmpdir(), "evals-session-"));
}

/**
 * Write a 440 Hz int16 tone as a WAV file (numpy + soundfile upstream) and
 * return the mono tone's samples as little-endian PCM bytes.
 */
async function _sessionPartBWriteTone(
  path: string,
  options: { sampleRate?: number; seconds?: number; channels?: number } = {},
): Promise<Uint8Array> {
  const sampleRate = options.sampleRate ?? 16000;
  const seconds = options.seconds ?? 2.0;
  const channels = options.channels ?? 1;
  const n = Math.trunc(sampleRate * seconds);
  const tone = new Int16Array(n);
  const step = seconds / n;
  for (let i = 0; i < n; i++) {
    const t = i * step;
    tone[i] = Math.trunc(0.3 * Math.sin(2 * Math.PI * 440 * t) * 32767);
  }
  const dataSize = n * channels * 2;
  const wav = new Uint8Array(44 + dataSize);
  const view = new DataView(wav.buffer);
  const ascii = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) wav[offset + i] = s.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, dataSize, true);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < channels; c++) {
      view.setInt16(44 + (i * channels + c) * 2, tone[i]!, true);
    }
  }
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path, wav);
  const pcm = new Uint8Array(n * 2);
  const pcmView = new DataView(pcm.buffer);
  for (let i = 0; i < n; i++) pcmView.setInt16(i * 2, tone[i]!, true);
  return pcm;
}

describe("TestAudioFileSender", () => {
  // A turn's `audio:` file is played to the bot instead of being synthesized.
  test("test_file_is_spoken_as_one_tts_utterance_at_its_own_rate", async () => {
    const d = await _sessionPartBTempDir();
    const tone = await _sessionPartBWriteTone(`${d}/hi.wav`, { sampleRate: 16000, seconds: 2.0 });

    const s = _client(true);
    const injected = await _sentBy(s, () => s.play(`${d}/hi.wav`));

    // Bracketed like the user TTS's output, so the output transport flushes
    // the utterance's final partial chunk on the stop frame.
    expect(injected.map((f) => f.constructor)).toEqual([
      TTSStartedFrame,
      TTSAudioRawFrame,
      TTSStoppedFrame,
    ]);
    const audio = injected[1] as TTSAudioRawFrame;
    expect(audio.sampleRate).toBe(16000);
    expect(audio.numChannels).toBe(1);
    expect(audio.audio).toEqual(tone);
  });

  test("test_pauses_are_silence_between_the_spoken_parts", async () => {
    class _Voice extends CachingTTSService {
      constructor() {
        super(new _FailingTTS(), { cacheKey: "voice", useCache: false });
      }

      override get sampleRate(): number {
        return 16000;
      }

      override async synthesize(text: string): Promise<Uint8Array> {
        const out = new Uint8Array(text.length * 2);
        for (let i = 0; i < text.length; i++) out[i * 2] = 1;
        return out;
      }
    }

    const s = _client(true, { userTts: new _Voice() });
    const injected = await _sentBy(s, () => s.sayWithPauses(["Hi", 250, "there"]));

    // Spoken as one utterance, the 250 ms pause as 4000 silent samples.
    expect(injected.map((f) => f.constructor)).toEqual([
      TTSStartedFrame,
      TTSAudioRawFrame,
      TTSStoppedFrame,
    ]);
    const voiced = (n: number) => {
      const out = new Uint8Array(n * 2);
      for (let i = 0; i < n; i++) out[i * 2] = 1;
      return out;
    };
    const expected = new Uint8Array(2 * 2 + 4000 * 2 + 5 * 2);
    expected.set(voiced(2), 0);
    expected.set(voiced(5), 2 * 2 + 4000 * 2);
    const audio = injected[1] as TTSAudioRawFrame;
    expect(audio.audio).toEqual(expected);
    expect(audio.sampleRate).toBe(16000);
  });

  test("test_non_native_rate_is_preserved", async () => {
    // The frame carries the file's rate (the output transport resamples it),
    // so a recording need not match the bot.
    const d = await _sessionPartBTempDir();
    await _sessionPartBWriteTone(`${d}/hi.wav`, { sampleRate: 44100, seconds: 0.5 });

    const s = _client(true);
    const injected = await _sentBy(s, () => s.play(`${d}/hi.wav`));

    expect(injected.length).toBe(3);
    expect((injected[1] as TTSAudioRawFrame).sampleRate).toBe(44100);
  });

  test("test_stereo_is_downmixed_to_mono", async () => {
    const d = await _sessionPartBTempDir();
    const tone = await _sessionPartBWriteTone(`${d}/s.wav`, {
      sampleRate: 16000,
      seconds: 0.5,
      channels: 2,
    });

    const [pcm, rate] = await loadUserAudio(`${d}/s.wav`);
    expect(rate).toBe(16000);
    expect(pcm).toEqual(tone);
  });

  test("test_unreadable_file_reports_the_path", async () => {
    const d = await _sessionPartBTempDir();
    const { writeFile } = await import("node:fs/promises");
    await writeFile(`${d}/x.txt`, "not audio", "utf8");
    // Upstream raises ValueError; the port throws a plain Error.
    await expect(loadUserAudio(`${d}/x.txt`)).rejects.toThrow("x.txt");
  });
});

describe("TestDTMFSender", () => {
  // A dtmf turn sends one RTVI `dtmf` message with all keys.
  const _sending = (): [ReturnType<typeof _client>, RTVI.Message[]] => {
    const s = _client();
    const sent: RTVI.Message[] = [];
    s.send = async (message: RTVI.Message) => {
      sent.push(message);
    };
    return [s, sent];
  };

  test("test_send_user_dtmf_single_message_with_all_keys", async () => {
    const [s, sent] = _sending();
    await s.sendDtmf("12#");

    expect(sent.length).toBe(1);
    expect(sent[0]!.type).toBe("dtmf");
    expect((sent[0]!.data as Dict).buttons).toEqual(["1", "2", "#"]);
  });

  test("test_send_user_dtmf_single_key", async () => {
    const [s, sent] = _sending();
    await s.sendDtmf("1");

    expect(sent.length).toBe(1);
    expect(sent[0]!.type).toBe("dtmf");
    expect((sent[0]!.data as Dict).buttons).toEqual(["1"]);
  });
});

/** A fake's `RuntimeError`, so the failure names the class as upstream's does. */
class RuntimeError extends Error {}

/** `pcm` contains `part` as one contiguous run (Python's `bytes in bytes`). */
function _bytesContain(pcm: Uint8Array, part: Uint8Array): boolean {
  outer: for (let i = 0; i + part.length <= pcm.length; i++) {
    for (let j = 0; j < part.length; j++) {
      if (pcm[i + j] !== part[j]) continue outer;
    }
    return true;
  }
  return false;
}

/** A mono 16-bit PCM WAV file of `samples` at `sampleRate` (soundfile's `sf.write`). */
function _wavBytes(samples: Int16Array, sampleRate: number): Uint8Array {
  const dataLen = samples.length * 2;
  const buf = new Uint8Array(44 + dataLen);
  const view = new DataView(buf.buffer);
  const ascii = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) buf[off + i] = s.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataLen, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, dataLen, true);
  buf.set(new Uint8Array(samples.buffer, samples.byteOffset, dataLen), 44);
  return buf;
}

describe("TestEvalsHarnessIntegration", () => {
  let server: _FakeRTVIServer;

  beforeEach(async () => {
    server = new _FakeRTVIServer(_freePort());
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
  });

  const _run = async (scenario: EvalScriptScenario) =>
    await (await EvalScriptSession.fromScenario(scenario, server.url)).run();

  const _failures = (result: { failures: unknown[] }) =>
    `failures: ${result.failures.map(String).join(", ")}`;

  test("test_one_event_pass", async () => {
    server.onText(
      "what is the capital of France?",
      _rtvi("bot-llm-started"),
      _rtvi("bot-llm-text", { text: "Paris" }),
      _rtvi("bot-llm-stopped"),
    );
    const scenario = new EvalScriptScenario({
      name: "capital",
      botAudio: false,
      turns: [
        new EvalScriptTurn({
          user: "what is the capital of France?",
          expect: [
            new EvalExpectation({ event: "llm_started", withinMs: 2000 }),
            new EvalExpectation({ event: "llm_response", withinMs: 2000, textContains: "Paris" }),
          ],
        }),
      ],
    });
    const result = await _run(scenario);
    expect(result.passed, _failures(result)).toBe(true);
  });

  test("test_a_user_voice_that_fails_is_the_runs_error", async () => {
    const scenario = new EvalScriptScenario({
      name: "voice",
      botAudio: false,
      userAudio: true,
      turns: [
        new EvalScriptTurn({
          user: "a table for two",
          expect: [new EvalExpectation({ event: "llm_response", withinMs: 5000 })],
        }),
      ],
    });
    const userTts = new CachingTTSService(new _FailingTTS(), {
      cacheKey: "failing",
      useCache: false,
    });

    const result = await (
      await EvalScriptSession.fromScenario(scenario, server.url, { userTts })
    ).run();

    expect(result.failures.map((f) => f.kind)).toEqual(["error"]);
    expect(result.failures[0]!.reason).toContain("synthesis failed");
  });

  test("test_a_user_voice_that_fails_on_a_turn_expecting_nothing_is_the_runs_error", async () => {
    // Nothing waits on the turn, so the failure only surfaces as the run ends.
    const scenario = new EvalScriptScenario({
      name: "voice",
      botAudio: false,
      userAudio: true,
      turns: [new EvalScriptTurn({ user: "hi" })],
    });
    const userTts = new CachingTTSService(new _FailingTTS(), {
      cacheKey: "failing",
      useCache: false,
    });

    const result = await (
      await EvalScriptSession.fromScenario(scenario, server.url, { userTts })
    ).run();

    expect(result.passed).toBe(false);
    expect(result.failures.map((f) => f.kind)).toEqual(["error"]);
    expect(result.failures[0]!.reason).toContain("synthesis failed");
    expect(result.turns[0]!.status).toBe("failed");
  });

  test("test_one_event_aggregates_past_filler", async () => {
    // First bot response is filler; the answer arrives in a second segment.
    // text_contains aggregates across both and matches.
    server.onText(
      "weather?",
      _rtvi("bot-llm-started"),
      _rtvi("bot-llm-text", { text: "Let me check on that. " }),
      _rtvi("bot-llm-stopped"),
      _rtvi("bot-llm-started"),
      _rtvi("bot-llm-text", { text: "It is sunny in Paris." }),
      _rtvi("bot-llm-stopped"),
    );
    const scenario = new EvalScriptScenario({
      name: "filler",
      botAudio: false,
      turns: [
        new EvalScriptTurn({
          user: "weather?",
          expect: [
            new EvalExpectation({ event: "llm_response", withinMs: 2000, textContains: "Paris" }),
          ],
        }),
      ],
    });
    const result = await _run(scenario);
    expect(result.passed, _failures(result)).toBe(true);
  });

  test("test_user_transcription_aggregates_pieces", async () => {
    // An STT that finalizes an utterance in pieces emits one user-input
    // per piece; text_contains accumulates the finals (skipping interims), so a
    // phrase spanning pieces matches however each piece is spaced.
    server.onText(
      "what is the capital of Germany?",
      _rtvi("user-input", { text: " What is", input_type: "transcription", final: false }),
      _rtvi("user-input", { text: " What", input_type: "transcription", final: true }),
      _rtvi("user-input", { text: " is the capital", input_type: "transcription", final: true }),
      _rtvi("user-input", { text: " of", input_type: "transcription", final: true }),
      _rtvi("user-input", { text: " Germany?", input_type: "transcription", final: true }),
      _rtvi("bot-llm-started"),
      _rtvi("bot-llm-text", { text: "Berlin." }),
      _rtvi("bot-llm-stopped"),
    );
    const scenario = new EvalScriptScenario({
      name: "pieces",
      turns: [
        new EvalScriptTurn({
          user: "what is the capital of Germany?",
          expect: [
            new EvalExpectation({
              event: "user_transcription",
              withinMs: 2000,
              textContains: "capital of Germany",
            }),
            new EvalExpectation({ event: "llm_response", withinMs: 2000, textContains: "Berlin" }),
          ],
        }),
      ],
    });
    const result = await _run(scenario);
    expect(result.passed, _failures(result)).toBe(true);
  });

  test("test_function_call_pass", async () => {
    server.onText(
      "weather in Paris?",
      _rtvi("llm-function-call-in-progress", {
        function_name: "get_weather",
        arguments: { city: "Paris" },
        tool_call_id: "1",
      }),
    );
    const scenario = new EvalScriptScenario({
      name: "tool",
      turns: [
        new EvalScriptTurn({
          user: "weather in Paris?",
          expect: [
            new EvalExpectation({
              event: "function_call",
              withinMs: 2000,
              calls: [new EvalFunctionCall({ name: "get_weather", args: { city: "Paris" } })],
            }),
          ],
        }),
      ],
    });
    const result = await _run(scenario);
    expect(result.passed, _failures(result)).toBe(true);
  });

  /** One turn asserting a cancel call named a particular id. */
  const _cancelScenario = (expectedId: string): EvalScriptScenario =>
    new EvalScriptScenario({
      name: "cancel",
      turns: [
        new EvalScriptTurn({
          user: "never mind that one",
          expect: [
            new EvalExpectation({
              event: "function_call",
              withinMs: 2000,
              calls: [
                new EvalFunctionCall({
                  name: "cancel_write_report",
                  args: { tool_call_id: expectedId },
                }),
              ],
            }),
          ],
        }),
      ],
    });

  test("test_corrected_call_satisfies_the_turn", async () => {
    // A model that mistypes an id, is refused, and repeats the call with the
    // right one has made the call the turn asks for.
    server.onText(
      "never mind that one",
      _rtvi("llm-function-call-in-progress", {
        function_name: "cancel_write_report",
        arguments: { tool_call_id: "cull_turtles" },
        tool_call_id: "call_cancel_1",
      }),
      _rtvi("llm-function-call-in-progress", {
        function_name: "cancel_write_report",
        arguments: { tool_call_id: "call_turtles" },
        tool_call_id: "call_cancel_2",
      }),
    );
    const result = await _run(_cancelScenario("call_turtles"));
    expect(result.passed, _failures(result)).toBe(true);
  });

  test("test_wrong_args_reports_what_the_bot_sent", async () => {
    // No call carried the expected id, so the failure names the ones that did
    // arrive rather than claiming the call was never made.
    server.onText(
      "never mind that one",
      _rtvi("llm-function-call-in-progress", {
        function_name: "cancel_write_report",
        arguments: { tool_call_id: "call_volcanoes" },
        tool_call_id: "call_cancel",
      }),
    );
    const result = await _run(_cancelScenario("call_turtles"));
    expect(result.passed).toBe(false);
    expect(result.failures[0]!.kind).toBe("function_args_mismatch");
    expect(String(result.failures[0])).toContain("call_volcanoes");
  });

  /** One turn asserting a call stopped, and how it ended. */
  const _stoppedScenario = (cancelled: boolean): EvalScriptScenario =>
    new EvalScriptScenario({
      name: "stopped",
      turns: [
        new EvalScriptTurn({
          user: "never mind that one",
          expect: [
            new EvalExpectation({
              event: "function_call_stopped",
              withinMs: 2000,
              calls: [
                new EvalFunctionCall({
                  name: "write_report",
                  args: { tool_call_id: "call_turtles", cancelled },
                }),
              ],
            }),
          ],
        }),
      ],
    });

  const _runStopped = async (reportedCancelled: boolean, expectCancelled: boolean) => {
    server.onText(
      "never mind that one",
      _rtvi("llm-function-call-stopped", {
        function_name: "write_report",
        tool_call_id: "call_turtles",
        cancelled: reportedCancelled,
      }),
    );
    return await _run(_stoppedScenario(expectCancelled));
  };

  test("test_cancelled_call_matches", async () => {
    const result = await _runStopped(true, true);
    expect(result.passed, _failures(result)).toBe(true);
  });

  test("test_call_that_ran_to_completion_is_not_a_cancellation", async () => {
    // The distinction the event exists for: work that finished on its own
    // stops too, and a scenario asserting cancellation must not accept it.
    const result = await _runStopped(false, true);
    expect(result.passed).toBe(false);
    expect(result.failures[0]!.kind).toBe("function_args_mismatch");
  });

  test("test_started_and_stopped_events_do_not_claim_each_other", async () => {
    // Both carry a name and a tool_call_id, so an expectation for one must
    // not be satisfied by the other.
    server.onText(
      "report on sea turtles",
      _rtvi("llm-function-call-in-progress", {
        function_name: "write_report",
        arguments: { topic: "sea turtles" },
        tool_call_id: "call_turtles",
      }),
    );
    const scenario = new EvalScriptScenario({
      name: "no_crosstalk",
      turns: [
        new EvalScriptTurn({
          user: "report on sea turtles",
          expect: [
            new EvalExpectation({
              event: "function_call_stopped",
              withinMs: 1500,
              calls: [new EvalFunctionCall({ name: "write_report" })],
            }),
          ],
        }),
      ],
    });
    const result = await _run(scenario);
    expect(result.passed).toBe(false);
    expect(result.failures[0]!.kind).toBe("missing_function_call");
  });

  test("test_cancelled_call_stops_after_the_cancel_tool_starts", async () => {
    // The bot reports the cancel tool running, then the call it cancelled
    // stopping, back to back. The events keep that order, so a scenario can
    // expect the cancel tool first and the cancelled call after it.
    server.onText(
      "never mind that one",
      _rtvi("llm-function-call-in-progress", {
        function_name: "cancel_write_report",
        arguments: { tool_call_id: "call_turtles" },
        tool_call_id: "call_cancel",
      }),
      _rtvi("llm-function-call-stopped", {
        function_name: "write_report",
        tool_call_id: "call_turtles",
        cancelled: true,
      }),
    );
    const scenario = new EvalScriptScenario({
      name: "cancel_then_stopped",
      turns: [
        new EvalScriptTurn({
          user: "never mind that one",
          expect: [
            new EvalExpectation({
              event: "function_call",
              withinMs: 2000,
              calls: [new EvalFunctionCall({ name: "cancel_write_report" })],
            }),
            new EvalExpectation({
              event: "function_call_stopped",
              withinMs: 2000,
              calls: [new EvalFunctionCall({ name: "write_report", args: { cancelled: true } })],
            }),
          ],
        }),
      ],
    });
    const result = await _run(scenario);
    expect(result.passed, _failures(result)).toBe(true);
  });

  test("test_text_mismatch_fails_clearly", async () => {
    server.onText(
      "hi",
      _rtvi("bot-llm-started"),
      _rtvi("bot-llm-text", { text: "Paris" }),
      _rtvi("bot-llm-stopped"),
    );
    const scenario = new EvalScriptScenario({
      name: "mismatch",
      botAudio: false,
      turns: [
        new EvalScriptTurn({
          user: "hi",
          expect: [
            new EvalExpectation({ event: "llm_response", withinMs: 2000, textContains: "London" }),
          ],
        }),
      ],
    });
    const result = await _run(scenario);
    expect(result.passed).toBe(false);
    expect(result.failures.length).toBe(1);
    expect(result.failures[0]!.reason).toContain("does not contain");
  });

  /** A scenario whose first turn fails on content and whose second passes. */
  const _twoTurnFirstFails = (options: { stopOnFailure: boolean }): EvalScriptScenario => {
    server.onText(
      "first",
      _rtvi("bot-llm-started"),
      _rtvi("bot-llm-text", { text: "Paris" }),
      _rtvi("bot-llm-stopped"),
    );
    server.onText(
      "second",
      _rtvi("bot-llm-started"),
      _rtvi("bot-llm-text", { text: "Berlin" }),
      _rtvi("bot-llm-stopped"),
    );
    return new EvalScriptScenario({
      name: "stop",
      botAudio: false,
      stopOnFailure: options.stopOnFailure,
      turns: [
        new EvalScriptTurn({
          user: "first",
          expect: [
            new EvalExpectation({ event: "llm_response", withinMs: 300, textContains: "London" }),
          ],
        }),
        new EvalScriptTurn({
          user: "second",
          expect: [
            new EvalExpectation({ event: "llm_response", withinMs: 2000, textContains: "Berlin" }),
          ],
        }),
      ],
    });
  };

  const _sentTexts = (): string[] =>
    server.received.filter((m) => m.type === "send-text").map((m) => m.data.content);

  test("test_failed_turn_stops_scenario_by_default", async () => {
    const scenario = _twoTurnFirstFails({ stopOnFailure: true });
    const result = await _run(scenario);
    expect(result.passed).toBe(false);
    // Only turn 0 is reported, and turn 1 is never sent.
    expect(result.failures.map((f) => f.turnIndex)).toEqual([0]);
    expect(_sentTexts()).toEqual(["first"]);
    // The turn the run stopped short of is not_run, not a pass.
    expect(result.turns.map((t) => t.status)).toEqual(["failed", "not_run"]);
  });

  test("test_stop_on_failure_false_drives_remaining_turns", async () => {
    const scenario = _twoTurnFirstFails({ stopOnFailure: false });
    const result = await _run(scenario);
    // The run still fails, but every turn was driven and the passing turn
    // after the failure adds no failure of its own.
    expect(result.passed).toBe(false);
    expect(result.failures.map((f) => f.turnIndex)).toEqual([0]);
    expect(_sentTexts()).toEqual(["first", "second"]);
    expect(result.turns.map((t) => t.status)).toEqual(["failed", "passed"]);
  });

  test("test_turn_results_carry_their_own_failures", async () => {
    const scenario = _twoTurnFirstFails({ stopOnFailure: false });
    const result = await _run(scenario);
    const [failed, passed] = result.turns;
    expect(failed!.failures.map((f) => f.kind)).toEqual(["text_mismatch"]);
    expect(passed!.failures).toEqual([]);
    // Every turn's failures, in order, are the flat list on the result.
    expect(result.turns.flatMap((t) => t.failures)).toEqual(result.failures);
  });

  test("test_turn_results_record_what_each_expectation_matched", async () => {
    server.onText(
      "hello",
      _rtvi("bot-llm-started"),
      _rtvi("bot-llm-text", { text: "Hi there" }),
      _rtvi("bot-llm-marker", { text: "◐", kind: "short", raw: "◐ Hi there" }),
      _rtvi("bot-llm-stopped"),
    );
    const scenario = new EvalScriptScenario({
      name: "matched",
      botAudio: false,
      turns: [
        new EvalScriptTurn({
          user: "hello",
          expect: [
            new EvalExpectation({ event: "llm_marker", marker: "incomplete", withinMs: 300 }),
            new EvalExpectation({ event: "llm_response", withinMs: 300 }),
          ],
        }),
      ],
    });
    const result = await _run(scenario);
    expect(result.passed, _failures(result)).toBe(true);
    // The marker the LLM produced is kept, so `incomplete` can be told apart.
    expect(
      result.turns[0]!.expectations.map((e) => [
        e.expectationIndex,
        e.eventName,
        e.passed,
        e.matched,
      ]),
    ).toEqual([
      [0, "llm_marker", true, "◐"],
      [1, "llm_response", true, "Hi there"],
    ]);
  });

  test("test_turn_results_record_failed_expectations_too", async () => {
    const scenario = _twoTurnFirstFails({ stopOnFailure: false });
    const result = await _run(scenario);
    const [failed, passed] = result.turns;
    expect(failed!.expectations.map((e) => [e.eventName, e.passed, e.matched])).toEqual([
      ["llm_response", false, ""],
    ]);
    expect(passed!.expectations.map((e) => [e.eventName, e.passed, e.matched])).toEqual([
      ["llm_response", true, "Berlin"],
    ]);
  });

  test("test_turn_results_stop_recording_at_a_timeout", async () => {
    const scenario = new EvalScriptScenario({
      name: "never",
      botAudio: false,
      turns: [
        new EvalScriptTurn({
          user: "hi",
          expect: [
            new EvalExpectation({ event: "llm_response", withinMs: 200 }),
            new EvalExpectation({ event: "tts_response", withinMs: 200 }),
          ],
        }),
      ],
    });
    const result = await _run(scenario);
    expect(result.turns[0]!.expectations.map((e) => [e.eventName, e.passed])).toEqual([
      ["llm_response", false],
    ]);
  });

  test("test_turn_results_are_timed", async () => {
    // DIVERGENCE: on Bun the local round trip of a passing turn takes under a
    // millisecond, which truncates to a duration of 0, so the fake bot answers
    // a few milliseconds late here (in order) for the turn to have a duration.
    const handle = server._handle.bind(server);
    server._handle = (ws, raw) => {
      setTimeout(() => handle(ws, raw), 3);
    };
    const scenario = _twoTurnFirstFails({ stopOnFailure: false });
    const result = await _run(scenario);
    // A driven turn is timed; one that never ran has no duration to report.
    expect(result.turns[0]!.durationMs).toBeGreaterThan(0);
    expect(result.turns[1]!.durationMs).toBeGreaterThan(0);

    const stopping = await _run(_twoTurnFirstFails({ stopOnFailure: true }));
    expect(stopping.turns[1]!.durationMs).toBe(0);
  });

  test("test_missing_event_times_out", async () => {
    const scenario = new EvalScriptScenario({
      name: "never",
      turns: [
        new EvalScriptTurn({
          user: "hi",
          expect: [new EvalExpectation({ event: "llm_response", withinMs: 200 })],
        }),
      ],
    });
    const result = await _run(scenario);
    expect(result.passed).toBe(false);
    expect(result.failures.length).toBe(1);
    expect(result.failures[0]!.reason).toContain("arrived within");
    expect(result.failures[0]!.reason).toContain("200ms");
  });

  test("test_subsequent_assertions_skipped_after_timeout", async () => {
    const scenario = new EvalScriptScenario({
      name: "cascading",
      turns: [
        new EvalScriptTurn({
          user: "hi",
          expect: [
            new EvalExpectation({ event: "llm_started", withinMs: 100 }),
            new EvalExpectation({ event: "llm_response", withinMs: 100 }),
            new EvalExpectation({ event: "function_call", withinMs: 100 }),
          ],
        }),
      ],
    });
    const result = await _run(scenario);
    expect(result.passed).toBe(false);
    // only the first failed expectation should report
    expect(result.failures.length).toBe(1);
  });

  test("test_turn_shares_one_deadline_across_expectations", async () => {
    // A turn that expects a function call AND a response but gets neither must
    // fail within a single within_ms budget. The function_call timeout returns a
    // failure (not a raise) so the loop continues to the response; both share the
    // anchor, so the turn spends one budget, not budget-per-expectation.
    const scenario = new EvalScriptScenario({
      name: "shared_deadline",
      turns: [
        new EvalScriptTurn({
          user: "weather?", // no scripted reply -> nothing arrives
          expect: [
            new EvalExpectation({
              event: "function_call",
              withinMs: 400,
              calls: [new EvalFunctionCall({ name: "get_weather" })],
            }),
            new EvalExpectation({ event: "llm_response", withinMs: 400 }),
          ],
        }),
      ],
    });
    await _captureDeadlines(async (deadlines) => {
      const result = await (await EvalScriptSession.fromScenario(scenario, server.url)).run();
      expect(result.passed).toBe(false);
      // Both expectations wait against one 400ms deadline, not 400ms each.
      expect(deadlines.length).toBe(2);
      expect(new Set(deadlines).size).toBe(1);
    });
  });

  test("test_send_after_delays_run", async () => {
    server.onText("first", _rtvi("bot-llm-started"), _rtvi("bot-llm-stopped"));
    server.onText(
      "second",
      _rtvi("bot-llm-started"),
      _rtvi("bot-llm-text", { text: "ok" }),
      _rtvi("bot-llm-stopped"),
    );
    const scenario = new EvalScriptScenario({
      name: "send_after",
      botAudio: false,
      turns: [
        new EvalScriptTurn({
          user: "first",
          expect: [new EvalExpectation({ event: "llm_started", withinMs: 2000 })],
        }),
        new EvalScriptTurn({
          user: "second",
          expect: [new EvalExpectation({ event: "llm_response", withinMs: 2000 })],
          sendAfter: new EvalSendAfter({ event: "llm_started", delayMs: 200 }),
        }),
      ],
    });
    const result = await _run(scenario);
    expect(result.passed, _failures(result)).toBe(true);
    expect(result.durationMs).toBeGreaterThanOrEqual(200);
  });

  test("test_connect_failure_reported_cleanly", async () => {
    const scenario = new EvalScriptScenario({
      name: "no_bot",
      turns: [
        new EvalScriptTurn({ user: "x", expect: [new EvalExpectation({ event: "llm_started" })] }),
      ],
    });
    const result = await (
      await EvalScriptSession.fromScenario(scenario, `ws://localhost:${_freePort()}`, {
        params: new EvalSessionParams({ connectTimeoutS: 0.5 }),
      })
    ).run();
    expect(result.passed).toBe(false);
    expect(result.failures.length).toBe(1);
    expect(result.failures[0]!.eventName).toBe("<connect>");
    expect(result.failures[0]!.reason).toContain("failed to connect");
    // A run that never reached the bot scored nothing.
    expect(result.turns.map((t) => t.status)).toEqual(["not_run"]);
  });

  test("test_a_run_that_never_reaches_the_bot_closes_its_judge", async () => {
    const scenario = new EvalScriptScenario({
      name: "no_bot",
      turns: [
        new EvalScriptTurn({
          user: "x",
          expect: [new EvalExpectation({ event: "llm_response", eval: "ok" })],
        }),
      ],
    });
    const judge = new _FakeJudge([]);
    const result = await (
      await EvalScriptSession.fromScenario(scenario, `ws://localhost:${_freePort()}`, {
        params: new EvalSessionParams({ connectTimeoutS: 0.5 }),
        judge: judge as any,
      })
    ).run();
    expect(result.failures[0]!.eventName).toBe("<connect>");
    expect(judge.closed).toBe(true);
  });

  test("test_unexpected_error_surfaced_not_swallowed", async () => {
    // An unexpected error mid-run (here a judge raising) must be reported as a
    // structured failure with its traceback, not propagate out raw and get
    // swallowed as a bare "error:" with no eval.log.
    class _BoomJudge {
      async close(): Promise<void> {}

      addUserMessage(_text: string): void {
        throw new RuntimeError("judge boom");
      }

      addAssistantMessage(_text: string): void {}

      async evaluate(_criterion: string, _options?: unknown): Promise<never> {
        throw new Error("unreachable");
      }
    }

    const scenario = new EvalScriptScenario({
      name: "boom",
      turns: [
        new EvalScriptTurn({ user: "hi", expect: [new EvalExpectation({ event: "llm_started" })] }),
      ],
    });
    const result = await (
      await EvalScriptSession.fromScenario(scenario, server.url, { judge: new _BoomJudge() as any })
    ).run();
    expect(result.passed).toBe(false);
    expect(result.failures.length).toBe(1);
    expect(result.failures[0]!.eventName).toBe("<error>");
    expect(result.failures[0]!.reason).toContain("RuntimeError: judge boom");
    // The full traceback is preserved in the debug trace (saved to <bot>.eval.log).
    expect(result.debugLog.some((line) => line.includes("judge boom"))).toBe(true);
    expect(result.debugLog.some((line) => line.includes("Traceback"))).toBe(true);
    // The raise came from inside the turn, so it is scored as that turn's failure.
    expect(result.turns.map((t) => t.status)).toEqual(["failed"]);
    expect(result.turns[0]!.failures).toEqual([result.failures[0]!]);
  });

  test("test_audio_turn_sends_the_file_not_synthesized_text", async () => {
    const d = mkdtempSync(join(tmpdir(), "evals-audio-"));
    const sr = 16000;
    const n = sr / 2;
    const tone = new Int16Array(n);
    for (let i = 0; i < n; i++) {
      // numpy's astype(np.int16) truncates toward zero.
      tone[i] = Math.trunc(0.3 * Math.sin(2 * Math.PI * 440 * (i * (0.5 / n))) * 32767);
    }
    const wavPath = join(d, "hi.wav");
    writeFileSync(wavPath, _wavBytes(tone, sr));

    server.onText(
      "hello there",
      _rtvi("bot-llm-started"),
      _rtvi("bot-llm-text", { text: "Hi!" }),
      _rtvi("bot-llm-stopped"),
    );
    const scenario = new EvalScriptScenario({
      name: "audio-turn",
      botAudio: false,
      userAudio: true,
      turns: [
        new EvalScriptTurn({
          user: "hello there",
          audio: wavPath,
          expect: [new EvalExpectation({ event: "llm_started", withinMs: 2000 })],
        }),
      ],
    });

    // No userTts override: the file is played, so nothing has to synthesize it.
    const result = await _run(scenario);

    expect(result.passed, _failures(result)).toBe(true);
    const audioMsgs = server.received.filter((m) => m.type === "raw-audio");
    // the turn's audio file never reached the bot
    expect(audioMsgs.length).toBeGreaterThan(0);
    // an audio turn must not also be sent as text
    expect(server.received.filter((m) => m.type === "send-text")).toEqual([]);
    // The user's side is streamed continuously, with silence before and after
    // the turn, so the recording is one contiguous run inside that stream.
    const chunks = audioMsgs.map((m) => base64ToBytes(m.data.base64Audio));
    const got = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0));
    let off = 0;
    for (const c of chunks) {
      got.set(c, off);
      off += c.length;
    }
    expect(_bytesContain(got, new Uint8Array(tone.buffer))).toBe(true);
    expect(audioMsgs.every((m) => m.data.sampleRate === sr)).toBe(true);
  });

  test("test_context_sends_eval_context_message", async () => {
    server.onText("hi", _rtvi("bot-llm-started"), _rtvi("bot-llm-stopped"));
    const scenario = new EvalScriptScenario({
      name: "context",
      turns: [
        new EvalScriptTurn({
          user: "hi",
          expect: [new EvalExpectation({ event: "llm_started", withinMs: 2000 })],
        }),
      ],
      context: [{ role: "system", content: "be terse" }],
    });
    const result = await _run(scenario);
    expect(result.passed, _failures(result)).toBe(true);
    const contextMessages = server.received.filter(
      (m) => m.type === "client-message" && m.data?.t === "eval-context",
    );
    expect(contextMessages.length).toBe(1);
    expect(contextMessages[0]!.data.d.messages).toEqual([{ role: "system", content: "be terse" }]);
  });

  test("test_no_eval_context_message_when_empty", async () => {
    server.onText("hi", _rtvi("bot-llm-started"), _rtvi("bot-llm-stopped"));
    const scenario = new EvalScriptScenario({
      name: "nocontext",
      turns: [
        new EvalScriptTurn({
          user: "hi",
          expect: [new EvalExpectation({ event: "llm_started", withinMs: 2000 })],
        }),
      ],
    });
    await _run(scenario);
    const contextMessages = server.received.filter(
      (m) => m.type === "client-message" && m.data?.t === "eval-context",
    );
    expect(contextMessages).toEqual([]);
  });
});

type _UnavailableHandler = {
  open?: (ws: import("bun").ServerWebSocket<unknown>) => void;
  message?: (ws: import("bun").ServerWebSocket<unknown>, raw: string | Buffer) => void;
  refuse?: boolean;
};

describe("TestBotUnavailableBeforeReady", () => {
  // A bot that refuses the run, or never answers, before `bot-ready`.

  /** Run a one-turn scenario against `handler`; return the result and how long it took. */
  const _run = async (
    handler: _UnavailableHandler,
    botReadyTimeoutS = 5.0,
    userTts: CachingTTSService | null = null,
  ) => {
    const scenario = new EvalScriptScenario({
      name: "refused",
      userAudio: userTts !== null,
      turns: [
        new EvalScriptTurn({ user: "x", expect: [new EvalExpectation({ event: "llm_started" })] }),
      ],
    });
    const server = Bun.serve({
      hostname: "localhost",
      port: 0,
      fetch: (req, srv) => {
        if (handler.refuse) {
          return new Response("forbidden\n", { status: 403 });
        }
        if (srv.upgrade(req)) return undefined;
        return new Response("expected a websocket", { status: 400 });
      },
      websocket: {
        open: (ws) => handler.open?.(ws),
        message: (ws, raw) => handler.message?.(ws, raw),
      },
    });
    try {
      const started = monotonic();
      const session = await EvalScriptSession.fromScenario(
        scenario,
        `ws://localhost:${server.port}`,
        { params: new EvalSessionParams({ botReadyTimeoutS }), userTts },
      );
      const result = await session.run();
      return { result, elapsed: monotonic() - started };
    } finally {
      await server.stop(true);
    }
  };

  test("test_a_close_before_bot_ready_fails_at_once_with_its_code", async () => {
    const { result, elapsed } = await _run({
      open: (ws) => ws.close(1011, "Concurrency limit reached"),
    });
    expect(elapsed).toBeLessThan(2);
    expect(result.failures.length).toBe(1);
    const failure = result.failures[0]!;
    expect(failure.kind).toBe("closed_before_ready");
    expect(failure.eventName).toBe("<bot-ready>");
    expect(failure.reason).toContain("1011 Concurrency limit reached");
    expect(result.turns.map((t) => t.status)).toEqual(["not_run"]);
  });

  // DIVERGENCE: the client connects with the global `WebSocket`, which does not
  // expose the HTTP status of a refused upgrade: Bun reports it as close code
  // 1002 "Expected 101 status code", so the reason never contains "HTTP 403".
  // The run still fails at once as `connect_failed` / `<connect>`.
  test.skip("test_a_refused_connection_fails_at_once", async () => {
    const { result, elapsed } = await _run({ refuse: true });
    expect(elapsed).toBeLessThan(2);
    expect(result.failures.length).toBe(1);
    const failure = result.failures[0]!;
    expect(failure.kind).toBe("connect_failed");
    expect(failure.eventName).toBe("<connect>");
    expect(failure.reason).toContain("HTTP 403");
  });

  test("test_a_bot_that_accepts_but_never_says_ready_still_times_out", async () => {
    const { result } = await _run({}, 0.5);
    expect(result.failures[0]!.kind).toBe("handshake_timeout");
  });

  test("test_a_harness_service_failing_before_bot_ready_is_the_harness_error_at_once", async () => {
    // The bot never says ready, so only the voice's failure can end the run early.
    const provider = Bun.serve({
      hostname: "localhost",
      port: 0,
      fetch: () => new Response("insufficient credits\n", { status: 402 }),
    });
    try {
      const providerUrl = `ws://localhost:${provider.port}`;
      // A provider's refusal is a connection error too, but not the bot's.
      for (const [failure, named] of [
        [null, "HTTP 402"],
        [new RuntimeError("bad voice"), "bad voice"],
      ] as const) {
        const voice = new _VoiceThatConnects(providerUrl, failure);
        const { result, elapsed } = await _run({}, 30.0, voice);
        expect(elapsed, named).toBeLessThan(2);
        expect(result.failures.length, named).toBe(1);
        const failed = result.failures[0]!;
        expect(failed.kind).toBe("error");
        expect(failed.eventName).toBe("<harness>");
        expect(failed.reason).toContain(named);
      }
    } finally {
      await provider.stop(true);
    }
  });

  test("test_only_a_connection_error_from_the_bot_connection_is_connect_failed", async () => {
    // A bug in the harness's own transport code is the harness's error, not the bot's.
    const connectionReset = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
    const cases: [Error, string, string][] = [
      [connectionReset, "connect_failed", "<connect>"],
      [new Error("bad frame"), "error", "<harness>"],
    ];
    for (const [exception, kind, eventName] of cases) {
      const start = EvalClientInputTransport.prototype.start;
      EvalClientInputTransport.prototype.start = async function (
        this: EvalClientInputTransport,
        frame: any,
      ) {
        await start.call(this, frame);
        await this.pushError(`${this}: ${exception}`, { exception });
      };
      try {
        const { result, elapsed } = await _run({}, 30.0);
        expect(elapsed).toBeLessThan(2);
        expect(result.failures.map((f) => [f.kind, f.eventName])).toEqual([[kind, eventName]]);
        expect(result.failures[0]!.reason).toContain(exception.message);
      } finally {
        EvalClientInputTransport.prototype.start = start;
      }
    }
  });

  test("test_the_first_startup_failure_is_the_one_reported", async () => {
    // The voice fails as the run starts; the bot closes before bot-ready after.
    const closeAfterAMoment = {
      message: (ws: import("bun").ServerWebSocket<unknown>) => {
        // client-ready
        setTimeout(() => ws.close(1011, "Concurrency limit reached"), 300);
      },
    };
    const voice = new _VoiceThatConnects("ws://unused", new RuntimeError("bad voice"));
    const { result } = await _run(closeAfterAMoment, 5.0, voice);

    expect(result.failures.map((f) => [f.kind, f.eventName])).toEqual([["error", "<harness>"]]);
    expect(result.failures[0]!.reason).toContain("bad voice");
  });
});

describe("TestProgressEvent", () => {
  // `on_progress` handlers see every turn and expectation, in order.

  const _scenario = (): EvalScriptScenario =>
    new EvalScriptScenario({
      name: "progress",
      turns: [
        new EvalScriptTurn({
          user: "hi",
          expect: [
            new EvalExpectation({ event: "llm_started", withinMs: 2000 }),
            new EvalExpectation({ event: "llm_response", withinMs: 2000 }),
          ],
        }),
      ],
    });

  let server: _FakeRTVIServer;

  beforeEach(async () => {
    server = new _FakeRTVIServer(_freePort());
    await server.start();
    server.onText(
      "hi",
      _rtvi("bot-llm-started"),
      _rtvi("bot-llm-text", { text: "hello" }),
      _rtvi("bot-llm-stopped"),
    );
  });

  afterEach(async () => {
    await server.stop();
  });

  test("test_event_handler_receives_records", async () => {
    const session = await EvalScriptSession.fromScenario(_scenario(), server.url);
    const seen: [unknown, any][] = [];

    session.eventHandler("on_progress", async (source: unknown, progress: any) => {
      seen.push([source, progress]);
    });

    await session.run();

    expect(seen.every(([source]) => source === session)).toBe(true);
    expect(seen.map(([, p]) => [p.eventName, p.status])).toEqual([
      ["hi", "turn"],
      ["llm_started", "matched"],
      ["llm_response", "matched"],
    ]);
  });

  test("test_records_are_delivered_before_run_returns", async () => {
    // Handlers dispatch as tasks, so run() waits them out before it returns.
    const session = await EvalScriptSession.fromScenario(_scenario(), server.url);
    const finished: string[] = [];

    session.eventHandler("on_progress", async (_source: unknown, progress: any) => {
      await sleep(0.01);
      finished.push(progress.eventName);
    });

    await session.run();

    expect(finished).toEqual(["hi", "llm_started", "llm_response"]);
  });

  // The deprecated `on_progress` callback argument (deprecated since 1.9.0,
  // removed in 2.0.0) is not ported; the event handler is tested above.
  test.skip("test_callback_is_deprecated_and_still_called", () => {});
});

describe("TestSessionTeardown", () => {
  test("test_stop_ends_the_bots_session", async () => {
    const scenario = new EvalScriptScenario({ name: "t", turns: [] });
    const [, server] = await _runAgainstFakeBot((url) => new EvalScriptSession(scenario, url));

    const cancels = server.received.filter(
      (m) => m.type === "client-message" && m.data.t === EVAL_CANCEL_MESSAGE_TYPE,
    );
    expect(cancels.length).toBe(1);
  });
});

// `EvalSessionParams.stop_bot` / `trigger_disconnect` are deprecated since
// 1.13.0 (removed in 2.0.0) and not ported, nor is the pydantic round-trip
// these tests check for warnings.
describe("TestDeprecatedTeardownParams", () => {
  test.skip("test_asking_for_a_deprecated_field_warns", () => {});
  test.skip("test_defaults_and_a_round_trip_do_not_warn", () => {});
});

// ---------------------------------------------------------------------------
// A simulation end to end: the persona LLM in the pipeline talks to the fake bot.
// ---------------------------------------------------------------------------

describe("TestSimulationIntegration", () => {
  let server: _FakeRTVIServer;

  beforeEach(async () => {
    server = new _FakeRTVIServer(_freePort());
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
  });

  test("test_text_simulation_runs_to_end_call", async () => {
    server.greeting = [
      _rtvi("bot-llm-started"),
      _rtvi("bot-llm-text", { text: "Hello! How can I help?" }),
      _rtvi("bot-llm-stopped"),
    ];
    server.onText(
      "What is the capital of Germany?",
      _rtvi("bot-llm-started"),
      _rtvi("bot-llm-text", { text: "The capital of Germany is Berlin." }),
      _rtvi("bot-llm-stopped"),
    );
    const persona = new _ScriptedPersonaLLM({
      "Hello! How can I help?": "What is the capital of Germany?",
      "The capital of Germany is Berlin.": ["end_call", { success: true, reason: "I learned it" }],
    });
    const simulation = new EvalSimulationScenario({
      name: "capital",
      persona: "A curious traveler.",
      goal: "Learn the capital of Germany.",
      simulator: { service: "scripted" },
      success: "the bot named Berlin",
      metrics: [new EvalSimulationMetric({ name: "politeness", criterion: "stayed polite" })],
      maxTurns: 5,
      maxDurationS: 10.0,
    });
    const judge = new _YesJudge();

    const result = await new EvalSimulationSession(simulation, server.url, {
      personaLlm: persona,
      judge: judge as any,
    }).run();

    expect(result.error, result.debugLog.join("\n")).toBeNull();
    expect(result.failureKind).toBeNull();
    expect(result.succeeded).toBe(true);
    expect(result.endedBy).toBe("end_call");
    expect(result.endCall).toEqual({ success: true, reason: "I learned it" });
    expect(result.turns).toBe(1); // the question; end_call is not a turn
    // The persona's question went to the bot as one text turn, not spoken.
    const sent = server.received.filter((m) => m.type === "send-text");
    expect(sent.map((m) => m.data.content)).toEqual(["What is the capital of Germany?"]);
    expect(sent[0]!.data.options.audio_response).toBe(false);
    // The judge saw the whole conversation, persona as the user.
    expect(result.messages).toEqual([
      { role: "assistant", content: "Hello! How can I help?" },
      { role: "user", content: "What is the capital of Germany?" },
      { role: "assistant", content: "The capital of Germany is Berlin." },
    ]);
    expect(judge.criteria).toEqual(["the bot named Berlin"]);
    expect(judge.runCriteria).toEqual({ politeness: "stayed polite" });
    // Two bot turns, the greeting and the answer, reached the judge.
    expect(judge.transcript.filter((e) => e.role === "assistant").length).toBe(2);
  });

  // DIVERGENCE: the client connects with the global `WebSocket`, which does not
  // expose the HTTP status of a refused upgrade, so the error never contains
  // "HTTP 403" (see TestBotUnavailableBeforeReady). The run still ends as
  // `connect_failed`.
  test.skip("test_a_simulation_keeps_the_kind_of_the_failure_that_ended_it", async () => {
    const bot = Bun.serve({
      hostname: "localhost",
      port: 0,
      fetch: () => new Response("forbidden\n", { status: 403 }),
    });
    try {
      const simulation = new EvalSimulationScenario({
        name: "refused",
        persona: "A caller.",
        goal: "Book a table.",
        simulator: { service: "scripted" },
        success: "the bot booked a table",
        maxTurns: 1,
        maxDurationS: 5.0,
      });
      const result = await new EvalSimulationSession(simulation, `ws://localhost:${bot.port}`, {
        personaLlm: new _ScriptedPersonaLLM({}),
        judge: new _YesJudge() as any,
      }).run();

      expect(result.error ?? "").toContain("HTTP 403");
      expect(result.failureKind).toBe("connect_failed");
    } finally {
      await bot.stop(true);
    }
  });

  test("test_a_harness_error_while_judging_fails_the_run", async () => {
    // The conversation is over; a service in the harness's pipeline fails
    // as the judge decides.
    class _FailingWhileJudging extends _YesJudge {
      failing: FrameProcessor;

      constructor(failing: FrameProcessor) {
        super();
        this.failing = failing;
      }

      override async evaluateRun(
        criteria: Record<string, string>,
        success: string,
      ): Promise<RunVerdicts> {
        await this.failing.pushError("the caller voice failed");
        return await super.evaluateRun(criteria, success);
      }
    }

    server.greeting = [
      _rtvi("bot-llm-started"),
      _rtvi("bot-llm-text", { text: "Hello!" }),
      _rtvi("bot-llm-stopped"),
    ];
    const persona = new _ScriptedPersonaLLM({
      "Hello!": ["end_call", { success: true, reason: "ok" }],
    });
    const simulation = new EvalSimulationScenario({
      name: "greeting",
      persona: "A caller.",
      goal: "Be greeted.",
      simulator: { service: "scripted" },
      success: "the bot greeted the caller",
      maxTurns: 3,
      maxDurationS: 10.0,
    });
    const judge = new _FailingWhileJudging(persona);
    const session = new EvalSimulationSession(simulation, server.url, {
      personaLlm: persona,
      judge: judge as any,
    });

    const result = await session.run();

    expect(result.succeeded).toBe(false);
    expect(result.error).toBe("the caller voice failed");
    expect(result.failureKind).toBe("error");
  });

  test("test_the_bot_hanging_up_ends_the_run", async () => {
    server.greeting = [
      _rtvi("bot-llm-started"),
      _rtvi("bot-llm-text", { text: "How many in your party?" }),
      _rtvi("bot-llm-stopped"),
    ];
    server.onText(
      "Two, please.",
      _rtvi("bot-llm-started"),
      _rtvi("bot-llm-text", { text: "Booked. Goodbye!" }),
      _rtvi("bot-llm-stopped"),
    );
    server.closeAfter = "Two, please.";
    const persona = new _ScriptedPersonaLLM({
      "How many in your party?": "Two, please.",
      "Booked. Goodbye!": "Thanks!",
    });
    const simulation = new EvalSimulationScenario({
      name: "table",
      persona: "A diner.",
      goal: "Book a table for two.",
      simulator: { service: "scripted" },
      success: "a table was booked",
      maxTurns: 5,
      maxDurationS: 10.0,
    });

    const result = await new EvalSimulationSession(simulation, server.url, {
      personaLlm: persona,
      judge: new _YesJudge() as any,
    }).run();

    expect(result.error, result.debugLog.join("\n")).toBeNull();
    expect(result.endedBy).toBe("bot");
    expect(result.succeeded).toBe(true);
  });
});

describe("TestAudioSupportCheck", () => {
  // An audio run checks the audio the bot's `bot-ready` reports its transport carries.

  const CALLER_AUDIO_OFF = { audio_in: false, audio_out: true };
  const BOT_AUDIO_OFF = { audio_in: true, audio_out: false };
  const BOTH_OFF = { audio_in: false, audio_out: false };
  const BOTH_ON = { audio_in: true, audio_out: true };

  /** A bot that reports `capabilities` in `bot-ready`, then greets. */
  const _bot = (capabilities: Dict | null) => ({
    fetch: (req: Request, srv: any) => {
      if (srv.upgrade(req)) return undefined;
      return new Response("expected a websocket", { status: 400 });
    },
    websocket: {
      message: (ws: import("bun").ServerWebSocket<unknown>, raw: string | Buffer) => {
        const msg = pyJsonLoads(
          typeof raw === "string" ? raw : new TextDecoder().decode(raw),
        ) as Dict;
        if (msg.type === "client-ready") {
          const data: Dict = { version: RTVI.PROTOCOL_VERSION };
          if (capabilities !== null) {
            data.capabilities = capabilities;
          }
          ws.send(_rtvi("bot-ready", data));
          ws.send(_rtvi("bot-llm-started"));
          ws.send(_rtvi("bot-llm-text", { text: "Welcome!" }));
          ws.send(_rtvi("bot-llm-stopped"));
        }
      },
    },
  });

  const _params = (check: "off" | "when_advertised" | null): EvalSessionParams => {
    if (check === null) {
      return new EvalSessionParams();
    }
    return new EvalSessionParams({ audioSupportCheck: check });
  };

  // The caller never speaks; the voice only makes the run send caller audio.
  const _voice = (): CachingTTSService =>
    new CachingTTSService(new _FailingTTS(), { cacheKey: "unused", useCache: false });

  /** Run `scenario` against a bot reporting `capabilities`; return its result and time. */
  const _runScenario = async (
    scenario: EvalScriptScenario,
    capabilities: Dict | null,
    options: { check?: "off" | "when_advertised" | null; userTts?: CachingTTSService | null } = {},
  ): Promise<{ result: EvalScriptResult; elapsed: number }> => {
    const server = Bun.serve({ hostname: "localhost", port: 0, ..._bot(capabilities) });
    try {
      const started = monotonic();
      const result = await (
        await EvalScriptSession.fromScenario(scenario, `ws://localhost:${server.port}`, {
          params: _params(options.check === undefined ? "when_advertised" : options.check),
          userTts: options.userTts ?? null,
        })
      ).run();
      return { result, elapsed: monotonic() - started };
    } finally {
      await server.stop(true);
    }
  };

  /** Run a scenario that expects the bot's greeting; return the result and how long it took. */
  const _run = async (
    capabilities: Dict | null,
    options: {
      userAudio?: boolean;
      botAudio?: boolean;
      check?: "off" | "when_advertised" | null;
    } = {},
  ) => {
    const userAudio = options.userAudio ?? true;
    const scenario = new EvalScriptScenario({
      name: "greeting",
      botAudio: options.botAudio ?? false,
      userAudio,
      turns: [
        new EvalScriptTurn({
          user: null,
          expect: [new EvalExpectation({ event: "llm_response", withinMs: 2000 })],
        }),
      ],
    });
    return await _runScenario(scenario, capabilities, {
      check: options.check,
      userTts: userAudio ? _voice() : null,
    });
  };

  test("test_a_transport_off_for_audio_the_run_uses_is_refused_at_once", async () => {
    // (userAudio, botAudio, what the bot reports, the settings the refusal names)
    const cases: [boolean, boolean, Dict, string[]][] = [
      [true, false, CALLER_AUDIO_OFF, ["audio_in_enabled"]],
      [false, true, BOTH_OFF, ["audio_out_enabled"]],
      [true, true, BOTH_OFF, ["audio_in_enabled", "audio_out_enabled"]],
    ];
    for (const [userAudio, botAudio, capabilities, named] of cases) {
      const label = `userAudio=${userAudio} botAudio=${botAudio}`;
      const { result, elapsed } = await _run(capabilities, { userAudio, botAudio });

      expect(elapsed, label).toBeLessThan(2);
      expect(
        result.failures.map((f) => f.kind),
        label,
      ).toEqual(["audio_unsupported"]);
      const failure = result.failures[0]!;
      expect(failure.eventName).toBe("<bot-ready>");
      for (const setting of ["audio_in_enabled", "audio_out_enabled"]) {
        if (named.includes(setting)) {
          expect(failure.reason).toContain(setting);
        } else {
          expect(failure.reason).not.toContain(setting);
        }
      }
      expect(result.turns.map((t) => t.status)).toEqual(["not_run"]);
    }
  });

  test("test_a_run_goes_ahead_when_the_audio_it_uses_is_on_or_unreported", async () => {
    // (userAudio, botAudio, what the bot reports)
    const cases: [boolean, boolean, Dict | null][] = [
      [true, false, BOTH_ON],
      [true, true, BOTH_ON],
      // Bots on Pipecat before 1.13 send bot-ready without capabilities.
      [true, true, null],
      // A direction the run doesn't use is off.
      [false, true, CALLER_AUDIO_OFF],
      [true, false, BOT_AUDIO_OFF],
      [false, false, BOTH_OFF],
    ];
    for (const [userAudio, botAudio, capabilities] of cases) {
      const { result } = await _run(capabilities, { userAudio, botAudio });

      expect(result.passed, result.failures.map(String).join(", ")).toBe(true);
    }
  });

  test("test_a_turn_that_plays_a_file_sends_the_callers_audio", async () => {
    // The harness streams user audio only when audio output is enabled, so
    // a turn that plays a file must enable it even though the scenario
    // names no TTS; text turns do not.
    const cases: [EvalScriptTurn, string[]][] = [
      [new EvalScriptTurn({ user: "hi", audio: "hi.wav", expect: [] }), ["audio_unsupported"]],
      [new EvalScriptTurn({ user: "hi", expect: [] }), []],
    ];
    for (const [turn, failures] of cases) {
      const scenario = new EvalScriptScenario({
        name: "t",
        botAudio: true,
        userAudio: turn.audio !== null,
        turns: [turn],
      });
      const { result } = await _runScenario(scenario, CALLER_AUDIO_OFF);

      expect(
        result.failures.map((f) => f.kind),
        String(turn.audio),
      ).toEqual(failures);
    }
  });

  test("test_the_check_is_off_by_default", async () => {
    const { result } = await _run(CALLER_AUDIO_OFF, { check: null });

    expect(result.passed, result.failures.map(String).join(", ")).toBe(true);
  });

  test("test_a_refused_simulation_is_an_error_the_persona_never_answers", async () => {
    // The bot greets right after bot-ready, while the refused run is torn down.
    const persona = new _ScriptedPersonaLLM({ "Welcome!": "A table for two, please." });
    const simulation = new EvalSimulationScenario({
      name: "table",
      persona: "A diner.",
      goal: "Book a table for two.",
      simulator: { service: "scripted" },
      success: "a table was booked",
      maxTurns: 5,
      maxDurationS: 10.0,
    });
    const server = Bun.serve({ hostname: "localhost", port: 0, ..._bot(CALLER_AUDIO_OFF) });
    try {
      const result = await new EvalSimulationSession(simulation, `ws://localhost:${server.port}`, {
        params: _params("when_advertised"),
        personaLlm: persona,
        judge: new _YesJudge() as any,
        userTts: _voice(),
      }).run();

      expect(result.succeeded).toBe(false);
      expect(result.error ?? "").toContain("audio_in_enabled");
      expect(result.failureKind).toBe("audio_unsupported");
      expect(persona.seen).toEqual([]);
    } finally {
      await server.stop(true);
    }
  });
});

describe("TestSessionFromScenario", () => {
  // `EvalSession.fromScenario` builds the session of the scenario's kind.

  const _script = (): EvalScriptScenario =>
    new EvalScriptScenario({
      name: "capital",
      botAudio: false,
      turns: [
        new EvalScriptTurn({ user: "hi", expect: [new EvalExpectation({ event: "llm_started" })] }),
      ],
    });

  const _simulation = (): EvalSimulationScenario =>
    new EvalSimulationScenario({
      name: "capital",
      persona: "A curious traveler.",
      goal: "Learn the capital of Germany.",
      simulator: { service: "scripted" },
      success: "the bot named Berlin",
      botAudio: false,
    });

  test("test_script_scenario_gets_a_script_session", async () => {
    const session = await EvalSession.fromScenario(_script(), "ws://localhost:0");
    expect(session).toBeInstanceOf(EvalScriptSession);
  });

  test("test_simulation_gets_a_simulation_session", async () => {
    const session = await EvalSession.fromScenario(_simulation(), "ws://localhost:0", {
      personaLlm: new _ScriptedPersonaLLM({}),
      judge: new _YesJudge() as any,
    });
    expect(session).toBeInstanceOf(EvalSimulationSession);
  });

  test("test_params_reach_the_driver_and_the_client", async () => {
    // Upstream also sets the deprecated `trigger_disconnect=True` and asserts
    // it reaches the client's connect URL; that param is deprecated since
    // 1.13.0 and not ported, so only the default timeout is checked here.
    const params = new EvalSessionParams({ defaultTimeoutMs: 300 });
    const [result] = await _runAgainstFakeBot((url) => {
      return {
        run: async () =>
          await (
            (await EvalSession.fromScenario(_script(), url, { params })) as EvalScriptSession
          ).run(),
      };
    });
    // The bot never answers, so the turn fails once the default timeout is up.
    expect(result.failures[0]!.reason).toContain("within 300ms");
  });

  // The deprecated knob keyword arguments of `from_scenario` (deprecated since
  // 1.9.0, removed in 2.0.0) are not ported.
  test.skip("test_deprecated_knobs_fold_into_params", () => {});

  // The deprecated `on_progress` callback argument (deprecated since 1.9.0,
  // removed in 2.0.0) is not ported.
  test.skip("test_deprecated_progress_callback_reaches_a_script_session", () => {});

  test("test_persona_llm_is_rejected_for_a_script", async () => {
    await expect(
      EvalSession.fromScenario(_script(), "ws://localhost:0", {
        personaLlm: new _ScriptedPersonaLLM({}),
      }),
    ).rejects.toThrow(Error);
  });

  test("test_other_objects_are_rejected", async () => {
    await expect(
      EvalSession.fromScenario({ name: "x" } as any, "ws://localhost:0"),
    ).rejects.toThrow(TypeError);
  });
});

/** A metrics report as the bot sends it: each kind of measurement under `data`. */
function _metrics(kinds: Dict): EvalEvent {
  return { type: "metrics", data: kinds };
}

describe("TestMetricsEvent", () => {
  // The bot's metrics reach the harness as sent, kept apart from its other events.

  test("test_a_metrics_message_becomes_an_event_with_its_data", () => {
    const data = { ttfb: [{ processor: "DeepgramSTTService#0", value: 0.31 }] };
    const message = _botMessage("metrics", data);
    expect(_stream().rtviMessageToEvent(message)).toEqual({ type: "metrics", data });
  });

  test("test_metrics_are_recorded_apart_from_the_events_seen", async () => {
    const s = _stream();
    await s.append({ type: "llm_started" });
    await s.append(_metrics({ ttfb: [{ processor: "LLM#0", value: 0.2 }] }));
    expect(s.eventsSeen.map((e) => e.type)).toEqual(["llm_started"]);
    expect(s.metrics.map((e) => e.type)).toEqual(["metrics"]);
    expect("at" in s.metrics[0]!).toBe(true);
  });

  test("test_the_result_carries_every_report_with_its_time", async () => {
    const stream = _stream();
    const driver = new EvalScriptDriver({
      scenario: new EvalScriptScenario({ name: "t", turns: [] }),
      defaultTimeoutMs: 5000,
      client: null as any,
      stream,
      judge: null,
      trace: new EvalTrace(),
      progress: async () => {},
    });
    const data = { ttfb: [{ processor: "STT#0", value: 0.3 }] };
    await stream.append({ type: "metrics", data, at: 1.5 });
    const result = driver.result({ failures: [], durationMs: 0, eventsSeen: [], debugLog: [] });
    expect(result.botMetrics).toEqual([{ at: 1.5, data }]);
  });

  test("test_an_expectation_takes_the_report_holding_its_metric", async () => {
    const [m, stream] = _matcher();
    await stream.append(_metrics({ processing: [{ processor: "STT#0", value: 0.01 }] }));
    await stream.append(_metrics({ ttfb: [{ processor: "LLM#0", value: 0.4 }] }));
    await stream.append(
      _metrics({
        ttfb: [{ processor: "DeepgramSTTService#0", value: 0.31 }],
        processing: [{ processor: "DeepgramSTTService#0", value: 0.02 }],
      }),
    );
    const expectation = new EvalExpectation({ event: "metrics", metric: "ttfb", processor: "STT" });
    const failure = await m.match(expectation, monotonic(), 1000, 0, 0);
    expect(failure).toBeNull();
    expect(pyJsonLoads(m.lastMatchText)).toEqual({
      ttfb: [{ processor: "DeepgramSTTService#0", value: 0.31 }],
    });
  });

  test("test_the_zero_reported_at_start_is_not_a_measurement", async () => {
    const [m, stream] = _matcher();
    await stream.append(_metrics({ ttfb: [{ processor: "STT#0", value: 0.0 }] }));
    const expectation = new EvalExpectation({ event: "metrics", metric: "ttfb" });
    await expect(m.match(expectation, monotonic(), 50, 0, 0)).rejects.toBeInstanceOf(TimeoutError);
  });

  test("test_a_bare_expectation_takes_any_report", async () => {
    const [m, stream] = _matcher();
    await stream.append(_metrics({ tokens: [{ prompt_tokens: 12, completion_tokens: 3 }] }));
    const failure = await m.match(
      new EvalExpectation({ event: "metrics" }),
      monotonic(),
      1000,
      0,
      0,
    );
    expect(failure).toBeNull();
  });

  test("test_a_report_from_earlier_in_the_turn_is_found_from_turn_start", async () => {
    const [m, stream] = _matcher();
    m.resetTurn();
    await stream.append(_metrics({ ttfb: [{ processor: "STT#0", value: 0.3 }] }));
    await stream.append({ type: "user_transcription", transcript: "hello" });
    const first = new EvalExpectation({ event: "user_transcription" });
    expect(await m.match(first, monotonic(), 1000, 0, 0)).toBeNull();
    const lookingBack = new EvalExpectation({
      event: "metrics",
      metric: "ttfb",
      checkFrom: "turn_start",
    });
    expect(await m.match(lookingBack, monotonic(), 1000, 0, 1)).toBeNull();
  });
});

describe("TestFlowNodeEvent", () => {
  // The bot's flow entering a node is an event named by the node.

  const _message = (data: Dict): Dict => _botMessage("flow-node-entered", data);

  test("test_a_node_entered_becomes_an_event_with_its_data_and_the_node_as_text", () => {
    const data = { node: "verify.ask", previous_node: "start", parent: "verify" };
    expect(_stream().rtviMessageToEvent(_message(data))).toEqual({
      type: "flow_node",
      data,
      text: "verify.ask",
    });
  });

  test("test_an_expectation_matches_the_node", async () => {
    const [m, stream] = _matcher();
    await stream.append(stream.rtviMessageToEvent(_message({ node: "verify.ask" }))!);
    const expectation = new EvalExpectation({ event: "flow_node", textMatches: ["^verify[.]"] });
    expect(await m.match(expectation, monotonic(), 1000, 0, 0)).toBeNull();
    expect(m.lastMatchText).toBe("verify.ask");
  });
});

describe("TestServerMessageEvent", () => {
  // A message of the bot's own making is an event a scenario can read.

  const _message = (data: unknown): Dict => _botMessage("server-message", data as Dict);

  test("test_a_server_message_becomes_an_event_with_its_data_and_its_text", () => {
    const data = { done: true, transcript: "héllo" };
    expect(_stream().rtviMessageToEvent(_message(data))).toEqual({
      type: "server_message",
      data,
      text: '{"done": true, "transcript": "héllo"}',
    });
  });

  test("test_string_data_is_its_own_text", () => {
    const event = _stream().rtviMessageToEvent(_message("finished"))!;
    expect([event.data, event.text]).toEqual(["finished", "finished"]);
  });

  test("test_an_expectation_reads_the_data_and_records_it", async () => {
    const [m, stream] = _matcher();
    const data = { kind: "result", ttfb: 0.31 };
    await stream.append(stream.rtviMessageToEvent(_message(data))!);
    const expectation = new EvalExpectation({
      event: "server_message",
      textContains: '"kind": "result"',
    });
    expect(await m.match(expectation, monotonic(), 1000, 0, 0)).toBeNull();
    expect(pyJsonLoads(m.lastMatchText)).toEqual(data);
  });

  test("test_a_content_check_judges_the_next_message", async () => {
    // As for any event: the next one of the type is the one checked.
    const [m, stream] = _matcher();
    await stream.append(stream.rtviMessageToEvent(_message({ kind: "progress" }))!);
    const expectation = new EvalExpectation({
      event: "server_message",
      textContains: '"kind": "result"',
    });
    const failure = await m.match(expectation, monotonic(), 1000, 0, 0);
    expect(failure).not.toBeNull();
    expect(failure!.kind).toBe("text_mismatch");
  });
});

describe("TestBotImageEvent", () => {
  // An image the bot reports becomes an `image` event.

  test("test_bot_image_becomes_image", () => {
    const message = {
      label: RTVI.MESSAGE_LABEL,
      type: "eval-bot-image",
      data: { width: 64, height: 32, format: "RGB" },
    };
    expect(_stream().rtviMessageToEvent(message)).toEqual({
      type: "image",
      width: 64,
      height: 32,
      format: "RGB",
    });
  });
});

describe("TestCheckFrom", () => {
  // Expectations match in order unless one says `check_from: turn_start`.

  const _append = async (stream: EvalEventStream, ...events: Record<string, unknown>[]) => {
    for (const event of events) {
      await stream.append(event as EvalEvent);
    }
  };

  /** Match one expectation; `null` on success, else the failure's reason. */
  const _match = async (
    m: ExpectationMatcher,
    expIdx: number,
    fields: EvalExpectationOptions,
  ): Promise<string | null> => {
    const failure = await m.match(new EvalExpectation(fields), monotonic(), 500, 0, expIdx);
    return failure === null ? null : failure.reason;
  };

  test("test_an_ordered_expectation_passes_over_an_earlier_reply", async () => {
    // The default: a reply that came before the call is not the reply after it.
    const [m, stream] = _matcher();
    await _append(
      stream,
      { type: "llm_response", text: "Why did the duck cross?" },
      { type: "function_call", name: "delegate", args: {} },
      { type: "llm_response", text: "I'll let you know." },
    );
    expect(
      await _match(m, 0, {
        event: "function_call",
        calls: [new EvalFunctionCall({ name: "delegate" })],
      }),
    ).toBeNull();
    const reason = await _match(m, 1, { event: "llm_response", textContains: "duck" });
    expect(reason ?? "").toContain("duck");
  });

  test("test_a_flagged_expectation_claims_the_earlier_reply", async () => {
    const [m, stream] = _matcher();
    await _append(
      stream,
      { type: "llm_response", text: "Why did the duck cross?" },
      { type: "function_call", name: "delegate", args: {} },
      { type: "llm_response", text: "I'll let you know." },
    );
    expect(
      await _match(m, 0, {
        event: "function_call",
        calls: [new EvalFunctionCall({ name: "delegate" })],
      }),
    ).toBeNull();
    expect(
      await _match(m, 1, {
        event: "llm_response",
        textContains: "duck",
        checkFrom: "turn_start",
      }),
    ).toBeNull();
    expect(m.lastMatchText).toContain("duck");
  });

  test("test_the_expectations_after_a_flagged_one_are_still_ordered_after_it", async () => {
    // The handoff shape: call and first reply in either order, second reply after both.
    const [m, stream] = _matcher();
    await _append(
      stream,
      { type: "llm_response", text: "Transferring you now." },
      { type: "function_call", name: "transfer_to_agent", args: {} },
      { type: "llm_response", text: "The Rocket Boots do 500 mph." },
    );
    expect(
      await _match(m, 0, {
        event: "function_call",
        calls: [new EvalFunctionCall({ name: "transfer_to_agent" })],
      }),
    ).toBeNull();
    expect(
      await _match(m, 1, {
        event: "llm_response",
        textContains: "Transferring",
        checkFrom: "turn_start",
      }),
    ).toBeNull();
    expect(await _match(m, 2, { event: "llm_response", textContains: "Boots" })).toBeNull();
    // Nothing new after the second reply.
    expect(await _match(m, 3, { event: "llm_response", absent: true, withinMs: 100 })).toBeNull();
  });

  test("test_a_flagged_call_is_found_from_before_the_reply_it_follows", async () => {
    // A backend's call lands while the turn waits on the reply listed before it.
    const [m, stream] = _matcher();
    await _append(
      stream,
      { type: "function_call", name: "delegate", args: {} },
      {
        type: "function_call_stopped",
        name: "run_integration_tests",
        args: { tool_call_id: "t1", cancelled: true },
      },
      { type: "llm_response", text: "Okay, I've stopped the tests." },
    );
    expect(
      await _match(m, 0, {
        event: "function_call",
        calls: [new EvalFunctionCall({ name: "delegate" })],
      }),
    ).toBeNull();
    expect(await _match(m, 1, { event: "llm_response", textContains: "stopped" })).toBeNull();
    expect(
      await _match(m, 2, {
        event: "function_call_stopped",
        calls: [new EvalFunctionCall({ name: "run_integration_tests", args: { cancelled: true } })],
        checkFrom: "turn_start",
      }),
    ).toBeNull();
  });

  test("test_a_flagged_expectation_looks_back_no_further_than_its_turn", async () => {
    const [m, stream] = _matcher();
    await _append(stream, { type: "function_call", name: "check_ci_status", args: {} });
    await stream.nextEvent("function_call", monotonic() + 1); // the previous turn's
    m.resetTurn();
    const reason = await _match(m, 0, {
      event: "function_call",
      calls: [new EvalFunctionCall({ name: "check_ci_status" })],
      checkFrom: "turn_start",
    });
    expect(reason ?? "").toContain("'check_ci_status' not seen");
  });

  test("test_a_call_claimed_by_one_expectation_is_not_matched_again", async () => {
    const [m, stream] = _matcher();
    await _append(stream, { type: "function_call", name: "delegate", args: {} });
    expect(
      await _match(m, 0, {
        event: "function_call",
        calls: [new EvalFunctionCall({ name: "delegate" })],
      }),
    ).toBeNull();
    const reason = await _match(m, 1, {
      event: "function_call",
      calls: [new EvalFunctionCall({ name: "delegate" })],
      checkFrom: "turn_start",
    });
    expect(reason ?? "").toContain("'delegate' not seen");
  });
});
