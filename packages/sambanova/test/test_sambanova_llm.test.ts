// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_sambanova_llm.py

/**
 * Unit tests for SambaNova LLM service.
 *
 * Porting notes:
 * - The JS SDK's stream is closed through `stream.controller.abort()` and the
 *   async iterator's `return()` (Python: the stream's async context manager).
 */

import { expect, mock, test } from "bun:test";
import { InterruptionFrame, LLMContextFrame, LLMTextFrame } from "@pipedog/core/frames/frames";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { SambaNovaLLMService } from "../src/llm.ts";

/** A chunk stream that sends one chunk and then waits forever, recording whether it's closed. */
class HangingStream {
  closed = false;
  controller = {
    abort: () => {
      this.closed = true;
    },
  };

  [Symbol.asyncIterator]() {
    let sent = false;
    return {
      next: async (): Promise<IteratorResult<unknown>> => {
        if (!sent) {
          sent = true;
          const delta = { content: "Hi", tool_calls: null, audio: null };
          return { done: false, value: { usage: null, choices: [{ delta }] } };
        }
        return new Promise<IteratorResult<unknown>>(() => {});
      },
      return: async (): Promise<IteratorResult<unknown>> => {
        this.closed = true;
        return { done: true, value: undefined };
      },
    };
  }
}

test("test_sambanova_llm_stream_closed_on_interruption", async () => {
  // An interruption closes the stream, so the pipeline doesn't leak its socket.
  //
  // See issue #3639.
  const service: any = new SambaNovaLLMService({
    apiKey: "test-key",
    settings: new SambaNovaLLMService.Settings({ model: "test-model" }),
  });
  const stream = new HangingStream();
  service.getChatCompletions = mock(async () => stream);
  const context = new LLMContext({ messages: [{ role: "user", content: "Hello" }] });

  const [down] = await runTest(service, {
    framesToSend: [
      new LLMContextFrame({ context }),
      new SleepFrame({ sleep: 0.2 }),
      new InterruptionFrame(),
    ],
  });

  expect(
    down.filter((f) => f instanceof LLMTextFrame).map((f) => (f as LLMTextFrame).text),
  ).toEqual(["Hi"]);
  expect(stream.closed).toBe(true);
});
