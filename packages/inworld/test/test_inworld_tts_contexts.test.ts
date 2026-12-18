// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_inworld_tts_contexts.py

/** Tests for InworldTTSService context lifecycle. */

import { afterEach, expect, test } from "bun:test";
import {
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
} from "@pipedog/core/frames/frames";
import { runTest } from "@pipedog/core/tests/utils";

import { InworldTTSService } from "../src/tts.ts";
import { fakeInworld, messageKinds, restoreInworld } from "./inworld_tts_helpers.ts";

afterEach(() => restoreInworld());

test("test_context_is_created_with_first_text", async () => {
  const sent = fakeInworld();

  await runTest(new InworldTTSService({ apiKey: "test-key" }), {
    framesToSend: [
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Hello there. " }),
      new LLMTextFrame({ text: "How are you? " }),
      new LLMFullResponseEndFrame(),
    ],
  });

  expect(messageKinds(sent).slice(0, 3)).toEqual(["create", "send_text", "send_text"]);
  expect(new Set(sent.map((m) => m.contextId)).size).toBe(1);
});

test("test_turn_without_text_sends_nothing", async () => {
  const sent = fakeInworld();

  await runTest(new InworldTTSService({ apiKey: "test-key" }), {
    framesToSend: [new LLMFullResponseStartFrame(), new LLMFullResponseEndFrame()],
  });

  expect(sent).toEqual([]);
});

test("test_turn_with_text_is_flushed_and_closed", async () => {
  const sent = fakeInworld();

  await runTest(new InworldTTSService({ apiKey: "test-key" }), {
    framesToSend: [
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Hello there. " }),
      new LLMFullResponseEndFrame(),
    ],
  });

  expect(messageKinds(sent)).toEqual(["create", "send_text", "flush_context", "close_context"]);
});
