// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_aggregators.py

import { describe, expect, test } from "bun:test";

import {
  type Frame,
  ImageRawFrame,
  InterruptionFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  OutputAudioRawFrame,
  OutputImageRawFrame,
  StopFrame,
  TextFrame,
} from "../src/frames/frames.ts";
import { GatedAggregator } from "../src/processors/aggregators/gated.ts";
import { SentenceAggregator } from "../src/processors/aggregators/sentence.ts";
import { runTest, SleepFrame } from "../src/tests/utils.ts";

const encoder = new TextEncoder();

describe("TestSentenceAggregator", () => {
  test("test_sentence_aggregator", async () => {
    const aggregator = new SentenceAggregator();

    const sentence = "Hello, world. How are you? I am fine!";

    const framesToSend: Frame[] = [];
    for (const word of sentence.split(" ")) {
      framesToSend.push(new TextFrame({ text: `${word} ` }));
    }

    const expectedDownFrames = [TextFrame, TextFrame, TextFrame];

    const [receivedDown] = await runTest(aggregator, {
      framesToSend,
      expectedDownFrames,
    });
    expect((receivedDown.at(-3) as TextFrame).text).toEqual("Hello, world. ");
    expect((receivedDown.at(-2) as TextFrame).text).toEqual("How are you? ");
    expect((receivedDown.at(-1) as TextFrame).text).toEqual("I am fine! ");
  });

  test("test_interruption_drops_partial_sentence", async () => {
    const aggregator = new SentenceAggregator();

    const [receivedDown] = await runTest(aggregator, {
      framesToSend: [
        new TextFrame({ text: "Let me check the" }),
        new SleepFrame({ sleep: 0.1 }),
        new InterruptionFrame(),
        new SleepFrame({ sleep: 0.1 }),
        new TextFrame({ text: "Okay." }),
      ],
      expectedDownFrames: [InterruptionFrame, TextFrame],
    });
    expect((receivedDown.at(-1) as TextFrame).text).toEqual("Okay.");
  });
});

describe("TestGatedAggregator", () => {
  test("test_gated_aggregator", async () => {
    const gatedAggregator = new GatedAggregator(
      (frame) => frame instanceof ImageRawFrame,
      (frame) => frame instanceof LLMFullResponseStartFrame,
      false,
    );

    const framesToSend: Frame[] = [
      new LLMFullResponseStartFrame(),
      new TextFrame({ text: "Hello, " }),
      new TextFrame({ text: "world." }),
      new OutputAudioRawFrame({
        audio: encoder.encode("hello"),
        sampleRate: 16000,
        numChannels: 1,
      }),
      new OutputImageRawFrame({ image: encoder.encode("image"), size: [0, 0], format: "RGB" }),
      new OutputAudioRawFrame({
        audio: encoder.encode("world"),
        sampleRate: 16000,
        numChannels: 1,
      }),
      new LLMFullResponseEndFrame(),
    ];

    const expectedDownFrames = [
      OutputImageRawFrame,
      LLMFullResponseStartFrame,
      TextFrame,
      TextFrame,
      OutputAudioRawFrame,
      OutputAudioRawFrame,
      LLMFullResponseEndFrame,
    ];

    await runTest(gatedAggregator, {
      framesToSend,
      expectedDownFrames,
    });
  });
  test("test_closed_gate_drops_held_frames_on_end", async () => {
    const gatedAggregator = new GatedAggregator(
      (frame) => frame instanceof ImageRawFrame,
      (frame) => frame instanceof LLMFullResponseStartFrame,
      false,
    );

    // runTest ends with an EndFrame, which has to get through the closed gate.
    await runTest(gatedAggregator, {
      framesToSend: [new TextFrame({ text: "Hello, " }), new TextFrame({ text: "world." })],
      expectedDownFrames: [],
    });
  });

  test("test_closed_gate_passes_stop_frame", async () => {
    const gatedAggregator = new GatedAggregator(
      (frame) => frame instanceof ImageRawFrame,
      (frame) => frame instanceof LLMFullResponseStartFrame,
      false,
    );

    await runTest(gatedAggregator, {
      framesToSend: [
        new TextFrame({ text: "Hello, " }),
        new TextFrame({ text: "world." }),
        new StopFrame(),
      ],
      expectedDownFrames: [StopFrame],
      sendEndFrame: false,
    });

    const [receivedDown] = await runTest(gatedAggregator, {
      framesToSend: [
        new OutputImageRawFrame({ image: encoder.encode("image"), size: [0, 0], format: "RGB" }),
      ],
      expectedDownFrames: [OutputImageRawFrame, TextFrame, TextFrame],
    });
    expect((receivedDown[1] as TextFrame).text).toEqual("Hello, ");
    expect((receivedDown[2] as TextFrame).text).toEqual("world.");
  });
});
