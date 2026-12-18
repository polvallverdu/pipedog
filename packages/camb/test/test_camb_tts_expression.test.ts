// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_camb_tts_expression.py

/** Tests for Camb.ai TTS in expressive conversation. */

import { describe, expect, test } from "bun:test";
import { BaseExpressionAdapter } from "@pipedog/core/adapters/tts/base_expression_adapter";
import { DeliveryScope } from "@pipedog/core/expressive/expression";
import { ExpressionFormatter } from "@pipedog/core/expressive/formatter";
import {
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
} from "@pipedog/core/frames/frames";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { runTest } from "@pipedog/core/tests/utils";
import { TextType } from "@pipedog/core/utils/text/base_text_aggregator";
import { CambExpressionAdapter } from "../src/camb_adapter.ts";
import { CambTTSService } from "../src/tts.ts";

type Dict = Record<string, any>;

async function same(words: string, _textType: TextType): Promise<string> {
  return words;
}

function formatter(): ExpressionFormatter {
  return new ExpressionFormatter(() => new CambExpressionAdapter(), { owner: "tts" });
}

describe("TestCambExpressionAdapter", () => {
  test("test_capabilities", () => {
    const capabilities = new CambExpressionAdapter().capabilities()!;
    expect(capabilities.allowsFreeTextSounds).toBeFalsy();
    expect(capabilities.allowsFreeTextDelivery).toBeFalsy();
    expect(capabilities.emphasis).toBeFalsy();
    expect(capabilities.deliveryScope).toBe(DeliveryScope.ANYWHERE);
    expect(capabilities.soundName("laugh")).toBe("laughing");
    expect(capabilities.soundName("sigh")).toBe("sighing");
    expect(capabilities.deliveryName("warm")).toBe("warm");
    expect(capabilities.deliveryName("sympathetic")).toBe("empathetic");
    // A name the adapter doesn't declare isn't performed.
    expect(capabilities.soundName("beatbox")).toBeNull();
    expect(capabilities.deliveryName("british accent")).toBeNull();
  });

  test("test_a_tag_where_the_delivery_changes", () => {
    const adapter = new CambExpressionAdapter();
    expect(adapter.formatText("Hi.", ["happy"], null)).toBe("[happy] Hi.");
    expect(adapter.formatText("Hi.", ["happy"], ["happy"])).toBe("Hi.");
    expect(adapter.formatText("Hi.", ["sad"], ["happy"])).toBe("[sad] Hi.");
  });

  test("test_several_deliveries_are_one_comma_separated_tag", () => {
    const adapter = new CambExpressionAdapter();
    // Camb's guide combines deliveries as "[happy, excited] We're going to Paris!".
    expect(adapter.formatText("Hi.", ["happy", "excited"], null)).toBe("[happy, excited] Hi.");
    expect(adapter.formatText("Hi.", ["happy", "excited"], ["happy"])).toBe("[happy, excited] Hi.");
  });

  test("test_a_return_to_the_baseline_writes_no_tag", () => {
    const adapter = new CambExpressionAdapter();
    expect(adapter.formatText("Bye.", [], ["happy"])).toBe("Bye.");
    expect(adapter.formatText("Bye.", [], null)).toBe("Bye.");
    expect(adapter.formatEnd(["happy"])).toBe("");
  });

  test("test_sounds_and_pauses", () => {
    const adapter = new CambExpressionAdapter();
    expect(adapter.formatSound("laughing")).toBe(" [laughing] ");
    // The break as Camb's emotional voice control guide writes it, spaced apart.
    expect(adapter.formatPause(600)).toBe(" <break time='600ms'/> ");
  });
});

test.each([
  ["mars-instruct", CambExpressionAdapter],
  ["mars-flash", BaseExpressionAdapter],
  ["mars-pro", BaseExpressionAdapter],
  // The 8.1 beta models take a different, smaller tag set.
  ["mars-8.1-flash-beta", BaseExpressionAdapter],
] as const)("test_expression_adapter_follows_the_model[%s]", (model, adapter) => {
  const service = new CambTTSService({
    apiKey: "key",
    settings: new CambTTSService.Settings({ model }),
  });
  expect(Object.getPrototypeOf(service.getExpressionAdapter())).toBe(adapter.prototype);
});

test("test_a_delivery_is_written_as_camb_tags_it_performs", async () => {
  const expression = formatter();
  const segments = expression.parse("<<warm>> It's [[laugh]] back. [[pause 600]]", {
    whole: true,
  });

  const formatted = await expression.format(segments, TextType.SENTENCE, same, (w) => w);

  expect(formatted.text).toBe("[warm] It's [laughing] back. <break time='600ms'/>");
});

test("test_sympathetic_is_written_as_the_tag_camb_performs", async () => {
  const expression = formatter();
  const segments = expression.parse("<<sympathetic>> I'm sorry about the wait.", { whole: true });

  const formatted = await expression.format(segments, TextType.SENTENCE, same, (w) => w);

  // Camb performs the delivery as "[empathetic]", the name its guide lists.
  expect(formatted.text).toBe("[empathetic] I'm sorry about the wait.");
});

test("test_a_pause_is_clamped_into_the_range_pipecat_offers", async () => {
  for (const [written, sent] of [
    [5, 100],
    [600, 600],
    [20000, 10000],
  ] as const) {
    const expression = formatter();
    const segments = expression.parse(`Hi. [[pause ${written}]]`, { whole: true });

    const formatted = await expression.format(segments, TextType.SENTENCE, same, (w) => w);

    expect(formatted.text).toBe(`Hi. <break time='${sent}ms'/>`);
  }
});

test("test_an_unknown_delivery_leaves_the_words_spoken", async () => {
  const expression = formatter();
  const segments = expression.parse("<<british accent>> Hello there.", { whole: true });

  const formatted = await expression.format(segments, TextType.SENTENCE, same, (w) => w);

  // The delivery isn't performed, but the words still are.
  expect(formatted.text).toBe("Hello there.");
});

test("test_the_tags_are_sent_in_the_text_the_vendor_reads", async () => {
  // Upstream patches `AsyncCambAI` with `_RecordingCamb`, which records each request's
  // parameters and yields silence. Here the injected `fetch` records each request body.
  const payloads: Dict[] = [];
  const fakeFetch = (async (_url: unknown, init?: RequestInit) => {
    payloads.push(JSON.parse(String(init?.body)) as Dict);
    return new Response(new Uint8Array(200));
  }) as typeof fetch;
  const service = new CambTTSService({
    apiKey: "key",
    fetch: fakeFetch,
    settings: new CambTTSService.Settings({ model: "mars-instruct" }),
  });
  await runTest(service, {
    framesToSend: [
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "<<warm>> It's [[laugh]] back." }),
      new LLMFullResponseEndFrame(),
    ],
    pipelineParams: new PipelineParams({ enableExpressiveConversation: true }),
  });

  // mars-instruct reads the tags in the text, so the service sends them as written.
  expect(payloads.map((p) => p.text)).toEqual(["[warm] It's [laughing] back."]);
});
