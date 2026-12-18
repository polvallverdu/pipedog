// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_llm_token_usage_totals.py

/**
 * Tests that `LLMTokenUsage.totalTokens` counts cached input tokens.
 *
 * Anthropic and Bedrock report cache reads and cache writes alongside an input count
 * that excludes them, so their totals are summed from all four component counts. On
 * services whose provider supplies the total, cached tokens are already inside it, so
 * `totalTokens` carries the same meaning everywhere.
 *
 * PORTING NOTES:
 * - `AWSBedrockLLMService` is imported by relative path from `@pipedog/aws`, which
 *   this package does not depend on.
 * - The Anthropic client and Bedrock `_createClient` are replaced by fakes; upstream
 *   patches `aiobotocore.session.get_session`.
 * - `AsyncMock` -> `mock(async () => {})` assigned on the instance.
 */

import { describe, expect, mock, test } from "bun:test";
import { LLMContextFrame } from "@pipedog/core/frames/frames";
import type { LLMTokenUsage } from "@pipedog/core/metrics/metrics";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { runTest } from "@pipedog/core/tests/utils";
import { AWSBedrockLLMService } from "../../aws/src/llm.ts";
import { AnthropicLLMService } from "../src/llm.ts";

type Internals = any;

async function* _stream(...events: unknown[]): AsyncGenerator<unknown> {
  for (const event of events) yield event;
}

/** Run one inference through the service, with its usage reports recorded. */
async function _runTurn(service: Internals): Promise<void> {
  service.startLlmUsageMetrics = mock(async (_tokens: LLMTokenUsage) => {});
  const context = new LLMContext({ messages: [{ role: "user", content: "Hello" }] });
  await runTest(service, { framesToSend: [new LLMContextFrame({ context })] });
}

/** An Anthropic service that has streamed one reply reporting these counts. */
async function _anthropicUsage(options: {
  promptTokens: number;
  completionTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
}): Promise<Internals> {
  const usage = {
    input_tokens: options.promptTokens,
    output_tokens: options.completionTokens,
    cache_creation_input_tokens: options.cacheCreationInputTokens,
    cache_read_input_tokens: options.cacheReadInputTokens,
  };
  const client = {
    beta: {
      messages: {
        create: async () => _stream({ type: "message_start", message: { usage } }),
      },
    },
  };
  const service = new AnthropicLLMService({ apiKey: "test-key", client }) as Internals;
  await _runTurn(service);
  return service;
}

/** A Bedrock service that has streamed one reply reporting these counts. */
async function _bedrockUsage(options: {
  promptTokens: number;
  completionTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}): Promise<Internals> {
  const client = {
    converseStream: async () => ({
      stream: _stream({
        metadata: {
          usage: {
            inputTokens: options.promptTokens,
            outputTokens: options.completionTokens,
            cacheReadInputTokens: options.cacheReadInputTokens,
            cacheWriteInputTokens: options.cacheCreationInputTokens,
          },
        },
      }),
    }),
  };
  const service = new AWSBedrockLLMService({
    awsAccessKey: "test-key",
    awsSecretKey: "test-secret",
    awsRegion: "us-east-1",
    settings: new AWSBedrockLLMService.Settings({
      model: "us.anthropic.claude-sonnet-4-20250514-v1:0",
    }),
  }) as Internals;
  service._createClient = () => client;
  await _runTurn(service);
  return service;
}

/** The single LLMTokenUsage handed to startLlmUsageMetrics. */
function _reported(service: Internals): LLMTokenUsage {
  expect(service.startLlmUsageMetrics).toHaveBeenCalledTimes(1);
  return service.startLlmUsageMetrics.mock.calls[0][0];
}

/** Anthropic totals cover the cache reads and writes reported beside the input count. */
describe("TestAnthropicTotals", () => {
  test("test_cached_reads_are_counted_in_the_total", async () => {
    // A turn billed for 2100 input tokens, only 100 of them uncached.
    const service = await _anthropicUsage({
      promptTokens: 100,
      completionTokens: 50,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 2000,
    });
    const usage = _reported(service);
    expect(usage.totalTokens).toBe(2150);
  });

  test("test_cache_creation_is_counted_in_the_total", async () => {
    // Writing the cache is billed too, and at a premium.
    const service = await _anthropicUsage({
      promptTokens: 100,
      completionTokens: 50,
      cacheCreationInputTokens: 1500,
      cacheReadInputTokens: 0,
    });
    expect(_reported(service).totalTokens).toBe(1650);
  });

  test("test_the_components_are_reported_separately", async () => {
    // The total is the gross figure, so the breakdown stays available beside it.
    const service = await _anthropicUsage({
      promptTokens: 100,
      completionTokens: 50,
      cacheCreationInputTokens: 300,
      cacheReadInputTokens: 2000,
    });
    const usage = _reported(service);
    expect(usage.promptTokens).toBe(100);
    expect(usage.cacheReadInputTokens).toBe(2000);
    expect(usage.cacheCreationInputTokens).toBe(300);
    expect(usage.totalTokens).toBe(2450);
  });

  test("test_an_uncached_turn_counts_input_plus_output", async () => {
    // With no cache activity the total is just the input and output counts.
    const service = await _anthropicUsage({
      promptTokens: 100,
      completionTokens: 50,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
    });
    expect(_reported(service).totalTokens).toBe(150);
  });
});

/** Bedrock reports inputTokens net of the cache, so its totals are summed the same way. */
describe("TestBedrockTotals", () => {
  test("test_cached_reads_are_counted_in_the_total", async () => {
    // A turn carrying both cache reads and cache writes.
    const service = await _bedrockUsage({
      promptTokens: 100,
      completionTokens: 50,
      cacheReadInputTokens: 2000,
      cacheCreationInputTokens: 300,
    });
    expect(_reported(service).totalTokens).toBe(2450);
  });

  test("test_a_cache_only_report_is_not_dropped", async () => {
    // Cache activity alone is enough to report usage.
    const service = await _bedrockUsage({
      promptTokens: 0,
      completionTokens: 0,
      cacheReadInputTokens: 2000,
      cacheCreationInputTokens: 0,
    });
    expect(_reported(service).totalTokens).toBe(2000);
  });

  test("test_an_empty_report_is_skipped", async () => {
    // An all-zero report produces no usage metrics.
    const service = await _bedrockUsage({
      promptTokens: 0,
      completionTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    });
    expect(service.startLlmUsageMetrics).not.toHaveBeenCalled();
  });
});
