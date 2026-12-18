// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_text_transformer.py

import { describe, expect, test } from "bun:test";

import { LLMTextFrame, TextFrame, TranscriptionFrame } from "../src/frames/frames.ts";
import { FrameDirection } from "../src/processors/frame_processor.ts";
import { StatelessTextTransformer } from "../src/processors/text_transformer.ts";
import { runTest } from "../src/tests/utils.ts";

describe("TestStatelessTextTransformer", () => {
  test("test_keeps_frame_type_and_fields", async () => {
    const [downFrames] = await runTest(new StatelessTextTransformer((text) => text.toUpperCase()), {
      framesToSend: [
        new LLMTextFrame({ text: "hello" }),
        new TranscriptionFrame({ text: "hi", userId: "user1", timestamp: "now" }),
      ],
      expectedDownFrames: [LLMTextFrame, TranscriptionFrame],
    });

    const [llmText, transcription] = downFrames as [LLMTextFrame, TranscriptionFrame];
    expect(llmText.text).toEqual("HELLO");
    expect(llmText.includesInterFrameSpaces).toBe(true);
    expect(transcription.text).toEqual("HI");
    expect(transcription.userId).toEqual("user1");
  });

  test("test_async_transform_keeps_direction", async () => {
    const upper = async (text: string): Promise<string> => text.toUpperCase();

    const [, upFrames] = await runTest(new StatelessTextTransformer(upper), {
      framesToSend: [new TextFrame({ text: "hello" })],
      framesToSendDirection: FrameDirection.UPSTREAM,
      expectedDownFrames: [],
      expectedUpFrames: [TextFrame],
    });

    expect((upFrames[0] as TextFrame).text).toEqual("HELLO");
  });
});
