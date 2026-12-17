// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/audio/resamplers/sinc_stream_resampler.py

/**
 * Streaming windowed-sinc resampler whose output keeps pace with its input.
 *
 * Every call returns exactly the audio its input amounts to at the output
 * rate, carrying any fraction of a sample into the next call, so equal input
 * chunks come out as equal output chunks. That makes it safe to use on audio
 * that has already been paced, such as the chunks an output transport sends.
 *
 * PORTING NOTES:
 * - Upstream runs the filter in the `pipecat-resampler` C extension; here it
 *   is the pure-TypeScript `StreamResampler` from `sinc_filter.ts`, with the
 *   same pacing and delay contract (samples are not bit-identical).
 * - The deprecated `clear_after_secs` parameter (since 1.16.0, removed in
 *   2.0.0) and the inactivity clearing it drives are not ported: call
 *   `flush()` or `reset()` at the end of each stream instead.
 */

import { BaseAudioResampler } from "./base_audio_resampler.ts";
import { StreamResampler } from "./sinc_filter.ts";

/** Options of `SincStreamAudioResampler`: reserved for forward compatibility; currently ignored. */
export type SincStreamAudioResamplerOptions = Record<string, unknown>;

/**
 * Streaming resampler with a polyphase windowed-sinc filter.
 *
 * The output keeps pace with the input: every call returns exactly the audio
 * its input amounts to at the output rate, so equal input chunks come out as
 * equal output chunks, the first one included. The filter delays the audio
 * by a few milliseconds instead of holding output back. Call `flush()` where
 * a stream ends to emit those milliseconds, or `reset()` where a stream is
 * dropped, so the next stream doesn't start with the end of this one.
 *
 * The filter keeps the lower rate's band flat up to 90% of its Nyquist
 * frequency, and attenuates aliasing and images by about 90 dB.
 *
 * Notes:
 * - Only supports mono audio (1 channel).
 * - Input must be 16-bit signed PCM audio as raw bytes.
 * - A resampler converts between one pair of rates.
 */
export class SincStreamAudioResampler extends BaseAudioResampler {
  protected _resampler: StreamResampler | null = null;

  /**
   * Initialize the resampler.
   *
   * @param _options Reserved for forward compatibility; currently ignored.
   */
  constructor(_options: SincStreamAudioResamplerOptions = {}) {
    super();
  }

  /**
   * Resample one chunk of audio.
   *
   * @param audio Input audio data as raw bytes (16-bit signed integers).
   * @param inRate Original sample rate in Hz.
   * @param outRate Target sample rate in Hz.
   * @returns Resampled audio data as raw bytes (16-bit signed integers).
   * @throws Error If the resampler already converts between other rates.
   */
  async resample(audio: Uint8Array, inRate: number, outRate: number): Promise<Uint8Array> {
    if (inRate === outRate) {
      return audio;
    }
    const resampler = this._useRates(inRate, outRate);
    return resampler.process(audio);
  }

  /**
   * Emit the audio the filter is delaying and reset for the next stream.
   *
   * @returns The remaining resampled audio as raw bytes, empty if no audio
   *   has been resampled yet.
   */
  override async flush(): Promise<Uint8Array> {
    if (!this._resampler) {
      return new Uint8Array(0);
    }
    return this._resampler.flush();
  }

  /** Discard the audio held in the filter and reset for the next stream. */
  override async reset(): Promise<void> {
    if (this._resampler) {
      this._resampler.reset();
    }
  }

  /** Create the resampler on first use, and refuse another pair of rates after. */
  protected _useRates(inRate: number, outRate: number): StreamResampler {
    if (!this._resampler) {
      this._resampler = new StreamResampler(inRate, outRate);
    } else if (inRate !== this._resampler.inRate || outRate !== this._resampler.outRate) {
      throw new Error(
        `SincStreamAudioResampler cannot be reused with different sample rates: ` +
          `expected ${this._resampler.inRate}->${this._resampler.outRate}, ` +
          `got ${inRate}->${outRate}`,
      );
    }
    return this._resampler;
  }
}
