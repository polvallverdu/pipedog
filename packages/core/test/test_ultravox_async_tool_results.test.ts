// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_ultravox_async_tool_results.py

/**
 * Ultravox delivers a tool's result once, on the channel its call is on.
 *
 * An async call gets a placeholder `client_tool_result` as soon as Ultravox
 * invokes it, so its actual result has to reach the model as user-side text
 * whether the context holds it as a deferred async message or, when it arrived
 * before the conversation moved on, as an ordinary tool result. A synchronous
 * call's result goes out as the `client_tool_result` itself.
 *
 * The service lives in `@pipedog/ultravox`; it is imported from its source so
 * this core test needs no package dependency on it.
 *
 * Porting note: upstream patches the module's `websocket_client` while the
 * StartFrame is processed; here core's `websocket_service` module is mocked
 * with a `websocketConnect` that hands out the fake socket while a test's
 * `connect` is installed and otherwise defers to the real one.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Event, Queue, waitFor } from "@pipedog/asyncio";
import { SystemClock } from "../src/clocks/system_clock.ts";
import { LLMContextFrame, StartFrame } from "../src/frames/frames.ts";
import * as asyncToolMessages from "../src/processors/aggregators/async_tool_messages.ts";
import { LLMContext } from "../src/processors/aggregators/llm_context.ts";
import {
  FrameDirection,
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "../src/processors/frame_processor.ts";
import type { FunctionCallParams } from "../src/services/llm_service.ts";
import * as websocketService from "../src/services/websocket_service.ts";
import { type BaseTaskManager, TaskManager } from "../src/utils/asyncio/task_manager.ts";

// Stands in for `patch("pipecat.services.ultravox.llm.websocket_client", ...)`.
let patchedConnect: ((url: string) => Promise<unknown>) | null = null;
const realWebsocketConnect = websocketService.websocketConnect;
mock.module("../src/services/websocket_service.ts", () => ({
  ...websocketService,
  websocketConnect: (uri: string, options?: websocketService.WebsocketConnectOptions) =>
    patchedConnect ? patchedConnect(uri) : realWebsocketConnect(uri, options),
}));

const mod = await import("../../ultravox/src/llm.ts");

const RESULT = '{"temperature": 72}';
const ASYNC_RESULT_TEXT = '[Async tool result for tool_call_id=call-1] {"temperature": 72}';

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

/** A tool that keeps running: the tests put its result in the context themselves. */
async function _keepsRunning(_params: FunctionCallParams): Promise<void> {
  await new Event().wait();
}

/** An open Ultravox call that records the messages sent and receives what a test feeds. */
class FakeUltravoxSocket {
  sent: Record<string, any>[] = [];
  #messages = new Queue<string | null>();
  #idle = new Event();

  /** Hand the service a message and wait until it has handled it. */
  async feed(message: Record<string, unknown>): Promise<void> {
    this.#idle.clear();
    this.#messages.putNowait(JSON.stringify(message));
    await waitFor(this.#idle.wait(), 5);
  }

  ofType(messageType: string): Record<string, any>[] {
    return this.sent.filter((m) => m.type === messageType);
  }

  async send(message: string | Uint8Array): Promise<void> {
    if (typeof message === "string") {
      this.sent.push(JSON.parse(message));
    }
  }

  async close(): Promise<void> {
    this.#messages.putNowait(null);
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: async () => {
        if (this.#messages.empty()) {
          this.#idle.set();
        }
        const message = await this.#messages.get();
        if (message === null) {
          return { done: true, value: undefined };
        }
        return { done: false, value: message };
      },
    };
  }
}

// The tests reach into the service's protected members, as upstream does.
type AnyService = any;

describe("TestUltravoxToolResultDelivery", () => {
  let service: AnyService;
  let socket: FakeUltravoxSocket;
  let taskManager: TaskManager;

  beforeEach(async () => {
    service = new mod.UltravoxRealtimeLLMService({
      params: new mod.JoinUrlInputParams({ joinUrl: "wss://ultravox.test/call" }),
    });
    service.registerFunction("get_weather", _keepsRunning, { cancelOnInterruption: false });
    socket = new FakeUltravoxSocket();

    const connect = async (_url: string) => socket;

    taskManager = new TaskManager();
    // A function call reads its resources from the pipeline worker.
    await service.setup(
      frameProcessorSetup(taskManager, {
        pipelineWorker: { appResources: null, workerRunner: null } as any,
      }),
    );
    patchedConnect = connect;
    try {
      await service.processFrame(new StartFrame(), FrameDirection.DOWNSTREAM);
    } finally {
      patchedConnect = null;
    }
  });

  afterEach(async () => {
    await service.cleanup();
    for (const task of [...taskManager.currentTasks()]) {
      await taskManager.cancelTask(task);
    }
  });

  /** Have Ultravox invoke the async tool, which gets its placeholder result at once. */
  async function _invokeAsyncTool(): Promise<void> {
    await socket.feed({
      type: "client_tool_invocation",
      toolName: "get_weather",
      invocationId: "call-1",
      parameters: {},
    });
    const placeholders = socket.ofType("client_tool_result");
    expect(placeholders).toHaveLength(1);
    const [placeholder] = placeholders;
    expect(placeholder!.invocationId).toEqual("call-1");
    socket.sent.length = 0;
  }

  async function _push(context: LLMContext): Promise<void> {
    await service.processFrame(new LLMContextFrame({ context }), FrameDirection.DOWNSTREAM);
  }

  function _toolResult(toolCallId: string, content: string): Record<string, unknown> {
    return { role: "tool", tool_call_id: toolCallId, content };
  }

  test("test_sync_result_is_sent_as_client_tool_result", async () => {
    const context = new LLMContext({ messages: [_toolResult("call-1", RESULT)] as any });

    await _push(context);
    // Delivered once, however often the context is pushed.
    await _push(context);

    expect(socket.sent).toEqual([
      { type: "client_tool_result", invocationId: "call-1", result: RESULT },
    ]);
  });

  test("test_async_result_settled_in_place_is_sent_as_user_text", async () => {
    await _invokeAsyncTool();
    const context = new LLMContext({ messages: [_toolResult("call-1", RESULT)] as any });

    await _push(context);

    expect(socket.sent).toEqual([{ type: "user_text_message", text: ASYNC_RESULT_TEXT }]);
  });

  test("test_deferred_async_result_is_sent_as_user_text", async () => {
    await _invokeAsyncTool();
    const context = new LLMContext({
      messages: [
        asyncToolMessages.buildStartedMessage("call-1"),
        asyncToolMessages.buildFinalResultMessage("call-1", RESULT),
      ],
    });

    await _push(context);

    expect(socket.sent).toEqual([{ type: "user_text_message", text: ASYNC_RESULT_TEXT }]);
  });

  test("test_result_is_delivered_once_across_context_pushes", async () => {
    await _invokeAsyncTool();
    const context = new LLMContext({ messages: [_toolResult("call-1", RESULT)] as any });

    await _push(context);
    await _push(context);

    expect(socket.ofType("user_text_message")).toHaveLength(1);
  });
});
