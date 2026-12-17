// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/audio/resamplers/soxr_resampler.py

/**
 * SoX-based audio resampler implementation.
 *
 * Provides an audio resampler that uses the SoX resampler library for very
 * high-quality audio sample rate conversion.
 *
 * PORTING NOTES:
 * - `SOXRAudioResampler` is deprecated upstream (since 1.16.0, removed in
 *   2.0.0) and is not ported: use `SincAudioResampler`
 *   (`./sinc_resampler.ts`) or `createFileResampler()`. This module keeps
 *   only pipedog's `soxrResample()` and `bytesToInt16()` helpers.
 * - libsoxr is not used. `soxr.resample()` is replaced by the
 *   resampler engine from `engine.ts`: `@pipedog/resampler-wasm` (rubato
 *   windowed sinc in WebAssembly) by default, a pure-TypeScript windowed-sinc
 *   fallback if that cannot load, or whatever `setResamplerEngine()` installed.
 *   Output lengths follow soxr's; the samples differ slightly because the
 *   filters differ.
 */

import type { SoxrQuality } from "./base_audio_resampler.ts";
import { getLoadedResamplerEngine } from "./engine.ts";

/**
 * Stand-in for `soxr.resample()`: resample a whole mono signal.
 *
 * Synchronous, like soxr's: it uses the engine already loaded (or injected)
 * and throws if there is none yet. `await getResamplerEngine()` first.
 *
 * @internal
 */
export function soxrResample<T extends Int16Array | Float32Array>(
  audio: T,
  inRate: number,
  outRate: number,
  quality: SoxrQuality,
): T {
  const engine = getLoadedResamplerEngine();
  if (!engine) {
    throw new Error(
      "no resampler engine loaded yet: `await getResamplerEngine()` (audio/resamplers/engine) first",
    );
  }
  return engine.resample(audio, inRate, outRate, quality);
}

/** View (or copy, if unaligned) 16-bit PCM bytes as samples. @internal */
export function bytesToInt16(audio: Uint8Array): Int16Array {
  const length = audio.length >> 1;
  if (audio.byteOffset % 2 !== 0) {
    return new Int16Array(audio.slice(0, length * 2).buffer);
  }
  return new Int16Array(audio.buffer, audio.byteOffset, length);
}
