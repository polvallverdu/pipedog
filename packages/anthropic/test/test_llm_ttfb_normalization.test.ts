// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_llm_ttfb_normalization.py

/**
 * Tests that LLM services end TTFB at the model's first output.
 *
 * TTFB is comparable across services only when they all stop it on the same thing:
 * the first output the model produces, rather than an earlier event that merely
 * acknowledges the request. These tests pin that boundary for the services whose
 * streams open with such an event.
 *
 * PORTING NOTES:
 * - `stream_call` (an `AsyncMock` on the client) → a bun `mock` standing in for
 *   the client's streaming method; `return_value = generator()` →
 *   `mockResolvedValue(generator())`. `patch("google.genai.Client", ...)` →
 *   assigning the fake client to the service's `_client`.
 * - `service.stop_ttfb_metrics = fake` → assigning `stopTtfbMetrics` on the
 *   instance.
 * - Google chunks are built as plain objects with the JS SDK's camelCase
 *   field names (`candidates`, `usageMetadata`, `promptTokenCount`) instead of
 *   the google-genai pydantic models; the service only reads those fields.
 * - `GoogleLLMService` is imported by relative path from `@pipedog/google`,
 *   which this package does not depend on.
 */

import { describe, expect, mock, test } from "bun:test";
import { LLMContextFrame } from "@pipedog/core/frames/frames";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { runTest } from "@pipedog/core/tests/utils";
import { GoogleLLMService } from "../../google/src/llm.ts";
import { AnthropicLLMService } from "../src/llm.ts";

type Internals = any;

/**
 * Have `streamCall` stream canned chunks and report which one ended TTFB.
 *
 * @returns Index of the chunk being processed when TTFB stopped, or null if it
 *   never stopped.
 */
async function _stopIndex(
  service: Internals,
  streamCall: ReturnType<typeof mock>,
  chunks: unknown[],
): Promise<number | null> {
  const state: { index: number; stoppedAt: number | null } = { index: -1, stoppedAt: null };

  async function fakeStopTtfb(..._args: unknown[]): Promise<void> {
    if (state.stoppedAt === null) {
      state.stoppedAt = state.index;
    }
  }

  async function* generator(): AsyncGenerator<unknown> {
    for (const [index, chunk] of chunks.entries()) {
      state.index = index;
      yield chunk;
    }
  }

  streamCall.mockResolvedValue(generator());
  service.stopTtfbMetrics = fakeStopTtfb;
  await runTest(service, {
    framesToSend: [new LLMContextFrame({ context: new LLMContext() })],
  });

  return state.stoppedAt;
}

// -- Google -----------------------------------------------------------------

/** A GoogleLLMService and the client it streams from. */
function _googleService(): [GoogleLLMService, ReturnType<typeof mock>] {
  const generateContentStream = mock();
  const service = new GoogleLLMService({ apiKey: "test-key" });
  (service as Internals)._client = { models: { generateContentStream } };
  return [service, generateContentStream];
}

/** A chunk carrying only usage metadata, with no candidates. */
function _googleUsageChunk(): Record<string, unknown> {
  return {
    candidates: undefined,
    usageMetadata: { promptTokenCount: 10 },
  };
}

/** A chunk carrying model output. */
function _googleTextChunk(text: string): Record<string, unknown> {
  return {
    candidates: [{ content: { role: "model", parts: [{ text }] } }],
  };
}

describe("test_llm_ttfb_normalization", () => {
  test("test_google_usage_only_chunk_does_not_stop_ttfb", async () => {
    const [service, client] = _googleService();
    const stoppedAt = await _stopIndex(service, client, [
      _googleUsageChunk(),
      _googleTextChunk("Hello"),
    ]);
    expect(stoppedAt).toBe(1);
  });

  test("test_google_stops_ttfb_on_first_output_chunk", async () => {
    const [service, client] = _googleService();
    const stoppedAt = await _stopIndex(service, client, [_googleTextChunk("Hello")]);
    expect(stoppedAt).toBe(0);
  });

  // -- Anthropic --------------------------------------------------------------

  test("test_anthropic_message_start_does_not_stop_ttfb", async () => {
    const [service, client] = _anthropicService();
    const stoppedAt = await _stopIndex(service, client, [
      _messageStart(),
      _contentBlockStart("text"),
      _textDelta("Hello"),
    ]);
    expect(stoppedAt).toBe(1);
  });

  /** Reasoning is output, so it ends TTFB just as answer text would. */
  test("test_anthropic_stops_ttfb_on_thinking_before_any_answer_text", async () => {
    const [service, client] = _anthropicService();
    const stoppedAt = await _stopIndex(service, client, [
      _messageStart(),
      _contentBlockStart("thinking"),
      _thinkingDelta("Considering..."),
      _contentBlockStart("text"),
      _textDelta("Hello"),
    ]);
    expect(stoppedAt).toBe(1);
  });
});

/** An AnthropicLLMService and the client it streams from. */
function _anthropicService(): [AnthropicLLMService, ReturnType<typeof mock>] {
  const create = mock();
  const client = { beta: { messages: { create } } };
  return [new AnthropicLLMService({ apiKey: "test-key", client: client as Internals }), create];
}

/** The event opening an Anthropic stream, which carries no model output. */
function _messageStart(): Record<string, unknown> {
  return { type: "message_start", message: { usage: null } };
}

function _contentBlockStart(blockType: string): Record<string, unknown> {
  return { type: "content_block_start", content_block: { type: blockType } };
}

function _textDelta(text: string): Record<string, unknown> {
  return { type: "content_block_delta", delta: { text } };
}

function _thinkingDelta(thinking: string): Record<string, unknown> {
  return { type: "content_block_delta", delta: { thinking } };
}
