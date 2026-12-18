// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_inworld_tts_cancel.py

/** Tests for how InworldTTSService ends its server-side contexts. */

import { afterEach, expect, test } from "bun:test";
import {
  CancelFrame,
  InterruptionFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
} from "@pipedog/core/frames/frames";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";

import { InworldTTSService } from "../src/tts.ts";
import { fakeInworld, messageKinds, restoreInworld } from "./inworld_tts_helpers.ts";

afterEach(() => restoreInworld());

test("test_completed_turn_closes_context", async () => {
  const sent = fakeInworld();

  await runTest(new InworldTTSService({ apiKey: "test-key" }), {
    framesToSend: [
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Hello there. " }),
      new LLMFullResponseEndFrame(),
    ],
  });

  expect(messageKinds(sent).at(-1)).toBe("close_context");
  expect(messageKinds(sent)).not.toContain("cancel_context");
});

test("test_interruption_cancels_context", async () => {
  const sent = fakeInworld({ answer: false });

  await runTest(new InworldTTSService({ apiKey: "test-key" }), {
    framesToSend: [
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Hello there. " }),
      new LLMTextFrame({ text: "How are" }),
      new SleepFrame({ sleep: 0.1 }),
      new InterruptionFrame(),
    ],
  });

  expect(messageKinds(sent)).toEqual(["create", "send_text", "cancel_context"]);
  expect(new Set(sent.map((m) => m.contextId)).size).toBe(1);
});

test("test_interruption_after_turn_completed_cancels_context", async () => {
  const sent = fakeInworld({ answer: false });

  await runTest(new InworldTTSService({ apiKey: "test-key" }), {
    framesToSend: [
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Hello there. How are you? " }),
      new LLMFullResponseEndFrame(),
      new SleepFrame({ sleep: 0.1 }),
      new InterruptionFrame(),
    ],
  });

  expect(messageKinds(sent).slice(-2)).toEqual(["close_context", "cancel_context"]);
  expect(new Set(sent.map((m) => m.contextId)).size).toBe(1);
});

test("test_disconnect_cancels_open_contexts", async () => {
  const sent = fakeInworld({ answer: false });

  await runTest(new InworldTTSService({ apiKey: "test-key" }), {
    framesToSend: [
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Hello there. " }),
      new LLMTextFrame({ text: "How are" }),
      new SleepFrame({ sleep: 0.1 }),
      new CancelFrame(),
    ],
    sendEndFrame: false,
  });

  expect(sent.at(-1)).toEqual({ cancel_context: {}, contextId: sent[0]!.contextId });
});
