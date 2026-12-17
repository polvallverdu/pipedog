// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/utils/text/word_count.py

/** Spoken-word counting for transcripts that may omit spaces. */

import { isPunctuation, isSpace } from "./alnum_utils.ts";

// Chinese and Japanese letters, including supplementary ideographs. Hangul is
// omitted: Korean separates words with spaces, so a Hangul token stays one word.
const _CJK_RANGES: readonly (readonly [number, number])[] = [
  [0x3400, 0x4dbf], // CJK Unified Ideographs Extension A
  [0x4e00, 0x9fff], // CJK Unified Ideographs
  [0xf900, 0xfaff], // CJK Compatibility Ideographs
  [0x3040, 0x30ff], // Hiragana and Katakana
  [0x31f0, 0x31ff], // Katakana Phonetic Extensions
  [0xff66, 0xff9d], // Halfwidth Katakana
  [0x20000, 0x2a6df], // CJK Unified Ideographs Extension B
  [0x2a700, 0x2b73f], // CJK Unified Ideographs Extension C
  [0x2b740, 0x2b81f], // CJK Unified Ideographs Extension D
  [0x2b820, 0x2ceaf], // CJK Unified Ideographs Extension E
  [0x2ceb0, 0x2ebef], // CJK Unified Ideographs Extension F
  [0x2ebf0, 0x2ee5f], // CJK Unified Ideographs Extension I
  [0x2f800, 0x2fa1f], // CJK Compatibility Ideographs Supplement
  [0x30000, 0x3134f], // CJK Unified Ideographs Extension G
  [0x31350, 0x323af], // CJK Unified Ideographs Extension H
  [0x323b0, 0x3347f], // CJK Unified Ideographs Extension J
];

/** Whether `char` is a Chinese or Japanese letter, not punctuation in those blocks. */
function _isCjkWordChar(char: string): boolean {
  const code = char.codePointAt(0) as number;
  if (!_CJK_RANGES.some(([start, end]) => start <= code && code <= end)) {
    return false;
  }
  return !isPunctuation(char);
}

/** Python's `str.split()`: split on runs of whitespace, dropping empty tokens. */
function _splitWhitespace(text: string): string[][] {
  const tokens: string[][] = [];
  let token: string[] = [];
  for (const char of text) {
    if (isSpace(char)) {
      if (token.length > 0) tokens.push(token);
      token = [];
    } else {
      token.push(char);
    }
  }
  if (token.length > 0) tokens.push(token);
  return tokens;
}

/**
 * Count spoken words, treating each Chinese or Japanese character as a word.
 *
 * Whitespace-separated tokens count as one word, the same as Python's
 * `str.split`. Chinese and Japanese are written without spaces between words,
 * so each ideograph, hiragana, or katakana character inside a token counts as
 * one word. Punctuation in that token does not. A run of other characters in
 * the same token, such as a Latin word or a number, still counts as one word.
 *
 * @param text Transcript or reply text.
 * @returns The number of spoken words.
 */
export function countSpokenWords(text: string): number {
  let total = 0;
  // Tokens are lists of code points, as Python iterates a `str`.
  for (const token of _splitWhitespace(text)) {
    if (!token.some(_isCjkWordChar)) {
      total += 1;
      continue;
    }
    let inRun = false;
    for (const char of token) {
      if (_isCjkWordChar(char)) {
        total += 1;
        inRun = false;
      } else if (isPunctuation(char)) {
        inRun = false;
      } else if (!inRun) {
        total += 1;
        inRun = true;
      }
    }
  }
  return total;
}
