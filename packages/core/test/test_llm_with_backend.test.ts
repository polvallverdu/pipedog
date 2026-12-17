// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_llm_with_backend.py

/**
 * Unit tests for LLMWithBackend, BackendConnector and the request strategies.
 *
 * The connector is exercised directly against a fake backend worker. The service is
 * exercised through `runTest` with a scripted backend under a real
 * WorkerRunner, so the whole path runs: the tools installed on the frontend,
 * `delegate` called, the message sent over the session, and the backend's
 * outputs appended to the frontend's conversation.
 */

import { afterEach, expect, type Mock, mock, spyOn, test } from "bun:test";

import { CancelledError, createTask, Event, gatherSettled, sleep, timeout } from "@pipedog/asyncio";

import type { BusJobRequestMessage } from "../src/bus/messages.ts";
import {
  BaseClassifier,
  ClassifierError,
  type ClassifierQuestion,
  type ClassifierResult,
  type ClassifierValue,
  YesNoResult,
} from "../src/classifiers/base_classifier.ts";
import {
  BackgroundWorkFinishedFrame,
  BackgroundWorkStartedFrame,
  ExternalFunctionCallInProgressFrame,
  ExternalFunctionCallResultFrame,
  ExternalFunctionCallsStartedFrame,
  type Frame,
  FunctionCallFromLLM,
  FunctionCallInProgressFrame,
  FunctionCallResultFrame,
  FunctionCallResultProperties,
  FunctionCallsStartedFrame,
  InterruptionFrame,
  LLMContextFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMMessagesAppendFrame,
  LLMServiceMetadataFrame,
  LLMSetToolsFrame,
  LLMTextFrame,
  LLMThoughtEndFrame,
  LLMThoughtStartFrame,
  LLMThoughtTextFrame,
  LLMUpdateSettingsFrame,
  MetricsFrame,
  StartFrame,
  SystemFrame,
  TextFrame,
} from "../src/frames/frames.ts";
import { job } from "../src/pipeline/job_decorator.ts";
import { ConnectorContext } from "../src/pipeline/llm_with_backend/connector.ts";
import { PredictiveDelegationRaceLLMExtension } from "../src/pipeline/llm_with_backend/predictive_delegation/llm_extension.ts";
import {
  BACKEND_MESSAGE_RELAY_INSTRUCTION,
  TRANSCRIPT_FRONTEND_INSTRUCTION,
} from "../src/pipeline/llm_with_backend/prompts.ts";
import {
  BackendConnector,
  ExplicitBackendRequestStrategy,
  LLMWithBackend,
  PredictiveDelegation,
  TranscriptBackendRequestStrategy,
} from "../src/pipeline/llm_with_backend.ts";
import {
  LLMContext,
  type LLMContextMessage,
  LLMSpecificMessage,
  NOT_GIVEN,
} from "../src/processors/aggregators/llm_context.ts";
import { FrameDirection } from "../src/processors/frame_processor.ts";
import { RTVIServerMessageFrame } from "../src/processors/frameworks/rtvi/frames.ts";
import { BaseLLMExtension } from "../src/services/base_llm_extension.ts";
import {
  FunctionCallParams,
  LLMService,
  type LLMServiceOptions,
  type LLMWithBackendRole,
} from "../src/services/llm_service.ts";
import { LLMSettings } from "../src/services/settings.ts";
import { runTest, SleepFrame } from "../src/tests/utils.ts";
import { LLMTurnCompletionLLMExtension } from "../src/turns/user_stop/llm_turn_completion/llm_extension.ts";
import {
  USER_TURN_COMPLETE_MARKER,
  USER_TURN_INCOMPLETE_LONG_MARKER,
} from "../src/turns/user_turn_completion.ts";
import { BaseWorker } from "../src/workers/base_worker.ts";
import {
  ATTACH_JOB_NAME,
  BackendError,
  BackendIdle,
  BackendToolCall,
  MESSAGE_JOB_NAME,
} from "../src/workers/llm/backend_llm_worker.ts";
import { BackendLLMWorker, BackendOutput } from "../src/workers/llm/index.ts";
import { WorkerRunner } from "../src/workers/runner.ts";

type Any = any;

// ---------------------------------------------------------------------------
// From tests/test_backend_llm_worker.py (importing a .test.ts file would run
// its tests here too, so the two helpers are ported alongside).
// ---------------------------------------------------------------------------

type ScriptStep =
  | ["text", string]
  | ["thought", string]
  | ["error", string]
  | ["call", string, string, Record<string, unknown>];

/**
 * Plays one scripted response per LLMContextFrame.
 *
 * A script step is `["text", str]`, `["thought", str]`, `["error", str]` or
 * `["call", name, callId, args]`. `settleSecs` holds the response open after
 * issuing its calls so a fast tool can return before the response ends.
 */
class _ScriptedLLM extends LLMService {
  #runs: ScriptStep[][];
  #settleSecs: number;
  contextsSeen: LLMContextMessage[][] = [];

  constructor(runs: ScriptStep[][], options: { settleSecs?: number } = {}) {
    super({
      settings: new LLMSettings({
        model: "scripted",
        systemInstruction: null,
        temperature: null,
        maxTokens: null,
        topP: null,
        topK: null,
        frequencyPenalty: null,
        presencePenalty: null,
        seed: null,
        filterIncompleteUserTurns: false,
        userTurnCompletionConfig: null,
      }),
    });
    this.#runs = [...runs];
    this.#settleSecs = options.settleSecs ?? 0.0;
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (!(frame instanceof LLMContextFrame)) {
      await this.pushFrame(frame, direction);
      return;
    }

    this.contextsSeen.push([...frame.context.getMessages()]);
    const steps = this.#runs.length > 0 ? (this.#runs.shift() as ScriptStep[]) : [];
    await this.pushFrame(new LLMFullResponseStartFrame());
    const calls: FunctionCallFromLLM[] = [];
    for (const step of steps) {
      if (step[0] === "text") {
        await this.pushFrame(new LLMTextFrame({ text: step[1] }));
      } else if (step[0] === "thought") {
        await this.pushFrame(new LLMThoughtStartFrame());
        await this.pushFrame(new LLMThoughtTextFrame({ text: step[1] }));
        await this.pushFrame(new LLMThoughtEndFrame());
      } else if (step[0] === "error") {
        await this.pushError(step[1]);
      } else {
        const [, name, callId, args] = step;
        calls.push(
          new FunctionCallFromLLM({
            context: frame.context,
            toolCallId: callId,
            functionName: name,
            arguments: args,
          }),
        );
      }
    }
    if (calls.length > 0) {
      await this.runFunctionCalls(calls);
      if (this.#settleSecs) {
        await sleep(this.#settleSecs);
      }
    }
    await this.pushFrame(new LLMFullResponseEndFrame());
  }
}

/**
 * Get the weather.
 *
 * @param location The city.
 */
async function get_weather(params: FunctionCallParams, location: string): Promise<void> {
  void location;
  await params.resultCallback({ temp: 62, conditions: "rain" });
}
Object.assign(get_weather, {
  description: "Get the weather.",
  parameters: { location: { type: "string", description: "The city." } },
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function _settings(systemInstruction: string | null = null): LLMSettings {
  return new LLMSettings({
    model: "test-model",
    systemInstruction,
    temperature: null,
    maxTokens: null,
    topP: null,
    topK: null,
    frequencyPenalty: null,
    presencePenalty: null,
    seed: null,
    filterIncompleteUserTurns: null,
    userTurnCompletionConfig: null,
  });
}

/** A text frontend that forwards every frame. */
class _TextFrontend extends LLMService {
  constructor(options: LLMServiceOptions = {}) {
    super({ ...options, settings: _settings("You are a voice assistant.") });
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    await this.pushFrame(frame, direction);
  }
}

/** A frontend that announces itself as speech-to-speech. */
class _RealtimeFrontend extends _TextFrontend {
  override serviceMetadataFrame(): LLMServiceMetadataFrame {
    return new LLMServiceMetadataFrame({ serviceName: this.name, isRealtimeService: true });
  }
}

/** A text frontend that calls `delegate` on its first context frame. */
class _DelegatingFrontend extends _TextFrontend {
  protected _arguments: Record<string, unknown>;
  protected _delegated = false;

  constructor(options: LLMServiceOptions & { arguments?: Record<string, unknown> | null } = {}) {
    super(options);
    this._arguments = options.arguments ?? {};
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (frame instanceof LLMContextFrame && !this._delegated) {
      this._delegated = true;
      await this.pushFrame(new LLMFullResponseStartFrame());
      await this.runFunctionCalls([
        new FunctionCallFromLLM({
          context: frame.context,
          toolCallId: "call_1",
          functionName: "delegate",
          arguments: this._arguments,
        }),
      ]);
      await this.pushFrame(new LLMFullResponseEndFrame());
    }
  }
}

/** Get the current time. */
async function get_current_time(params: FunctionCallParams): Promise<void> {
  await params.resultCallback({ time: "noon" });
}
Object.assign(get_current_time, { description: "Get the current time." });

function _params(
  context: LLMContext | null = null,
  args: Record<string, unknown> | null = null,
): FunctionCallParams {
  return new FunctionCallParams({
    functionName: "delegate",
    toolCallId: "call_1",
    arguments: args ?? {},
    llm: { pushFrame: mock(async () => {}), broadcastFrame: mock(async () => {}) } as Any,
    pipelineWorker: null as Any,
    context: context ?? new LLMContext(),
    resultCallback: mock(async () => {}),
  });
}

function resultCalls(params: FunctionCallParams): unknown[][] {
  return (params.resultCallback as unknown as Mock<(...a: unknown[]) => Promise<void>>).mock.calls;
}

/**
 * Stands in for the backend: takes the attachment and records each message.
 *
 * Each message is answered with `status`. `leave()` ends the attachment, as a
 * backend going away does.
 */
class _FakeBackend extends BaseWorker {
  requests: string[] = [];
  protected _status: string;
  protected _gone = new Event();

  constructor(options: { status?: string } = {}) {
    super({ name: "backend" });
    this._status = options.status ?? "idle";
  }

  leave(): void {
    this._gone.set();
  }

  async onAttach(message: BusJobRequestMessage): Promise<void> {
    await this._gone.wait();
    await this.sendJobResponse(message.jobId, {});
  }

  async onMessage(message: BusJobRequestMessage): Promise<void> {
    this.requests.push((message.payload as Record<string, string>).request as string);
    await this.sendJobResponse(message.jobId, { backend: this._status });
  }

  static {
    job({ name: ATTACH_JOB_NAME })(_FakeBackend.prototype.onAttach);
    job({ name: MESSAGE_JOB_NAME })(_FakeBackend.prototype.onMessage);
  }
}

function _bound(
  connector: BackendConnector | null = null,
  options: { realtime?: boolean } = {},
): BackendConnector {
  const c = connector ?? new BackendConnector();
  c.bind(
    new ConnectorContext({ backendName: "backend", frontendIsRealtime: options.realtime ?? false }),
  );
  return c;
}

/**
 * Hold the connector's session with the backend under a runner.
 *
 * Runs `body` with the task holding the session, which ends when the backend
 * leaves. (Upstream's async context manager, as a callback.)
 */
async function _attached(
  connector: BackendConnector,
  backend: _FakeBackend,
  frontend: unknown,
  body: (holding: Promise<void>) => Promise<void>,
): Promise<void> {
  const worker = new BaseWorker({ name: "frontend" });
  const runner = new WorkerRunner({ handleSigint: false });
  await runner.addWorkers(worker, backend);
  const running = createTask(() => runner.run());
  const holding = createTask(() => connector.runSession(worker, frontend as Any));
  try {
    await timeout(5, async () => {
      while (connector.session === null) {
        await sleep(0.01);
      }
    });
    await body(holding.promise);
  } finally {
    holding.cancel();
    await gatherSettled(holding);
    await runner.cancel();
    await running;
  }
}

function _frontend(): { queueFrame: Mock<Any>; pushFrame: Mock<Any> } {
  return { queueFrame: mock(async () => {}), pushFrame: mock(async () => {}) };
}

// ---------------------------------------------------------------------------
// Connector defaults and the tools it builds
// ---------------------------------------------------------------------------

test("test_a_text_frontend_hands_over_the_transcript", () => {
  const connector = _bound();
  expect(connector.requestStrategy).toBeInstanceOf(TranscriptBackendRequestStrategy);
  expect(connector.tools.map((t) => t.name)).toEqual(["delegate"]);
  expect(connector.tool.properties).toEqual({});
  expect(connector.tools.every((t) => t.handler !== null && t.handler !== undefined)).toBe(true);
});

test("test_a_realtime_frontend_words_the_request", () => {
  const connector = _bound(null, { realtime: true });
  expect(connector.requestStrategy).toBeInstanceOf(ExplicitBackendRequestStrategy);
  expect(connector.tool.required).toEqual(["request"]);
});

test("test_a_realtime_frontend_refuses_the_transcript_strategy", () => {
  const connector = new BackendConnector({
    requestStrategy: new TranscriptBackendRequestStrategy(),
  });
  expect(() => _bound(connector, { realtime: true })).toThrow("TranscriptBackendRequestStrategy");
});

test("test_a_realtime_frontend_takes_a_given_explicit_strategy", () => {
  const strategy = new ExplicitBackendRequestStrategy();
  const connector = _bound(new BackendConnector({ requestStrategy: strategy }), {
    realtime: true,
  });
  expect(connector.requestStrategy).toBe(strategy);
});

test("test_the_tool_description_frames_a_handoff", () => {
  const connector = _bound();
  expect(connector.tool.description).toContain("One handoff per reply");
});

test("test_the_frontend_guidance_covers_delegation_and_the_backends_messages", () => {
  const guidance = _bound().frontendInstruction || "";
  expect(guidance).toContain("delegate tool");
  expect(guidance).toContain('marked "Backend:"');
  expect(guidance).toContain('"Backend (working):"');
  expect(guidance).toContain("to start, change or stop its work");
});

test("test_the_strategys_guidance_sits_inside_the_delegating_paragraph", () => {
  const guidance = _bound().frontendInstruction || "";
  expect(guidance.startsWith("THE BACKEND:")).toBe(true);
  const delegating = guidance.split("\n\n")[0] as string;
  expect(delegating.endsWith(` ${TRANSCRIPT_FRONTEND_INSTRUCTION}`)).toBe(true);
  expect(guidance).not.toContain("{strategy}");
  expect(guidance.indexOf("ONE ASSISTANT:")).toBeLessThan(guidance.indexOf("AFTER DELEGATING:"));
  expect(guidance.indexOf("AFTER DELEGATING:")).toBeLessThan(guidance.indexOf("BACKEND MESSAGES:"));
  // Python's str.index raises when absent; make sure each heading is present.
  for (const heading of ["ONE ASSISTANT:", "AFTER DELEGATING:", "BACKEND MESSAGES:"]) {
    expect(guidance).toContain(heading);
  }
  // The instruction ends by restating its rule for messages about delegated work.
  const paragraphs = guidance.split("\n\n");
  expect(
    (paragraphs[paragraphs.length - 1] as string).startsWith(
      "Whatever else a reply does, a user message about work",
    ),
  ).toBe(true);
});

test("test_an_app_can_replace_the_frontends_pairing_instruction", () => {
  const placed = _bound(
    new BackendConnector({ frontendPairingInstruction: "Hand over: {strategy} Then talk." }),
  );
  expect(placed.frontendInstruction).toBe(
    `Hand over: ${TRANSCRIPT_FRONTEND_INSTRUCTION} Then talk.`,
  );
  const appended = _bound(
    new BackendConnector({ frontendPairingInstruction: "Hand things over." }),
  );
  expect(appended.frontendInstruction).toBe(
    `Hand things over.\n\n${TRANSCRIPT_FRONTEND_INSTRUCTION}`,
  );
});

test("test_a_strategy_takes_its_three_texts_as_arguments", async () => {
  const strategy = new ExplicitBackendRequestStrategy({
    frontendInstruction: "Say it plainly.",
    toolDescription: "Hand it over.",
    requestInstruction: "Do it now.",
  });
  const connector = _bound(new BackendConnector({ requestStrategy: strategy }));
  expect(connector.frontendInstruction || "").toContain("waiting. Say it plainly.");
  expect(connector.tool.description).toBe("Hand it over.");
  const request = await strategy.composeRequest(_params(null, { request: "Book a taxi" }));
  expect(request).toBe("Book a taxi\n\nDo it now.");
});

// ---------------------------------------------------------------------------
// Request strategies
// ---------------------------------------------------------------------------

test("test_the_transcript_request_skips_messages_in_a_services_own_format", async () => {
  // A Google frontend records its calls as LLMSpecificMessage; the transcript leaves them out.
  const backend = new _FakeBackend();
  const connector = _bound();
  const context = new LLMContext({
    messages: [
      { role: "user", content: "weather in seattle?" },
      new LLMSpecificMessage({ llm: "google", message: { parts: [{ text: "call" }] } }),
      { role: "assistant", content: "Let me check." },
    ],
  });

  await _attached(connector, backend, null, async () => {
    await connector.delegate(_params(context));
  });

  expect(backend.requests).toEqual([
    "Voice conversation so far:\n" +
      "USER: weather in seattle?\n" +
      "ASSISTANT: Let me check.\n" +
      "\n" +
      "Act on the user's most recent request in the conversation above. If it asks for something, tell the user the result as soon as you have it, before going on with other work, in a message that begins with >>. If it only stops or changes work already under way, tell them nothing: the assistant already has.",
  ]);
});

test("test_the_transcript_request_sends_only_what_the_backend_has_not_seen", async () => {
  const backend = new _FakeBackend();
  const connector = _bound();
  const context = new LLMContext({ messages: [{ role: "user", content: "weather in seattle?" }] });

  await _attached(connector, backend, null, async () => {
    await connector.delegate(_params(context));
    context.addMessage({ role: "assistant", content: "It's raining." });
    context.addMessage({ role: "developer", content: "Backend: Looking it up." });
    context.addMessage({ role: "user", content: "and boston?" });
    await connector.delegate(_params(context));
  });

  expect(
    (backend.requests[0] as string).startsWith(
      "Voice conversation so far:\nUSER: weather in seattle?\n",
    ),
  ).toBe(true);
  // The backend's own messages are not sent back to it.
  expect(backend.requests[1]).toBe(
    "Voice conversation since the previous delegation:\n" +
      "ASSISTANT: It's raining.\n" +
      "USER: and boston?\n" +
      "\n" +
      "Act on the user's most recent request in the conversation above. If it asks for something, tell the user the result as soon as you have it, before going on with other work, in a message that begins with >>. If it only stops or changes work already under way, tell them nothing: the assistant already has.",
  );
});

test("test_a_delegate_call_with_nothing_new_sends_nothing", async () => {
  // A second call for the same turn finds the transcript slice empty and settles quietly.
  const backend = new _FakeBackend();
  const connector = _bound();
  const context = new LLMContext({ messages: [{ role: "user", content: "weather in seattle?" }] });

  const params = _params(context);
  await _attached(connector, backend, null, async () => {
    await connector.delegate(_params(context));
    await connector.delegate(params);
  });

  expect(backend.requests.length).toBe(1);
  expect(resultCalls(params)).toEqual([
    [
      { status: "already_delegated" },
      { properties: new FunctionCallResultProperties({ runLlm: false }) },
    ],
  ]);
});

test("test_the_explicit_request_sends_the_model_words", async () => {
  const backend = new _FakeBackend();
  const connector = _bound(
    new BackendConnector({ requestStrategy: new ExplicitBackendRequestStrategy() }),
  );

  await _attached(connector, backend, null, async () => {
    await connector.delegate(_params(null, { request: "Weather in Seattle, Fahrenheit." }));
  });

  expect(backend.requests).toEqual([
    "Weather in Seattle, Fahrenheit.\n\n" +
      "If this request asks for something, tell the user the result as soon as you have it, before going on with other work, in a message that begins with >>. If it only stops or changes work already under way, tell them nothing: the assistant already has.",
  ]);
});

// ---------------------------------------------------------------------------
// The delegate and cancel tools
// ---------------------------------------------------------------------------

test("test_delegate_settles_at_once_with_what_the_backend_was_doing", async () => {
  for (const status of ["idle", "working"]) {
    const params = _params(new LLMContext({ messages: [{ role: "user", content: "do it" }] }));

    const connector = _bound();
    await _attached(connector, new _FakeBackend({ status }), null, async () => {
      await connector.delegate(params);
    });

    expect(resultCalls(params)).toEqual([
      [
        { status: "delegated", backend: status },
        { properties: new FunctionCallResultProperties({ runLlm: true }) },
      ],
    ]);
  }
});

test("test_delegate_can_leave_the_frontend_quiet", async () => {
  const params = _params(new LLMContext({ messages: [{ role: "user", content: "do it" }] }));

  const connector = _bound(new BackendConnector({ respondOnDelegate: false }));
  await _attached(connector, new _FakeBackend(), null, async () => {
    await connector.delegate(params);
  });

  const calls = resultCalls(params);
  expect(calls.length).toBe(1);
  const settled = calls[0] as unknown[];
  expect((settled[1] as { properties: unknown }).properties).toEqual(
    new FunctionCallResultProperties({ runLlm: false }),
  );
});

test("test_delegate_fails_when_the_backend_never_attaches", async () => {
  const connector = _bound(new BackendConnector({ timeoutSecs: 0.05 }));
  const params = _params(new LLMContext({ messages: [{ role: "user", content: "do it" }] }));

  await expect(connector.delegate(params)).rejects.toThrow("not attached");

  expect(params.resultCallback).not.toHaveBeenCalled();
});

// ---------------------------------------------------------------------------
// The backend's work, as the pipeline hears of it
// ---------------------------------------------------------------------------

type _WorkFrontend = { queueFrame: Mock<Any>; pushFrame: Mock<Any>; broadcastFrame: Mock<Any> };

function _workFrontend(): _WorkFrontend {
  return {
    queueFrame: mock(async () => {}),
    pushFrame: mock(async () => {}),
    broadcastFrame: mock(async () => {}),
  };
}

function _workFrames(frontend: _WorkFrontend): [unknown, string][] {
  return frontend.broadcastFrame.mock.calls.map(
    (c) => [c[0], (c[1] as { workId: string }).workId] as [unknown, string],
  );
}

test("test_a_delegation_starts_the_backends_work_once_per_lull", async () => {
  const connector = _bound();
  const frontend = _workFrontend();
  const params = new FunctionCallParams({
    functionName: "delegate",
    toolCallId: "call_1",
    arguments: {},
    llm: frontend as Any,
    pipelineWorker: null as Any,
    context: new LLMContext({ messages: [{ role: "user", content: "do it" }] }),
    resultCallback: mock(async () => {}),
  });

  await _attached(connector, new _FakeBackend(), null, async () => {
    await connector.delegate(params);
    params.context.addMessage({ role: "user", content: "and this" });
    await connector.delegate(params);
    expect(_workFrames(frontend)).toEqual([[BackgroundWorkStartedFrame, "backend"]]);

    await connector.deliver(frontend as Any, new BackendIdle());
    await connector.deliver(frontend as Any, new BackendIdle());
    expect(_workFrames(frontend)).toEqual([
      [BackgroundWorkStartedFrame, "backend"],
      [BackgroundWorkFinishedFrame, "backend"],
    ]);

    params.context.addMessage({ role: "user", content: "once more" });
    await connector.delegate(params);
    const frames = _workFrames(frontend);
    expect(frames[frames.length - 1]).toEqual([BackgroundWorkStartedFrame, "backend"]);
  });
});

test("test_a_backend_error_finishes_its_work", async () => {
  const connector = _bound();
  const frontend = _workFrontend();
  const params = _params(new LLMContext({ messages: [{ role: "user", content: "do it" }] }));
  params.llm = frontend as Any;

  await _attached(connector, new _FakeBackend(), null, async () => {
    await connector.delegate(params);
    await connector.deliver(frontend as Any, new BackendError({ error: "provider down" }));
  });

  expect(_workFrames(frontend)).toEqual([
    [BackgroundWorkStartedFrame, "backend"],
    [BackgroundWorkFinishedFrame, "backend"],
  ]);
});

test("test_a_session_ending_mid_work_finishes_it", async () => {
  const connector = _bound();
  const frontend = _workFrontend();
  const params = _params(new LLMContext({ messages: [{ role: "user", content: "do it" }] }));
  params.llm = frontend as Any;

  const backend = new _FakeBackend({ status: "working" });
  await _attached(connector, backend, frontend, async (holding) => {
    await connector.delegate(params);
    expect(_workFrames(frontend)).toEqual([[BackgroundWorkStartedFrame, "backend"]]);

    backend.leave();
    await holding;
  });

  expect(_workFrames(frontend)).toEqual([
    [BackgroundWorkStartedFrame, "backend"],
    [BackgroundWorkFinishedFrame, "backend"],
  ]);
});

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

test("test_outputs_are_appended_to_the_frontend_and_run_it_as_flagged", async () => {
  const connector = _bound();
  const frontend = _frontend();

  await connector.deliver(
    frontend as Any,
    new BackendOutput({ text: "Let me check.", prefersSpoken: false }),
  );
  await connector.deliver(
    frontend as Any,
    new BackendOutput({ text: "Weather first.", isThought: true, prefersSpoken: false }),
  );
  await connector.deliver(frontend as Any, new BackendOutput({ text: "It's 62 and raining." }));
  await connector.deliver(frontend as Any, new BackendOutput({ text: "" }));

  const appended = frontend.queueFrame.mock.calls.map((c) => c[0] as LLMMessagesAppendFrame);
  expect(appended.map((f) => [f.messages, f.runLlm])).toEqual([
    [[{ role: "developer", content: "Backend (note): Let me check." }], false],
    [[{ role: "developer", content: "Backend (thinking): Weather first." }], false],
    [
      [
        {
          role: "developer",
          content: `Backend: It's 62 and raining.\n\n${BACKEND_MESSAGE_RELAY_INSTRUCTION}`,
        },
      ],
      true,
    ],
  ]);
  expect(frontend.pushFrame).not.toHaveBeenCalled();
});

test("test_the_backends_calls_are_reported_and_nothing_else_happens_to_them", async () => {
  const connector = _bound();
  let frontend = _frontend();

  await connector.deliver(
    frontend as Any,
    new BackendToolCall({
      phase: "in_progress",
      functionName: "get_weather",
      toolCallId: "toolu_1",
      arguments: { location: "Seattle" },
    }),
  );

  const pushedAll = frontend.pushFrame.mock.calls.map((c) => c[0]);
  expect(pushedAll.length).toBe(1);
  const pushed = pushedAll[0] as ExternalFunctionCallInProgressFrame;
  expect(pushed).toBeInstanceOf(ExternalFunctionCallInProgressFrame);
  expect([pushed.functionName, pushed.toolCallId]).toEqual(["get_weather", "toolu_1"]);
  // The call is also recorded in the conversation, silently, so the frontend
  // can say what the backend is doing.
  const appendedAll = frontend.queueFrame.mock.calls.map((c) => c[0] as LLMMessagesAppendFrame);
  expect(appendedAll.length).toBe(1);
  const appended = appendedAll[0] as LLMMessagesAppendFrame;
  expect(appended.runLlm).toBe(false);
  expect(appended.messages).toEqual([
    { role: "developer", content: "Backend (working): get_weather(location='Seattle')" },
  ]);

  frontend = _frontend();
  await connector.deliver(
    frontend as Any,
    new BackendToolCall({
      phase: "result",
      functionName: "get_weather",
      toolCallId: "toolu_1",
      result: {},
    }),
  );
  expect(frontend.queueFrame).not.toHaveBeenCalled();
});

test("test_a_backend_error_is_spoken_and_idle_is_not", async () => {
  const connector = _bound();
  const frontend = _frontend();

  await connector.deliver(frontend as Any, new BackendIdle());
  await connector.deliver(frontend as Any, new BackendError({ error: "provider down" }));

  const appendedAll = frontend.queueFrame.mock.calls.map((c) => c[0] as LLMMessagesAppendFrame);
  expect(appendedAll.length).toBe(1);
  const appended = appendedAll[0] as LLMMessagesAppendFrame;
  expect(appended.runLlm).toBe(true);
  expect(
    ((appended.messages[0] as Any).content as string).startsWith(
      "Backend: The work could not be completed",
    ),
  ).toBe(true);
});

test("test_render_output_is_the_seam_for_another_wording", async () => {
  class _Terse extends BackendConnector {
    override renderOutput(output: BackendOutput): LLMContextMessage | null {
      return output.isThought ? null : { role: "user", content: `[be] ${output.text}` };
    }
  }

  const connector = _bound(new _Terse());
  const frontend = _frontend();

  await connector.deliver(
    frontend as Any,
    new BackendOutput({ text: "thinking", isThought: true }),
  );
  await connector.deliver(frontend as Any, new BackendOutput({ text: "done" }));

  const appendedAll = frontend.queueFrame.mock.calls.map((c) => c[0] as LLMMessagesAppendFrame);
  expect(appendedAll.length).toBe(1);
  expect((appendedAll[0] as LLMMessagesAppendFrame).messages).toEqual([
    { role: "user", content: "[be] done" },
  ]);
});

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

test("test_a_frontend_that_declines_the_role_is_refused", () => {
  class _Declining extends _TextFrontend {
    override llmWithBackendRoleObjection(role: LLMWithBackendRole): string | null {
      return `cannot be the ${role}: it has a backend of its own`;
    }
  }

  expect(() => new LLMWithBackend({ frontend: new _Declining(), backend: "backend" })).toThrow(
    "cannot be the frontend",
  );
});

test("test_the_service_adds_the_connector_guidance_to_the_frontend_prompt", () => {
  const frontend = new _TextFrontend();
  new LLMWithBackend({ frontend, backend: "backend" });
  const composed = (frontend.settings as LLMSettings).systemInstruction as string;
  expect(composed.startsWith("You are a voice assistant.")).toBe(true);
  expect(composed).toContain("delegate tool");
});

function _toolNames(converted: unknown): string[] {
  return (converted as Any[]).map((t) => t.name || t.function.name);
}

test("test_the_tools_are_built_in_beside_the_frontends_own", async () => {
  const frontend = new _TextFrontend();
  const service = new LLMWithBackend({ frontend, backend: "backend" });
  const context = new LLMContext({ tools: [get_current_time] });
  const setTools = new LLMSetToolsFrame({ tools: [get_weather] });

  await runTest(service, { framesToSend: [new LLMContextFrame({ context }), setTools] });

  // Never in the context's or a tool change's tool set, so no diff sees them.
  expect((context.tools as Any).standardTools.map((t: Any) => t.name)).toEqual([
    "get_current_time",
  ]);
  expect(setTools.tools).toEqual([get_weather]);
  // Sent on every inference all the same, beside whatever tools there are.
  const adapter = frontend.getLlmAdapter();
  expect(_toolNames(adapter.fromStandardTools(context.tools))).toEqual([
    "get_current_time",
    "delegate",
  ]);
  expect(_toolNames(adapter.fromStandardTools(NOT_GIVEN))).toEqual(["delegate"]);
  expect(frontend.hasFunction("delegate")).toBe(true);
});

test("test_client_tracing_sends_each_exchange_as_a_server_message", async () => {
  const backend = new BackendLLMWorker({
    name: "backend",
    llm: new _ScriptedLLM([
      [["call", "get_weather", "c1", { location: "Seattle" }]],
      [["text", ">> It's 62 and raining."]],
    ]),
    context: new LLMContext({ tools: [get_weather] }),
  });
  const service = new LLMWithBackend({
    frontend: new _DelegatingFrontend(),
    backend,
    connector: new BackendConnector({ clientTrace: true }),
  });

  const [down] = await runTest(service, {
    framesToSend: [
      new LLMContextFrame({
        context: new LLMContext({ messages: [{ role: "user", content: "weather in seattle?" }] }),
      }),
      new SleepFrame({ sleep: 2.0 }),
    ],
  });

  const traced = down
    .filter((f) => f instanceof RTVIServerMessageFrame)
    .map((f) => (f as RTVIServerMessageFrame).data as Record<string, Any>);
  expect(traced.every((d) => d.type === "llm-with-backend")).toBe(true);
  expect(traced.map((d) => d.event)).toEqual([
    "request",
    "tool_call",
    "tool_call",
    "tool_call",
    "output",
    "idle",
  ]);
  expect(traced[0]?.backend).toBe("idle");
  expect(traced[0]?.text).toContain("weather in seattle?");
  expect(traced[traced.length - 2]?.text).toBe("It's 62 and raining.");
  expect(traced[traced.length - 2]?.spoken).toBe(true);
});

test("test_a_delegate_call_is_announced_when_it_starts", async () => {
  // As a call of the application's own tools is, to the app and to the pipeline.
  const frontend = new _DelegatingFrontend();
  const service = new LLMWithBackend({
    frontend,
    backend: new BackendLLMWorker({
      name: "backend",
      llm: new _ScriptedLLM([[["text", ">> Done."]]]),
      context: new LLMContext(),
    }),
  });
  const announced: string[] = [];

  frontend.eventHandler(
    "on_function_calls_started",
    async (_service: unknown, functionCalls: FunctionCallFromLLM[]) => {
      announced.push(...functionCalls.map((call) => call.functionName));
    },
  );

  const [down] = await runTest(service, {
    framesToSend: [
      new LLMContextFrame({
        context: new LLMContext({ messages: [{ role: "user", content: "weather in seattle?" }] }),
      }),
      new SleepFrame({ sleep: 1.0 }),
    ],
  });

  const startedAll = down.filter((f) => f instanceof FunctionCallsStartedFrame);
  expect(startedAll.length).toBe(1);
  const started = startedAll[0] as FunctionCallsStartedFrame;
  expect(started.functionCalls.map((call) => call.functionName)).toEqual(["delegate"]);
  expect(announced).toEqual(["delegate"]);
});

test("test_a_local_backend_is_heard_through_the_frontends_conversation", async () => {
  // The whole path, with the backend worker added and attached by the service itself.
  const backend = new BackendLLMWorker({
    name: "backend",
    llm: new _ScriptedLLM([
      [
        ["text", "Let me check."],
        ["call", "get_weather", "c1", { location: "Seattle" }],
      ],
      [["text", ">> It's 62 and raining."]],
    ]),
    context: new LLMContext({ tools: [get_weather] }),
  });
  const frontend = new _DelegatingFrontend();
  const service = new LLMWithBackend({ frontend, backend });

  const [down] = await runTest(service, {
    framesToSend: [
      new LLMContextFrame({
        context: new LLMContext({ messages: [{ role: "user", content: "weather in seattle?" }] }),
      }),
      new SleepFrame({ sleep: 2.0 }),
    ],
  });

  const results = down.filter((f) => f instanceof FunctionCallResultFrame);
  expect(results.length).toBe(1);
  const result = results[0] as FunctionCallResultFrame;
  expect(result.result).toEqual({ status: "delegated", backend: "idle" });
  expect(result.properties).toEqual(new FunctionCallResultProperties({ runLlm: true }));
  const appended = down.filter(
    (f) => f instanceof LLMMessagesAppendFrame,
  ) as LLMMessagesAppendFrame[];
  expect(appended.map((f) => [(f.messages[0] as Any).content, f.runLlm])).toEqual([
    ["Backend (note): Let me check.", false],
    ["Backend (working): get_weather(location='Seattle')", false],
    [`Backend: It's 62 and raining.\n\n${BACKEND_MESSAGE_RELAY_INSTRUCTION}`, true],
  ]);
  // A message queued while the bot speaks waits behind the speech; an
  // interruption must not drop it on the way to the aggregator.
  expect(appended.every((f) => !f.interruptible)).toBe(true);
  // The backend's own call reached the frontend's pipeline as a report only.
  const startedAll = down.filter((f) => f instanceof ExternalFunctionCallsStartedFrame);
  expect(startedAll.length).toBe(1);
  expect(
    (startedAll[0] as ExternalFunctionCallsStartedFrame).functionCalls.map((c) => c.functionName),
  ).toEqual(["get_weather"]);
  const reported = down.filter(
    (f) =>
      f instanceof ExternalFunctionCallInProgressFrame ||
      f instanceof ExternalFunctionCallResultFrame,
  ) as (ExternalFunctionCallInProgressFrame | ExternalFunctionCallResultFrame)[];
  expect(reported.map((f) => [f.constructor, f.functionName])).toEqual([
    [ExternalFunctionCallInProgressFrame, "get_weather"],
    [ExternalFunctionCallResultFrame, "get_weather"],
  ]);
});

let addWorkersSpy: Mock<Any> | null = null;
afterEach(() => {
  addWorkersSpy?.mockRestore();
  addWorkersSpy = null;
});

test("test_a_local_backend_is_added_before_the_frontend_starts", async () => {
  // The frontend can delegate as soon as it gets the StartFrame, so the
  // backend worker is added before the frontend starts.
  const events: string[] = [];

  class _StartRecordingFrontend extends _DelegatingFrontend {
    override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
      if (frame instanceof StartFrame) {
        events.push("frontend_started");
      }
      await super.processFrame(frame, direction);
    }
  }

  const addWorkers = BaseWorker.prototype.addWorkers;

  async function slowAddWorkers(this: BaseWorker, ...workers: Any[]): Promise<void> {
    await sleep(0.2);
    await (addWorkers as Any).apply(this, workers);
    events.push("backend_added");
  }

  const backend = new BackendLLMWorker({
    name: "backend",
    llm: new _ScriptedLLM([[["text", "Done."]]]),
    context: new LLMContext(),
  });
  const service = new LLMWithBackend({ frontend: new _StartRecordingFrontend(), backend });

  addWorkersSpy = spyOn(BaseWorker.prototype, "addWorkers").mockImplementation(
    slowAddWorkers as Any,
  ) as Any;
  await runTest(service, { framesToSend: [new SleepFrame({ sleep: 0.5 })] });

  expect(events.slice(0, 2)).toEqual(["backend_added", "frontend_started"]);
});

// ---------------------------------------------------------------------------
// Predictive delegation
// ---------------------------------------------------------------------------

/**
 * A text frontend whose inference waits before its first output, then streams.
 *
 * Its output is two text chunks `streaming` seconds apart, or a call to
 * `call` with no text. It records whether an inference was cancelled.
 */
class _StreamingFrontend extends LLMService {
  protected _firstOutputAfter: number;
  protected _streaming: number;
  protected _call: string | null;
  cancelled = false;

  constructor(options: {
    firstOutputAfter: number;
    streaming?: number;
    call?: string | null;
    systemInstruction?: string;
  }) {
    super({ settings: _settings(options.systemInstruction ?? "You are a voice assistant.") });
    this._firstOutputAfter = options.firstOutputAfter;
    this._streaming = options.streaming ?? 0.0;
    this._call = options.call ?? null;
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (!(frame instanceof LLMContextFrame)) {
      await this.pushFrame(frame, direction);
      return;
    }
    try {
      await this.pushFrame(new LLMFullResponseStartFrame());
      await sleep(this._firstOutputAfter);
      if (this._call) {
        await this.runFunctionCalls([
          new FunctionCallFromLLM({
            context: frame.context,
            toolCallId: "model_call",
            functionName: this._call,
            arguments: {},
          }),
        ]);
      } else {
        await this.pushFrame(new LLMTextFrame({ text: "Hello" }));
        await sleep(this._streaming);
        await this.pushFrame(new LLMTextFrame({ text: " there" }));
      }
    } catch (e) {
      if (e instanceof CancelledError) {
        this.cancelled = true;
      }
      throw e;
    } finally {
      await this.pushFrame(new LLMFullResponseEndFrame());
    }
  }
}

/**
 * Answers after `after` seconds, "yes" for the user messages in `yes`.
 *
 * Records each state it was asked about.
 */
class _ScriptedClassifier extends BaseClassifier {
  protected _after: number;
  protected _yes: readonly string[];
  protected _fail: boolean;
  states: Any[] = [];

  constructor(options: { after: number; yes?: readonly string[]; fail?: boolean }) {
    super();
    this._after = options.after;
    this._yes = options.yes ?? [];
    this._fail = options.fail ?? false;
  }

  protected override async _ask(
    state: ClassifierValue,
    questions: Readonly<Record<string, ClassifierQuestion>>,
  ): Promise<[Record<string, ClassifierResult>, null]> {
    this.states.push(state);
    await sleep(this._after);
    if (this._fail) {
      throw new ClassifierError("unavailable");
    }
    const conversation = (state as Any).conversation as Any[];
    const last = conversation[conversation.length - 1].text;
    const probability = this._yes.includes(last) ? 0.95 : 0.05;
    const results: Record<string, ClassifierResult> = {};
    for (const name of Object.keys(questions)) {
      results[name] = new YesNoResult({ probability });
    }
    return [results, null];
  }
}

/** A connector whose `delegate` records each call instead of reaching a backend. */
class _RecordingConnector extends BackendConnector {
  delegated: string[] = [];

  override async delegate(params: FunctionCallParams): Promise<void> {
    this.delegated.push(params.toolCallId);
    await params.resultCallback(
      { status: "delegated" },
      { properties: new FunctionCallResultProperties({ runLlm: false }) },
    );
  }
}

function _userTurn(text = "Fix the flaky test."): LLMContextFrame {
  return new LLMContextFrame({
    context: new LLMContext({ messages: [{ role: "user", content: text }] }),
  });
}

function _withPredictiveDelegation(
  frontend: LLMService,
  classifier: BaseClassifier,
): [LLMWithBackend, _RecordingConnector] {
  const connector = new _RecordingConnector();
  const service = new LLMWithBackend({
    frontend,
    backend: "backend",
    connector,
    predictiveDelegation: new PredictiveDelegation(classifier),
  });
  return [service, connector];
}

function _texts(frames: Frame[]): string[] {
  return frames.filter((f) => f instanceof LLMTextFrame).map((f) => (f as LLMTextFrame).text);
}

function _earlyDelegations(delegated: string[]): string[] {
  return delegated.filter((d) => d !== "model_call");
}

test("test_a_yes_before_the_frontends_first_output_delegates_the_turn_early", async () => {
  const frontend = new _StreamingFrontend({ firstOutputAfter: 0.4 });
  const classifier = new _ScriptedClassifier({ after: 0.05, yes: ["Fix the flaky test."] });
  const [service, connector] = _withPredictiveDelegation(frontend, classifier);

  const [down] = await runTest(service, {
    framesToSend: [
      _userTurn(),
      new TextFrame({ text: "queued behind the inference" }),
      new SleepFrame({ sleep: 0.6 }),
    ],
  });

  expect(_earlyDelegations(connector.delegated).length).toBe(1);
  expect(frontend.cancelled).toBe(true);
  expect(_texts(down)).toEqual([]);
  // What was queued behind the cancelled inference is still processed.
  expect(down.filter((f) => f.constructor === TextFrame).map((f) => (f as TextFrame).text)).toEqual(
    ["queued behind the inference"],
  );
  // Downstream, the call sits inside the cancelled inference's response, as
  // a model's own call would.
  const shape = down
    .filter(
      (f) =>
        f instanceof LLMFullResponseStartFrame ||
        f instanceof FunctionCallInProgressFrame ||
        f instanceof LLMFullResponseEndFrame,
    )
    .map((f) => f.constructor);
  expect(shape).toEqual([
    LLMFullResponseStartFrame,
    FunctionCallInProgressFrame,
    LLMFullResponseEndFrame,
  ]);
});

test("test_a_yes_after_the_frontends_first_text_leaves_the_turn_to_the_frontend", async () => {
  const frontend = new _StreamingFrontend({ firstOutputAfter: 0.05, streaming: 0.3 });
  const classifier = new _ScriptedClassifier({ after: 0.15, yes: ["Fix the flaky test."] });
  const [service, connector] = _withPredictiveDelegation(frontend, classifier);

  const [down] = await runTest(service, {
    framesToSend: [_userTurn(), new SleepFrame({ sleep: 0.5 })],
  });

  expect(connector.delegated).toEqual([]);
  expect(_texts(down)).toEqual(["Hello", " there"]);
});

test("test_a_yes_after_the_frontends_own_delegate_call_adds_nothing", async () => {
  const frontend = new _StreamingFrontend({ firstOutputAfter: 0.05, call: "delegate" });
  const classifier = new _ScriptedClassifier({ after: 0.15, yes: ["Fix the flaky test."] });
  const [service, connector] = _withPredictiveDelegation(frontend, classifier);

  await runTest(service, { framesToSend: [_userTurn(), new SleepFrame({ sleep: 0.3 })] });

  expect(connector.delegated).toEqual(["model_call"]);
});

test("test_a_no_leaves_the_turn_to_the_frontend", async () => {
  const frontend = new _StreamingFrontend({ firstOutputAfter: 0.2 });
  const classifier = new _ScriptedClassifier({ after: 0.05 });
  const [service, connector] = _withPredictiveDelegation(frontend, classifier);

  const [down] = await runTest(service, {
    framesToSend: [_userTurn(), new SleepFrame({ sleep: 0.3 })],
  });

  expect(connector.delegated).toEqual([]);
  expect(_texts(down)).toEqual(["Hello", " there"]);
});

test("test_a_failing_classifier_leaves_the_turn_to_the_frontend", async () => {
  const frontend = new _StreamingFrontend({ firstOutputAfter: 0.2 });
  const classifier = new _ScriptedClassifier({ after: 0.05, fail: true });
  const [service, connector] = _withPredictiveDelegation(frontend, classifier);

  const [down] = await runTest(service, {
    framesToSend: [_userTurn(), new SleepFrame({ sleep: 0.3 })],
  });

  expect(connector.delegated).toEqual([]);
  expect(_texts(down)).toEqual(["Hello", " there"]);
});

test("test_a_yes_for_a_turn_still_queued_is_carried_out_once_it_starts", async () => {
  const frontend = new _StreamingFrontend({ firstOutputAfter: 0.3 });
  const classifier = new _ScriptedClassifier({ after: 0.05, yes: ["Fix the flaky test."] });
  const [service, connector] = _withPredictiveDelegation(frontend, classifier);

  const [down] = await runTest(service, {
    framesToSend: [
      _userTurn("Tell me a joke."),
      _userTurn("Fix the flaky test."),
      new SleepFrame({ sleep: 0.8 }),
    ],
  });

  // The earlier response ran to the end; the queued turn was delegated
  // early once its inference started.
  expect(_texts(down)).toEqual(["Hello", " there"]);
  expect(_earlyDelegations(connector.delegated).length).toBe(1);
  expect(frontend.cancelled).toBe(true);
});

test("test_an_interruption_leaves_the_turn_to_the_frontend", async () => {
  const frontend = new _StreamingFrontend({ firstOutputAfter: 0.3 });
  const classifier = new _ScriptedClassifier({ after: 0.2, yes: ["Fix the flaky test."] });
  const [service, connector] = _withPredictiveDelegation(frontend, classifier);

  await runTest(service, {
    framesToSend: [
      _userTurn(),
      new SleepFrame({ sleep: 0.1 }),
      new InterruptionFrame(),
      new SleepFrame({ sleep: 0.4 }),
    ],
  });

  expect(connector.delegated).toEqual([]);
});

test("test_only_a_new_user_message_is_raced", async () => {
  const frontend = new _StreamingFrontend({ firstOutputAfter: 0.0 });
  const classifier = new _ScriptedClassifier({ after: 0.0 });
  const [service] = _withPredictiveDelegation(frontend, classifier);
  const turn = _userTurn();
  const developer = new LLMContextFrame({
    context: new LLMContext({ messages: [{ role: "developer", content: "Greet the user." }] }),
  });
  const speculative = new LLMContextFrame({
    context: new LLMContext({ messages: [{ role: "user", content: "Fix the" }] }),
    speculation: true,
  });

  await runTest(service, {
    framesToSend: [
      developer,
      speculative,
      turn,
      new SleepFrame({ sleep: 0.1 }),
      turn,
      new SleepFrame({ sleep: 0.1 }),
    ],
  });

  // The developer message and the speculative turn aren't raced, and a turn
  // raced once isn't raced again.
  expect(classifier.states.length).toBe(1);
});

test("test_no_turn_is_raced_while_the_frontend_filters_incomplete_turns", async () => {
  const frontend = new _StreamingFrontend({ firstOutputAfter: 0.0 });
  const classifier = new _ScriptedClassifier({ after: 0.0 });
  const [service] = _withPredictiveDelegation(frontend, classifier);

  await runTest(service, {
    framesToSend: [
      new LLMUpdateSettingsFrame({
        delta: new LLMSettings({ extensions: [() => new LLMTurnCompletionLLMExtension()] }),
      }),
      new SleepFrame({ sleep: 0.1 }),
      _userTurn(),
      new SleepFrame({ sleep: 0.1 }),
    ],
  });

  expect(classifier.states).toEqual([]);
});

test("test_the_classifier_sees_the_frontends_instruction_and_the_latest_conversation", async () => {
  const frontend = new _StreamingFrontend({
    firstOutputAfter: 0.0,
    systemInstruction: "You are Pip.",
  });
  const classifier = new _ScriptedClassifier({ after: 0.0 });
  const [service] = _withPredictiveDelegation(frontend, classifier);
  const turn = new LLMContextFrame({
    context: new LLMContext({
      messages: [
        { role: "user", content: "Fix the flaky test." },
        {
          role: "assistant",
          tool_calls: [
            {
              id: "c1",
              type: "function",
              function: { name: "delegate", arguments: "{}" },
            },
          ],
        } as Any,
        { role: "tool", tool_call_id: "c1", content: '{"status": "delegated"}' } as Any,
        {
          role: "developer",
          content: `Backend: Fixed it.\n\n${BACKEND_MESSAGE_RELAY_INSTRUCTION}`,
        },
        { role: "user", content: "Thanks!" },
      ],
    }),
  });

  await runTest(service, { framesToSend: [turn, new SleepFrame({ sleep: 0.1 })] });

  expect(classifier.states.length).toBe(1);
  const state = classifier.states[0];
  // What the frontend's model reads: the app's instruction, then the pairing
  // instruction appended to it.
  expect((state.assistant as string).startsWith("You are Pip.\n\nTHE BACKEND:")).toBe(true);
  expect(state.conversation).toEqual([
    { speaker: "user", text: "Fix the flaky test." },
    { speaker: "assistant", action: "handed the request to the backend" },
    { speaker: "backend", text: "Backend: Fixed it." },
    { speaker: "user", text: "Thanks!" },
  ]);
});

test("test_the_classifiers_metrics_reach_the_pipeline", async () => {
  const frontend = new _StreamingFrontend({ firstOutputAfter: 0.0 });
  const classifier = new _ScriptedClassifier({ after: 0.0 });
  const [service] = _withPredictiveDelegation(frontend, classifier);

  const [down] = await runTest(service, {
    framesToSend: [_userTurn(), new SleepFrame({ sleep: 0.1 })],
  });

  expect(down.some((f) => f instanceof MetricsFrame)).toBe(true);
});

test.each([true, false])(
  "test_an_early_delegation_is_settled_like_the_models_own[%p]",
  async (respondOnDelegate) => {
    const backend = new BackendLLMWorker({
      name: "backend",
      llm: new _ScriptedLLM([[["text", ">> On it."]]]),
      context: new LLMContext(),
    });
    const frontend = new _StreamingFrontend({ firstOutputAfter: 1.0 });
    const service = new LLMWithBackend({
      frontend,
      backend,
      connector: new BackendConnector({ respondOnDelegate }),
      predictiveDelegation: new PredictiveDelegation(
        new _ScriptedClassifier({ after: 0.05, yes: ["Fix the flaky test."] }),
      ),
    });

    const [down] = await runTest(service, {
      framesToSend: [_userTurn(), new SleepFrame({ sleep: 1.5 })],
    });

    const results = down.filter((f) => f instanceof FunctionCallResultFrame);
    expect(results.length).toBe(1);
    const result = results[0] as FunctionCallResultFrame;
    expect((result.result as Any).status).toBe("delegated");
    expect(result.properties).toEqual(
      new FunctionCallResultProperties({ runLlm: respondOnDelegate }),
    );
  },
);

// The race is an LLM extension on the frontend, the innermost one. The tests
// below hold it beside the frontend's other extensions.

test("test_what_another_extension_adds_is_no_part_of_the_race", async () => {
  /** Adds text of its own at the start and the end of the frontend's response. */
  class Speaker extends BaseLLMExtension {
    override async filterPushFrame(frame: Frame, _direction: FrameDirection): Promise<Frame[]> {
      if (frame instanceof LLMFullResponseStartFrame) {
        return [frame, new LLMTextFrame({ text: "at the start" })];
      }
      if (frame instanceof LLMFullResponseEndFrame) {
        await this.pushFrame(new LLMTextFrame({ text: "at the end" }));
      }
      return [frame];
    }
  }

  const frontend = new _StreamingFrontend({ firstOutputAfter: 0.4 });
  frontend.addExtension(new Speaker());
  const classifier = new _ScriptedClassifier({ after: 0.05, yes: ["Fix the flaky test."] });
  const [service, connector] = _withPredictiveDelegation(frontend, classifier);

  const [down] = await runTest(service, {
    framesToSend: [_userTurn(), new SleepFrame({ sleep: 0.6 })],
  });

  // The extension's text at the start isn't the frontend's first output: the
  // turn is still delegated early. Its text at the end, after that, isn't
  // dropped with the cancelled inference's output.
  expect(_earlyDelegations(connector.delegated).length).toBe(1);
  expect(frontend.cancelled).toBe(true);
  expect(_texts(down)).toEqual(["at the start", "at the end"]);
});

/**
 * Holds the response's text back until the response ends, as turn completion can.
 *
 * At turn completion's order, which was the innermost before the race took
 * that place.
 */
class _TextHolder extends BaseLLMExtension {
  override order = new LLMTurnCompletionLLMExtension().order;
  protected _held: Frame[] = [];

  override async filterPushFrame(frame: Frame, _direction: FrameDirection): Promise<Frame[]> {
    if (frame instanceof LLMTextFrame) {
      this._held.push(frame);
      return [];
    }
    if (frame instanceof LLMFullResponseEndFrame) {
      const held = this._held;
      this._held = [];
      return [...held, frame];
    }
    return [frame];
  }
}

test("test_the_race_reads_the_frontends_output_before_an_extension_holds_it_back", async () => {
  const frontend = new _StreamingFrontend({ firstOutputAfter: 0.05, streaming: 0.3 });
  const classifier = new _ScriptedClassifier({ after: 0.15, yes: ["Fix the flaky test."] });
  const [service, connector] = _withPredictiveDelegation(frontend, classifier);

  const [down] = await runTest(service, {
    framesToSend: [
      // Attached once the frontend runs, as turn completion is, after
      // the race.
      new LLMUpdateSettingsFrame({
        delta: new LLMSettings({ extensions: [() => new _TextHolder()] }),
      }),
      new SleepFrame({ sleep: 0.1 }),
      _userTurn(),
      new SleepFrame({ sleep: 0.6 }),
    ],
  });

  // The frontend's first text decided the race, though none had left the
  // frontend when the classifier said "yes".
  expect(connector.delegated).toEqual([]);
  expect(_texts(down)).toEqual(["Hello", " there"]);
});

test("test_the_race_stays_innermost_when_turn_completion_is_attached_later", async () => {
  const frontend = new _StreamingFrontend({ firstOutputAfter: 0.0 });
  const [service] = _withPredictiveDelegation(frontend, new _ScriptedClassifier({ after: 0.0 }));
  // An incoming frame reaches the extensions from the outermost in.
  const order: unknown[] = [];

  function recordingInterruptions(extensionType: { prototype: BaseLLMExtension }): () => void {
    const processFrame = extensionType.prototype.processFrame;

    async function recording(
      this: BaseLLMExtension,
      frame: Frame,
      direction: FrameDirection,
    ): Promise<void> {
      if (frame instanceof InterruptionFrame) {
        order.push(extensionType);
      }
      await processFrame.call(this, frame, direction);
    }

    extensionType.prototype.processFrame = recording;
    return () => {
      extensionType.prototype.processFrame = processFrame;
    };
  }

  const restores = [
    recordingInterruptions(PredictiveDelegationRaceLLMExtension),
    recordingInterruptions(LLMTurnCompletionLLMExtension),
  ];
  try {
    await runTest(service, {
      framesToSend: [
        new LLMUpdateSettingsFrame({
          delta: new LLMSettings({ extensions: [() => new LLMTurnCompletionLLMExtension()] }),
        }),
        new SleepFrame({ sleep: 0.1 }),
        new InterruptionFrame(),
      ],
    });
  } finally {
    for (const restore of restores.reverse()) restore();
  }

  expect(order).toEqual([LLMTurnCompletionLLMExtension, PredictiveDelegationRaceLLMExtension]);
});

type _ReplyChunk = string | [string];

/**
 * A text frontend that answers each context with the next scripted reply.
 *
 * A reply is the chunks of text the model streams, `between` seconds apart; a
 * chunk that is a tuple names a function to call instead.
 */
class _ScriptedReplyFrontend extends LLMService {
  protected _replies: _ReplyChunk[][];
  protected _between: number;

  constructor(replies: _ReplyChunk[][], options: { between?: number } = {}) {
    super({ settings: _settings("You are a voice assistant.") });
    this._replies = [...replies];
    this._between = options.between ?? 0.0;
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (!(frame instanceof LLMContextFrame)) {
      await this.pushFrame(frame, direction);
      return;
    }
    try {
      await this.pushFrame(new LLMFullResponseStartFrame());
      for (const chunk of this._replies.shift() as _ReplyChunk[]) {
        await sleep(this._between);
        if (Array.isArray(chunk)) {
          await this.runFunctionCalls([
            new FunctionCallFromLLM({
              context: frame.context,
              toolCallId: "model_call",
              functionName: chunk[0],
              arguments: {},
            }),
          ]);
        } else {
          await this.pushFrame(new LLMTextFrame({ text: chunk }));
        }
      }
    } finally {
      await this.pushFrame(new LLMFullResponseEndFrame());
    }
  }
}

/** What came out of a service, as each frame's type and what it says. */
function _shape(frames: Frame[]): unknown[][] {
  return frames.map((frame) => {
    const f = frame as Any;
    return [
      frame.constructor.name,
      f.text ?? null,
      f.marker ?? null,
      f.kind ?? null,
      f.functionName ?? null,
    ];
  });
}

// DIVERGENCE: upstream shares one module-level frame between runs; each run
// here gets its own, since a frame is stamped as it passes through a pipeline.
function _installTurnCompletion(): LLMUpdateSettingsFrame {
  return new LLMUpdateSettingsFrame({
    delta: new LLMSettings({ extensions: [() => new LLMTurnCompletionLLMExtension()] }),
  });
}

test.each([
  ["complete", [`${USER_TURN_COMPLETE_MARKER} Hello`, " there."], false],
  ["incomplete", [USER_TURN_INCOMPLETE_LONG_MARKER], false],
  ["no marker", ["Hello", " there."], false],
  ["tool call", [USER_TURN_COMPLETE_MARKER, ["delegate"]], false],
  ["interrupted while held", ["Hello", " there.", " And more."], true],
] as [string, _ReplyChunk[], boolean][])(
  "test_turn_completion_is_the_same_with_the_race_attached[%s]",
  async (_id, reply, interrupted) => {
    // No turn is raced beside turn completion, and the race lets everything through.
    async function run(predictiveDelegation: boolean): Promise<unknown[]> {
      const frontend = new _ScriptedReplyFrontend([reply], { between: interrupted ? 0.1 : 0.0 });
      const connector = new _RecordingConnector();
      const service = new LLMWithBackend({
        frontend,
        backend: "backend",
        connector,
        predictiveDelegation: predictiveDelegation
          ? new PredictiveDelegation(
              new _ScriptedClassifier({ after: 0.0, yes: ["Fix the flaky test."] }),
            )
          : null,
      });
      const frames: Frame[] = [
        _installTurnCompletion(),
        new SleepFrame({ sleep: 0.1 }),
        _userTurn(),
      ];
      if (interrupted) {
        frames.push(new SleepFrame({ sleep: 0.25 }), new InterruptionFrame());
      }
      frames.push(new SleepFrame({ sleep: 0.3 }));
      const [down, up] = await runTest(service, { framesToSend: frames });
      // Upstream frames leave through predictive delegation's processor,
      // where a system frame overtakes the frames queued ahead of it: the
      // order holds within system frames and within the rest.
      const upSystem = up.filter((frame) => frame instanceof SystemFrame);
      const upRest = up.filter((frame) => !(frame instanceof SystemFrame));
      return [_shape(down), _shape(upSystem), _shape(upRest), connector.delegated];
    }

    const withRace = await run(true);
    const alone = await run(false);

    expect(withRace).toEqual(alone);
    // The comparison is of a reply that came out, not of two empty runs.
    expect((alone[0] as unknown[][]).some(([name]) => name === "LLMFullResponseEndFrame")).toBe(
      true,
    );
  },
);

test("test_turn_completion_turned_on_after_an_early_delegation_is_left_alone", async () => {
  const frontend = new _ScriptedReplyFrontend(
    [
      ["Hello", " there."],
      [`${USER_TURN_COMPLETE_MARKER} You're`, " welcome."],
    ],
    { between: 0.3 },
  );
  const classifier = new _ScriptedClassifier({
    after: 0.05,
    yes: ["Fix the flaky test.", "Thanks."],
  });
  const [service, connector] = _withPredictiveDelegation(frontend, classifier);

  const [down] = await runTest(service, {
    framesToSend: [
      _userTurn(),
      new SleepFrame({ sleep: 0.5 }),
      _installTurnCompletion(),
      new SleepFrame({ sleep: 0.1 }),
      _userTurn("Thanks."),
      new SleepFrame({ sleep: 1.0 }),
    ],
  });

  // The first turn was delegated early, its reply dropped. The second, with
  // turn completion on, isn't raced, and its reply comes out without its
  // marker, as turn completion puts it.
  expect(_earlyDelegations(connector.delegated).length).toBe(1);
  expect(classifier.states.length).toBe(1);
  expect(_texts(down).join("").trim()).toBe("You're welcome.");
});

test("test_predictive_delegation_needs_a_text_frontend", () => {
  expect(
    () =>
      new LLMWithBackend({
        frontend: new _RealtimeFrontend(),
        backend: "backend",
        connector: new BackendConnector({ requestStrategy: new ExplicitBackendRequestStrategy() }),
        predictiveDelegation: new PredictiveDelegation(new _ScriptedClassifier({ after: 0.0 })),
      }),
  ).toThrow("text frontend");
});

test("test_predictive_delegation_needs_a_delegate_call_with_no_arguments", () => {
  expect(
    () =>
      new LLMWithBackend({
        frontend: new _TextFrontend(),
        backend: "backend",
        connector: new BackendConnector({ requestStrategy: new ExplicitBackendRequestStrategy() }),
        predictiveDelegation: new PredictiveDelegation(new _ScriptedClassifier({ after: 0.0 })),
      }),
  ).toThrow("ExplicitBackendRequestStrategy");
});

// Referenced so the frame-direction import matches the upstream test's imports.
void FrameDirection;
