// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/audio/resamplers/sinc_resampler.py

/**
 * One-shot windowed-sinc resampler for whole clips of audio.
 *
 * Each call resamples a complete clip, so the output lines up with the input
 * and nothing is held back for a later call. Use it for audio you already
 * have in full, such as a recorded tone or a buffered segment.
 *
 * PORTING NOTE: upstream runs the filter in the `pipecat-resampler` C
 * extension; here it is the pure-TypeScript `Resampler` from
 * `sinc_filter.ts`, with the same lengths and alignment (samples are not
 * bit-identical).
 */

import { BaseAudioResampler } from "./base_audio_resampler.ts";
import { Resampler } from "./sinc_filter.ts";

/** Options of `SincAudioResampler`: reserved for forward compatibility; currently ignored. */
export type SincAudioResamplerOptions = Record<string, unknown>;

/**
 * One-shot resampler with a polyphase windowed-sinc filter.
 *
 * Each call resamples a whole clip, taken to be silent before and after it.
 * The output lines up with the input and holds the clip's length at the
 * output rate, rounded to the nearest sample. The filter keeps the lower
 * rate's band flat up to 90% of its Nyquist frequency, and attenuates
 * aliasing and images by about 90 dB. It uses the same filter as
 * `SincStreamAudioResampler`.
 *
 * Notes:
 * - Only supports mono audio (1 channel).
 * - Input must be 16-bit signed PCM audio as raw bytes.
 */
export class SincAudioResampler extends BaseAudioResampler {
  protected _resampler: Resampler | null = null;

  /**
   * Initialize the resampler.
   *
   * @param _options Reserved for forward compatibility; currently ignored.
   */
  constructor(_options: SincAudioResamplerOptions = {}) {
    super();
  }

  /**
   * Resample a whole clip of audio.
   *
   * @param audio Input audio data as raw bytes (16-bit signed integers).
   * @param inRate Original sample rate in Hz.
   * @param outRate Target sample rate in Hz.
   * @returns Resampled audio data as raw bytes (16-bit signed integers).
   */
  async resample(audio: Uint8Array, inRate: number, outRate: number): Promise<Uint8Array> {
    if (inRate === outRate) {
      return audio;
    }
    return this._useRates(inRate, outRate).resample(audio);
  }

  /** Return a resampler for these rates, building a new one when they change. */
  protected _useRates(inRate: number, outRate: number): Resampler {
    let resampler = this._resampler;
    if (!resampler || resampler.inRate !== inRate || resampler.outRate !== outRate) {
      resampler = this._resampler = new Resampler(inRate, outRate);
    }
    return resampler;
  }
}
