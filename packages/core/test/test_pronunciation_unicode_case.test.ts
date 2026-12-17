// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_pronunciation_unicode_case.py

import { expect, test } from "bun:test";

import { pronunciationTransform } from "../src/utils/text/transforms/pronunciations.ts";

// The last "Kelvin" starts with the Kelvin sign (U+212A), not "K".
test.each(["iris", "IRIS", "İris", "ıris", "sun", "ſun", "Kelvin", "Kelvin"])(
  "test_pronunciation_case_insensitive_matches_keep_their_ipa[%s]",
  async (word) => {
    const transform = pronunciationTransform(
      { iris: "aɪrɪs", sun: "sʌn", kelvin: "kɛlvɪn" },
      (text, ipa) => `<${ipa}>${text}</${ipa}>`,
    );
    const ipa = ["sun", "ſun"].includes(word)
      ? "sʌn"
      : ["Kelvin", "Kelvin"].includes(word)
        ? "kɛlvɪn"
        : "aɪrɪs";
    expect(await transform(word, "*")).toEqual(`<${ipa}>${word}</${ipa}>`);
  },
);
