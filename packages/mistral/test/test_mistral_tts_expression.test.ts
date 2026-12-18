// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_mistral_tts_expression.py

/** Tests for Mistral TTS in expressive conversation. */

import { describe, expect, test } from "bun:test";
import { BaseExpressionAdapter } from "@pipedog/core/adapters/tts/base_expression_adapter";
import { MistralExpressionAdapter } from "../src/mistral_tts_adapter.ts";
import { MistralTTSService } from "../src/tts.ts";

describe("TestMistralExpressionAdapter", () => {
  test("test_capabilities", () => {
    const capabilities = new MistralExpressionAdapter().capabilities();
    expect(capabilities.allowsFreeTextSounds).toBe(false);
    expect(capabilities.allowsFreeTextDelivery).toBe(false);
    expect(capabilities.emphasis).toBe(false);
    expect(capabilities.pauseRangeMs).toBeNull();
    expect(capabilities.deliveryName("sympathetic")).toBe("warm");
    expect(capabilities.soundName("clear throat")).toBe("throat clearing");
  });

  test("test_tags_where_emotion_or_pace_changes", () => {
    const adapter = new MistralExpressionAdapter();
    expect(adapter.formatText("Hi.", ["happy"], null)).toBe("[emotion=happy] Hi.");
    expect(adapter.formatText("Hi.", ["happy"], ["happy"])).toBe("Hi.");
    expect(adapter.formatText("A B 7", ["calm", "slow"], ["calm"])).toBe("[pace=slow] A B 7");
    expect(adapter.formatText("Hi.", ["calm", "fast"], null)).toBe("[emotion=calm][pace=fast] Hi.");
  });

  test("test_a_return_to_the_normal_pace_writes_moderate", () => {
    const adapter = new MistralExpressionAdapter();
    expect(adapter.formatText(", thanks.", ["calm"], ["calm", "slow"])).toBe(
      "[pace=moderate] , thanks.",
    );
  });

  test("test_a_return_to_the_baseline_writes_no_emotion", () => {
    expect(new MistralExpressionAdapter().formatText("Bye.", [], ["happy"])).toBe("Bye.");
  });

  test("test_one_emotion_at_a_time", () => {
    const adapter = new MistralExpressionAdapter();
    expect(adapter.formatText("Hi.", ["happy", "warm"], null)).toBe("[emotion=happy] Hi.");
  });

  test("test_sounds", () => {
    expect(new MistralExpressionAdapter().formatSound("laugh hard")).toBe("[laugh hard]");
  });
});

describe("test_expression_adapter_follows_the_model", () => {
  const cases: [string, typeof BaseExpressionAdapter][] = [
    ["voxtral-mini-tts-3-0", MistralExpressionAdapter],
    ["voxtral-mini-tts-3", MistralExpressionAdapter],
    ["voxtral-mini-tts-2603", BaseExpressionAdapter],
  ];
  for (const [model, adapter] of cases) {
    test(`${model}`, () => {
      const service = new MistralTTSService({
        apiKey: "key",
        settings: new MistralTTSService.Settings({ model }),
      });
      expect(service.getExpressionAdapter().constructor).toBe(adapter);
    });
  }
});
