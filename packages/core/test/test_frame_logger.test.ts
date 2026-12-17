// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_frame_logger.py

import { describe, expect, test } from "bun:test";

import { type Frame, InputAudioRawFrame, TextFrame } from "../src/frames/frames.ts";
import { FrameLogger } from "../src/processors/logger.ts";
import { runTest } from "../src/tests/utils.ts";
import { LOG_LEVELS, logger } from "../src/utils/logger.ts";

describe("TestFrameLogger", () => {
  async function logged(frameLogger: FrameLogger, frames: Frame[]): Promise<string> {
    // loguru `logger.add(sink, level="DEBUG", format="{message}")`.
    let sink = "";
    const remove = logger.addSink((record) => {
      if (LOG_LEVELS[record.level] >= LOG_LEVELS.DEBUG) sink += `${record.message}\n`;
    });
    try {
      await runTest(frameLogger, { framesToSend: frames });
    } finally {
      remove();
    }
    return sink;
  }

  test("test_default_ignores_audio_frames", async () => {
    const audio = new InputAudioRawFrame({
      audio: new Uint8Array([0, 0]),
      sampleRate: 16000,
      numChannels: 1,
    });

    const out = await logged(new FrameLogger(), [new TextFrame({ text: "hello" }), audio]);

    expect(out).toContain("Frame: TextFrame");
    expect(out).not.toContain("InputAudioRawFrame");
  });

  test("test_empty_ignored_frame_types_logs_every_frame", async () => {
    const audio = new InputAudioRawFrame({
      audio: new Uint8Array([0, 0]),
      sampleRate: 16000,
      numChannels: 1,
    });

    const out = await logged(new FrameLogger("Frame", { ignoredFrameTypes: [] }), [
      new TextFrame({ text: "hello" }),
      audio,
    ]);

    expect(out).toContain("Frame: TextFrame");
    expect(out).toContain("Frame: InputAudioRawFrame");
  });
});
