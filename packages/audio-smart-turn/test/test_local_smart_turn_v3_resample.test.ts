// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_local_smart_turn_v3_resample.py

/**
 * Tests that Smart Turn v3 resamples its input to 16 kHz correctly.
 *
 * Smart Turn v3 is a binary classifier on Whisper log-mel features at 16 kHz. The
 * analyzer's resampled waveform should stay close in L2 to soxr's very high
 * quality one, so model predictions on representative inputs are unchanged.
 *
 * These tests exist to catch regressions if anyone later changes the resampler.
 *
 * Here the analyzer comes from `createLocalSmartTurnAnalyzerV3` (default
 * `@pipedog/onnx` backend, model shipped in this package). soxr is replaced by
 * the default resampler engine (`soxrResample`). Upstream patches
 * `compute_whisper_log_mel_features` with a wrapping mock; here the module's
 * export is wrapped with `mock.module`.
 */

import { beforeAll, describe, expect, mock, test } from "bun:test";
import { getResamplerEngine } from "@pipedog/core/audio/resamplers/engine";
import { soxrResample } from "@pipedog/core/audio/resamplers/soxr_resampler";
import * as whisperFeatures from "@pipedog/core/audio/turn/smart_turn/_whisper_features";
import type { TurnMetricsData } from "@pipedog/core/metrics/metrics";

const realComputeFeatures = whisperFeatures.computeWhisperLogMelFeatures;
const featureCalls: Float32Array[] = [];
mock.module("@pipedog/core/audio/turn/smart_turn/_whisper_features", () => ({
  ...whisperFeatures,
  computeWhisperLogMelFeatures: (
    audio: Float32Array,
    options?: Parameters<typeof realComputeFeatures>[1],
  ) => {
    featureCalls.push(audio);
    return realComputeFeatures(audio, options);
  },
}));

const { createLocalSmartTurnAnalyzerV3 } = await import("../src/index.ts");
type Analyzer = ReturnType<typeof createLocalSmartTurnAnalyzerV3>;

const MODEL_SAMPLE_RATE = 16_000;

/** Deterministic standard-normal samples (mulberry32 + Box-Muller). */
function standardNormal(seed: number, n: number): Float64Array {
  let state = seed >>> 0;
  const uniform = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = new Float64Array(n);
  for (let i = 0; i < n; i += 2) {
    const u1 = Math.max(uniform(), Number.MIN_VALUE);
    const u2 = uniform();
    const r = Math.sqrt(-2 * Math.log(u1));
    out[i] = r * Math.cos(2 * Math.PI * u2);
    if (i + 1 < n) out[i + 1] = r * Math.sin(2 * Math.PI * u2);
  }
  return out;
}

/**
 * Build a deterministic 48 kHz signal with speech-like spectral content.
 *
 * Linear chirp 200 Hz -> 4 kHz + a 1 kHz tone + low-amplitude white noise.
 * (Upstream draws the noise from numpy's `default_rng(42)`; the generator
 * differs here, the distribution does not.)
 */
function _synthesize48kSpeechlike(durationSecs = 3.0): Float32Array {
  const sampleRate = 48_000;
  const n = Math.trunc(durationSecs * sampleRate);
  const noise = standardNormal(42, n);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = (i * durationSecs) / n;
    const chirp =
      0.4 * Math.sin(2 * Math.PI * (200.0 * t + ((4000.0 - 200.0) * t * t) / (2 * durationSecs)));
    const tone = 0.2 * Math.sin(2 * Math.PI * 1000.0 * t);
    out[i] = chirp + tone + 0.02 * (noise[i] as number);
  }
  return out;
}

function _toInt16(audio: Float32Array): Int16Array {
  const out = new Int16Array(audio.length);
  for (let i = 0; i < audio.length; i++) {
    const x = (audio[i] as number) * 32768;
    // numpy's rint: round half to even
    let r = Math.round(x);
    if (r - x === 0.5 && r % 2 !== 0) r -= 1;
    out[i] = Math.min(32767, Math.max(-32768, r));
  }
  return out;
}

function _int16ToFloat(audio: Int16Array): Float32Array {
  const out = new Float32Array(audio.length);
  for (let i = 0; i < audio.length; i++) out[i] = (audio[i] as number) / 32768;
  return out;
}

/** Equivalent of `np.linspace(start, stop, num, dtype=np.float32)`. */
function linspace(start: number, stop: number, num: number): Float32Array {
  const out = new Float32Array(num);
  const step = (stop - start) / (num - 1);
  for (let i = 0; i < num; i++) out[i] = i === num - 1 ? stop : start + i * step;
  return out;
}

/**
 * Analyze the audio as one speech segment.
 *
 * Returns the analysis metrics and the 16 kHz waveform the model's features
 * were computed from, with the zero padding that fills it to 8 seconds removed.
 */
async function _analyze(
  analyzer: Analyzer,
  audioInt16: Int16Array,
): Promise<{ metrics: TurnMetricsData; waveform: Float32Array }> {
  featureCalls.length = 0;
  analyzer.appendAudio(
    new Uint8Array(audioInt16.buffer, audioInt16.byteOffset, audioInt16.byteLength),
    true,
  );
  const [, metrics] = await analyzer.analyzeEndOfTurn();
  await analyzer.cleanup();
  const first = featureCalls[0] as Float32Array;
  // np.trim_zeros(..., "f")
  let start = 0;
  while (start < first.length && first[start] === 0) start++;
  return { metrics: metrics as TurnMetricsData, waveform: first.slice(start) };
}

describe("test_local_smart_turn_v3_resample", () => {
  beforeAll(async () => {
    // soxrResample is synchronous; the engine has to be loaded first.
    await getResamplerEngine();
  });

  test("test_resample_48k_to_16k_close_to_vhq", async () => {
    // The analyzer's 16 kHz waveform should be near-identical to soxr VHQ's.
    //
    // Both line the output up with the input and keep the speech band flat, so the
    // difference comes from the top of the band, where the filters roll off
    // differently, and from 16-bit rounding. On a band-limited speech-like signal
    // that difference is small.
    const audioInt16 = _toInt16(_synthesize48kSpeechlike());
    const analyzer = createLocalSmartTurnAnalyzerV3();
    analyzer.setSampleRate(48_000);
    const { waveform: resampled } = await _analyze(analyzer, audioInt16);
    const audio = _int16ToFloat(audioInt16);
    const vhq = soxrResample(audio, 48_000, MODEL_SAMPLE_RATE, "VHQ");

    expect(resampled.length).toEqual(vhq.length);
    let sumSq = 0;
    let peak = 0;
    for (let i = 0; i < vhq.length; i++) {
      const diff = (resampled[i] as number) - (vhq[i] as number);
      sumSq += diff * diff;
      peak = Math.max(peak, Math.abs(diff));
    }
    const rms = Math.sqrt(sumSq / vhq.length);

    expect(rms, `resampled vs VHQ RMS error too large: ${rms}`).toBeLessThan(5e-3);
    expect(peak, `resampled vs VHQ peak error too large: ${peak}`).toBeLessThan(5e-2);
  }, 60_000);

  test("test_resample_16k_input_unchanged", async () => {
    // When input is already 16 kHz the model gets the samples as they are.
    const analyzer = createLocalSmartTurnAnalyzerV3();
    analyzer.setSampleRate(MODEL_SAMPLE_RATE);
    const audioInt16 = _toInt16(linspace(-0.5, 0.5, 16_000));
    const { waveform: modelInput } = await _analyze(analyzer, audioInt16);

    expect(Array.from(modelInput)).toEqual(Array.from(_int16ToFloat(audioInt16)));
  }, 60_000);

  test("test_analyze_48k_input_runs", async () => {
    // End-to-end smoke: 48 kHz input -> resample -> features -> ONNX.
    //
    // We don't assert a specific prediction value (the model can move; the test
    // would become noise). We only assert the analysis returns well-formed
    // metrics, which proves the resampler produces a 16 kHz waveform that the
    // Whisper feature extractor accepts.
    const analyzer = createLocalSmartTurnAnalyzerV3();
    analyzer.setSampleRate(48_000);
    const { metrics } = await _analyze(analyzer, _toInt16(_synthesize48kSpeechlike()));

    expect([true, false]).toContain(metrics.isComplete);
    expect(metrics.probability).toBeGreaterThanOrEqual(0.0);
    expect(metrics.probability).toBeLessThanOrEqual(1.0);
  }, 60_000);
});
