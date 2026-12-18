//
// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_xtts_tts_voice.py

// Tests for XTTSService voice validation at construction.
//
// XTTSService is deprecated upstream (since 1.7.0, removed in 2.0.0, no replacement), and
// deprecated APIs are not ported (docs/CONVENTIONS.md), so there is no XTTSService in pipedog.
// Every test here exercises only that deprecated class, hence test.skip.

import { describe, test } from "bun:test";

describe("test_xtts_tts_voice", () => {
  test.skip("test_a_voice_constructs", () => {
    // XTTSService is deprecated upstream and not ported.
  });

  for (const [id] of [["none"], ["blank"]] as const) {
    test.skip(`test_missing_or_blank_voice_is_rejected[${id}]`, () => {
      // XTTSService is deprecated upstream and not ported.
    });
  }
});
