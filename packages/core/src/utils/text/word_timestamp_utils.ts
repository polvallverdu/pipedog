// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/utils/text/word_timestamp_utils.py

/** Utilities for normalizing word-timestamp streams from TTS services. */

import { type WordTime, wordTimeEnd } from "../context/word_timestamp_tracker.ts";

const TAG_RE = /<[^>]+>/g;
const ALNUM_RE = /[\p{L}\p{N}]/u;

/**
 * Merge punctuation/space-only tokens into the preceding word.
 *
 * Some TTS services (e.g. Inworld) emit spaces and punctuation as separate
 * word-timestamp tokens rather than attaching them to the adjacent word.
 * This function collapses those tokens so downstream consumers always receive
 * words with trailing punctuation already attached — identical to the format
 * produced by ElevenLabs or Cartesia.
 *
 * A token is considered punct/space-only when its text contains no alphanumeric
 * characters after stripping XML/HTML tags. Such tokens are appended to the
 * preceding word's text and their timestamp is discarded (the preceding word's
 * timestamp is kept); when tokens carry an end, the merged word ends where the
 * last token merged into it does. Leading punct/space tokens with no preceding word are
 * silently discarded. Every output token is stripped of leading and trailing
 * whitespace (spaces, tabs, newlines).
 *
 * @param wordTimes Raw list of `[word, timestamp]` pairs, or `[word, timestamp,
 *   end]` triples, from the TTS service.
 * @returns Merged list where every entry contains at least one alphanumeric
 *   character and has no leading or trailing whitespace.
 *
 * @example
 * mergePunctTokens([["questions", 1.0], [", ", 1.2], ["explain", 1.4]]);
 * // → [["questions,", 1.0], ["explain", 1.4]]
 */
export function mergePunctTokens(wordTimes: readonly WordTime[]): WordTime[] {
  const merged: [string, number, (number | null)?][] = [];
  for (const wordTime of wordTimes) {
    const word = wordTime[0];
    const stripped = word.replace(TAG_RE, "");
    const hasAlnum = ALNUM_RE.test(stripped);
    if (!hasAlnum) {
      const last = merged[merged.length - 1];
      if (last) {
        last[0] += word;
        const end = wordTimeEnd(wordTime);
        if (end !== null) {
          last.length = 2;
          last.push(end);
        }
      }
      // else: leading punct/space with no preceding word → discard
    } else {
      merged.push([...wordTime] as [string, number, (number | null)?]);
    }
  }
  return merged.map(([word, ...rest]) => [word.trim(), ...rest] as unknown as WordTime);
}
