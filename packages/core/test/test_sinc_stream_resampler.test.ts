// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_sinc_stream_resampler.py

/**
 * Tests for SincStreamAudioResampler.
 *
 * Upstream's `clear_after_secs` parameter is deprecated (since 1.16.0) and not
 * ported, so the tests that only exercise it are skipped, and
 * `SincStreamAudioResampler(clear_after_secs=None)` becomes the default
 * constructor. `subTest` loops become one test per case.
 */

import { describe, expect, test } from "bun:test";

import { SincStreamAudioResampler } from "../src/audio/resamplers/sinc_stream_resampler.ts";

// Down and up, by small ratios and by the large ones 44.1 kHz needs.
const RATE_PAIRS: [number, number][] = [
  [24000, 8000],
  [24000, 16000],
  [48000, 8000],
  [44100, 16000],
  [8000, 24000],
  [16000, 24000],
  [16000, 44100],
];

const AMPLITUDE = 16000;

/** A seeded uniform generator in [0, 1) (mulberry32), standing in for numpy's `default_rng`. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function noise(rate: number, secs = 1.0): Int16Array {
  const random = rng(0);
  const out = new Int16Array(Math.floor(rate * secs));
  for (let i = 0; i < out.length; i++) {
    // Box-Muller: a standard normal sample.
    const u = 1 - random();
    const v = random();
    const normal = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    out[i] = Math.trunc(normal * 4000); // astype(np.int16) truncates (and wraps).
  }
  return out;
}

function tone(freq: number, rate: number, secs = 1.0): Int16Array {
  const out = new Int16Array(Math.floor(rate * secs));
  for (let i = 0; i < out.length; i++) {
    out[i] = Math.trunc(Math.sin((2 * Math.PI * freq * i) / rate) * AMPLITUDE);
  }
  return out;
}

function chunkSizes(total: number, size: number): number[] {
  return new Array<number>(Math.floor(total / size)).fill(size);
}

function bytesOf(samples: Int16Array): Uint8Array {
  return new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
}

function toInt16(audio: Uint8Array): Int16Array {
  const copy = audio.slice();
  return new Int16Array(copy.buffer, 0, copy.length >> 1);
}

function concatenate(chunks: Int16Array[]): Int16Array {
  const out = new Int16Array(chunks.reduce((n, chunk) => n + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** Level of `freq` in `samples`, relative to the test tones' amplitude. */
function levelDb(samples: Float64Array, rate: number, freq: number): number {
  const n = samples.length;
  const window = new Float64Array(n);
  let windowSum = 0;
  for (let i = 0; i < n; i++) {
    // np.blackman
    const w =
      0.42 -
      0.5 * Math.cos((2 * Math.PI * i) / (n - 1)) +
      0.08 * Math.cos((4 * Math.PI * i) / (n - 1));
    window[i] = w * (samples[i] as number);
    windowSum += w;
  }
  // The rfft bin closest to `freq` (first one on a tie, like np.argmin).
  const bins = Math.floor(n / 2) + 1;
  let k = 0;
  let best = Number.POSITIVE_INFINITY;
  for (let j = 0; j < bins; j++) {
    const distance = Math.abs((j * rate) / n - freq);
    if (distance < best) {
      best = distance;
      k = j;
    }
  }
  // Only the bins k-2..k+2 are needed: a direct DFT of those.
  let peak = 0;
  for (let j = Math.max(k - 2, 0); j < Math.min(k + 3, bins); j++) {
    let re = 0;
    let im = 0;
    for (let i = 0; i < n; i++) {
      const angle = (-2 * Math.PI * j * i) / n;
      re += (window[i] as number) * Math.cos(angle);
      im += (window[i] as number) * Math.sin(angle);
    }
    peak = Math.max(peak, Math.hypot(re, im) / (windowSum / 2));
  }
  return 20 * Math.log10(Math.max(peak, 1e-12) / AMPLITUDE);
}

async function stream(
  resampler: SincStreamAudioResampler,
  samples: Int16Array,
  sizes: number[],
  inRate: number,
  outRate: number,
): Promise<Int16Array[]> {
  const chunks: Int16Array[] = [];
  let position = 0;
  for (const size of sizes) {
    const data = await resampler.resample(
      bytesOf(samples.subarray(position, position + size)),
      inRate,
      outRate,
    );
    chunks.push(toInt16(data));
    position += size;
  }
  return chunks;
}

/** The signal resampled in a single call. */
async function atOnce(samples: Int16Array, inRate: number, outRate: number): Promise<Int16Array> {
  const resampler = new SincStreamAudioResampler();
  const data = await resampler.resample(bytesOf(samples), inRate, outRate);
  return toInt16(data);
}

describe("TestSincStreamAudioResamplerOutput", () => {
  describe("test_every_chunk_keeps_pace_with_its_input", () => {
    for (const [inRate, outRate] of RATE_PAIRS) {
      test(`test_every_chunk_keeps_pace_with_its_input[${inRate}-${outRate}]`, async () => {
        const resampler = new SincStreamAudioResampler();
        const sizes = chunkSizes(inRate, Math.floor(inRate / 25));

        const chunks = await stream(resampler, noise(inRate), sizes, inRate, outRate);

        expect(new Set(chunks.map((chunk) => chunk.length))).toEqual(
          new Set([Math.floor(outRate / 25)]),
        );
      });
    }
  });

  describe("test_streamed_output_matches_resampling_at_once", () => {
    for (const [inRate, outRate] of RATE_PAIRS) {
      test(`test_streamed_output_matches_resampling_at_once[${inRate}-${outRate}]`, async () => {
        const samples = noise(inRate);
        const resampler = new SincStreamAudioResampler();

        const streamed = concatenate(
          await stream(
            resampler,
            samples,
            chunkSizes(inRate, Math.floor(inRate / 25)),
            inRate,
            outRate,
          ),
        );

        expect(streamed).toEqual(await atOnce(samples, inRate, outRate));
      });
    }
  });

  describe("test_any_chunk_sizes_give_the_same_output", () => {
    // One generator shared by the cases, as upstream's `rng` is.
    const random = rng(1);
    for (const [inRate, outRate] of RATE_PAIRS) {
      // rng.integers(1, in_rate // 10, size=200)
      const high = Math.floor(inRate / 10);
      let sizes = Array.from({ length: 200 }, () => 1 + Math.floor(random() * (high - 1)));
      test(`test_any_chunk_sizes_give_the_same_output[${inRate}-${outRate}]`, async () => {
        const samples = noise(inRate);
        // Keep the sizes whose running total fits in the samples.
        let total = 0;
        let count = 0;
        for (const size of sizes) {
          total += size;
          if (total > samples.length) break;
          count++;
        }
        sizes = sizes.slice(0, count);
        const resampler = new SincStreamAudioResampler();

        const streamed = concatenate(await stream(resampler, samples, sizes, inRate, outRate));

        const expected = (await atOnce(samples, inRate, outRate)).slice(0, streamed.length);
        expect(streamed).toEqual(expected);
      });
    }
  });
});

describe("TestSincStreamAudioResamplerQuality", () => {
  async function resampledTone(
    freq: number,
    inRate: number,
    outRate: number,
  ): Promise<Float64Array> {
    const resampler = new SincStreamAudioResampler();
    const sizes = chunkSizes(inRate, Math.floor(inRate / 25));
    const output = concatenate(await stream(resampler, tone(freq, inRate), sizes, inRate, outRate));
    // Skip the start, where the filter is still filling.
    return Float64Array.from(output.subarray(Math.floor(outRate / 10)));
  }

  describe("test_passband_is_kept", () => {
    for (const [inRate, outRate, freq] of [
      [24000, 16000, 7000],
      [24000, 8000, 3400],
      [8000, 24000, 3400],
    ] as [number, number, number][]) {
      test(`test_passband_is_kept[${inRate}-${outRate}-${freq}]`, async () => {
        const output = await resampledTone(freq, inRate, outRate);

        expect(levelDb(output, outRate, freq)).toBeGreaterThan(-0.1);
      });
    }
  });

  describe("test_downsampling_removes_what_would_alias", () => {
    // A tone above the new Nyquist frequency would fold back to out_rate - freq.
    for (const [inRate, outRate, freq] of [
      [24000, 16000, 10000],
      [24000, 8000, 5000],
    ] as [number, number, number][]) {
      test(`test_downsampling_removes_what_would_alias[${inRate}-${outRate}-${freq}]`, async () => {
        const output = await resampledTone(freq, inRate, outRate);

        expect(levelDb(output, outRate, outRate - freq)).toBeLessThan(-80);
      });
    }
  });

  describe("test_upsampling_removes_images", () => {
    // Upsampling mirrors a tone around the old Nyquist frequency, to in_rate - freq.
    for (const [inRate, outRate, freq] of [
      [8000, 24000, 3000],
      [16000, 48000, 7000],
    ] as [number, number, number][]) {
      test(`test_upsampling_removes_images[${inRate}-${outRate}-${freq}]`, async () => {
        const output = await resampledTone(freq, inRate, outRate);

        expect(levelDb(output, outRate, inRate - freq)).toBeLessThan(-80);
      });
    }
  });
});

describe("TestSincStreamAudioResamplerLifecycle", () => {
  const CHUNK = noise(24000, 0.04);

  async function freshOutput(): Promise<Uint8Array> {
    return new SincStreamAudioResampler().resample(bytesOf(CHUNK), 24000, 8000);
  }

  test("test_equal_rates_pass_audio_through", async () => {
    const data = bytesOf(CHUNK);

    expect(await new SincStreamAudioResampler().resample(data, 16000, 16000)).toBe(data);
  });

  test("test_empty_input_gives_empty_output", async () => {
    expect(await new SincStreamAudioResampler().resample(new Uint8Array(0), 24000, 8000)).toEqual(
      new Uint8Array(0),
    );
  });

  test("test_other_rates_are_refused_once_set_up", async () => {
    const resampler = new SincStreamAudioResampler();
    await resampler.resample(bytesOf(CHUNK), 24000, 8000);

    await expect(resampler.resample(bytesOf(CHUNK), 24000, 16000)).rejects.toThrow(Error);
  });

  test("test_flush_emits_the_delayed_end_and_starts_over", async () => {
    const resampler = new SincStreamAudioResampler();
    await stream(resampler, tone(1000, 24000), chunkSizes(24000, 960), 24000, 8000);

    const tail = toInt16(await resampler.flush());

    expect(tail.length).toBeTruthy();
    expect(Math.max(...Array.from(tail, Math.abs))).toBeGreaterThan(AMPLITUDE / 2);
    expect(await resampler.resample(bytesOf(CHUNK), 24000, 8000)).toEqual(await freshOutput());
  });

  test("test_flush_before_any_audio_is_empty", async () => {
    expect(await new SincStreamAudioResampler().flush()).toEqual(new Uint8Array(0));
  });

  test("test_flush_without_new_audio_is_empty", async () => {
    const resampler = new SincStreamAudioResampler();
    await resampler.resample(bytesOf(CHUNK), 24000, 8000);
    expect((await resampler.flush()).length).toBeTruthy();

    expect(await resampler.flush()).toEqual(new Uint8Array(0));

    await resampler.resample(bytesOf(CHUNK), 24000, 8000);
    await resampler.reset();

    expect(await resampler.flush()).toEqual(new Uint8Array(0));
  });

  // Skipped: `clear_after_secs` (inactivity clearing) is deprecated upstream (1.16.0) and not ported.
  test.skip("test_flush_after_an_inactivity_clear_is_empty", () => {});

  test("test_reset_discards_the_held_audio", async () => {
    const resampler = new SincStreamAudioResampler();
    await stream(resampler, tone(1000, 24000), chunkSizes(24000, 960), 24000, 8000);

    await resampler.reset();

    expect(await resampler.resample(bytesOf(CHUNK), 24000, 8000)).toEqual(await freshOutput());
  });

  // Skipped: `clear_after_secs` (inactivity clearing) is deprecated upstream (1.16.0) and not ported.
  test.skip("test_inactivity_discards_the_held_audio", () => {});

  // Skipped: `clear_after_secs` (inactivity clearing) is deprecated upstream (1.16.0) and not ported.
  test.skip("test_a_short_pause_keeps_the_held_audio", () => {});

  test("test_a_long_pause_keeps_the_held_audio_by_default", async () => {
    // Upstream patches time.time() to 100.0 and then 110.0 around these calls;
    // the port has no inactivity clearing, so it reads no clock to patch.
    const resampler = new SincStreamAudioResampler();
    await stream(resampler, tone(1000, 24000), chunkSizes(24000, 960), 24000, 8000);
    const afterPause = await resampler.resample(bytesOf(CHUNK), 24000, 8000);

    expect(afterPause).not.toEqual(await freshOutput());
  });

  // Skipped: `clear_after_secs` is deprecated upstream (1.16.0) and not ported, so there is no
  // deprecation warning to suppress.
  test.skip("test_clear_after_secs_none_does_not_warn", () => {});
});
