// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/audio/speech_segment_buffer.py

/** A buffer that keeps one stretch of speech, with the audio just before it. */

export interface SpeechSegmentBufferOptions {
  /**
   * Seconds of audio kept from before speech starts. The VAD can report
   * speech most of a second after it starts. Defaults to 1.0.
   */
  preSpeechSecs?: number;
  /** The most seconds a segment keeps, its last ones, or null to keep it all. */
  maxSecs?: number | null;
}

/**
 * Keeps the audio of one stretch of speech, with the audio just before it.
 *
 * Between stretches of speech it keeps only the last `preSpeechSecs` of
 * audio, which holds the start of the speech the VAD reports late. From
 * `start()` to `stop()` it keeps everything, or the last `maxSecs` of it, and
 * `stop()` returns the segment. The audio is 16-bit mono PCM.
 *
 * @example
 * ```ts
 * const buffer = new SpeechSegmentBuffer();
 * buffer.setSampleRate(16000);
 *
 * buffer.append(audio); // every input audio chunk
 * buffer.start(); // when the VAD reports speech
 * const segment = buffer.stop(); // when the VAD reports silence
 * ```
 */
export class SpeechSegmentBuffer {
  protected _preSpeechSecs: number;
  protected _maxSecs: number | null;
  protected _preSpeechSize = 0;
  protected _maxSize: number | null = null;
  protected _buffer: Uint8Array = new Uint8Array(0);
  protected _speaking = false;

  /**
   * Initialize the buffer.
   *
   * @param options `preSpeechSecs` and `maxSecs`.
   */
  constructor(options: SpeechSegmentBufferOptions = {}) {
    this._preSpeechSecs = options.preSpeechSecs ?? 1.0;
    this._maxSecs = options.maxSecs ?? null;
  }

  /** Whether a segment is under way, between `start()` and `stop()`. */
  get speaking(): boolean {
    return this._speaking;
  }

  /**
   * Set the sample rate of the audio to come.
   *
   * @param sampleRate Audio sample rate in Hz.
   */
  setSampleRate(sampleRate: number): void {
    this._preSpeechSize = Math.trunc(sampleRate * this._preSpeechSecs) * 2;
    this._maxSize = this._maxSecs !== null ? Math.trunc(sampleRate * this._maxSecs) * 2 : null;
  }

  /**
   * Add audio, dropping the oldest beyond what the buffer keeps.
   *
   * @param audio 16-bit mono PCM audio.
   */
  append(audio: Uint8Array): void {
    const joined = new Uint8Array(this._buffer.length + audio.length);
    joined.set(this._buffer);
    joined.set(audio, this._buffer.length);
    this._buffer = joined;
    this._trim();
  }

  /** Start a segment, with the audio kept from before it. */
  start(): void {
    this._speaking = true;
    this._trim();
  }

  /**
   * End the segment and return its audio, emptying the buffer.
   *
   * @returns The segment's 16-bit mono PCM audio.
   */
  stop(): Uint8Array {
    this._speaking = false;
    const segment = this._buffer;
    this._buffer = new Uint8Array(0);
    return segment;
  }

  protected _trim(): void {
    const limit = this._speaking ? this._maxSize : this._preSpeechSize;
    if (limit !== null && this._buffer.length > limit) {
      this._buffer = this._buffer.slice(this._buffer.length - limit);
    }
  }
}
