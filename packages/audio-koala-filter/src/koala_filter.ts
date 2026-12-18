// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/audio/filters/koala_filter.py

/**
 * Koala noise suppression audio filter for Pipecat.
 *
 * This module provides an audio filter implementation using PicoVoice's Koala
 * Noise Suppression engine to reduce background noise in audio streams.
 *
 * PORTING NOTES:
 * - STUB: upstream uses the native `pvkoala` library. The engine is not ported
 *   yet: the default factory throws "not ported yet". Pass `koala` (a factory
 *   returning a `KoalaLike`, e.g. a wrapper over `@picovoice/koala-node` or
 *   `@picovoice/koala-web`) to use the filter.
 */

import { BaseAudioFilter } from "@pipedog/core/audio/filters/base_audio_filter";
import { type FilterControlFrame, FilterEnableFrame } from "@pipedog/core/frames/frames";

/** The part of a `pvkoala.Koala` instance the filter uses. */
export interface KoalaLike {
  /** Sample rate Koala requires, in Hz. */
  readonly sampleRate: number;
  /** Number of samples Koala processes per call. */
  readonly frameLength: number;
  /** Denoise exactly `frameLength` 16-bit samples. */
  process(pcm: Int16Array): Int16Array | number[];
  /** Reset the engine's internal state. */
  reset(): void;
}

/** Creates the Koala engine (the equivalent of `pvkoala.create(access_key=...)`). */
export type KoalaFactory = (accessKey: string) => KoalaLike;

const defaultFactory: KoalaFactory = () => {
  // STUB: pvkoala has no edge-compatible port yet.
  throw new Error("not ported yet: pvkoala (pass the `koala` option to supply an engine)");
};

export interface KoalaFilterOptions {
  /** PicoVoice access key for Koala engine authentication. */
  accessKey: string;
  /** Creates the Koala engine (default: a stub that throws "not ported yet"). */
  koala?: KoalaFactory | null;
}

/**
 * Audio filter using Koala Noise Suppression from PicoVoice.
 *
 * Provides real-time noise suppression for audio streams using PicoVoice's
 * Koala engine. The filter buffers audio data to match Koala's required
 * frame length and processes it in chunks.
 */
export class KoalaFilter extends BaseAudioFilter {
  protected _accessKey: string;
  protected _filtering = true;
  protected _sampleRate = 0;
  protected _koala: KoalaLike;
  protected _koalaReady = true;
  protected _audioBuffer: Uint8Array = new Uint8Array(0);

  /** @param options `accessKey`: PicoVoice access key for Koala engine authentication. */
  constructor(options: KoalaFilterOptions) {
    super();
    this._accessKey = options.accessKey;
    this._koala = (options.koala ?? defaultFactory)(`${this._accessKey}`);
  }

  /**
   * Initialize the filter with the transport's sample rate.
   *
   * If the sample rate isn't the one Koala requires, an `Error` is thrown and
   * `filter()` passes audio through unchanged.
   *
   * @param sampleRate The sample rate of the input transport in Hz.
   */
  async start(sampleRate: number): Promise<void> {
    this._sampleRate = sampleRate;
    this._koalaReady = this._sampleRate === this._koala.sampleRate;
    if (!this._koalaReady) {
      throw new Error(
        `Koala filter needs sample rate ${this._koala.sampleRate} (got ${this._sampleRate})`,
      );
    }
  }

  /** Clean up the Koala engine when stopping. */
  async stop(): Promise<void> {
    this._koala.reset();
  }

  /**
   * Process control frames to enable/disable filtering.
   *
   * @param frame The control frame containing filter commands.
   */
  async processFrame(frame: FilterControlFrame): Promise<void> {
    if (frame instanceof FilterEnableFrame) {
      this._filtering = frame.enable;
    }
  }

  /**
   * Apply Koala noise suppression to audio data.
   *
   * Buffers incoming audio and processes it in chunks that match Koala's
   * required frame length. Returns filtered audio data.
   *
   * @param audio Raw audio data as bytes to be filtered.
   * @returns Noise-suppressed audio data as bytes.
   */
  async filter(audio: Uint8Array): Promise<Uint8Array> {
    if (!this._koalaReady || !this._filtering) {
      return audio;
    }

    const joined = new Uint8Array(this._audioBuffer.length + audio.length);
    joined.set(this._audioBuffer, 0);
    joined.set(audio, this._audioBuffer.length);
    this._audioBuffer = joined;

    const filteredData: number[] = [];

    let numFrames = Math.floor(this._audioBuffer.length / 2);
    while (numFrames >= this._koala.frameLength) {
      // Grab the number of frames required by Koala.
      const numBytes = this._koala.frameLength * 2;
      // Copy so the Int16Array is aligned.
      const chunk = this._audioBuffer.slice(0, numBytes);
      // Process audio
      const data = new Int16Array(chunk.buffer, 0, this._koala.frameLength);
      for (const s of this._koala.process(data)) {
        filteredData.push(s);
      }
      // Adjust audio buffer and check again
      this._audioBuffer = this._audioBuffer.slice(numBytes);
      numFrames = Math.floor(this._audioBuffer.length / 2);
    }

    const out = Int16Array.from(filteredData);
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  }
}
