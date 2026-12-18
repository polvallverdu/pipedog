// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_soniox_tts_expression.py

/** Tests for Soniox TTS in expressive conversation. */

import { describe, expect, test } from "bun:test";
import { BaseExpressionAdapter } from "@pipedog/core/adapters/tts/base_expression_adapter";
import { SonioxExpressionAdapter } from "../src/soniox_adapter.ts";
import { SonioxTTSService } from "../src/tts.ts";

describe("TestSonioxExpressionAdapter", () => {
  test("test_capabilities", () => {
    const capabilities = new SonioxExpressionAdapter().capabilities();
    expect(capabilities.allowsFreeTextSounds).toBe(false);
    expect(capabilities.allowsFreeTextDelivery).toBe(false);
    expect(capabilities.emphasis).toBeTruthy();
    expect(capabilities.deliveryName("sympathetic")).toBe("warm");
    expect(capabilities.deliveryName("soft")).toBe("softly");
    expect(capabilities.soundName("laugh")).toBe("laughs");
  });

  test("test_tags_where_delivery_changes", () => {
    const adapter = new SonioxExpressionAdapter();
    expect(adapter.formatText("Hi.", ["excited"], null)).toBe("[excited] Hi.");
    expect(adapter.formatText("Hi.", ["excited"], ["excited"])).toBe("Hi.");
    expect(adapter.formatText("A B 7", ["calm", "slow"], ["calm"])).toBe("[calm] [slowly] A B 7");
    expect(adapter.formatText("Hi.", ["fast"], null)).toBe("[quickly] Hi.");
  });

  test("test_a_return_to_the_baseline_writes_neutral", () => {
    const adapter = new SonioxExpressionAdapter();
    // A tag lasts past its sentence, so one spoken in a delivery ends by
    // setting it back...
    expect(adapter.formatText("Bye.", [], ["calm"])).toBe("[neutral] Bye.");
    expect(adapter.formatEnd(["calm"])).toBe(" [neutral]");
    // ...and a sentence in the baseline has nothing to set back.
    expect(adapter.formatText("Bye.", [], null)).toBe("Bye.");
    expect(adapter.formatEnd([])).toBe("");
  });

  test("test_emphasis", () => {
    const adapter = new SonioxExpressionAdapter();
    expect(adapter.formatText("now", ["calm", "emphasis"], ["calm"])).toBe("*now*");
  });

  test("test_sounds_and_pauses", () => {
    const adapter = new SonioxExpressionAdapter();
    expect(adapter.formatSound("clears throat")).toBe(" [clears throat] ");
    expect(adapter.formatPause(600)).toBe(" [pause] ");
    expect(adapter.formatPause(1200)).toBe(" [long pause] ");
  });
});

describe.each([
  ["tts-rt-v2", SonioxExpressionAdapter],
  ["tts-rt-v1", BaseExpressionAdapter],
] as const)("test_expression_adapter_follows_the_model", (model, adapter) => {
  test(`test_expression_adapter_follows_the_model[${model}]`, () => {
    const service = new SonioxTTSService({
      apiKey: "key",
      settings: new SonioxTTSService.Settings({ model }),
    });
    expect(service.getExpressionAdapter().constructor).toBe(adapter);
  });
});
