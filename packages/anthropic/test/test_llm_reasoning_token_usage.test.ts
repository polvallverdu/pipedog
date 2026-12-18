// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_llm_reasoning_token_usage.py

/**
 * Tests that LLM services count reasoning tokens as completion tokens.
 *
 * Pipecat reports every generated token in `completion_tokens` and the part
 * spent on reasoning in `reasoning_tokens`, whichever way a provider reports
 * them.
 *
 * PORTING NOTES:
 * - `OpenAILLMService`, `GrokLLMService` and `GeminiLiveLLMService` are
 *   imported by relative path from `@pipedog/openai`, `@pipedog/xai` and
 *   `@pipedog/google`, which this package does not depend on.
 * - Provider SDK models (`CompletionUsage`, `UsageMetadata`, `BetaUsage`, ...)
 *   are built as plain objects; fields pydantic would default are `null`.
 *   Gemini fields use the JS SDK's camelCase names.
 * - `patch.object(...)` → `spyOn(...)` for the OpenAI client; other fakes are assigned on the instance.
 * - The Gemini Live client is replaced on the service; the fake session delivers
 *   its messages through the SDK callbacks.
 */

import { expect, mock, spyOn, test } from "bun:test";
import type { LiveServerMessage, UsageMetadata } from "@google/genai";
import { LLMContextFrame } from "@pipedog/core/frames/frames";
import type { LLMTokenUsage } from "@pipedog/core/metrics/metrics";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { GeminiLiveLLMService } from "../../google/src/gemini_live/llm.ts";
import { OpenAILLMService } from "../../openai/src/llm.ts";
import { GrokLLMService } from "../../xai/src/llm.ts";
import { AnthropicLLMService } from "../src/llm.ts";

type Internals = any;

function _usage(fields: Record<string, unknown>): Internals {
  return {
    completion_tokens_details: null,
    prompt_tokens_details: null,
    ...fields,
  };
}

// -- OpenAI-compatible ------------------------------------------------------

/** Stream a completion carrying `usage` through the service and return what it reported. */
async function _openaiReportedUsage(
  serviceClass: typeof OpenAILLMService,
  usage: Internals,
): Promise<LLMTokenUsage> {
  async function* stream() {
    yield {
      id: "chunk",
      choices: [],
      created: 0,
      model: "model",
      object: "chat.completion.chunk",
      usage,
    };
  }

  const client = { chat: { completions: { create: mock(async () => stream()) } } };
  const patch = spyOn(serviceClass.prototype, "createClient").mockReturnValue(client as any);
  let service: Internals;
  try {
    service = new serviceClass({ apiKey: "test-key" });
  } finally {
    patch.mockRestore();
  }
  const startLlmUsageMetrics = mock(async (_tokens: LLMTokenUsage) => {});
  service.startLlmUsageMetrics = startLlmUsageMetrics;

  await runTest(service, { framesToSend: [new LLMContextFrame({ context: new LLMContext() })] });

  return startLlmUsageMetrics.mock.lastCall![0];
}

test("test_openai_reasoning_is_part_of_completion_tokens", async () => {
  const tokens = await _openaiReportedUsage(
    OpenAILLMService,
    _usage({
      prompt_tokens: 40,
      completion_tokens: 130,
      total_tokens: 170,
      completion_tokens_details: { reasoning_tokens: 120 },
    }),
  );
  expect(tokens.completionTokens).toBe(130);
  expect(tokens.reasoningTokens).toBe(120);
});

test("test_grok_adds_reasoning_reported_apart_from_completion_tokens", async () => {
  const tokens = await _openaiReportedUsage(
    GrokLLMService,
    _usage({
      prompt_tokens: 32,
      completion_tokens: 9,
      total_tokens: 135,
      completion_tokens_details: { reasoning_tokens: 94 },
    }),
  );
  expect(tokens.completionTokens).toBe(103);
  expect(tokens.reasoningTokens).toBe(94);
  expect(tokens.totalTokens).toBe(135);
});

test("test_grok_keeps_reasoning_already_in_completion_tokens", async () => {
  const tokens = await _openaiReportedUsage(
    GrokLLMService,
    _usage({
      prompt_tokens: 32,
      completion_tokens: 103,
      total_tokens: 135,
      completion_tokens_details: { reasoning_tokens: 94 },
    }),
  );
  expect(tokens.completionTokens).toBe(103);
});

// -- Gemini Live ------------------------------------------------------------

/** A Gemini Live session that delivers `messages` once opened and then stays open. */
class _LiveSession {
  constructor(private _messages: LiveServerMessage[]) {}

  /** Deliver the messages through the SDK callbacks, as the socket would. */
  deliver(onmessage: (message: LiveServerMessage) => void): void {
    setTimeout(() => {
      while (this._messages.length > 0) {
        onmessage(this._messages.shift()!);
      }
    }, 0);
  }

  sendClientContent(_params: unknown): void {}

  sendRealtimeInput(_params: unknown): void {}

  close(): void {}
}

/** Finish a turn carrying `usage` over a Live session and return what the service reported. */
async function _geminiLiveReportedUsage(usage: UsageMetadata): Promise<LLMTokenUsage> {
  const session = new _LiveSession([
    { serverContent: { turnComplete: true }, usageMetadata: usage },
  ]);

  const live = {
    connect: async (params: {
      model: string;
      config?: unknown;
      callbacks: { onmessage: (message: LiveServerMessage) => void };
    }) => {
      session.deliver(params.callbacks.onmessage);
      return session;
    },
  };

  const service = new GeminiLiveLLMService({ apiKey: "test-key" }) as Internals;
  service._client = { live };
  const startLlmUsageMetrics = mock(async (_tokens: LLMTokenUsage) => {});
  service.startLlmUsageMetrics = startLlmUsageMetrics;

  // The session delivers the turn in the background once the service connects.
  await runTest(service, { framesToSend: [new SleepFrame({ sleep: 0.5 })] });

  return startLlmUsageMetrics.mock.lastCall![0];
}

test("test_gemini_live_adds_thoughts_to_completion_tokens", async () => {
  const tokens = await _geminiLiveReportedUsage({
    promptTokenCount: 40,
    responseTokenCount: 10,
    thoughtsTokenCount: 120,
    totalTokenCount: 170,
  });

  expect(tokens.completionTokens).toBe(130);
  expect(tokens.reasoningTokens).toBe(120);
  expect(tokens.totalTokens).toBe(170);
});

test("test_gemini_live_computes_the_total_from_input_and_output", async () => {
  // Gemini Live's own total sometimes leaves the thinking tokens out.
  const tokens = await _geminiLiveReportedUsage({
    promptTokenCount: 2921,
    responseTokenCount: 41,
    thoughtsTokenCount: 176,
    toolUsePromptTokenCount: 33,
    totalTokenCount: 2962,
  });

  expect(tokens.promptTokens).toBe(2954);
  expect(tokens.completionTokens).toBe(217);
  expect(tokens.totalTokens).toBe(3171);
});

// -- Anthropic --------------------------------------------------------------

/** Stream canned events through the service and return the usage it reported. */
async function _anthropicReportedUsage(...events: unknown[]): Promise<LLMTokenUsage> {
  async function* stream() {
    for (const event of events) {
      yield event;
    }
  }

  const client = { beta: { messages: { create: mock(async () => stream()) } } };
  const service = new AnthropicLLMService({
    apiKey: "test-key",
    client: client as any,
  }) as Internals;
  const startLlmUsageMetrics = mock(async (_tokens: LLMTokenUsage) => {});
  service.startLlmUsageMetrics = startLlmUsageMetrics;

  await runTest(service, { framesToSend: [new LLMContextFrame({ context: new LLMContext() })] });

  return startLlmUsageMetrics.mock.lastCall![0];
}

function _betaUsage(fields: Record<string, unknown>): Record<string, unknown> {
  return {
    input_tokens: null,
    output_tokens: null,
    cache_creation_input_tokens: null,
    cache_read_input_tokens: null,
    output_tokens_details: null,
    ...fields,
  };
}

function _messageStart(usage: Record<string, unknown>) {
  return { type: "message_start", message: { usage } };
}

function _messageDelta(usage: Record<string, unknown>) {
  return { type: "message_delta", delta: { stop_reason: "end_turn" }, usage };
}

test("test_anthropic_reports_thinking_tokens_from_the_final_usage", async () => {
  // message_delta counts are cumulative, so they replace message_start's.
  const tokens = await _anthropicReportedUsage(
    _messageStart(
      _betaUsage({
        input_tokens: 40,
        output_tokens: 2,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 100,
      }),
    ),
    _messageDelta(
      _betaUsage({
        input_tokens: 40,
        output_tokens: 130,
        cache_read_input_tokens: 100,
        output_tokens_details: { thinking_tokens: 120 },
      }),
    ),
  );
  expect(tokens.promptTokens).toBe(40);
  expect(tokens.completionTokens).toBe(130);
  expect(tokens.reasoningTokens).toBe(120);
  expect(tokens.cacheReadInputTokens).toBe(100);
  expect(tokens.totalTokens).toBe(270);
});

test("test_anthropic_keeps_input_counts_a_message_delta_leaves_out", async () => {
  const tokens = await _anthropicReportedUsage(
    _messageStart(_betaUsage({ input_tokens: 40, output_tokens: 2, cache_read_input_tokens: 100 })),
    _messageDelta(_betaUsage({ output_tokens: 15 })),
  );
  expect(tokens.promptTokens).toBe(40);
  expect(tokens.completionTokens).toBe(15);
  expect(tokens.cacheReadInputTokens).toBe(100);
  expect(tokens.reasoningTokens).toBeNull();
});
