// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_openai_responses_cleanup.py

/**
 * Tests for OpenAI Responses API LLM client teardown.
 *
 * Porting notes:
 * - DIVERGENCE: the OpenAI JS SDK client is fetch based; it has no `close()`
 *   and no `is_closed()`, so the Responses services do not close it on
 *   `cleanup()`. The upstream assertions on `is_closed()` cannot be ported:
 *   those tests are skipped, and the parts that do apply (the WebSocket is
 *   closed, the tool cleanup hook runs, repeated cleanup is safe) are covered
 *   by the `[applicable]` tests below.
 */

import { describe, expect, test } from "bun:test";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import { FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
// Perplexity depends on this package, so it is imported by path, not as a dependency.
import { PerplexityAgentHttpLLMService } from "../../perplexity/src/llm.ts";
import { OpenAIResponsesHttpLLMService, OpenAIResponsesLLMService } from "../src/responses/llm.ts";

type Any = any;

function frameProcessorSetup(taskManager: TaskManager): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    taskManager,
  });
}

describe("TestOpenAIResponsesCleanup", () => {
  for (const [name, _cls] of [
    ["OpenAIResponsesLLMService", OpenAIResponsesLLMService],
    ["OpenAIResponsesHttpLLMService", OpenAIResponsesHttpLLMService],
    ["PerplexityAgentHttpLLMService", PerplexityAgentHttpLLMService],
  ] as const) {
    // DIVERGENCE: the JS SDK client has no close()/is_closed().
    test.skip(`test_cleanup_closes_responses_client[${name}]`, () => {});

    test(`test_cleanup_closes_responses_client[${name}] [applicable]`, async () => {
      const service = new _cls({ apiKey: "test-key" });
      await service.cleanup();
      await service.cleanup();
    });
  }

  // DIVERGENCE: asserts `client.is_closed()`, which the JS SDK client lacks.
  test.skip("test_websocket_cleanup_disconnects_websocket_and_closes_client", () => {});

  test("test_websocket_cleanup_disconnects_websocket [applicable]", async () => {
    const service: Any = new OpenAIResponsesLLMService({ apiKey: "test-key" });
    const websocket = {
      closed: false,
      async close() {
        this.closed = true;
      },
    };
    const opened: Any[] = [];
    // `fake_responses_websocket()`: the service opens its connections
    // through `_websocketConnect`.
    service._websocketConnect = async () => {
      opened.push(websocket);
      return websocket;
    };
    await service.setup(frameProcessorSetup(new TaskManager()));
    expect(opened).toEqual([websocket]);
    await service.cleanup();
    expect(websocket.closed).toBe(true);
  });

  // DIVERGENCE: asserts `client.is_closed()`, which the JS SDK client lacks.
  test.skip("test_cleanup_runs_registered_tool_cleanup_before_closing_client", () => {});

  test("test_cleanup_runs_registered_tool_cleanup [applicable]", async () => {
    const service = new OpenAIResponsesHttpLLMService({ apiKey: "test-key" });
    let calls = 0;
    const handler: Any = async (_params: unknown) => {};
    handler._pipecatCleanup = async () => {
      calls += 1;
    };
    service.registerFunction("test_tool", handler);
    await service.cleanup();
    expect(calls).toBe(1);
  });
});
