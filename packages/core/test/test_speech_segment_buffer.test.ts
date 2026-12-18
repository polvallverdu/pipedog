// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_speech_segment_buffer.py

/** Tests for the buffer that keeps one stretch of speech with the audio before it. */

import { expect, test } from "bun:test";
import {
  SpeechSegmentBuffer,
  type SpeechSegmentBufferOptions,
} from "../src/audio/speech_segment_buffer.ts";

/** A sample rate where one second of 16-bit mono audio is 20 bytes. */
const SAMPLE_RATE = 10;

/** `secs` seconds of audio whose every byte is `value`. */
function _seconds(value: number, secs: number): Uint8Array {
  return new Uint8Array(Math.trunc(SAMPLE_RATE * secs * 2)).fill(value);
}

function _concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function _buffer(options: SpeechSegmentBufferOptions = {}): SpeechSegmentBuffer {
  const buffer = new SpeechSegmentBuffer(options);
  buffer.setSampleRate(SAMPLE_RATE);
  return buffer;
}

test("test_a_segment_starts_with_the_last_pre_speech_secs_before_it", () => {
  const buffer = _buffer({ preSpeechSecs: 1.0 });

  buffer.append(_seconds(1, 2));
  buffer.append(_seconds(2, 0.5));
  buffer.start();
  buffer.append(_seconds(3, 3));

  expect(buffer.stop()).toEqual(_concat(_seconds(1, 0.5), _seconds(2, 0.5), _seconds(3, 3)));
});

test("test_stopping_empties_the_buffer_for_the_next_segment", () => {
  const buffer = _buffer();

  buffer.start();
  buffer.append(_seconds(1, 1));
  buffer.stop();
  buffer.append(_seconds(2, 0.5));
  buffer.start();
  buffer.append(_seconds(3, 1));

  expect(buffer.stop()).toEqual(_concat(_seconds(2, 0.5), _seconds(3, 1)));
});

test("test_a_segment_keeps_its_last_max_secs", () => {
  const buffer = _buffer({ preSpeechSecs: 1.0, maxSecs: 2.0 });

  buffer.append(_seconds(1, 1));
  buffer.start();
  buffer.append(_seconds(2, 3));

  expect(buffer.stop()).toEqual(_seconds(2, 2));
});

test.each([
  [0.0, new Uint8Array(0)],
  [0.4, _seconds(2, 0.4)],
  [1.5, _concat(_seconds(1, 0.5), _seconds(2, 0.5))],
] as [number, Uint8Array][])(
  "test_a_segment_caps_pre_speech_audio_without_new_audio[%p]",
  (maxSecs, expected) => {
    const buffer = _buffer({ preSpeechSecs: 1.0, maxSecs });

    buffer.append(_seconds(1, 0.5));
    buffer.append(_seconds(2, 0.5));
    buffer.start();

    expect(buffer.stop()).toEqual(expected);
  },
);

test("test_a_segment_without_max_secs_keeps_everything", () => {
  const buffer = _buffer({ preSpeechSecs: 0.5 });

  buffer.append(_seconds(1, 1));
  buffer.start();
  buffer.append(_seconds(2, 60));

  expect(buffer.stop()).toEqual(_concat(_seconds(1, 0.5), _seconds(2, 60)));
});

test("test_speaking_is_true_between_start_and_stop", () => {
  const buffer = _buffer();
  expect(buffer.speaking).toBe(false);

  buffer.start();
  expect(buffer.speaking).toBe(true);

  buffer.stop();
  expect(buffer.speaking).toBe(false);
});
