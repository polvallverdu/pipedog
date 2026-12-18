// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_realtime_tool_result_encoding.py

/**
 * The context aggregator stores tool call results as already JSON-encoded
 * strings. The realtime LLM services must send that string to the API unchanged,
 * not re-encode it with another `json.dumps()` (which would turn
 * `{"temp": 72}` into the string literal `"{\"temp\": 72}"`).
 *
 * Porting notes:
 * - Upstream patches each module's `websocket_connect`; every one of those
 *   modules imports core's `websocketConnect`, so it is replaced with
 *   `mock.module` before the service modules are loaded.
 * - `addAsyncCleanup` maps to a cleanup run in `afterEach`.
 * - `frame_processor_setup` (tests/frame_processor_helpers.py) is ported locally.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Event } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import { LLMContextFrame } from "@pipedog/core/frames/frames";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import {
  FrameDirection,
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import * as websocketService from "@pipedog/core/services/websocket_service";
import { type BaseTaskManager, TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { pyJsonLoads } from "@pipedog/core/utils/py_json";

type Dict = Record<string, any>;

// `patch(f"{module}.websocket_connect", AsyncMock(return_value=socket))`.
let websocketConnectImpl: (...args: any[]) => Promise<unknown> = websocketService.websocketConnect;
mock.module("@pipedog/core/services/websocket_service", () => ({
  ...websocketService,
  websocketConnect: (...args: any[]) => websocketConnectImpl(...args),
}));

// Loaded after the mock is installed; imported by relative path where a
// test-only `workspace:` devDependency can't be published.
const { OpenAIRealtimeLLMService } = await import("../../openai/src/realtime/llm.ts");
const { InworldRealtimeLLMService } = await import("../../inworld/src/realtime/llm.ts");
const { GrokRealtimeLLMService } = await import("../../xai/src/realtime/llm.ts");
const { AzureVoiceLiveLLMService } = await import("../src/voice_live/llm.ts");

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

const ALREADY_ENCODED = '{"temperature": 72}';

/** Stands in for the provider's WebSocket: records what the service sends. */
class FakeRealtimeSocket {
  sent: Dict[] = [];
  readonly #closed = new Event();

  async send(message: string): Promise<void> {
    this.sent.push(pyJsonLoads(message) as Dict);
  }

  async close(): Promise<void> {
    this.#closed.set();
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: async () => {
        await this.#closed.wait();
        return { done: true, value: undefined };
      },
    };
  }
}

/** The checks for each service, which builds its own result events. */
function realtimeToolResultEncodingTests(
  buildService: () => any,
  extraTests?: (sentOutput: (content: string) => Promise<string>) => void,
): void {
  let service: any;
  let socket: FakeRealtimeSocket;
  let context: LLMContext;

  async function pushContext(): Promise<void> {
    await service.processFrame(new LLMContextFrame({ context }), FrameDirection.DOWNSTREAM);
  }

  /** The output the service sends for a tool result the context records. */
  async function sentOutput(content: string): Promise<string> {
    context.addMessage({ role: "tool", tool_call_id: "call_123", content });
    await pushContext();
    const items = socket.sent
      .filter((e) => e.item?.type === "function_call_output")
      .map((e) => e.item);
    expect(items.length).toBe(1);
    const [item] = items;
    expect(item.call_id).toBe("call_123");
    return item.output;
  }

  beforeEach(async () => {
    service = buildService();
    socket = new FakeRealtimeSocket();
    websocketConnectImpl = mock(async () => socket);
    try {
      await service.setup(frameProcessorSetup(new TaskManager()));
    } finally {
      websocketConnectImpl = websocketService.websocketConnect;
    }
    context = new LLMContext();
    await pushContext();
  });

  afterEach(async () => {
    await service.cleanup();
  });

  test("test_send_tool_result_passes_through_pre_encoded_json", async () => {
    expect(await sentOutput(ALREADY_ENCODED)).toEqual(ALREADY_ENCODED);
  });

  extraTests?.((content) => sentOutput(content));
}

describe("TestOpenAIRealtimeToolResultEncoding", () => {
  realtimeToolResultEncodingTests(
    () => new OpenAIRealtimeLLMService({ apiKey: "test" }),
    (sentOutput) => {
      test("test_send_tool_result_preserves_completed_sentinel", async () => {
        expect(await sentOutput("COMPLETED")).toEqual("COMPLETED");
      });
    },
  );
});

describe("TestInworldRealtimeToolResultEncoding", () => {
  realtimeToolResultEncodingTests(() => new InworldRealtimeLLMService({ apiKey: "test" }));
});

describe("TestAzureVoiceLiveToolResultEncoding", () => {
  realtimeToolResultEncodingTests(
    () =>
      new AzureVoiceLiveLLMService({
        endpoint: "https://my-resource.services.ai.azure.com",
        apiKey: "test",
      }),
  );
});

describe("TestXAIRealtimeToolResultEncoding", () => {
  realtimeToolResultEncodingTests(() => new GrokRealtimeLLMService({ apiKey: "test" }));
});
