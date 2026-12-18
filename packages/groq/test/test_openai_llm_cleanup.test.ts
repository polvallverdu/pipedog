// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_openai_llm_cleanup.py

/**
 * Tests for OpenAI-compatible LLM client teardown.
 *
 * Porting notes:
 * - DIVERGENCE: the OpenAI JS SDK client is fetch based; it has no `close()`
 *   and no `is_closed()`, so `BaseOpenAILLMService.cleanup()` does not close
 *   it (see packages/openai/src/base_llm.ts). The two upstream tests assert on
 *   `is_closed()` and are skipped. `test_cleanup_runs_registered_tool_cleanup`
 *   covers the part that does apply: the tool cleanup hook runs.
 */

import { describe, expect, test } from "bun:test";
import { OpenAILLMService } from "@pipedog/openai/llm";
import { GroqLLMService } from "../src/llm.ts";

describe("TestOpenAILLMCleanup", () => {
  for (const [name, _cls] of [
    ["OpenAILLMService", OpenAILLMService],
    ["GroqLLMService", GroqLLMService],
  ] as const) {
    // DIVERGENCE: the JS SDK client has no close()/is_closed().
    test.skip(`test_cleanup_closes_openai_compatible_client[${name}]`, () => {});
  }

  // DIVERGENCE: asserts `client.is_closed()`, which the JS SDK client lacks.
  test.skip("test_cleanup_runs_registered_tool_cleanup_before_closing_client", () => {});

  test("test_cleanup_runs_registered_tool_cleanup", async () => {
    const service = new OpenAILLMService({ apiKey: "test-key" });
    let calls = 0;
    const handler: any = async (_params: unknown) => {};
    // The hook MCPClient sets on the tool handlers it registers.
    handler._pipecatCleanup = async () => {
      calls += 1;
    };
    service.registerFunction("test_tool", handler);
    await service.cleanup();
    expect(calls).toBe(1);
  });
});
