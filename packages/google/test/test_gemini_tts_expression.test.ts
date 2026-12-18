// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_gemini_tts_expression.py

/** Tests for Gemini TTS in expressive conversation. */

import { afterEach, describe, expect, test } from "bun:test";
import { BaseExpressionAdapter } from "@pipedog/core/adapters/tts/base_expression_adapter";
import { DeliveryScope } from "@pipedog/core/expressive/expression";
import {
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
} from "@pipedog/core/frames/frames";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { runTest } from "@pipedog/core/tests/utils";
import { Gemini38ExpressionAdapter } from "../src/gemini_tts_adapter.ts";
import { GeminiTTSService, GeminiTTSSettings } from "../src/tts.ts";
import { type FakeGenaiServer, startFakeGenaiServer } from "./google_fakes.ts";

describe("TestGemini38ExpressionAdapter", () => {
  test("test_performs_every_universal_delivery_between_sentences", () => {
    const capabilities = new Gemini38ExpressionAdapter().capabilities();
    expect(capabilities.allowsFreeTextDelivery).toBeTruthy();
    expect(capabilities.allowsFreeTextSounds).toBeFalsy();
    expect(capabilities.deliveryScope).toBe(DeliveryScope.SENTENCE);
    expect(capabilities.emphasis).toBeTruthy();
    expect(capabilities.soundName("clear throat")).toBe("throat-clearing");
    // Delivery is free text, so a name that isn't universal is performed as written,
    // while sounds are a fixed list.
    expect(capabilities.deliveryName("british accent")).toBe("british accent");
    expect(capabilities.soundName("beatbox")).toBeNull();
  });

  test("test_delivery_is_a_request_style", () => {
    const adapter = new Gemini38ExpressionAdapter();
    expect(adapter.requestSettings(["calm", "slow"])).toEqual({ style: "calm, speaking slowly" });
    expect(adapter.requestSettings(["emphasis"])).toEqual({});
    expect(adapter.requestSettings([])).toEqual({});
    expect(adapter.formatText("Hi.", ["calm"], null)).toBe("Hi.");
  });

  test("test_emphasis_is_written_in_capitals", () => {
    expect(new Gemini38ExpressionAdapter().formatText("now", ["emphasis"], null)).toBe("NOW");
  });

  test("test_sounds_and_pauses", () => {
    const adapter = new Gemini38ExpressionAdapter();
    expect(adapter.formatSound("laugh")).toBe(" <laugh> ");
    expect(adapter.formatPause(600)).toBe(" <short pause> ");
    expect(adapter.formatPause(1500)).toBe(" <long pause> ");
  });
});

describe("test_expression_adapter_follows_the_model_and_backend", () => {
  const cases: [string, boolean, unknown][] = [
    ["gemini-3.8-flash-lite-tts", true, Gemini38ExpressionAdapter],
    ["gemini-3.1-flash-tts-preview", true, BaseExpressionAdapter],
    ["gemini-3.8-flash-tts", false, BaseExpressionAdapter],
  ];
  for (const [model, useGenai, adapter] of cases) {
    test(`${model}, ${useGenai}, ${(adapter as { name: string }).name}`, () => {
      const service = new GeminiTTSService({
        apiKey: "key",
        credentials: '{"type": "service_account"}',
        useGenai,
        // Stands in for the Cloud Text-to-Speech client the GCP backend would build.
        client: useGenai ? null : ({} as never),
        settings: new GeminiTTSSettings({ model }),
      });
      expect(service.getExpressionAdapter().constructor).toBe(adapter as never);
    });
  }
});

let server: FakeGenaiServer | null = null;
afterEach(async () => {
  await server?.stop();
  server = null;
});

test("test_each_request_adds_its_delivery_to_the_prompt", async () => {
  server = startFakeGenaiServer({ streamGenerateContent: () => [] });

  const tts = new GeminiTTSService({
    apiKey: "key",
    httpOptions: { baseUrl: server.url },
    settings: new GeminiTTSSettings({
      model: "gemini-3.8-flash-tts",
      voice: "Kore",
      prompt: "A friendly host",
    }),
  });
  await runTest(tts, {
    framesToSend: [
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "<<sympathetic>> I'm sorry. [[sigh]] It's <<slow: A B 7>>." }),
      new LLMTextFrame({ text: " <<neutral>> ^^Anything^^ else?" }),
      new LLMFullResponseEndFrame(),
    ],
    pipelineParams: new PipelineParams({ enableExpressiveConversation: true }),
  });

  const parts = server.requests.map(
    (r) => (r.body as any).contents[0].parts[0] as { text: string; speechMetadata: any },
  );
  expect(parts.map((part) => [part.text, part.speechMetadata.style])).toEqual([
    ["I'm sorry.", "A friendly host; sympathetic"],
    ["<sigh> It's A B 7.", "A friendly host; sympathetic, speaking slowly"],
    ["ANYTHING else?", "A friendly host"],
  ]);
});
