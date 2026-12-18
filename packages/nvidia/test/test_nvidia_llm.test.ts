// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_nvidia_llm.py

/**
 * Tests for NVIDIA NIM LLM service behavior.
 *
 * Porting notes:
 * - `patch.object(NvidiaLLMService, "create_client")` → `spyOn` on the
 *   prototype's `createClient`, restored after construction.
 * - `pytest.mark.parametrize` → `test.each` with the upstream ids.
 */

import { describe, expect, spyOn, test } from "bun:test";
import {
  type Frame,
  LLMContextFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
  LLMThoughtEndFrame,
  LLMThoughtStartFrame,
  LLMThoughtTextFrame,
  MetricsFrame,
} from "@pipedog/core/frames/frames";
import { TTFBMetricsData } from "@pipedog/core/metrics/metrics";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { runTest } from "@pipedog/core/tests/utils";
import { NvidiaLLMService } from "../src/llm.ts";

/** Minimal asynchronous completion stream for service tests. */
class _FakeStream {
  #chunks: unknown[];

  constructor(chunks: unknown[]) {
    this.#chunks = chunks;
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return this.#iterate();
  }

  async *#iterate(): AsyncGenerator<unknown> {
    for (const chunk of this.#chunks) {
      yield chunk;
    }
  }

  async close(): Promise<void> {}
}

/** An OpenAI client that streams the same chunks for every request. */
class _FakeClient {
  chat: { completions: { create: (...args: unknown[]) => Promise<_FakeStream> } };

  constructor(chunks: unknown[]) {
    const create = async (..._args: unknown[]) => new _FakeStream(chunks);
    this.chat = { completions: { create } };
  }

  async close(): Promise<void> {}
}

/** Build an OpenAI-compatible chunk containing NVIDIA reasoning output. */
function _reasoningChunk(options: { reasoningContent: string | null; content: string | null }) {
  return {
    usage: null,
    model: null,
    choices: [
      {
        delta: {
          reasoning_content: options.reasoningContent,
          content: options.content,
          tool_calls: null,
        },
      },
    ],
  };
}

/** Complete a context against a stream of one chunk and return the response's frames. */
async function _run(chunk: unknown): Promise<Frame[]> {
  const spy = spyOn(NvidiaLLMService.prototype, "createClient").mockImplementation(
    () => new _FakeClient([chunk]) as any,
  );
  let service: NvidiaLLMService;
  try {
    service = new NvidiaLLMService({
      apiKey: "test-key",
      settings: new NvidiaLLMService.Settings({ model: "test-model" }),
    });
  } finally {
    spy.mockRestore();
  }
  const context = new LLMContext({ messages: [{ role: "user", content: "Hi" }] });
  const [downFrames] = await runTest(service, {
    framesToSend: [new LLMContextFrame({ context })],
    pipelineParams: new PipelineParams({ enableMetrics: true }),
  });
  // The service reports zeroed metrics at start, before the response.
  const start = downFrames.findIndex((frame) => frame instanceof LLMFullResponseStartFrame);
  return downFrames.slice(start);
}

function _ttfbIndexes(frames: Frame[]): number[] {
  const indexes: number[] = [];
  frames.forEach((frame, index) => {
    if (
      frame instanceof MetricsFrame &&
      frame.data.some((data) => data instanceof TTFBMetricsData)
    ) {
      indexes.push(index);
    }
  });
  return indexes;
}

describe("test_reasoning_output_reports_ttfb_before_thought_frames", () => {
  test.each([
    ["reasoning-content", "Let me think.", null],
    ["think-tags", null, "<think>Let me think.</think>Answer"],
  ] as const)(
    "test_reasoning_output_reports_ttfb_before_thought_frames[%s]",
    async (_id, reasoningContent, content) => {
      // Reasoning is observable only after its TTFB metric is reported.
      const frames = await _run(_reasoningChunk({ reasoningContent, content }));

      const ttfbIndexes = _ttfbIndexes(frames);
      const thoughtStart = frames.findIndex((f) => f instanceof LLMThoughtStartFrame);
      expect(thoughtStart).toBeGreaterThanOrEqual(0);
      expect(ttfbIndexes.length).toEqual(1);
      expect(ttfbIndexes[0]!).toBeLessThan(thoughtStart);
    },
  );
});

test("test_non_reasoning_output_reports_ttfb_without_thought_frames", async () => {
  // A normal response reports TTFB without emitting thought frames.
  const frames = await _run(_reasoningChunk({ reasoningContent: null, content: "Answer" }));

  expect(_ttfbIndexes(frames).length).toEqual(1);
  expect(
    frames.some(
      (frame) =>
        frame instanceof LLMThoughtStartFrame ||
        frame instanceof LLMThoughtTextFrame ||
        frame instanceof LLMThoughtEndFrame,
    ),
  ).toBe(false);
  expect(frames.filter((f) => f instanceof LLMTextFrame).map((f) => f.text)).toEqual(["Answer"]);
});
