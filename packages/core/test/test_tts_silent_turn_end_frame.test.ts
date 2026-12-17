// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_tts_silent_turn_end_frame.py

/**
 * Tests that every LLM reply ends downstream, including the ones that say nothing.
 *
 * A tool-only or empty reply reaches `TTSService` as an `LLMFullResponseStartFrame`
 * and an `LLMFullResponseEndFrame` with no text between them, so it opens no audio
 * context. Its end frame must still reach downstream processors, such as
 * `LLMAssistantAggregator`, which use it as the end of the bot's turn.
 */

import { expect, test } from "bun:test";

import {
  type Frame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  TextFrame,
  TTSAudioRawFrame,
  TTSSpeakFrame,
} from "../src/frames/frames.ts";
import { TTSService, type TTSServiceOptions } from "../src/services/tts_service.ts";
import { runTest, SleepFrame } from "../src/tests/utils.ts";

const _FAKE_AUDIO = (() => {
  // b"\x00\x01" * 320
  const a = new Uint8Array(640);
  for (let i = 1; i < a.length; i += 2) a[i] = 1;
  return a;
})();
const _SAMPLE_RATE = 16000;

// Long enough for a context to be dequeued and played out, short enough to keep
// the tests quick: a context is only complete once it times out.
const _STOP_FRAME_TIMEOUT_S = 0.1;

/** HTTP-style TTS service without word timestamps that speaks whatever reaches it. */
class MockTTSService extends TTSService {
  constructor(options: TTSServiceOptions = {}) {
    super({
      pushStartFrame: true,
      pushStopFrames: true,
      pushTextFrames: false,
      sampleRate: _SAMPLE_RATE,
      stopFrameTimeoutS: _STOP_FRAME_TIMEOUT_S,
      ...options,
    });
  }

  override canGenerateMetrics(): boolean {
    return false;
  }

  override async *runTts(_text: string, contextId: string): AsyncGenerator<Frame | null, void> {
    yield new TTSAudioRawFrame({
      audio: _FAKE_AUDIO,
      sampleRate: _SAMPLE_RATE,
      numChannels: 1,
      contextId,
    });
  }
}

async function _run(frames: Frame[]): Promise<Frame[]> {
  const [down] = await runTest(new MockTTSService(), {
    framesToSend: frames,
    expectedDownFrames: null,
  });
  return [...down];
}

function _endFrames(frames: readonly Frame[]): LLMFullResponseEndFrame[] {
  return frames.filter((f): f is LLMFullResponseEndFrame => f instanceof LLMFullResponseEndFrame);
}

test("test_a_reply_without_text_ends_downstream", async () => {
  // The reply's own end frame is pushed, so observers that track frame IDs see it.
  const endFrame = new LLMFullResponseEndFrame();

  const down = await _run([
    new LLMFullResponseStartFrame(),
    endFrame,
    new SleepFrame({ sleep: 0.3 }),
  ]);

  const ends = _endFrames(down);
  expect(ends.length).toBe(1);
  expect(ends[0]).toBe(endFrame);
});

test("test_a_reply_without_text_between_spoken_ones_ends_once", async () => {
  // Each reply ends exactly once, whether or not it was spoken.
  const down = await _run([
    new LLMFullResponseStartFrame(),
    new TextFrame({ text: "First." }),
    new LLMFullResponseEndFrame(),
    new SleepFrame({ sleep: 0.3 }),
    new LLMFullResponseStartFrame(),
    new LLMFullResponseEndFrame(),
    new SleepFrame({ sleep: 0.3 }),
    new LLMFullResponseStartFrame(),
    new TextFrame({ text: "Third." }),
    new LLMFullResponseEndFrame(),
    new SleepFrame({ sleep: 0.3 }),
  ]);

  const boundaries = [LLMFullResponseStartFrame, LLMFullResponseEndFrame] as const;
  expect(
    down.filter((f) => boundaries.some((b) => f instanceof b)).map((f) => f.constructor),
  ).toEqual([...boundaries, ...boundaries, ...boundaries]);
});

test("test_a_speak_frame_does_not_end_a_reply", async () => {
  // A TTSSpeakFrame outside an LLM reply pushes no LLMFullResponseEndFrame.
  const down = await _run([
    new TTSSpeakFrame({ text: "Standalone." }),
    new SleepFrame({ sleep: 0.3 }),
  ]);

  expect(_endFrames(down)).toEqual([]);
});
