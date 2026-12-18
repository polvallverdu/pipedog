// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_openai_compatible_token_usage.py

/**
 * Tests that OpenAI-compatible services report token usage once per completion.
 *
 * Providers differ in how often they send usage: some once at the end, others
 * a cumulative snapshot on every streamed chunk. The base streaming loop holds
 * the latest snapshot and reports it when the completion finishes, so a single
 * turn produces a single usage metric either way.
 *
 * Porting notes:
 * - `patch.object(cls, "create_client", return_value=client)` → `spyOn` on the
 *   prototype's `createClient`, active while the service is constructed.
 * - The other providers' services are imported from their packages' sources
 *   in this workspace.
 */

import { describe, expect, mock, spyOn, test } from "bun:test";
import { Event } from "@pipedog/asyncio";
import type { Frame } from "@pipedog/core/frames/frames";
import { InterruptionFrame, LLMContextFrame, MetricsFrame } from "@pipedog/core/frames/frames";
import { type LLMTokenUsage, LLMUsageMetricsData } from "@pipedog/core/metrics/metrics";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { OpenAILLMService } from "@pipedog/openai/llm";
import { NovitaLLMService } from "../../novita/src/llm.ts";
import { NvidiaLLMService } from "../../nvidia/src/llm.ts";
import { SambaNovaLLMService } from "../../sambanova/src/llm.ts";
import { GrokLLMService } from "../../xai/src/llm.ts";
import { BasetenLLMService } from "../src/llm.ts";

type ServiceClass = typeof OpenAILLMService;

// SambaNova keeps its own copy of the streaming loop, so it is covered here
// alongside the services that inherit the base one.
const SERVICES: [string, ServiceClass, Record<string, unknown>][] = [
  ["openai", OpenAILLMService, { apiKey: "test-key" }],
  ["baseten", BasetenLLMService as unknown as ServiceClass, { apiKey: "test-key" }],
  ["grok", GrokLLMService as unknown as ServiceClass, { apiKey: "test-key" }],
  ["novita", NovitaLLMService as unknown as ServiceClass, { apiKey: "test-key" }],
  // perplexity (PerplexityLLMService): deprecated upstream (1.13.0), not ported.
  ["nvidia", NvidiaLLMService as unknown as ServiceClass, { apiKey: "test-key" }],
  ["sambanova", SambaNovaLLMService as unknown as ServiceClass, { apiKey: "test-key" }],
];

/** Build a stream chunk carrying a cumulative usage snapshot. */
function usageChunk(promptTokens: number, completionTokens: number, reasoningTokens = 0): any {
  return {
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: reasoningTokens },
    },
    model: null,
    choices: [],
  };
}

/**
 * Stands in for the provider's chat completion stream.
 *
 * Satisfies the base streaming loop, which iterates and then closes the
 * stream, as well as SambaNova's copy of it. With `hangAtEnd` the stream waits
 * after its chunks until the completion is cancelled.
 */
class FakeStream implements AsyncIterable<unknown> {
  chunks: unknown[];
  hangAtEnd: boolean;

  constructor(chunks: unknown[], hangAtEnd = false) {
    this.chunks = [...chunks];
    this.hangAtEnd = hangAtEnd;
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return this.iterate();
  }

  async *iterate(): AsyncGenerator<unknown> {
    for (const chunk of this.chunks) {
      yield chunk;
    }
    if (this.hangAtEnd) {
      await new Event().wait();
    }
  }

  async close(): Promise<void> {}
}

/** A service whose completions stream the given streams, one per completion. */
function service(
  serviceClass: ServiceClass,
  initKwargs: Record<string, unknown>,
  ...streams: FakeStream[]
): any {
  const pending = [...streams];
  const client = {
    chat: { completions: { create: mock(async () => pending.shift()) } },
  };
  const createClient = spyOn(serviceClass.prototype, "createClient").mockImplementation(
    () => client as any,
  );
  try {
    return new serviceClass({
      settings: new serviceClass.Settings({ model: "test-model" }),
      ...initKwargs,
    });
  } finally {
    createClient.mockRestore();
  }
}

function context(): LLMContext {
  return new LLMContext({ messages: [{ role: "user", content: "Hi" }] });
}

/** Run completions through the service and return the token usage it reports. */
async function reportedUsage(svc: any, framesToSend?: Frame[]): Promise<LLMTokenUsage[]> {
  const [down] = await runTest(svc, {
    framesToSend: framesToSend ?? [new LLMContextFrame({ context: context() })],
    pipelineParams: new PipelineParams({ enableUsageMetrics: true }),
  });
  const usage: LLMTokenUsage[] = [];
  for (const frame of down) {
    if (!(frame instanceof MetricsFrame)) continue;
    for (const data of frame.data) {
      if (data instanceof LLMUsageMetricsData) usage.push(data.value);
    }
  }
  return usage;
}

describe.each(SERVICES)("%s", (_id, serviceClass, initKwargs) => {
  test("test_the_snapshots_are_reported_once_as_a_final_total", async () => {
    // Three snapshots for one completion produce one report of the last.
    const svc = service(
      serviceClass,
      initKwargs,
      new FakeStream([usageChunk(20, 5), usageChunk(20, 12), usageChunk(20, 30)]),
    );

    const reported = await reportedUsage(svc);

    expect(reported).toHaveLength(1);
    const usage = reported[0]!;
    expect(usage.promptTokens).toBe(20);
    expect(usage.completionTokens).toBe(30);
    expect(usage.totalTokens).toBe(50);
  });

  test("test_usage_is_reported_when_the_response_is_interrupted", async () => {
    // A completion cancelled mid-stream still reports the latest snapshot once.
    const svc = service(
      serviceClass,
      initKwargs,
      new FakeStream([usageChunk(20, 5), usageChunk(20, 12)], true),
    );

    const reported = await reportedUsage(svc, [
      new LLMContextFrame({ context: context() }),
      new SleepFrame({ sleep: 0.1 }),
      new InterruptionFrame(),
    ]);

    expect(reported).toHaveLength(1);
    expect(reported[0]!.completionTokens).toBe(12);
  });

  test("test_cached_and_reasoning_counts_reach_the_report", async () => {
    // The snapshot is reported whole, so every count the provider sent survives.
    const chunk = usageChunk(20, 30, 8);
    chunk.usage.prompt_tokens_details.cached_tokens = 15;
    const svc = service(serviceClass, initKwargs, new FakeStream([chunk]));

    const [usage] = await reportedUsage(svc);

    expect(usage!.cacheReadInputTokens).toBe(15);
    expect(usage!.reasoningTokens).toBe(8);
  });

  test("test_cache_write_counts_reach_the_report", async () => {
    // Cache writes are billed above the input rate, so they have to survive the
    // report as their own count rather than disappearing into prompt_tokens.
    const chunk = usageChunk(20, 30);
    chunk.usage.prompt_tokens_details.cached_tokens = 12;
    chunk.usage.prompt_tokens_details.cache_write_tokens = 8;
    const svc = service(serviceClass, initKwargs, new FakeStream([chunk]));

    const [usage] = await reportedUsage(svc);

    expect(usage!.cacheCreationInputTokens).toBe(8);
    expect(usage!.cacheReadInputTokens).toBe(12);
    // the provider's own totals stay exactly as sent
    expect(usage!.promptTokens).toBe(20);
    expect(usage!.totalTokens).toBe(50);
  });

  test("test_a_provider_that_sends_no_cache_write_field_still_reports", async () => {
    // Older SDKs and providers without prompt caching send no such field. That
    // must read as absent, not raise and not become a zero that looks measured.
    const chunk = usageChunk(20, 30);
    delete chunk.usage.prompt_tokens_details.cache_write_tokens;
    const svc = service(serviceClass, initKwargs, new FakeStream([chunk]));

    const [usage] = await reportedUsage(svc);

    expect(usage!.cacheCreationInputTokens).toBeNull();
  });

  test("test_a_completion_without_usage_reports_nothing", async () => {
    // Streams that carry no usage snapshot produce no metrics.
    const svc = service(
      serviceClass,
      initKwargs,
      new FakeStream([{ usage: null, model: null, choices: [] }]),
    );

    expect(await reportedUsage(svc)).toEqual([]);
  });

  test("test_a_later_completion_does_not_inherit_earlier_usage", async () => {
    // Each completion starts from a clean slate.
    const svc = service(
      serviceClass,
      initKwargs,
      new FakeStream([usageChunk(20, 30)]),
      new FakeStream([{ usage: null, model: null, choices: [] }]),
    );

    const reported = await reportedUsage(svc, [
      new LLMContextFrame({ context: context() }),
      new LLMContextFrame({ context: context() }),
    ]);

    expect(reported).toHaveLength(1);
  });
});
