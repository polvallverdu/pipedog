// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_whisper_mlx_hallucination.py

/**
 * Tests for how the MLX Whisper STT service filters hallucinated segments.
 *
 * Upstream stands a fake `mlx_whisper` module in `sys.modules`. Here the
 * service runs on the ONNX engine (`../src/faster_whisper.ts`), so the fake is
 * a `WhisperModel` stand-in installed with `mock.module`, returning the same
 * JSON-shaped segments.
 */

import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { resolve } from "node:path";
import { TranscriptionFrame } from "@pipedog/core/frames/frames";
import * as engineModule from "../src/faster_whisper.ts";

const ENGINE = resolve(import.meta.dir, "../src/faster_whisper.ts");

// A snapshot taken before mocking: `mock.module` updates the live bindings of
// modules already imported, and stays in effect for the rest of the run.
const realEngine = { ...engineModule };

type FakeSegment = { text: string; compressionRatio?: number };

let fakeSegments: FakeSegment[] = [];
let mocked = false;

function FakeWhisperModel(this: unknown, name: string, options: unknown): unknown {
  if (!mocked) {
    return new realEngine.WhisperModel(name, options as engineModule.WhisperModelOptions);
  }
  return {
    supportedLanguages: null,
    transcribe: (_audio: Float32Array, _options: Record<string, unknown>) =>
      [fakeSegments, {}] as const,
  };
}

let stt: any;

beforeAll(async () => {
  mock.module(ENGINE, () => ({ ...realEngine, WhisperModel: FakeWhisperModel }));
  stt = await import("../src/stt.ts");
});

afterAll(() => {
  mocked = false;
});

/** Build the result `mlx_whisper.transcribe` returns. */
function _segments(...segments: FakeSegment[]): FakeSegment[] {
  return segments;
}

/** Transcribe with a fake `mlx_whisper` returning *segments*. */
async function _transcribe(segments: FakeSegment[]): Promise<string[]> {
  fakeSegments = segments;
  mocked = true;
  try {
    const { WhisperSTTServiceMLX } = stt;
    const service = new WhisperSTTServiceMLX({
      settings: new WhisperSTTServiceMLX.Settings({ model: "tiny.en" }),
    });
    const texts: string[] = [];
    // Segments are joined with a space, so the transcript is padded.
    for await (const frame of service.runStt(new Uint8Array(3200))) {
      if (frame instanceof TranscriptionFrame) texts.push(frame.text.trim());
    }
    return texts;
  } finally {
    mocked = false;
  }
}

test("test_repetitive_segment_is_dropped", async () => {
  // A compression ratio past Whisper's threshold marks a hallucination.
  //
  // A segment that repeats itself compresses far better than speech, so Whisper
  // reports a high `compression_ratio` for it. Several segments are decoded
  // together from one window, so the other one has to survive.
  const texts = await _transcribe(
    _segments(
      { text: " Thank you for watching!", compressionRatio: 3.0 },
      { text: " Hello.", compressionRatio: 1.2 },
    ),
  );
  expect(texts).toEqual(["Hello."]);
});

test("test_segment_without_compression_ratio_is_kept", async () => {
  // A backend result that omits the field carries no hallucination signal.
  expect(await _transcribe(_segments({ text: " Hello." }))).toEqual(["Hello."]);
});
