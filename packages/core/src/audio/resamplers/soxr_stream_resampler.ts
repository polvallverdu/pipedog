// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/audio/resamplers/soxr_stream_resampler.py

/**
 * SoX-based audio resampler stream implementation.
 *
 * Provides an audio resampler that uses the SoX ResampleStream library for
 * very high quality audio sample rate conversion.
 *
 * PORTING NOTES:
 * - `SOXRStreamAudioResampler` is deprecated upstream (since 1.16.0, removed
 *   in 2.0.0) and is not ported: use `SincStreamAudioResampler`
 *   (`./sinc_stream_resampler.ts`) or `createStreamResampler()`. This module
 *   keeps only pipedog's `SoxrResampleStream` helper.
 * - libsoxr is not used. `soxr.ResampleStream` is replaced by a stream from
 *   the resampler engine (`engine.ts`): `@pipedog/resampler-wasm` by default,
 *   a pure-TypeScript windowed-sinc fallback if that cannot load, or whatever
 *   `setResamplerEngine()` installed. `await getResamplerEngine()` before
 *   creating one.
 */

import type { SoxrQuality } from "./base_audio_resampler.ts";
import { getLoadedResamplerEngine, type ResamplerEngine, type ResamplerStream } from "./engine.ts";

/**
 * Stand-in for `soxr.ResampleStream` (mono, int16): a stream of the resampler
 * engine (the loaded/injected one unless `engine` is given).
 *
 * @internal
 */
export class SoxrResampleStream {
  protected _stream: ResamplerStream;

  constructor(
    options: {
      inRate: number;
      outRate: number;
      numChannels: number;
      quality: SoxrQuality;
    },
    engine: ResamplerEngine | null = getLoadedResamplerEngine(),
  ) {
    if (!engine) {
      throw new Error(
        "no resampler engine loaded yet: `await getResamplerEngine()` (audio/resamplers/engine) first",
      );
    }
    this._stream = engine.createStream(options);
  }

  resampleChunk(chunk: Int16Array, last = false): Int16Array {
    return this._stream.resampleChunk(chunk, last);
  }

  clear(): void {
    this._stream.clear();
  }

  /** Free the engine's state (WASM memory). */
  destroy(): void {
    this._stream.destroy?.();
  }
}
