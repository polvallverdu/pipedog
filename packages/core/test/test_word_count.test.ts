// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_word_count.py

import { describe, expect, test } from "bun:test";

import { countSpokenWords } from "../src/utils/text/word_count.ts";

describe("TestCountSpokenWords", () => {
  test("test_whitespace_separated_tokens", () => {
    expect(countSpokenWords("Hello there!")).toEqual(2);
    expect(countSpokenWords("don't stop")).toEqual(2);
    expect(countSpokenWords("")).toEqual(0);
    expect(countSpokenWords("   ")).toEqual(0);
  });

  test("test_each_cjk_character_counts", () => {
    expect(countSpokenWords("等一下，这辆车的价格是多少？")).toEqual(12);
    expect(countSpokenWords("こんにちは")).toEqual(5);
    expect(countSpokenWords("Hello 你好")).toEqual(3);
    expect(countSpokenWords("100元")).toEqual(2);
  });

  test("test_supplementary_cjk_characters_count_individually", () => {
    for (const codepoint of [
      0x20000, // Extension B
      0x2a700, // Extension C
      0x2b740, // Extension D
      0x2b820, // Extension E
      0x2ceb0, // Extension F
      0x2ebf0, // Extension I
      0x2f800, // Compatibility Ideographs Supplement
      0x30000, // Extension G
      0x31350, // Extension H
      0x323b0, // Extension J
    ]) {
      const char = String.fromCodePoint(codepoint);
      expect(countSpokenWords(char.repeat(2)), `codepoint=0x${codepoint.toString(16)}`).toEqual(2);
    }
  });

  test("test_supplementary_cjk_characters_separate_other_runs", () => {
    expect(countSpokenWords("Hello𠮷𠮷100")).toEqual(4);
    expect(countSpokenWords("𠮷、𠮷。")).toEqual(2);
  });

  test("test_hangul_stays_one_token", () => {
    expect(countSpokenWords("안녕하세요")).toEqual(1);
    expect(countSpokenWords("안녕 하세요")).toEqual(2);
  });
});
