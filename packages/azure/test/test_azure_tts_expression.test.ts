// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_azure_tts_expression.py

/** Tests for Azure TTS in expressive conversation. */

import { describe, expect, test } from "bun:test";

import { BaseExpressionAdapter } from "@pipedog/core/adapters/tts/base_expression_adapter";
import { TTSSpeakFrame, TTSTextFrame } from "@pipedog/core/frames/frames";
import { runTest } from "@pipedog/core/tests/utils";

import { AzureHDExpressionAdapter } from "../src/azure_adapter.ts";
import { AzureHttpTTSService, AzureTTSService } from "../src/tts.ts";
import { fakeAzure } from "./azure_tts_helpers.ts";

describe("TestAzureHDExpressionAdapter", () => {
  test("test_capabilities", () => {
    const capabilities = new AzureHDExpressionAdapter().capabilities()!;
    expect(capabilities.allowsFreeTextSounds).toBe(false);
    expect(capabilities.allowsFreeTextDelivery).toBe(false);
    expect(capabilities.emphasis).toBe(false);
    expect(capabilities.pauseRangeMs).toBeNull();
    expect(capabilities.deliveryName("apologetic")).toBe("remorseful");
    expect(capabilities.soundName("laugh")).toBe("laughter");
  });

  test("test_a_marker_where_the_style_changes", () => {
    const adapter = new AzureHDExpressionAdapter();
    expect(adapter.formatText("Hi.", ["calm"], null)).toBe("[calm] Hi.");
    expect(adapter.formatText("Hi.", ["calm"], ["calm"])).toBe("Hi.");
  });

  test("test_one_style_at_a_time_the_one_added_last", () => {
    const adapter = new AzureHDExpressionAdapter();
    expect(adapter.formatText("A B 7", ["calm", "slow"], ["calm"])).toBe("[slow] A B 7");
    expect(adapter.formatText(", okay.", ["calm"], ["calm", "slow"])).toBe("[calm] , okay.");
  });

  test("test_a_return_to_the_baseline_writes_neutral", () => {
    expect(new AzureHDExpressionAdapter().formatText("Bye.", [], ["calm"])).toBe("[Neutral] Bye.");
  });

  test("test_sounds", () => {
    expect(new AzureHDExpressionAdapter().formatSound("sighing")).toBe(" [sighing] ");
  });
});

describe.each([
  ["AzureTTSService", AzureTTSService],
  ["AzureHttpTTSService", AzureHttpTTSService],
] as const)("test_expression_adapter_follows_the_voice %s", (_name, serviceClass) => {
  test.each([
    ["en-US-Ava:DragonHDLatestNeural", AzureHDExpressionAdapter],
    ["en-US-Ava:DragonHDOmniLatestNeural", AzureHDExpressionAdapter],
    ["en-US-Tiana:DragonHDFlashLatestNeural", BaseExpressionAdapter],
    ["en-US-SaraNeural", BaseExpressionAdapter],
  ] as const)("%s", (voice, adapter) => {
    const service = new serviceClass({
      apiKey: "key",
      region: "eastus",
      settings: new serviceClass.Settings({ voice }),
    });
    expect(Object.getPrototypeOf(service.getExpressionAdapter())).toBe(adapter.prototype);
  });
});

test("test_markers_are_split_out_of_word_boundaries", async () => {
  // Azure reports markers across boundaries, joined to the words around them.
  const boundaries = ["[", "sighing] [", "sympathetic] It's", "is", "[", "slow] A"];
  const service = new AzureTTSService({
    apiKey: "key",
    region: "eastus",
    settings: new AzureTTSService.Settings({ voice: "en-US-Ava:DragonHDLatestNeural" }),
  });
  fakeAzure(service, (synthesizer) => synthesizer.say(...boundaries));

  const [down] = await runTest(service, {
    framesToSend: [new TTSSpeakFrame({ text: "[sighing] [sympathetic] It's is [slow] A" })],
  });

  // Each marker and each word is reported on its own.
  expect(
    down.filter((f) => f instanceof TTSTextFrame).map((f) => (f as TTSTextFrame).text),
  ).toEqual(["[sighing]", "[sympathetic]", "It's", "is", "[slow]", "A"]);
});
