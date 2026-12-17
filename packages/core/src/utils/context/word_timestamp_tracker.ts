// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/utils/context/word_timestamp_tracker.py

/** Timestamps for the words a TTS service speaks. */

import { secondsToNanoseconds } from "../time.ts";

/**
 * A word a TTS provider reported: `[word, start]`, or `[word, start, end]` when
 * the provider reports where it ends, in seconds from the start of its audio.
 */
export type WordTime =
  | readonly [word: string, start: number]
  | readonly [word: string, start: number, end: number | null];

/** Get where a reported word ends, or `null` when it wasn't reported. */
export function wordTimeEnd(wordTime: WordTime): number | null {
  return wordTime.length > 2 ? (wordTime[2] ?? null) : null;
}

export interface WordTimestampOptions {
  /** The word. */
  word: string;
  /** Seconds from the start of the word's audio. */
  timestamp: number;
  /** The audio context the word belongs to. */
  contextId: string | null;
  /** Whether the word carries its own spacing. */
  includesInterFrameSpaces?: boolean;
  /**
   * Seconds from the start of the word's audio to where the word ends, or
   * `null` when the provider doesn't report it.
   */
  end?: number | null;
}

/**
 * A word a TTS provider reported, and when it is spoken.
 *
 * - `word`: the word.
 * - `timestamp`: seconds from the start of the word's audio.
 * - `contextId`: the audio context the word belongs to.
 * - `includesInterFrameSpaces`: whether the word carries its own spacing.
 * - `end`: seconds from the start of the word's audio to where the word ends,
 *   or `null` when the provider doesn't report it.
 */
export class WordTimestamp {
  word: string;
  timestamp: number;
  contextId: string | null;
  includesInterFrameSpaces: boolean;
  end: number | null;

  constructor(options: WordTimestampOptions) {
    this.word = options.word;
    this.timestamp = options.timestamp;
    this.contextId = options.contextId;
    this.includesInterFrameSpaces = options.includesInterFrameSpaces ?? false;
    this.end = options.end ?? null;
  }
}

/**
 * Turns word times reported from the start of their audio into PTS.
 *
 * Timing starts when a context's audio starts playing, or where the words
 * before it end if that is later. A context's audio is pushed as soon as it
 * arrives, often while the one before it is still playing, so it is the
 * previous words that say when it is heard. Words reported before timing
 * starts are cached and handed back by `start`.
 *
 * `lastPts` is the PTS of the last word frame, and `uninterruptibleLastPts`
 * that of the last uninterruptible one. `lastEndPts` is the PTS where the
 * words timed so far end, as far as the provider reports word ends.
 * `replyLastPts` is the PTS of the last word since `startReply`.
 */
export class WordTimestampTracker {
  protected _baseline: number | null = null;
  protected _cached: WordTimestamp[] = [];
  protected _replyStartPts = 0;
  lastPts = 0;
  uninterruptibleLastPts = 0;
  lastEndPts = 0;

  /** Whether words are being timed. */
  get started(): boolean {
    return this._baseline !== null;
  }

  /** The PTS of the reply's last word, or `null` if the reply timed no words. */
  get replyLastPts(): number | null {
    return this.lastPts !== this._replyStartPts ? this.lastPts : null;
  }

  /** Note where a reply's words start, for `replyLastPts`. */
  startReply(): void {
    this._replyStartPts = this.lastPts;
  }

  /**
   * Get the PTS the next context's words are timed from.
   *
   * @param now The current clock time, in nanoseconds.
   * @returns The later of now and where the words before it end.
   */
  baseline(now: number): number {
    return Math.max(this.lastPts, this.lastEndPts, now);
  }

  /**
   * Start timing words, if not started yet.
   *
   * @param now The current clock time, in nanoseconds.
   * @returns The words cached until now, to time in order.
   */
  start(now: number): WordTimestamp[] {
    if (this._baseline !== null) {
      return [];
    }
    this._baseline = this.baseline(now);
    const cached = this._cached;
    this._cached = [];
    return cached;
  }

  /**
   * Hold a word until timing starts.
   *
   * @param word The word reported before timing started.
   */
  cache(word: WordTimestamp): void {
    this._cached.push(word);
  }

  /**
   * Get the PTS of a word.
   *
   * @param timestamp Seconds from the start of the word's audio.
   * @returns The word's PTS, in nanoseconds.
   */
  pts(timestamp: number): number {
    if (this._baseline === null) {
      throw new Error("WordTimestampTracker.pts() called before start()");
    }
    return this._baseline + secondsToNanoseconds(timestamp);
  }

  /**
   * Note where a timed word ends.
   *
   * @param end Seconds from the start of the word's audio to its end.
   */
  endWord(end: number): void {
    this.lastEndPts = Math.max(this.lastEndPts, this.pts(end));
  }

  /** Stop timing words and drop the cached ones. */
  reset(): void {
    this._baseline = null;
    this._cached = [];
  }
}
