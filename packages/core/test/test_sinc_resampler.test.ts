// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_sinc_resampler.py

/** Tests for SincAudioResampler. */

import { describe, expect, test } from "bun:test";
import { SincAudioResampler } from "../src/audio/resamplers/sinc_resampler.ts";
import { createFileResampler } from "../src/audio/utils.ts";

// Down and up, by small ratios and by the large ones 44.1 kHz needs.
const RATE_PAIRS: [number, number][] = [
  [24000, 8000],
  [24000, 16000],
  [48000, 16000],
  [44100, 16000],
  [8000, 16000],
  [16000, 24000],
  [16000, 44100],
];

function tone(freq: number, rate: number, samples: number): Float64Array {
  const out = new Float64Array(samples);
  for (let i = 0; i < samples; i++) {
    out[i] = Math.sin((2 * Math.PI * freq * i) / rate) * 16000;
  }
  return out;
}

/** Round half to even, like `np.rint`. */
function rint(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

function clip(freq: number, rate: number, samples: number): Uint8Array {
  const values = tone(freq, rate, samples);
  const ints = new Int16Array(samples);
  for (let i = 0; i < samples; i++) ints[i] = rint(values[i] as number);
  return new Uint8Array(ints.buffer);
}

function toInt16(audio: Uint8Array): Int16Array {
  const copy = audio.slice();
  return new Int16Array(copy.buffer, 0, copy.length >> 1);
}

async function resample(audio: Uint8Array, inRate: number, outRate: number): Promise<Int16Array> {
  const out = await new SincAudioResampler().resample(audio, inRate, outRate);
  return toInt16(out);
}

describe("test_output_keeps_the_clip_length", () => {
  for (const [inRate, outRate] of RATE_PAIRS) {
    test(`test_output_keeps_the_clip_length[${inRate}-${outRate}]`, async () => {
      const samples = Math.floor(inRate / 10) + 1;
      const out = await resample(clip(440, inRate, samples), inRate, outRate);
      expect(out.length).toBe(Math.floor((samples * outRate) / inRate + 0.5));
    });
  }
});

describe("test_output_lines_up_with_the_input", () => {
  for (const [inRate, outRate] of RATE_PAIRS) {
    test(`test_output_lines_up_with_the_input[${inRate}-${outRate}]`, async () => {
      const out = await resample(clip(1000, inRate, inRate), inRate, outRate);
      const ideal = tone(1000, outRate, out.length);
      const start = Math.floor(out.length / 4);
      const end = Math.floor((3 * out.length) / 4);
      let maxError = 0;
      for (let i = start; i < end; i++) {
        maxError = Math.max(maxError, Math.abs((out[i] as number) - (ideal[i] as number)));
      }
      expect(maxError).toBeLessThanOrEqual(3);
    });
  }
});

test("test_same_rate_returns_the_audio", async () => {
  const audio = clip(440, 16000, 1600);
  expect(await new SincAudioResampler().resample(audio, 16000, 16000)).toBe(audio);
});

test("test_clips_do_not_affect_each_other", async () => {
  const resampler = new SincAudioResampler();
  const second = clip(880, 24000, 4800);
  await resampler.resample(clip(440, 24000, 4800), 24000, 16000);

  expect(await resampler.resample(second, 24000, 16000)).toEqual(
    await new SincAudioResampler().resample(second, 24000, 16000),
  );
  expect(await resampler.flush()).toEqual(new Uint8Array(0));
});

test("test_rates_can_change_between_clips", async () => {
  const resampler = new SincAudioResampler();
  const audio = clip(440, 48000, 4800);
  await resampler.resample(audio, 24000, 16000);

  const out = await resampler.resample(audio, 48000, 16000);
  expect(out).toEqual(await new SincAudioResampler().resample(audio, 48000, 16000));
  expect(out.length).toBe(2 * 1600);
});

test("test_create_file_resampler_returns_a_sinc_resampler", () => {
  expect(createFileResampler()).toBeInstanceOf(SincAudioResampler);
});
