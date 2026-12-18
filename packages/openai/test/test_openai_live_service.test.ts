// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_openai_live_service.py

/**
 * Unit tests for OpenAILiveLLMService: session configuration, event → frame
 * mapping, and the delegation paths.
 *
 * The service runs against a fake Live API WebSocket: the tests feed it server
 * events and check the client events it sends back and the frames it pushes to
 * the processors on either side of it. Client delegation runs against a fake
 * backend worker under a real `WorkerRunner`.
 *
 * Porting notes:
 * - Upstream patches `websocket_connect` in the service module. An ES module
 *   binding can't be reassigned from outside, so core's `websocket_service`
 *   module is mocked with `mock.module`, with a `websocketConnect` that hands
 *   out the harness's fake sockets while a test runs `_live()`.
 * - Upstream monkeypatches the module constants `TURN_GAP_SECS`,
 *   `SESSION_CLOSE_TIMEOUT_SECS` and `MAX_CONTEXT_APPEND_TOKENS`. An exported
 *   `const` can't be patched, so: the turn gap is set on the service's two
 *   turn groupers (upstream reads the constant only when it builds them);
 *   the session-close test waits out the real timeout; the chunking tests
 *   scale their input to the real token budget.
 * - `frame_processor_setup` (tests/frame_processor_helpers.py) is ported
 *   locally.
 */

import { expect, mock, test } from "bun:test";

import { createTask, Event, Queue, sleep, timeout, waitFor } from "@pipedog/asyncio";
import { FunctionSchema } from "@pipedog/core/adapters/llm/schemas/function_schema";
import { ToolsSchema } from "@pipedog/core/adapters/llm/schemas/tools_schema";
import type { BusJobRequestMessage } from "@pipedog/core/bus/messages";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  EndFrame,
  ErrorFrame,
  ExternalFunctionCallInProgressFrame,
  type Frame,
  FunctionCallCancelFrame,
  FunctionCallResultFrame,
  FunctionCallResultProperties,
  InputAudioRawFrame,
  InterimTranscriptionFrame,
  LLMContextFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMSetToolsFrame,
  LLMTextFrame,
  MetricsFrame,
  ProposedUserStartedSpeakingFrame,
  ProposedUserStoppedSpeakingFrame,
  SpeechOutputAudioRawFrame,
  StartFrame,
  TranscriptionFrame,
  TTSStartedFrame,
  TTSStoppedFrame,
  TTSTextFrame,
} from "@pipedog/core/frames/frames";
import { LLMUsageMetricsData } from "@pipedog/core/metrics/metrics";
import { JobStatus } from "@pipedog/core/pipeline/job_context";
import { job } from "@pipedog/core/pipeline/job_decorator";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import {
  type FrameCallback,
  FrameDirection,
  FrameProcessor,
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import type { FunctionCallParams } from "@pipedog/core/services/llm_service";
import * as websocketModule from "@pipedog/core/services/websocket_service";
import { type BaseTaskManager, TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { base64ToBytes, bytesToBase64 } from "@pipedog/core/utils/base64";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";
import { BaseWorker } from "@pipedog/core/workers/base_worker";
import {
  ATTACH_JOB_NAME,
  BackendError,
  BackendIdle,
  BackendOutput,
  BackendToolCall,
  ERROR_UPDATE_TYPE,
  IDLE_UPDATE_TYPE,
  MESSAGE_JOB_NAME,
} from "@pipedog/core/workers/llm/backend_llm_worker";
import { WorkerRunner } from "@pipedog/core/workers/runner";

import * as events from "../src/live/events.ts";
import * as live_llm from "../src/live/llm.ts";
import { OpenAILiveLLMService } from "../src/live/llm.ts";
import { OpenAIResponsesLLMService } from "../src/responses/llm.ts";

type Any = any;

// ---------------------------------------------------------------------------
// websocket_connect substitution (upstream: patch(...websocket_connect))
// ---------------------------------------------------------------------------

let connectOverride: ((uri: string, options?: unknown) => Promise<unknown>) | null = null;

mock.module("@pipedog/core/services/websocket_service", () => ({
  ...websocketModule,
  websocketConnect: (uri: string, options?: unknown) =>
    connectOverride !== null
      ? connectOverride(uri, options)
      : websocketModule.websocketConnect(uri, options as Any),
}));

/** Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`. */
function frameProcessorSetup(
  taskManager: BaseTaskManager,
  options: Partial<FrameProcessorSetupOptions> = {},
): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    ...options,
    taskManager,
  });
}

/** Turn gap short enough to keep tests quick, long enough to survive scheduling. */
const TEST_TURN_GAP_SECS = 0.05;

// ---------------------------------------------------------------------------
// Fixtures / helpers
// ---------------------------------------------------------------------------

function _weatherTool(): FunctionSchema {
  return new FunctionSchema({
    name: "get_weather",
    description: "Get the weather.",
    properties: { location: { type: "string" } },
    required: ["location"],
  });
}

function _responsesDelegation(
  settings: Record<string, unknown> = {},
): live_llm.ResponsesDelegation {
  return new OpenAILiveLLMService.ResponsesDelegation({
    settings: new OpenAIResponsesLLMService.Settings({ model: "gpt-5.4-mini", ...settings }),
  });
}

function _makeService(
  options: {
    delegation?: Any;
    settings?: Any;
    store?: boolean | null;
    safetyIdentifier?: string | null;
    turnGapSecs?: number;
  } = {},
): Any /* OpenAILiveLLMService, with its protected members reachable as upstream's are */ {
  const { turnGapSecs, ...rest } = options;
  const service: Any = new OpenAILiveLLMService({
    apiKey: "test-key",
    ...rest,
    settings: rest.settings ?? null,
    delegation: rest.delegation ?? null,
  });
  // Services built in these tests close a quiet turn after the test gap.
  service._userTurn.gapSecs = service._assistantTurn.gapSecs = turnGapSecs ?? TEST_TURN_GAP_SECS;
  return service;
}

/** Wait out the turn gap, so any open turn is closed by its timer. */
async function _letTurnsClose(): Promise<void> {
  await sleep(TEST_TURN_GAP_SECS * 3);
}

/** Wait until `condition()` holds. */
async function _until(condition: () => unknown, timeoutSecs = 5.0): Promise<void> {
  await timeout(timeoutSecs, async () => {
    while (!condition()) {
      await sleep(0.005);
    }
  });
}

/**
 * Stands in for the Live API WebSocket and records what is sent on it.
 *
 * `feed()` returns once the service has handled the events and is waiting for
 * the next one.
 */
class FakeLiveSocket implements AsyncIterableIterator<string> {
  sent: Record<string, Any>[] = [];
  closed = false;
  #closeError: Error | null;
  #messages = new Queue<string | null>();
  #idle = new Event();

  constructor(options: { closeError?: Error | null } = {}) {
    this.#closeError = options.closeError ?? null;
  }

  ofType(eventType: string): Record<string, Any>[] {
    return this.sent.filter((e) => e.type === eventType);
  }

  /** Hand the service an event without waiting for it to be handled. */
  put(event: Record<string, unknown> | string): void {
    this.#idle.clear();
    this.#messages.putNowait(typeof event === "string" ? event : pyJsonDumps(event));
  }

  /** Hand the service each event and wait until it has handled it. */
  async feed(...evts: (Record<string, unknown> | string)[]): Promise<void> {
    for (const event of evts) {
      this.put(event);
      await this.waitIdle();
    }
  }

  /** Wait until the service is waiting for an event. */
  async waitIdle(): Promise<void> {
    await waitFor(() => this.#idle.wait(), 5);
  }

  async send(message: string): Promise<void> {
    this.sent.push(pyJsonLoads(message) as Record<string, Any>);
  }

  async close(): Promise<void> {
    if (this.#closeError !== null) {
      const error = this.#closeError;
      this.#closeError = null;
      throw error;
    }
    this.closed = true;
    this.#messages.putNowait(null);
  }

  [Symbol.asyncIterator](): this {
    return this;
  }

  async next(): Promise<IteratorResult<string>> {
    if (this.#messages.empty()) {
      this.#idle.set();
    }
    const message = await this.#messages.get();
    if (message === null) {
      return { done: true, value: undefined };
    }
    return { done: false, value: message };
  }
}

/**
 * Sits next to the service and records the frames it pushes this way.
 *
 * `hold` names a frame type whose first arrival is held until `release` is
 * set, with `held` set meanwhile.
 */
class FrameRecorder extends FrameProcessor {
  frames: [Frame, FrameDirection][];
  hold: (abstract new (...args: Any[]) => Frame) | null = null;
  held = new Event();
  release = new Event();

  constructor(frames: [Frame, FrameDirection][]) {
    super();
    this.frames = frames;
  }

  override async queueFrame(
    frame: Frame,
    direction: FrameDirection = FrameDirection.DOWNSTREAM,
    _callback: FrameCallback | null = null,
  ): Promise<void> {
    this.frames.push([frame, direction]);
    if (this.hold !== null && frame instanceof this.hold) {
      this.hold = null;
      this.held.set();
      await this.release.wait();
    }
  }
}

/** A service connected to fake sockets, with recorders on either side of it. */
class LiveHarness {
  service: Any;
  sockets: FakeLiveSocket[] = [];
  frames: [Frame, FrameDirection][] = [];
  context: LLMContext | null = null;
  upstream = new FrameRecorder(this.frames);
  downstream = new FrameRecorder(this.frames);
  #closeError: Error | null;

  constructor(service: Any, options: { closeError?: Error | null } = {}) {
    this.service = service;
    this.#closeError = options.closeError ?? null;
  }

  /** The socket of the current connection. */
  get socket(): FakeLiveSocket {
    return this.sockets[this.sockets.length - 1]!;
  }

  connect = async (): Promise<FakeLiveSocket> => {
    const socket = new FakeLiveSocket({ closeError: this.#closeError });
    this.#closeError = null;
    this.sockets.push(socket);
    return socket;
  };

  /** Every event of a type sent, on any connection. */
  sent(eventType: string): Record<string, Any>[] {
    return this.sockets.flatMap((socket) => socket.ofType(eventType));
  }

  ofTypes<T = Any>(...types: (abstract new (...args: Any[]) => T)[]): T[] {
    return this.frames.filter(([f]) => types.some((t) => f instanceof t)).map(([f]) => f as T);
  }

  errors(): ErrorFrame[] {
    return this.ofTypes(ErrorFrame);
  }

  async feed(...evts: (Record<string, unknown> | string)[]): Promise<void> {
    await this.socket.feed(...evts);
  }

  async sendContext(context: LLMContext): Promise<void> {
    await this.service.processFrame(new LLMContextFrame({ context }), FrameDirection.DOWNSTREAM);
  }

  async process(frame: Frame): Promise<void> {
    await this.service.processFrame(frame, FrameDirection.DOWNSTREAM);
  }
}

/** Set the service up against fake sockets and start it. */
async function _live<T>(
  service: Any,
  body: (live: LiveHarness) => Promise<T>,
  options: {
    pipelineWorker?: Any;
    enableUsageMetrics?: boolean;
    closeError?: Error | null;
  } = {},
): Promise<LiveHarness> {
  const harness = new LiveHarness(service, { closeError: options.closeError });
  harness.upstream.link(service);
  service.link(harness.downstream);
  // The worker a function call reads its resources from.
  const pipelineWorker = options.pipelineWorker ?? { appResources: null, workerRunner: null };
  connectOverride = harness.connect;
  try {
    await service.setup(
      frameProcessorSetup(new TaskManager(), {
        pipelineWorker,
        enableUsageMetrics: options.enableUsageMetrics ?? false,
      }),
    );
    try {
      await harness.process(new StartFrame());
      harness.frames.length = 0;
      await body(harness);
    } finally {
      await service.cleanup();
    }
  } finally {
    connectOverride = null;
  }
  return harness;
}

function _transcriptDelta(
  role: string,
  delta: string,
  options: { startMs?: number } = {},
): Record<string, unknown> {
  const startMs = options.startMs ?? 0;
  const kind = role === "user" ? "input" : "output";
  return {
    type: `session.${kind}_transcript.delta`,
    delta,
    start_ms: startMs,
    end_ms: startMs + 200,
  };
}

function _delegationCreated(delegationId: string, target = "client"): Record<string, unknown> {
  const delegation: Record<string, unknown> = { id: delegationId, type: "delegation", target };
  if (target === "responses") {
    delegation.response_id = "resp_1";
  }
  return { type: "session.delegation.created", offset_ms: 1000, delegation };
}

function _responseEvent(
  inner: Record<string, unknown>,
  delegationId: string | null = "item_d1",
): Record<string, unknown> {
  const envelope: Record<string, unknown> = { type: "response.event", event: inner };
  if (delegationId !== null) {
    envelope.delegation_id = delegationId;
  }
  return envelope;
}

function _sessionStarted(): Record<string, unknown> {
  return {
    type: "session.started",
    session: { id: "live_123", model: "gpt-live-1.1" },
  };
}

function _error(message = "boom"): Record<string, unknown> {
  return { type: "error", error: { type: "invalid_request", message } };
}

/** The service's token estimate: four ASCII characters, or one other character, per token. */
function _estimatedTokens(text: string): number {
  let sum = 0;
  for (const char of text) {
    sum += (char.codePointAt(0) as number) < 128 ? 1 : 4;
  }
  return Math.floor((sum + 3) / 4);
}

function _pattern01(bytes: number): Uint8Array {
  const out = new Uint8Array(bytes);
  for (let i = 1; i < bytes; i += 2) out[i] = 1;
  return out;
}

// ---------------------------------------------------------------------------
// Session configuration
// ---------------------------------------------------------------------------

test("test_initial_session_update_client_mode", async () => {
  // The first context configures instructions, voice, client delegation and initial items.
  const service = _makeService({
    settings: new OpenAILiveLLMService.Settings({ voice: "cedar" }),
  });

  const context = new LLMContext({
    messages: [
      { role: "system", content: "Be brief." },
      { role: "developer", content: "Greet the user." },
      { role: "user", content: [{ type: "text", text: "hi there" }] },
      { role: "assistant", content: "Hello!" },
      {
        role: "assistant",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "get_weather", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: '{"temp": 62}' },
    ] as Any,
  });
  const live = await _live(service, async (live) => {
    await live.sendContext(context);
  });

  const starts = live.sent("session.start");
  expect(starts.length).toBe(1);
  const session = starts[0]!.session;
  expect(session.model).toBe(live_llm.DEFAULT_MODEL);
  expect(session.instructions).toBe("Be brief.");
  expect(session.audio).toEqual({ output: { voice: "cedar" } });
  expect(session.delegation).toEqual({ type: "client" });
  expect(session.input).toEqual([
    {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: "Greet the user." }],
    },
    {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "hi there" }],
    },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "Hello!" }],
    },
  ]);
});

test("test_no_voice_setting_leaves_the_choice_to_the_api", async () => {
  // Without a voice, no audio config is sent and the API picks its default.
  const live = await _live(_makeService(), async (live) => {
    await live.sendContext(
      new LLMContext({ messages: [{ role: "system", content: "Be brief." }] }),
    );
  });

  const starts = live.sent("session.start");
  expect(starts.length).toBe(1);
  expect("audio" in starts[0]!.session).toBe(false);
});

test("test_store_and_safety_identifier_are_sent_with_session_start", async () => {
  // `store` and the safety identifier given to the service go with `session.start`.
  const service = _makeService({ store: true, safetyIdentifier: "user-123" });

  const live = await _live(service, async (live) => {
    await live.sendContext(
      new LLMContext({ messages: [{ role: "system", content: "Be brief." }] }),
    );
  });

  const starts = live.sent("session.start");
  expect(starts.length).toBe(1);
  expect(starts[0]!.session.store).toBe(true);
  expect(starts[0]!.session.safety_identifier).toBe("user-123");
});

// DIVERGENCE: upstream's deprecated `Settings.store` is not ported (CONVENTIONS:
// deprecated APIs are left out); `store` is a constructor option only.
test.skip("test_deprecated_store_setting_warns_and_is_still_sent", async () => {});

test("test_initial_session_update_responses_mode", async () => {
  // Responses settings map onto delegation.responses; tools/tool_choice come from the context.
  const delegation = new OpenAILiveLLMService.ResponsesDelegation({
    settings: new OpenAIResponsesLLMService.Settings({
      model: "gpt-5.4-mini",
      systemInstruction: "You are the backend.",
      reasoning: new OpenAIResponsesLLMService.ReasoningConfig({ effort: "low" }),
      maxCompletionTokens: 256,
      temperature: 0.5,
      extra: { text: { verbosity: "low" } },
    }),
    serviceTier: "priority",
  });
  const context = new LLMContext({
    messages: [{ role: "system", content: "Be brief." }],
    tools: [_weatherTool()],
    toolChoice: { type: "function", function: { name: "get_weather" } } as Any,
  });
  const live = await _live(_makeService({ delegation }), async (live) => {
    await live.sendContext(context);
  });

  const starts = live.sent("session.start");
  expect(starts.length).toBe(1);
  const session = starts[0]!.session;
  expect("input" in session).toBe(false);
  const responses = session.delegation.responses;
  expect(session.delegation.type).toBe("responses");
  expect(responses.model).toBe("gpt-5.4-mini");
  expect(responses.instructions).toBe("You are the backend.");
  expect(responses.reasoning).toEqual({ effort: "low" });
  expect(responses.max_output_tokens).toBe(256);
  expect(responses.service_tier).toBe("priority");
  expect(responses.text).toEqual({ verbosity: "low" });
  expect("temperature" in responses).toBe(false);
  expect(responses.tool_choice).toEqual({ type: "function", name: "get_weather" });
  expect(responses.tools.length).toBe(1);
  const tool = responses.tools[0];
  expect(tool.type).toBe("function");
  expect(tool.name).toBe("get_weather");
  expect("strict" in tool).toBe(false);
});

test("test_responses_delegation_requires_model", () => {
  expect(() =>
    _makeService({
      delegation: new OpenAILiveLLMService.ResponsesDelegation({
        settings: new OpenAIResponsesLLMService.Settings(),
      }),
    }),
  ).toThrow(/model is required/);
});

test("test_system_instruction_setting_wins_over_context_system_message", async () => {
  const service = _makeService({
    settings: new OpenAILiveLLMService.Settings({ systemInstruction: "From settings." }),
  });

  const live = await _live(service, async (live) => {
    await live.sendContext(
      new LLMContext({ messages: [{ role: "system", content: "From context." }] }),
    );
  });

  const starts = live.sent("session.start");
  expect(starts.length).toBe(1);
  expect(starts[0]!.session.instructions).toBe("From settings.");
});

test("test_startup_history_keeps_the_most_recent_128", async () => {
  const messages = Array.from({ length: 200 }, (_, i) => ({
    role: "user",
    content: `message ${i}`,
  }));

  const live = await _live(_makeService(), async (live) => {
    await live.sendContext(new LLMContext({ messages: messages as Any }));
  });

  const starts = live.sent("session.start");
  expect(starts.length).toBe(1);
  const items = starts[0]!.session.input;
  expect(items.length).toBe(events.MAX_INPUT_ITEMS);
  expect(items[0].content[0].text).toBe("message 72");
  expect(items[items.length - 1].content[0].text).toBe("message 199");
});

test("test_later_context_frames_send_nothing_in_client_mode", async () => {
  const context = new LLMContext({ messages: [{ role: "user", content: "hi" }] });

  const live = await _live(_makeService(), async (live) => {
    await live.sendContext(context);
    await live.feed(_sessionStarted());
    context.addMessage({ role: "developer", content: "Appended by the app." } as Any);
    await live.sendContext(context);
  });

  expect(live.socket.sent.map((e) => e.type)).toEqual(["session.start"]);
});

test("test_a_set_tools_frame_sends_a_sparse_update_in_responses_mode", async () => {
  // The frame is what says the tools changed; a context frame carries no such news.
  const context = new LLMContext({
    messages: [{ role: "user", content: "hi" }],
    tools: [_weatherTool()],
  });

  const live = await _live(_makeService({ delegation: _responsesDelegation() }), async (live) => {
    await live.sendContext(context);
    await live.feed(_sessionStarted());

    // Same tools: nothing to send.
    await live.process(new LLMSetToolsFrame({ tools: context.tools as Any }));
    expect(live.sent("session.update")).toEqual([]);

    // New tool set: sparse delegation update carrying only the tools. The user
    // aggregator sets them on the shared context and forwards the frame.
    const newTools = new ToolsSchema({ standardTools: [] });
    context.setTools(newTools);
    await live.process(new LLMSetToolsFrame({ tools: newTools }));
  });

  const updates = live.sent("session.update");
  expect(updates.length).toBe(1);
  expect(updates[0]!.session).toEqual({
    delegation: { type: "responses", responses: { tools: [] } },
  });
});

test("test_tools_that_change_while_the_session_starts_are_sent_once_it_has", async () => {
  // A session update has nowhere to land until the session has started.
  const context = new LLMContext({
    messages: [{ role: "user", content: "hi" }],
    tools: [_weatherTool()],
  });

  const live = await _live(_makeService({ delegation: _responsesDelegation() }), async (live) => {
    await live.sendContext(context);

    const newTools = new ToolsSchema({ standardTools: [] });
    context.setTools(newTools);
    await live.process(new LLMSetToolsFrame({ tools: newTools }));
    expect(live.sent("session.update")).toEqual([]);

    await live.feed(_sessionStarted());
  });

  const updates = live.sent("session.update");
  expect(updates.length).toBe(1);
  expect(updates[0]!.session).toEqual({
    delegation: { type: "responses", responses: { tools: [] } },
  });
});

test("test_a_failed_disconnect_still_allows_the_next_session_to_send", async () => {
  // Outgoing events are held back while disconnecting, even when teardown fails.
  const service = _makeService();

  const live = await _live(
    service,
    async (live) => {
      await live.sendContext(new LLMContext({ messages: [{ role: "user", content: "hi" }] }));
      await service.resetConversation();
    },
    { closeError: new Error("close failed") },
  );

  const errors = live.errors();
  expect(errors.length).toBe(1);
  expect(errors[0]!.error).toContain("close failed");
  expect(live.sent("session.start").length).toBe(2);
});

test("test_a_startup_error_is_permanent_for_every_session_not_just_the_first", async () => {
  // A reset asks for a new session, so its startup can fail in turn.
  const service = _makeService();

  const live = await _live(service, async (live) => {
    await live.sendContext(new LLMContext({ messages: [{ role: "user", content: "hi" }] }));

    // First session: an error before it starts is a startup failure.
    await live.feed(_error());
    expect(service.isUsable).toBe(false);
    await service.setUsable(true);

    // It starts, and a later error is just an error.
    await live.feed(_sessionStarted(), _error());
    expect(service.isUsable).toBe(true);

    // An error while it shuts down is not a startup failure either.
    await live.feed({ type: "session.closed", reason: "done" }, _error());
    expect(service.isUsable).toBe(true);

    // A reset asks for a second session; its startup can fail the same way.
    await service.resetConversation();
    await live.feed(_error());
    expect(service.isUsable).toBe(false);
  });

  expect(live.errors().length).toBe(4);
});

test("test_the_opening_nudge_carries_a_null_delegation_id", async () => {
  // The append is session-wide, and the API requires the field even so.
  const live = await _live(_makeService(), async (live) => {
    await live.sendContext(
      new LLMContext({ messages: [{ role: "developer", content: "Greet the user." }] }),
    );
    await live.feed(_sessionStarted());
  });

  const appends = live.sent("session.commentary.append");
  expect(appends.length).toBe(1);
  expect(appends[0]!.delegation_id).toBeNull();
  expect(appends[0]!.content).toBe("Greet the user.");
});

// ---------------------------------------------------------------------------
// Audio
// ---------------------------------------------------------------------------

test("test_output_audio_delta_pushes_24khz_speech_audio_frame", async () => {
  const audio = new Uint8Array(480);
  for (let i = 0; i < 480; i += 2) {
    audio[i] = 1;
    audio[i + 1] = 2;
  }

  const live = await _live(_makeService(), async (live) => {
    await live.feed({
      type: "session.output_audio.delta",
      delta: bytesToBase64(audio),
    });
  });

  const frames = live.ofTypes(SpeechOutputAudioRawFrame);
  expect(frames.length).toBe(1);
  expect(frames[0]!.audio).toEqual(audio);
  expect(frames[0]!.sampleRate).toBe(24000);
  expect(frames[0]!.numChannels).toBe(1);
});

test("test_input_audio_is_dropped_until_session_started_and_resampled_to_24khz", async () => {
  const audio24k = _pattern01(960);

  const live = await _live(_makeService(), async (live) => {
    await live.sendContext(new LLMContext({ messages: [{ role: "user", content: "hi" }] }));
    await live.process(
      new InputAudioRawFrame({ audio: audio24k, sampleRate: 24000, numChannels: 1 }),
    );
    expect(live.sent("session.input_audio.append")).toEqual([]);

    await live.feed(_sessionStarted());
    await live.process(
      new InputAudioRawFrame({ audio: audio24k, sampleRate: 24000, numChannels: 1 }),
    );
    const appends = live.sent("session.input_audio.append");
    expect(appends.length).toBe(1);
    expect(base64ToBytes(appends[0]!.audio)).toEqual(audio24k);

    // 16 kHz input is resampled to 24 kHz. The stream resampler emits in its
    // own chunk sizes with some latency, so feed 200 ms and check the total.
    for (let i = 0; i < 10; i++) {
      await live.process(
        new InputAudioRawFrame({ audio: _pattern01(640), sampleRate: 16000, numChannels: 1 }),
      );
    }
  });

  const resampledLength = live
    .sent("session.input_audio.append")
    .slice(1)
    .reduce((n, e) => n + base64ToBytes(e.audio).length, 0);
  expect(resampledLength).toBeGreaterThan(0);
  expect(resampledLength).toBeLessThanOrEqual(1.5 * 6400);
  expect(resampledLength % 2).toBe(0);
});

// ---------------------------------------------------------------------------
// Transcript fragments → turn frames
// ---------------------------------------------------------------------------

test("test_assistant_turn_brackets_text_with_one_response_and_tts_pair", async () => {
  const live = await _live(_makeService(), async (live) => {
    await live.feed(
      _transcriptDelta("assistant", "Hi"),
      _transcriptDelta("assistant", " there", { startMs: 200 }),
    );
    await _letTurnsClose();
  });

  expect(live.frames.map(([f]) => f.constructor)).toEqual([
    LLMFullResponseStartFrame,
    TTSStartedFrame,
    LLMTextFrame,
    TTSTextFrame,
    LLMTextFrame,
    TTSTextFrame,
    TTSStoppedFrame,
    LLMFullResponseEndFrame,
  ]);
  const llmText = live.ofTypes(LLMTextFrame);
  expect(llmText.map((f) => f.text)).toEqual(["Hi", " there"]);
  expect(llmText.every((f) => f.appendToContext === false)).toBe(true);
  const ttsText = live.ofTypes(TTSTextFrame);
  expect(ttsText.map((f) => f.text)).toEqual(["Hi", " there"]);
  expect(ttsText.every((f) => f.includesInterFrameSpaces)).toBe(true);
});

test("test_user_turn_emits_proposed_speaking_frames_and_transcriptions", async () => {
  const live = await _live(_makeService(), async (live) => {
    await live.feed(
      _transcriptDelta("user", "what's"),
      _transcriptDelta("user", " the weather", { startMs: 200 }),
    );
    await _letTurnsClose();
  });

  const started = live.ofTypes(ProposedUserStartedSpeakingFrame);
  const stopped = live.ofTypes(ProposedUserStoppedSpeakingFrame);
  expect(started.length === 2 && stopped.length === 2).toBe(true); // broadcast: one copy each direction

  const interim = live.frames.filter(([f]) => f instanceof InterimTranscriptionFrame);
  expect(interim.map(([f]) => (f as Any).text)).toEqual(["what's", "what's the weather"]);
  expect(interim.every(([, d]) => d === FrameDirection.UPSTREAM)).toBe(true);

  const finals = live.frames.filter(([f]) => f instanceof TranscriptionFrame);
  expect(finals.length).toBe(1);
  const [final, direction] = finals[0]!;
  expect((final as Any).text).toBe("what's the weather");
  expect(direction).toBe(FrameDirection.UPSTREAM);

  // Transcription precedes the stop proposal.
  const types = live.frames.map(([f]) => f.constructor);
  expect(types.indexOf(TranscriptionFrame)).toBeLessThan(
    types.indexOf(ProposedUserStoppedSpeakingFrame),
  );
});

test("test_a_gap_ends_a_turn_and_the_next_fragment_starts_another", async () => {
  const live = await _live(_makeService(), async (live) => {
    await live.feed(_transcriptDelta("assistant", "First."));
    await _letTurnsClose();
    await live.feed(_transcriptDelta("assistant", "Second.", { startMs: 5000 }));
    await _letTurnsClose();
  });

  expect(live.ofTypes(LLMFullResponseStartFrame).length).toBe(2);
  expect(live.ofTypes(LLMFullResponseEndFrame).length).toBe(2);
  expect(live.ofTypes(TTSTextFrame).map((f) => f.text)).toEqual(["First.", "Second."]);
});

test("test_a_turn_closing_as_the_next_one_opens_keeps_its_frames_together", async () => {
  // The gap timer closes a turn from its own task, alongside the receive loop.
  const live = await _live(_makeService(), async (live) => {
    // The timer is held part-way through closing the first turn.
    live.downstream.hold = TTSStoppedFrame;
    await live.feed(_transcriptDelta("assistant", "First."));
    await waitFor(() => live.downstream.held.wait(), 5);

    // The next fragment arrives meanwhile.
    live.socket.put(_transcriptDelta("assistant", "Second.", { startMs: 5000 }));
    await sleep(TEST_TURN_GAP_SECS);
    live.downstream.release.set();
    await live.socket.waitIdle();
    await _letTurnsClose();
  });

  const brackets = live.ofTypes(LLMFullResponseStartFrame, LLMFullResponseEndFrame);
  expect(brackets.map((f) => f.constructor)).toEqual([
    LLMFullResponseStartFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    LLMFullResponseEndFrame,
  ]);
});

test("test_both_speakers_can_hold_a_turn_at_once", async () => {
  // Full duplex: the two directions are grouped independently.
  const live = await _live(_makeService(), async (live) => {
    await live.feed(
      _transcriptDelta("assistant", "Let me check"),
      _transcriptDelta("user", "actually wait"),
    );
    await _letTurnsClose();
  });

  expect(live.ofTypes(TTSTextFrame).map((f) => f.text)).toEqual(["Let me check"]);
  const finals = live.ofTypes(TranscriptionFrame);
  expect(finals.length).toBe(1);
  expect(finals[0]!.text).toBe("actually wait");
});

test("test_metadata_frame_recommends_external_turns_without_interruptions", () => {
  const service = _makeService();
  const frame = service.serviceMetadataFrame();
  expect(frame.isRealtimeService).toBe(false);
  expect(frame.userTurnStrategies).not.toBeNull();
  expect(frame.userTurnStrategies.enableInterruptions).toBe(false);
});

// ---------------------------------------------------------------------------
// Responses delegation: function calls
// ---------------------------------------------------------------------------

function _functionCallItem(callId: string, status = "completed"): Record<string, unknown> {
  return {
    type: "response.output_item.done",
    output_index: 0,
    item: {
      id: `fc_${callId}`,
      type: "function_call",
      status,
      call_id: callId,
      name: "get_weather",
      arguments: '{"location": "Seattle"}',
    },
  };
}

function _responseCreated(responseId = "resp_1"): Record<string, unknown> {
  return { type: "response.created", response: { id: responseId } };
}

function _responseCompleted(
  responseId = "resp_1",
  response: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "response.completed",
    response: { id: responseId, output: [], ...response },
  };
}

/** A `get_weather` handler that records each call; the test reports its results. */
class _WeatherTool {
  calls: FunctionCallParams[] = [];

  handler = async (params: FunctionCallParams): Promise<void> => {
    this.calls.push(params);
  };

  call(toolCallId: string): FunctionCallParams {
    const params = this.calls.filter((p) => p.toolCallId === toolCallId);
    expect(params.length).toBe(1);
    return params[0]!;
  }
}

/** A Responses-delegation service with `get_weather` registered and a context sent. */
async function _responsesLive(
  body: (live: LiveHarness, tool: _WeatherTool) => Promise<void>,
  options: { enableUsageMetrics?: boolean } = {},
): Promise<LiveHarness> {
  const service = _makeService({ delegation: _responsesDelegation() });
  const tool = new _WeatherTool();
  service.registerFunction("get_weather", tool.handler, { cancelOnInterruption: false });
  return await _live(
    service,
    async (live) => {
      live.context = new LLMContext({ messages: [], tools: [_weatherTool()] });
      await live.sendContext(live.context);
      await live.feed(_sessionStarted());
      await body(live, tool);
    },
    options,
  );
}

test("test_completed_function_call_item_runs_the_function", async () => {
  let tool!: _WeatherTool;
  let context: LLMContext | null = null;
  await _responsesLive(async (live, t) => {
    tool = t;
    context = live.context;
    await live.feed(
      _responseEvent(_responseCreated()),
      _responseEvent(_functionCallItem("call_1", "in_progress")),
    );
    await sleep(0.05);
    expect(tool.calls).toEqual([]);

    await live.feed(_responseEvent(_functionCallItem("call_1")));
    await _until(() => tool.calls.length > 0);
  });

  expect(tool.calls.length).toBe(1);
  const call = tool.calls[0]!;
  expect(call.toolCallId).toBe("call_1");
  expect(call.functionName).toBe("get_weather");
  expect(call.arguments).toEqual({ location: "Seattle" });
  expect(call.context).toBe(context as Any);
});

test("test_function_result_is_queued_and_the_response_continued_once_all_are_in", async () => {
  const live = await _responsesLive(async (live, tool) => {
    await live.feed(
      _responseEvent(_responseCreated()),
      _responseEvent(_functionCallItem("call_1")),
      _responseEvent(_functionCallItem("call_2")),
      _responseEvent(_responseCompleted()),
    );
    await _until(() => tool.calls.length === 2);

    await tool.call("call_1").resultCallback({ temp: 62 });
    const items = live.sent("response.item.create");
    expect(items.length).toBe(1);
    expect(items[0]!.item).toEqual({
      type: "function_call_output",
      call_id: "call_1",
      output: '{"temp": 62}',
    });
    // The other call is still outstanding, so the response is not continued yet.
    expect(live.sent("response.create")).toEqual([]);

    await tool.call("call_2").resultCallback({ temp: 51 });
  });

  expect(live.sent("response.item.create").length).toBe(2);
  expect(live.sent("response.create").length).toBe(1);
});

test("test_an_envelope_without_a_delegation_id_still_correlates_its_events", async () => {
  // The wrapped Responses events do not all name their response.
  const live = await _responsesLive(async (live, tool) => {
    await live.feed(
      _responseEvent(_responseCreated(), null),
      _responseEvent(_functionCallItem("call_1"), null),
      _responseEvent(_responseCompleted(), null),
    );
    await _until(() => tool.calls.length > 0);
    await tool.call("call_1").resultCallback({ temp: 62 });
  });

  expect(live.sent("response.create").length).toBe(1);
});

test("test_a_response_that_asked_for_nothing_is_not_continued", async () => {
  // An empty terminal output list is not a reason to continue a response.
  const live = await _responsesLive(async (live) => {
    await live.feed(_responseEvent(_responseCreated()), _responseEvent(_responseCompleted()));
  });

  expect(live.sent("response.create")).toEqual([]);
});

test("test_backend_token_usage_is_reported_from_the_completed_response", async () => {
  const live = await _responsesLive(
    async (live) => {
      await live.feed(
        _responseEvent(_responseCreated()),
        _responseEvent(
          _responseCompleted("resp_1", {
            usage: {
              input_tokens: 120,
              output_tokens: 30,
              total_tokens: 150,
              input_tokens_details: { cached_tokens: 100 },
              output_tokens_details: { reasoning_tokens: 12 },
            },
          }),
        ),
      );
    },
    { enableUsageMetrics: true },
  );

  const usages = live.ofTypes(MetricsFrame).flatMap((f: Any) => f.data as Any[]);
  expect(usages.length).toBe(1);
  const usage = usages[0];
  expect(usage).toBeInstanceOf(LLMUsageMetricsData);
  const tokens = usage.value;
  expect(tokens.promptTokens).toBe(120);
  expect(tokens.completionTokens).toBe(30);
  expect(tokens.totalTokens).toBe(150);
  expect(tokens.cacheReadInputTokens).toBe(100);
  expect(tokens.reasoningTokens).toBe(12);
});

test("test_intermediate_function_call_result_is_dropped", async () => {
  const live = await _responsesLive(async (live, tool) => {
    await live.feed(_responseEvent(_functionCallItem("call_1")));
    await _until(() => tool.calls.length > 0);

    await tool.call("call_1").resultCallback(
      { progress: "50%" },
      {
        properties: new FunctionCallResultProperties({ isFinal: false }),
      },
    );
    expect(live.sent("response.item.create")).toEqual([]);

    // The call is still waiting for its output.
    await tool.call("call_1").resultCallback({ temp: 62 });
  });

  const items = live.sent("response.item.create");
  expect(items.length).toBe(1);
  expect(items[0]!.item.output).toBe('{"temp": 62}');
});

test("test_cancelled_function_call_reports_cancellation_to_the_backend", async () => {
  const live = await _responsesLive(async (live, tool) => {
    await live.feed(_responseEvent(_functionCallItem("call_1")));
    await _until(() => tool.calls.length > 0);

    await live.service.pushFrame(
      new FunctionCallCancelFrame({ functionName: "get_weather", toolCallId: "call_1" }),
    );
  });

  const items = live.sent("response.item.create");
  expect(items.length).toBe(1);
  expect(items[0]!.item.call_id).toBe("call_1");
  expect((pyJsonLoads(items[0]!.item.output) as Any).error).toContain("cancelled");
});

test("test_results_for_unknown_calls_are_ignored", async () => {
  const live = await _responsesLive(async (live) => {
    await live.service.pushFrame(
      new FunctionCallResultFrame({
        functionName: "other",
        toolCallId: "call_x",
        arguments: {},
        result: "ok",
      }),
    );
  });

  expect(live.sent("response.item.create")).toEqual([]);
});

// ---------------------------------------------------------------------------
// Client delegation without a backend, errors, usage, close
// ---------------------------------------------------------------------------

test("test_client_delegation_without_backend_is_declined", async () => {
  const live = await _live(_makeService(), async (live) => {
    await live.feed(_delegationCreated("item_d1"));
  });

  const appends = live.sent("session.commentary.append");
  expect(appends.length).toBe(1);
  expect(appends[0]!.delegation_id).toBe("item_d1");
  expect(appends[0]!.content).toContain("No backend");
});

test("test_error_before_session_start_is_permanent_and_after_is_not", async () => {
  const service = _makeService();
  const error = {
    type: "error",
    error: { type: "invalid_request_error", code: "bad", message: "nope" },
  };

  const live = await _live(service, async (live) => {
    await live.feed(error);
    expect(service.isUsable).toBe(false);
    await service.setUsable(true);

    await live.feed(_sessionStarted(), error);
    expect(service.isUsable).toBe(true);
  });

  const errors = live.errors();
  expect(errors.length).toBe(2);
  const [startup, later] = errors as [ErrorFrame, ErrorFrame];
  expect(startup.error.startsWith("Session startup failed")).toBe(true);
  expect(later.error).toContain("invalid_request_error/bad: nope");
});

test("test_unknown_and_response_events_do_not_break_the_receive_loop", async () => {
  const live = await _live(_makeService(), async (live) => {
    await live.sendContext(new LLMContext({ messages: [{ role: "user", content: "hi" }] }));
    await live.feed(
      { type: "some.future.event", payload: 1 },
      _responseEvent({ type: "response.output_text.delta", delta: "hi" }),
      "not json",
      _sessionStarted(),
    );
    // The session started, so input audio goes out.
    await live.process(
      new InputAudioRawFrame({ audio: _pattern01(960), sampleRate: 24000, numChannels: 1 }),
    );
  });

  expect(live.sent("session.input_audio.append").length).toBe(1);
});

test("test_parse_server_event_unwraps_response_envelopes_and_tolerates_unknown_types", () => {
  const envelope = events.parseServerEvent(
    pyJsonDumps(_responseEvent({ type: "response.completed", response: { id: "resp_1" } })),
  ) as events.ResponseEventEnvelope;
  expect(envelope).toBeInstanceOf(events.ResponseEventEnvelope);
  expect(envelope.delegationId).toBe("item_d1");
  expect(envelope.innerType).toBe("response.completed");

  const unknown = events.parseServerEvent(pyJsonDumps({ type: "brand.new", x: 1 }));
  expect(unknown).toBeInstanceOf(events.UnknownServerEvent);
  // upstream: ValueError
  expect(() => events.parseServerEvent("[]")).toThrow(Error);
});

test("test_errors_correlate_to_the_command_that_caused_them", () => {
  const error = events.parseServerEvent(
    pyJsonDumps({
      type: "error",
      event_id: "event_error",
      error: {
        type: "invalid_request_error",
        code: "immutable_field_update",
        message: "nope",
        client_event_id: "event_update",
      },
    }),
  ) as events.ErrorEvent;
  expect(error).toBeInstanceOf(events.ErrorEvent);
  expect(error.error.clientEventId).toBe("event_update");
});

test("test_live_usage_is_reported_as_cumulative_seconds", async () => {
  // The live model bills duration, not tokens; backend tokens arrive separately.
  const live = await _live(
    _makeService(),
    async (live) => {
      await live.feed(
        { type: "session.usage.updated", usage: { seconds: 12.4 } },
        {
          type: "session.usage.updated",
          usage: { seconds: 30.1 },
          context_window: { usage_ratio: 0.42 },
        },
      );
    },
    { enableUsageMetrics: true },
  );

  expect(live.ofTypes(MetricsFrame)).toEqual([]);
});

test("test_ending_waits_for_session_closed", async () => {
  const service = _makeService();

  await _live(service, async (live) => {
    await live.sendContext(new LLMContext({ messages: [{ role: "user", content: "hi" }] }));
    await live.feed(_sessionStarted());
    const socket = live.socket;

    const ending = createTask(() => live.process(new EndFrame()));
    await _until(() => socket.ofType("session.close").length > 0);
    expect(ending.done()).toBe(false);

    await socket.feed({ type: "session.closed", reason: "client_request" });
    await waitFor(ending, 1);

    expect(socket.closed).toBe(true);
  });
});

test(
  "test_ending_without_session_closed_times_out",
  async () => {
    // Upstream shortens SESSION_CLOSE_TIMEOUT_SECS here; an exported const can't
    // be patched, so this waits out the real timeout.
    const live = await _live(_makeService(), async (live) => {
      await live.sendContext(new LLMContext({ messages: [{ role: "user", content: "hi" }] }));
      await live.feed(_sessionStarted());
      await waitFor(() => live.process(new EndFrame()), live_llm.SESSION_CLOSE_TIMEOUT_SECS + 2);
    });

    expect(live.sent("session.close").length).toBe(1);
    expect(live.socket.closed).toBe(true);
  },
  (live_llm.SESSION_CLOSE_TIMEOUT_SECS + 5) * 1000,
);

test("test_reset_conversation_starts_a_new_session_from_the_current_context", async () => {
  // A turn that stays open until the reset closes it.
  const service = _makeService({ turnGapSecs: 5.0 });
  const context = new LLMContext({ messages: [{ role: "user", content: "hi" }] });
  let oldSocket!: FakeLiveSocket;
  let closing: unknown[] = [];

  const live = await _live(service, async (live) => {
    await live.sendContext(context);
    await live.feed(_sessionStarted());
    oldSocket = live.socket;

    context.setMessages([{ role: "assistant", content: "Restored history." }] as Any);
    await live.feed(_transcriptDelta("assistant", "Hello"));
    live.frames.length = 0;
    await service.resetConversation();
    closing = live.frames.map(([f]) => f.constructor);

    // A later context does not configure the new session again.
    await live.sendContext(context);
  });

  // The old session is dropped, not drained, and its open assistant turn is closed.
  expect(oldSocket.closed).toBe(true);
  expect(oldSocket.ofType("session.close")).toEqual([]);
  expect(closing).toEqual([TTSStoppedFrame, LLMFullResponseEndFrame]);
  expect(live.sockets.length).toBe(2);
  const starts = live.socket.ofType("session.start");
  expect(starts.length).toBe(1);
  expect(starts[0]!.session.input).toEqual([
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "Restored history." }],
    },
  ]);
});

// ---------------------------------------------------------------------------
// Client delegation
// ---------------------------------------------------------------------------

/** One `attach` job: a frontend's session with the backend. */
class _Attachment {
  jobId: string;
  detached = false;

  constructor(jobId: string) {
    this.jobId = jobId;
  }
}

/**
 * Stands in for the backend worker.
 *
 * It records each attachment and the requests put to it, and sends the events
 * a test hands to `send()` to the latest attachment. A message is refused with
 * `refusal` when one is set.
 */
class _FakeBackend extends BaseWorker {
  attachments: _Attachment[] = [];
  requests: string[] = [];
  refusal: string | null = null;

  constructor() {
    super({ name: "backend" });
  }

  async onAttach(message: BusJobRequestMessage): Promise<void> {
    const attachment = new _Attachment(message.jobId);
    this.attachments.push(attachment);
    try {
      // The attachment lasts until the frontend cancels it.
      await new Event().wait();
    } finally {
      attachment.detached = true;
    }
  }

  async onMessage(message: BusJobRequestMessage): Promise<void> {
    if (this.refusal !== null) {
      await this.sendJobResponse(
        message.jobId,
        { error: this.refusal },
        { status: JobStatus.ERROR },
      );
      return;
    }
    this.requests.push((message.payload as Any).request);
    await this.sendJobResponse(message.jobId, { backend: "idle" });
  }

  async send(
    ...backendEvents: (BackendOutput | BackendToolCall | BackendIdle | BackendError)[]
  ): Promise<void> {
    for (const event of backendEvents) {
      let payload: Record<string, unknown>;
      if (event instanceof BackendIdle) {
        payload = { type: IDLE_UPDATE_TYPE };
      } else if (event instanceof BackendError) {
        payload = { type: ERROR_UPDATE_TYPE, error: event.error };
      } else {
        payload = event.toPayload();
      }
      await this.sendJobUpdate(this.attachments[this.attachments.length - 1]!.jobId, payload);
    }
  }

  static {
    job({ name: ATTACH_JOB_NAME })(_FakeBackend.prototype.onAttach);
    job({ name: MESSAGE_JOB_NAME })(_FakeBackend.prototype.onMessage);
  }
}

/** A client-delegation service attached to a fake backend under a runner. */
async function _clientDelegationLive(
  body: (live: LiveHarness, backend: _FakeBackend) => Promise<void>,
  options: { timeoutSecs?: number } = {},
): Promise<LiveHarness> {
  const frontend = new BaseWorker({ name: "frontend" });
  const backend = new _FakeBackend();
  const runner = new WorkerRunner({ handleSigint: false });
  await runner.addWorkers(frontend, backend);
  const running = createTask(() => runner.run());
  const service = _makeService({
    delegation: new OpenAILiveLLMService.ClientDelegation({
      backend: "backend",
      timeoutSecs: options.timeoutSecs ?? 5,
    }),
  });
  let harness: LiveHarness | null = null;
  try {
    harness = await _live(
      service,
      async (live) => {
        await _until(() => backend.attachments.length > 0);
        await body(live, backend);
      },
      { pipelineWorker: frontend },
    );
  } finally {
    await runner.cancel();
    await running;
  }
  return harness;
}

function _commentary(live: LiveHarness): [string | null, string][] {
  return live.sent("session.commentary.append").map((e) => [e.delegation_id, e.content]);
}

const _REPORT_LINE =
  "Act on the user's most recent request in the conversation above. If it asks for " +
  "something, tell the user the result as soon as you have it, before going on with other " +
  "work, in a message that begins with >>. If it only stops or changes work already under " +
  "way, tell them nothing: the assistant already has.";

test("test_client_delegation_sends_the_fragments_since_the_last_one", async () => {
  let requestsAfterFirst: string[] = [];
  const live = await _clientDelegationLive(async (live, backend) => {
    await live.feed(
      _transcriptDelta("user", "what's the weather in seattle"),
      _transcriptDelta("assistant", "Let me check.", { startMs: 200 }),
      _delegationCreated("item_d1"),
    );

    // No task text: the delegation names none, so the backend is handed the
    // conversation rendered as a transcript and works the request out from it.
    requestsAfterFirst = [...backend.requests];

    await backend.send(
      new BackendOutput({ text: "Checking the weather.", prefersSpoken: true }),
      new BackendOutput({ text: "Still looking.", isThought: true, prefersSpoken: false }),
      new BackendOutput({ text: "It's 62 and raining in Seattle.", prefersSpoken: true }),
      new BackendIdle(),
    );
    await _until(() => _commentary(live).length === 2);

    // The delegation is over, so the next one goes out at once.
    await live.feed(_delegationCreated("item_d2"));
    expect(backend.requests.length).toBe(2);
  });

  expect(requestsAfterFirst).toEqual([
    "Voice conversation so far:\n" +
      "USER: what's the weather in seattle\n" +
      "ASSISTANT: Let me check.\n" +
      "\n" +
      _REPORT_LINE,
  ]);
  const thinking = live.sent("session.thinking.append").map((e) => [e.delegation_id, e.content]);
  expect(thinking).toEqual([["item_d1", "Still looking."]]);
  expect(_commentary(live)).toEqual([
    ["item_d1", "Checking the weather."],
    ["item_d1", "It's 62 and raining in Seattle."],
  ]);
});

test("test_the_backend_reads_whole_utterances_not_fragments", async () => {
  // Frame-boundary fragments are joined back up, spacing and all.
  let requests: string[] = [];
  await _clientDelegationLive(async (live, backend) => {
    await live.feed(
      _transcriptDelta("assistant", "Hey there"),
      _transcriptDelta("assistant", "!", { startMs: 200 }),
      _transcriptDelta("user", "Get", { startMs: 400 }),
      _transcriptDelta("user", " me the", { startMs: 600 }),
      _transcriptDelta("user", " weather in", { startMs: 800 }),
      _transcriptDelta("user", " Washington", { startMs: 1000 }),
      _transcriptDelta("user", ", DC", { startMs: 1200 }),
      _delegationCreated("item_d1"),
    );
    requests = [...backend.requests];
  });

  expect(requests).toEqual([
    "Voice conversation so far:\n" +
      "ASSISTANT: Hey there!\n" +
      "USER: Get me the weather in Washington, DC\n" +
      "\n" +
      _REPORT_LINE,
  ]);
});

test("test_delegations_take_the_backend_one_at_a_time", async () => {
  // A second delegation waits until the backend has nothing left to do.
  const live = await _clientDelegationLive(async (live, backend) => {
    await live.feed(
      _transcriptDelta("user", "what's the weather in seattle"),
      _delegationCreated("item_d1"),
      _transcriptDelta("user", "and in boston", { startMs: 2000 }),
      _delegationCreated("item_d2"),
    );

    // Only the first has been sent; the second holds the transcript it was raised on.
    expect(backend.requests.length).toBe(1);

    await backend.send(new BackendOutput({ text: "62 and raining." }), new BackendIdle());
    await _until(() => backend.requests.length === 2);
    expect(
      backend.requests[1]!.startsWith(
        "Voice conversation since the previous delegation:\nUSER: and in boston\n",
      ),
    ).toBe(true);

    // Outputs from here on belong to the second delegation.
    await backend.send(new BackendOutput({ text: "Boston is 55." }), new BackendIdle());
    await _until(() => _commentary(live).length === 2);
  });

  expect(_commentary(live)).toEqual([
    ["item_d1", "62 and raining."],
    ["item_d2", "Boston is 55."],
  ]);
});

test("test_a_reset_starts_the_next_delegation_transcript_afresh", async () => {
  // A new session has no previous delegation for a transcript to run from.
  let requests: string[] = [];
  await _clientDelegationLive(async (live, backend) => {
    await live.feed(
      _transcriptDelta("user", "what's the weather in seattle"),
      _delegationCreated("item_d1"),
    );
    await backend.send(new BackendIdle());
    await live.feed(
      _transcriptDelta("user", "and in boston", { startMs: 2000 }),
      _delegationCreated("item_d2"),
    );
    await _until(() => backend.requests.length === 2);

    // The reset drops the delegation in progress: the backend is detached,
    // which stops its work, and the new connection attaches again.
    await live.service.resetConversation();
    await _until(() => backend.attachments[0]!.detached && backend.attachments.length === 2);

    await live.feed(
      _transcriptDelta("user", "let's start over", { startMs: 4000 }),
      _delegationCreated("item_d3"),
    );
    requests = [...backend.requests];
  });

  expect(requests[0]!.startsWith("Voice conversation so far:")).toBe(true);
  expect(requests[1]!.startsWith("Voice conversation since the previous delegation:")).toBe(true);
  expect(requests[2]!.startsWith("Voice conversation so far:\nUSER: let's start over\n")).toBe(
    true,
  );
});

test("test_client_delegation_failure_is_reported_to_the_model", async () => {
  let requestCount = 0;
  await _clientDelegationLive(async (live, backend) => {
    backend.refusal = "timed out";
    await live.feed(_delegationCreated("item_d1"));

    // The model is told the work failed; the detail goes to the error instead.
    const [delegationId, content] = _commentary(live)[0]!;
    expect(delegationId).toBe("item_d1");
    expect(content).not.toContain("timed out");
    const errors = live.errors();
    expect(errors.length).toBe(1);
    expect(errors[0]!.error).toContain("timed out");

    // The failed delegation is over, so the next one goes out at once.
    backend.refusal = null;
    await live.feed(_delegationCreated("item_d2"));
    requestCount = backend.requests.length;
  });

  expect(requestCount).toBe(1);
});

test("test_a_backend_error_ends_the_delegation_and_starts_the_next", async () => {
  let requests: string[] = [];
  const live = await _clientDelegationLive(async (live, backend) => {
    await live.feed(_delegationCreated("item_d1"), _delegationCreated("item_d2"));
    await backend.send(new BackendError({ error: "the provider is down" }));
    await _until(() => backend.requests.length === 2);

    // Outputs from here on belong to the second delegation.
    await backend.send(new BackendOutput({ text: "Done." }));
    await _until(() => _commentary(live).length === 2);
    requests = [...backend.requests];
  });

  const commentary = _commentary(live);
  expect(commentary.length).toBe(2);
  const [failure, answer] = commentary as [[string, string], [string, string]];
  expect(failure[0]).toBe("item_d1");
  expect(failure[1]).toContain("could not be completed");
  expect(answer).toEqual(["item_d2", "Done."]);
  const errors = live.errors();
  expect(errors.length).toBe(1);
  expect(errors[0]!.error).toContain("the provider is down");
  // Nothing was said, so each request is the instruction alone.
  expect(requests).toEqual([_REPORT_LINE, _REPORT_LINE]);
});

test("test_a_delegation_the_backend_takes_too_long_on_is_abandoned", async () => {
  let attachmentCount = 0;
  const live = await _clientDelegationLive(
    async (live, backend) => {
      await live.feed(_delegationCreated("item_d1"), _delegationCreated("item_d2"));
      await _until(() => backend.requests.length === 2);
      await _until(() => backend.attachments[0]!.detached);
      attachmentCount = backend.attachments.length;
    },
    { timeoutSecs: 0.2 },
  );

  // The session the work was sent on is closed, which stops the backend,
  // and the delegation that was waiting goes out on a new one.
  expect(attachmentCount).toBe(2);
  const appends = live.sent("session.commentary.append");
  expect(appends[0]!.delegation_id).toBe("item_d1");
  expect(appends[0]!.content).toContain("could not be completed");
});

test("test_the_backends_calls_are_reported_without_a_parent", async () => {
  const live = await _clientDelegationLive(async (live, backend) => {
    await live.feed(_delegationCreated("item_d1"));
    await backend.send(
      new BackendToolCall({
        phase: "in_progress",
        functionName: "get_weather",
        toolCallId: "toolu_1",
        arguments: { location: "DC" },
      }),
    );
    await _until(() => live.ofTypes(ExternalFunctionCallInProgressFrame).length > 0);
  });

  const pushed = live.ofTypes(ExternalFunctionCallInProgressFrame);
  expect(pushed.length).toBe(1);
  expect([pushed[0]!.functionName, pushed[0]!.toolCallId]).toEqual(["get_weather", "toolu_1"]);
});

test("test_a_delegation_that_produced_nothing_spoken_still_answers_the_model", async () => {
  // A note is not an answer: the live model holds the conversation until it hears something.
  const live = await _clientDelegationLive(async (live, backend) => {
    await live.feed(_delegationCreated("item_d1"));
    await backend.send(new BackendOutput({ text: "Looking into it.", prefersSpoken: false }));
    await backend.send(new BackendIdle());
    await _until(() => live.sent("session.commentary.append").length > 0);
  });

  const notes = live.sent("session.thinking.append");
  expect(notes.length).toBe(1);
  expect(notes[0]!.content).toBe("Looking into it.");
  const answers = live.sent("session.commentary.append");
  expect(answers.length).toBe(1);
  expect(answers[0]!.delegation_id).toBe("item_d1");
  expect(answers[0]!.content).toContain("without an answer");
});

test("test_long_delegation_results_are_chunked_at_sentence_boundaries", async () => {
  const text = Array.from({ length: 120 }, (_, i) => `Sentence number ${i} is here.`).join(" ");

  const live = await _clientDelegationLive(async (live, backend) => {
    await live.feed(_delegationCreated("item_d1"));
    await backend.send(new BackendOutput({ text, prefersSpoken: true }));
    await _until(
      () =>
        _commentary(live)
          .map(([, c]) => c)
          .join(" ")
          .split("Sentence number").length -
          1 ===
        120,
    );
  });

  const appends = _commentary(live);
  expect(appends.length).toBeGreaterThan(1);
  for (const [, content] of appends) {
    expect(_estimatedTokens(content)).toBeLessThanOrEqual(live_llm.MAX_CONTEXT_APPEND_TOKENS);
    expect(content.endsWith(".")).toBe(true);
  }
});

// ---------------------------------------------------------------------------
// Context appends are split to fit the API's token budget
// ---------------------------------------------------------------------------

/** The commentary appends an opening instruction of `text` is sent as. */
async function _openingAppends(text: string): Promise<string[]> {
  const live = await _live(_makeService(), async (live) => {
    await live.sendContext(new LLMContext({ messages: [{ role: "developer", content: text }] }));
    await live.feed(_sessionStarted());
  });
  return _commentary(live).map(([, content]) => content);
}

// Upstream patches MAX_CONTEXT_APPEND_TOKENS to 100; an exported const can't
// be patched, so these use the real budget (450) with the input scaled to it.
const _BUDGET = live_llm.MAX_CONTEXT_APPEND_TOKENS;

test("test_chunks_split_overlong_sentences_on_whitespace", async () => {
  // Seven characters a word, so the budget runs out part-way through one.
  const words = Array(1800).fill("cloudy").join(" ");
  const chunks = await _openingAppends(words);
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.every((c) => _estimatedTokens(c) <= _BUDGET)).toBe(true);
  expect(chunks.join(" ")).toBe(words);
});

test("test_chunks_keep_cjk_within_the_token_budget", async () => {
  // CJK costs about a token per character, so the same character count buys
  // far fewer of them than Latin script does.
  const text = "天気はどうですか。".repeat(900);
  const chunks = await _openingAppends(text);
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.every((c) => _estimatedTokens(c) <= _BUDGET)).toBe(true);
  expect(chunks.join("").split("天気").length - 1).toBe(900);
});

test("test_chunks_break_cjk_at_full_width_sentence_endings", async () => {
  // Chinese and Japanese put no space after 。！？, so those are boundaries on their own.
  const sentences = [
    "天気はどうですか。",
    "今日は晴れです！",
    "明日は雨ですか？",
    "这是一个测试句子。",
  ];
  const text = Array(225).fill(sentences).flat().join("");
  const chunks = await _openingAppends(text);
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.every((c) => _estimatedTokens(c) <= _BUDGET)).toBe(true);
  expect(chunks.every((c) => /[。！？]$/.test(c))).toBe(true);
  expect(chunks.join("")).toBe(text);
});

test("test_chunks_keep_spaces_between_latin_sentences_next_to_cjk", async () => {
  const text = "First sentence. 第二句话。Third sentence.";
  expect(await _openingAppends(text)).toEqual([text]);
  // Upstream patches the budget to 6 tokens; the same split through the
  // function the service calls with its (unpatchable) budget.
  expect(live_llm._chunkText(text, 6)).toEqual([
    "First sentence.",
    "第二句话。",
    "Third sentence.",
  ]);
});
