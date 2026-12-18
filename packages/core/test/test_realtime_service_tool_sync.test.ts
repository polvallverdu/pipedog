// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_realtime_service_tool_sync.py

/**
 * Realtime services auto-register handlers from their service-configured tools.
 *
 * Some realtime services also accept tools configured directly on the service —
 * flat (Gemini Live `tools`, AWS Nova Sonic `tools`, Ultravox
 * `oneShotSelectedTools`) or nested (the OpenAI/Grok/Inworld realtime
 * `sessionProperties.tools`) — as an alternative to advertising them through
 * the `LLMContext`. The base service falls back to
 * `LLMService._serviceTools()` when the context advertises no tools, so a
 * handler bundled on a service-configured `FunctionSchema` (or a direct
 * function) registers without a separate `registerFunction` call, mirroring how
 * the base service syncs from the context's tools on every `LLMContextFrame`.
 *
 * Each service is set up against a fake of its provider's connection.
 * Upstream imports each service with `pytest.importorskip` (per service) so a
 * provider whose optional dependencies aren't installed is skipped. Here each
 * module is loaded with a dynamic import; while a module is unported its tests
 * are `test.todo` naming it.
 *
 * Porting notes:
 * - Upstream patches each WebSocket service module's `websocket_connect`; here
 *   core's `websocketConnect` is replaced with `mock.module`, which every one
 *   of those modules imports.
 * - Upstream patches Gemini Live's `Client` and subclasses Nova Sonic to
 *   override `create_client`; here both services are subclassed to override
 *   `createClient()` with a fake client.
 * - `addAsyncCleanup` maps to a cleanup list run in `afterEach`.
 * - `frame_processor_setup` (tests/frame_processor_helpers.py) is ported locally.
 */

import { afterEach, describe, expect, mock, test } from "bun:test";
import { Event, Queue, waitFor } from "@pipedog/asyncio";
import { toolOptions } from "../src/adapters/llm/schemas/direct_function.ts";
import { FunctionSchema } from "../src/adapters/llm/schemas/function_schema.ts";
import { ToolsSchema } from "../src/adapters/llm/schemas/tools_schema.ts";
import { SystemClock } from "../src/clocks/system_clock.ts";
import { FunctionCallFromLLM, LLMContextFrame } from "../src/frames/frames.ts";
import { LLMContext } from "../src/processors/aggregators/llm_context.ts";
import {
  FrameDirection,
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "../src/processors/frame_processor.ts";
import type { FunctionCallParams, FunctionCallRegistryItem } from "../src/services/llm_service.ts";
import * as websocketService from "../src/services/websocket_service.ts";
import { type BaseTaskManager, TaskManager } from "../src/utils/asyncio/task_manager.ts";
import { pyJsonDumps, pyJsonLoads } from "../src/utils/py_json.ts";

// The service modules live in their own packages.
type AnyModule = any;
type AnyService = any;
type Dict = Record<string, any>;

// `patch(f"{module}.websocket_connect", ...)`: every WebSocket service module
// imports core's `websocketConnect`, so it is replaced here and delegates to
// whatever connect the running test installs.
let websocketConnectImpl: (...args: any[]) => Promise<unknown> = websocketService.websocketConnect;
mock.module("@pipedog/core/services/websocket_service", () => ({
  ...websocketService,
  websocketConnect: (...args: any[]) => websocketConnectImpl(...args),
}));

/** pytest.importorskip: the module, or null when it can't be loaded (unported). */
async function importOrSkip(path: string): Promise<AnyModule | null> {
  try {
    return await import(path);
  } catch {
    return null;
  }
}

const MODULES = {
  openAiRealtimeAdapter: {
    name: "pipecat.adapters.llm.services.open_ai_realtime_adapter",
    path: "../../openai/src/open_ai_realtime_adapter.ts",
  },
  geminiLive: {
    name: "pipecat.services.google.gemini_live.llm",
    path: "../../google/src/gemini_live/llm.ts",
  },
  novaSonic: {
    name: "pipecat.services.aws.nova_sonic.llm",
    path: "../../aws/src/nova_sonic/llm.ts",
  },
  ultravox: {
    name: "pipecat.services.ultravox.llm",
    path: "../../ultravox/src/llm.ts",
  },
  openaiRealtime: {
    name: "pipecat.services.openai.realtime.llm",
    path: "../../openai/src/realtime/llm.ts",
  },
  openaiRealtimeEvents: {
    name: "pipecat.services.openai.realtime.events",
    path: "../../openai/src/realtime/events.ts",
  },
  grokRealtime: {
    name: "pipecat.services.xai.realtime.llm",
    path: "../../xai/src/realtime/llm.ts",
  },
  grokRealtimeEvents: {
    name: "pipecat.services.xai.realtime.events",
    path: "../../xai/src/realtime/events.ts",
  },
  azureVoiceLive: {
    name: "pipecat.services.azure.voice_live.llm",
    path: "../../azure/src/voice_live/llm.ts",
  },
  azureVoiceLiveEvents: {
    name: "pipecat.services.azure.voice_live.events",
    path: "../../azure/src/voice_live/events.ts",
  },
  inworldRealtime: {
    name: "pipecat.services.inworld.realtime.llm",
    path: "../../inworld/src/realtime/llm.ts",
  },
  inworldRealtimeEvents: {
    name: "pipecat.services.inworld.realtime.events",
    path: "../../inworld/src/realtime/events.ts",
  },
} as const;

type ModuleKey = keyof typeof MODULES;

const loaded: Partial<Record<ModuleKey, AnyModule | null>> = {};
for (const key of Object.keys(MODULES) as ModuleKey[]) {
  loaded[key] = await importOrSkip(MODULES[key].path);
}

/** A `test` when all the modules loaded, else a `test.todo` naming the missing ones. */
function testWith(keys: readonly ModuleKey[], name: string, fn: () => Promise<void>): void {
  const missing = keys.filter((k) => !loaded[k]);
  if (missing.length > 0) {
    const names = missing.map((k) => `${MODULES[k].name} (packages/${MODULES[k].path.slice(6)})`);
    test.todo(`${name} — unported module: ${names.join(", ")}`, fn);
  } else {
    test(name, fn);
  }
}

// `self.addAsyncCleanup(...)`: run after each test, last added first.
const cleanups: (() => Promise<void>)[] = [];
function addAsyncCleanup(fn: () => Promise<void>): void {
  cleanups.push(fn);
}
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  websocketConnectImpl = websocketService.websocketConnect;
});

/** Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`. */
function frameProcessorSetup(
  taskManager: BaseTaskManager | null = null,
  options: Partial<FrameProcessorSetupOptions> = {},
): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    ...options,
    taskManager: taskManager as BaseTaskManager,
  });
}

/** A sample handler bundled on a FunctionSchema. */
async function sample_handler(params: FunctionCallParams): Promise<void> {
  await params.resultCallback({});
}

/** A sample async (non-interruptible) handler. */
const sample_async_handler = toolOptions({ cancelOnInterruption: false })(
  async function sample_async_handler(params: FunctionCallParams): Promise<void> {
    await params.resultCallback({});
  },
);

function _sampleSchema(handler: (params: FunctionCallParams) => Promise<void>): FunctionSchema {
  return new FunctionSchema({
    name: "sample",
    description: "A sample tool.",
    properties: {},
    required: [],
    handler,
  });
}

function _tools(handler: (params: FunctionCallParams) => Promise<void>): ToolsSchema {
  return new ToolsSchema({ standardTools: [_sampleSchema(handler)] });
}

function _names(tools: any[]): Set<string> {
  return new Set(tools.map((t) => t.name || t.function.name));
}

function _delegateSchema(): FunctionSchema {
  return new FunctionSchema({
    name: "delegate",
    description: "Delegate.",
    properties: {},
    required: [],
  });
}

/** Hand the service a context frame, which syncs its handlers to the tools advertised. */
async function _advertise(service: AnyService, context: LLMContext): Promise<void> {
  await service.processFrame(new LLMContextFrame({ context }), FrameDirection.DOWNSTREAM);
}

/**
 * The registry item a call to `functionName` runs with.
 *
 * Starts the call, reads it from the calls in flight and cancels it before
 * its handler runs.
 */
async function _registration(
  service: AnyService,
  functionName: string,
): Promise<FunctionCallRegistryItem> {
  await service.runFunctionCalls([
    new FunctionCallFromLLM({
      functionName,
      toolCallId: "probe",
      arguments: {},
      context: new LLMContext(),
    }),
  ]);
  const calls = service.runningFunctionCalls();
  expect(calls.length).toBe(1);
  const [call] = calls;
  await service.cancelFunctionCalls();
  return call.registryItem;
}

/**
 * Stands in for a realtime WebSocket.
 *
 * Records what the service sends and hands it the server events a test
 * feeds, one at a time.
 */
class FakeRealtimeSocket {
  sent: Dict[] = [];
  readonly #events = new Queue<string | null>();
  readonly #idle = new Event();

  /** Hand the service a server event and wait until it has handled it. */
  async feed(event: Dict): Promise<void> {
    this.#idle.clear();
    this.#events.putNowait(pyJsonDumps(event));
    await waitFor(this.#idle.wait(), 5);
  }

  sessionUpdates(): Dict[] {
    return this.sent.filter((e) => e.type === "session.update").map((e) => e.session);
  }

  async send(message: string): Promise<void> {
    this.sent.push(pyJsonLoads(message) as Dict);
  }

  async close(): Promise<void> {
    this.#events.putNowait(null);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<string> {
    while (true) {
      if (this.#events.empty()) {
        this.#idle.set();
      }
      const message = await this.#events.get();
      if (message === null) {
        return;
      }
      yield message;
    }
  }
}

/**
 * A service under test: `build(tools)` builds the service with the given
 * tools (a `ToolsSchema`, a plain list of standard tools, or null) wired into
 * its tool parameter, and `setUp(service)` sets it up against a fake
 * connection.
 */
interface ServiceHarness {
  build(tools: unknown): AnyService;
  setUp(service: AnyService): Promise<void>;
}

async function _service(harness: ServiceHarness, tools: unknown): Promise<AnyService> {
  const service = harness.build(tools);
  await harness.setUp(service);
  return service;
}

/** Shared cases for services that auto-register their service-configured tools. */
function _serviceToolSyncTests(keys: readonly ModuleKey[], harness: ServiceHarness): void {
  testWith(keys, "test_service_schema_handler_registers", async () => {
    const service = await _service(harness, _tools(sample_handler));
    // An empty context (NOT_GIVEN tools) falls back to the service tools.
    await _advertise(service, new LLMContext());
    expect(service.hasFunction("sample")).toBe(true);
  });

  testWith(keys, "test_service_tool_list_registers", async () => {
    // The tool parameter accepts a plain list of standard tools, not just a
    // ToolsSchema; the handler still auto-registers.
    const service = await _service(harness, [_sampleSchema(sample_handler)]);
    await _advertise(service, new LLMContext());
    expect(service.hasFunction("sample")).toBe(true);
  });

  testWith(keys, "test_service_async_tool_option_honored", async () => {
    const service = await _service(harness, _tools(sample_async_handler));
    await _advertise(service, new LLMContext());
    expect((await _registration(service, "sample")).cancelOnInterruption).toBe(false);
  });

  testWith(keys, "test_no_service_tools_is_safe", async () => {
    const service = await _service(harness, null);
    await _advertise(service, new LLMContext());
    expect(service.hasFunction("sample")).toBe(false);
  });
}

/**
 * Sets a service up against a fake WebSocket.
 *
 * `socket` is the fake the last `setUp` connected the service to.
 */
class WebSocketServiceHarness implements ServiceHarness {
  socket!: FakeRealtimeSocket;

  constructor(readonly build: (tools: unknown) => AnyService) {}

  async setUp(service: AnyService): Promise<void> {
    const socket = new FakeRealtimeSocket();
    this.socket = socket;
    websocketConnectImpl = mock(async () => socket);
    try {
      await service.setup(frameProcessorSetup(new TaskManager()));
    } finally {
      websocketConnectImpl = websocketService.websocketConnect;
    }
    addAsyncCleanup(() => service.cleanup());
  }
}

/**
 * Regression cases for services that send a `session.update`.
 *
 * These services (OpenAI/Grok/Inworld realtime) convert their
 * `sessionProperties.tools` from a `ToolsSchema` to the provider's list
 * form when building a `session.update`. That conversion must happen on a
 * copy: mutating the stored `sessionProperties` would leave `tools` a
 * list, so the next `_serviceTools()` fallback no longer recognizes it
 * and the bundled handler silently stops registering.
 *
 * `sessionUpdateEvent` is the server event that has the service send its
 * first `session.update`.
 */
function _sessionUpdateToolPreservationTests(
  keys: readonly ModuleKey[],
  harness: WebSocketServiceHarness,
  sessionUpdateEvent: Dict,
): void {
  _serviceToolSyncTests(keys, harness);

  testWith(keys, "test_send_session_update_preserves_service_tools", async () => {
    const service = await _service(harness, _tools(sample_handler));
    // Mirrors reality: the server's first event triggers a session.update
    // before the first (empty) context frame arrives.
    await harness.socket.feed(sessionUpdateEvent);
    expect(harness.socket.sessionUpdates().length).toBe(1);
    // The stored ToolsSchema survives, so the empty-context fallback still
    // finds and registers the handler.
    expect(service.settings.sessionProperties.tools).toBeInstanceOf(ToolsSchema);
    await _advertise(service, new LLMContext());
    expect(service.hasFunction("sample")).toBe(true);
  });

  testWith(keys, "test_built_in_tools_join_the_service_tools", async () => {
    const service = await _service(harness, _tools(sample_handler));
    service.getLlmAdapter().builtinTools.delegate = _delegateSchema();
    await _advertise(service, new LLMContext());

    await harness.socket.feed(sessionUpdateEvent);

    const updates = harness.socket.sessionUpdates();
    expect(updates.length).toBe(1);
    const [session] = updates;
    expect(_names(session!.tools)).toEqual(new Set(["sample", "delegate"]));
  });

  testWith(keys, "test_built_in_tools_are_sent_when_the_service_has_none", async () => {
    const service = await _service(harness, null);
    service.getLlmAdapter().builtinTools.delegate = _delegateSchema();
    await _advertise(service, new LLMContext());

    await harness.socket.feed(sessionUpdateEvent);

    const updates = harness.socket.sessionUpdates();
    expect(updates.length).toBe(1);
    const [session] = updates;
    expect(_names(session!.tools)).toEqual(new Set(["delegate"]));
  });

  testWith(keys, "test_session_properties_normalizes_tool_list", async () => {
    // A plain list passed to SessionProperties.tools is normalized to a
    // ToolsSchema by the field validator.
    const service = harness.build([_sampleSchema(sample_handler)]);
    expect(service.settings.sessionProperties.tools).toBeInstanceOf(ToolsSchema);
  });
}

describe("TestRealtimeSessionTools", () => {
  // The tool set a realtime adapter settles for a session.
  testWith(
    ["openAiRealtimeAdapter"],
    "test_the_contexts_own_tools_win_and_built_ins_ride_along",
    async () => {
      const mod = loaded.openAiRealtimeAdapter;
      const adapter = new mod.OpenAIRealtimeLLMAdapter();
      adapter.builtinTools.delegate = _delegateSchema();
      const fromContext = new ToolsSchema({
        standardTools: [
          new FunctionSchema({
            name: "from_context",
            description: "c",
            properties: {},
            required: [],
          }),
        ],
      });
      const serviceTools = _tools(sample_handler);

      async function tools(context: LLMContext, serviceTools: ToolsSchema | null) {
        const params = await adapter.getLlmInvocationParams(context, { serviceTools });
        return _names(params.tools);
      }

      expect(await tools(new LLMContext({ tools: fromContext }), serviceTools)).toEqual(
        new Set(["from_context", "delegate"]),
      );
      expect(await tools(new LLMContext(), serviceTools)).toEqual(new Set(["sample", "delegate"]));
      expect(await tools(new LLMContext(), null)).toEqual(new Set(["delegate"]));
      const bare = await new mod.OpenAIRealtimeLLMAdapter().getLlmInvocationParams(
        new LLMContext(),
      );
      expect(bare.tools).toEqual([]);
    },
  );
});

const SESSION_CREATED: Dict = { type: "session.created", event_id: "ev_session", session: {} };

/** Stands in for a Gemini Live session that receives nothing. */
class _FakeLiveSession {
  close(): void {}
}

describe("TestGeminiLiveServiceToolSync", () => {
  const keys = ["geminiLive"] as const;
  const harness: ServiceHarness = {
    build(tools) {
      const mod = loaded.geminiLive;
      // Upstream patches the module's `Client`; the fake client's
      // `live.connect` opens a session that receives nothing.
      class FakeClientGeminiLive extends mod.GeminiLiveLLMService {
        override createClient(): void {
          (this as AnyService)._client = {
            live: {
              connect: async (_options: { model: string; config: unknown }) =>
                new _FakeLiveSession(),
            },
          };
        }
      }
      return new FakeClientGeminiLive({ apiKey: "test-key", tools });
    },
    async setUp(service) {
      await service.setup(frameProcessorSetup(new TaskManager()));
      addAsyncCleanup(() => service.cleanup());
    },
  };

  _serviceToolSyncTests(keys, harness);

  testWith(keys, "test_raw_dict_service_tools_register_nothing", async () => {
    // Gemini accepts provider-native dict tools, which carry no handler.
    const service = await _service(harness, [
      { function_declarations: [{ name: "native", description: "d" }] },
    ]);
    await _advertise(service, new LLMContext());
    expect(service.hasFunction("native")).toBe(false);
  });

  testWith(keys, "test_context_tools_take_precedence", async () => {
    const service = await _service(
      harness,
      new ToolsSchema({
        standardTools: [
          new FunctionSchema({
            name: "from_init",
            description: "d",
            properties: {},
            required: [],
            handler: sample_handler,
          }),
        ],
      }),
    );
    // When the context advertises tools, the service tools aren't used.
    await _advertise(
      service,
      new LLMContext({
        tools: new ToolsSchema({
          standardTools: [
            new FunctionSchema({
              name: "from_context",
              description: "d",
              properties: {},
              required: [],
              handler: sample_handler,
            }),
          ],
        }),
      }),
    );
    expect(service.hasFunction("from_context")).toBe(true);
    expect(service.hasFunction("from_init")).toBe(false);
  });
});

describe("TestAWSNovaSonicServiceToolSync", () => {
  const harness: ServiceHarness = {
    build(tools) {
      const mod = loaded.novaSonic;

      const stream = {
        send: mock(async (_payload: Uint8Array) => {}),
        // The output never arrives.
        receive: async (): Promise<Uint8Array | null> => {
          await new Event().wait();
          return null;
        },
        closeInput: mock(async () => {}),
        close: mock(async () => {}),
      };

      class FakeStreamNovaSonic extends mod.AWSNovaSonicLLMService {
        override createClient() {
          return { invokeModelWithBidirectionalStream: mock(async () => stream) };
        }
      }

      return new FakeStreamNovaSonic({
        secretAccessKey: "test",
        accessKeyId: "test",
        region: "us-east-1",
        tools,
      });
    },
    async setUp(service) {
      const taskManager = new TaskManager();
      await service.setup(frameProcessorSetup(taskManager));
      // Cancel the service's tasks rather than disconnect, which pauses for a
      // second to let the stream close.
      addAsyncCleanup(async () => {
        for (const task of taskManager.currentTasks()) {
          await taskManager.cancelTask(task);
        }
      });
    },
  };
  _serviceToolSyncTests(["novaSonic"], harness);
});

describe("TestUltravoxServiceToolSync", () => {
  _serviceToolSyncTests(["ultravox"], {
    build(tools) {
      const mod = loaded.ultravox;
      return new mod.UltravoxRealtimeLLMService({
        params: new mod.OneShotInputParams({ apiKey: "test-key", systemPrompt: "test" }),
        oneShotSelectedTools: tools,
      });
    },
    async setUp(service) {
      // Ultravox connects at start, so setting it up opens no connection.
      await service.setup(frameProcessorSetup(new TaskManager()));
      addAsyncCleanup(() => service.cleanup());
    },
  });
});

describe("TestOpenAIRealtimeServiceToolSync", () => {
  const keys = ["openaiRealtime", "openaiRealtimeEvents"] as const;
  const harness = new WebSocketServiceHarness((tools) => {
    const mod = loaded.openaiRealtime;
    const events = loaded.openaiRealtimeEvents;
    const sp = new events.SessionProperties({ tools });
    return new mod.OpenAIRealtimeLLMService({
      apiKey: "test-key",
      settings: new mod.OpenAIRealtimeLLMService.Settings({ sessionProperties: sp }),
    });
  });
  _sessionUpdateToolPreservationTests(keys, harness, SESSION_CREATED);
});

describe("TestGrokRealtimeServiceToolSync", () => {
  const keys = ["grokRealtime", "grokRealtimeEvents"] as const;
  const harness = new WebSocketServiceHarness((tools) => {
    const mod = loaded.grokRealtime;
    const events = loaded.grokRealtimeEvents;
    const sp = new events.SessionProperties({ tools });
    return new mod.GrokRealtimeLLMService({
      apiKey: "test-key",
      settings: new mod.GrokRealtimeLLMService.Settings({ sessionProperties: sp }),
    });
  });
  // Grok configures the session once the conversation is created.
  _sessionUpdateToolPreservationTests(keys, harness, {
    type: "conversation.created",
    event_id: "ev_conversation",
    conversation: { id: "conv_1", object: "realtime.conversation" },
  });
});

describe("TestAzureVoiceLiveServiceToolSync", () => {
  const keys = ["azureVoiceLive", "azureVoiceLiveEvents"] as const;
  const harness = new WebSocketServiceHarness((tools) => {
    const mod = loaded.azureVoiceLive;
    const events = loaded.azureVoiceLiveEvents;
    const sp = new events.SessionProperties({ tools });
    return new mod.AzureVoiceLiveLLMService({
      endpoint: "https://my-resource.services.ai.azure.com",
      apiKey: "test-key",
      settings: new mod.AzureVoiceLiveLLMService.Settings({ sessionProperties: sp }),
    });
  });
  _sessionUpdateToolPreservationTests(keys, harness, SESSION_CREATED);
});

describe("TestInworldRealtimeServiceToolSync", () => {
  const keys = ["inworldRealtime", "inworldRealtimeEvents"] as const;
  const _build = (tools: unknown, providerData: unknown = null): AnyService => {
    const mod = loaded.inworldRealtime;
    const events = loaded.inworldRealtimeEvents;
    const sp = new events.SessionProperties({ tools, providerData });
    return new mod.InworldRealtimeLLMService({
      apiKey: "test-key",
      settings: new mod.InworldRealtimeLLMService.Settings({ sessionProperties: sp }),
    });
  };
  const harness = new WebSocketServiceHarness((tools) => _build(tools));
  _sessionUpdateToolPreservationTests(keys, harness, SESSION_CREATED);

  testWith(keys, "test_session_update_serializes_provider_data", async () => {
    const providerData = { stt: { voice_profile: true } };
    const service = _build(null, providerData);
    await harness.setUp(service);

    await harness.socket.feed(SESSION_CREATED);

    const updates = harness.socket.sessionUpdates();
    expect(updates.length).toBe(1);
    const [session] = updates;
    expect(session).not.toHaveProperty("provider_data");
    expect(session!.providerData).toEqual({
      stt: { voice_profile: true },
      metadata: { sdk: "pipecat-realtime" },
      auto_tool_response: false,
    });
    expect(service.settings.sessionProperties.providerData).toEqual(providerData);
  });
});
