// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_inworld_tts_expression.py

/** Tests for Inworld TTS in expressive conversation. */

import { afterEach, describe, expect, test } from "bun:test";
import { BaseExpressionAdapter } from "@pipedog/core/adapters/tts/base_expression_adapter";
import {
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
  TTSSpeakFrame,
  TTSTextFrame,
} from "@pipedog/core/frames/frames";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { runTest } from "@pipedog/core/tests/utils";

import { InworldExpressionAdapter, InworldFlashExpressionAdapter } from "../src/inworld_adapter.ts";
import { InworldHttpTTSService, InworldTTSService } from "../src/tts.ts";
import { fakeInworld, restoreInworld } from "./inworld_tts_helpers.ts";

afterEach(() => restoreInworld());

/** A response that fails, so a request is recorded without audio. */
function rejectingResponse(): Response {
  return new Response("rejected", { status: 400 });
}

/** A `fetch` that records the JSON payload of every request. */
class RecordingSession {
  payloads: Record<string, any>[] = [];

  fetch = (async (_url: unknown, init?: RequestInit) => {
    this.payloads.push(JSON.parse(init?.body as string));
    return rejectingResponse();
  }) as unknown as typeof fetch;
}

describe("TestInworldExpressionAdapter", () => {
  test("test_performs_every_universal_delivery", () => {
    const capabilities = new InworldExpressionAdapter().capabilities();
    expect(capabilities.allowsFreeTextDelivery).toBeTruthy();
    expect(capabilities.allowsFreeTextSounds).toBeFalsy();
    expect(capabilities.emphasis).toBeTruthy();
    expect(capabilities.deliveryName("warm")).toBe("warm");
    expect(capabilities.soundName("breath")).toBe("breathe");
    // Delivery is free text, so a name that isn't universal is performed as written,
    // while sounds are a fixed list.
    expect(capabilities.deliveryName("british accent")).toBe("british accent");
    expect(capabilities.soundName("beatbox")).toBeNull();
  });

  test("test_instructions_where_delivery_changes", () => {
    const adapter = new InworldExpressionAdapter();
    expect(adapter.formatText("Hi.", ["calm"], null)).toBe("[calm] Hi.");
    expect(adapter.formatText("Hi.", ["calm"], ["calm"])).toBe("Hi.");
    expect(adapter.formatText("A B 7", ["calm", "slow"], ["calm"])).toBe("[calm and slow] A B 7");
  });

  test("test_a_return_to_the_baseline_resets", () => {
    const adapter = new InworldExpressionAdapter();
    // An instruction lasts past its sentence, so one spoken in a delivery
    // ends by setting it back...
    expect(adapter.formatText("Bye.", [], ["calm"])).toBe("[reset] Bye.");
    expect(adapter.formatEnd(["calm"])).toBe(" [reset]");
    // ...and a sentence in the baseline has nothing to set back.
    expect(adapter.formatText("Bye.", [], null)).toBe("Bye.");
    expect(adapter.formatEnd([])).toBe("");
    expect(adapter.formatEnd(["emphasis"])).toBe("");
  });

  test("test_emphasis_is_written_in_capitals", () => {
    const adapter = new InworldExpressionAdapter();
    expect(adapter.formatText("now", ["calm", "emphasis"], ["calm"])).toBe("NOW");
  });

  test("test_sounds_and_pauses", () => {
    const adapter = new InworldExpressionAdapter();
    expect(adapter.formatSound("laugh")).toBe(" [laugh] ");
    expect(adapter.formatPause(600)).toBe(' <break time="600ms"/> ');
  });
});

describe("TestInworldFlashExpressionAdapter", () => {
  test("test_performs_sounds_and_pauses_without_delivery", () => {
    const capabilities = new InworldFlashExpressionAdapter().capabilities();
    expect(capabilities.delivery).toEqual([]);
    expect(capabilities.emphasis).toBeFalsy();
    expect(capabilities.soundName("laugh")).toBe("laugh");
    expect(capabilities.pauseRangeMs).toEqual([100, 10000]);
  });
});

const SERVICE_CLASSES = [
  ["InworldTTSService", InworldTTSService],
  ["InworldHttpTTSService", InworldHttpTTSService],
] as const;
const MODELS = [
  ["inworld-tts-2", InworldExpressionAdapter],
  ["inworld-tts-2-flash", InworldFlashExpressionAdapter],
  ["inworld-tts-1.5-max", BaseExpressionAdapter],
] as const;

for (const [className, serviceClass] of SERVICE_CLASSES) {
  for (const [model, adapter] of MODELS) {
    test(`test_expression_adapter_follows_the_model[${model}-${className}]`, () => {
      const service = new serviceClass({
        apiKey: "key",
        settings: new serviceClass.Settings({ model }),
      });
      expect(Object.getPrototypeOf(service.getExpressionAdapter())).toBe(adapter.prototype);
    });
  }
}

test("test_each_request_writes_its_instructions", async () => {
  const session = new RecordingSession();
  const service = new InworldHttpTTSService({
    apiKey: "key",
    fetch: session.fetch,
    settings: new InworldHttpTTSService.Settings({ model: "inworld-tts-2" }),
  });
  await runTest(service, {
    framesToSend: [
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({
        text: "<<sympathetic>> I'm sorry. [[sigh]] Your code is <<slow: A B 7>>.",
      }),
      new LLMTextFrame({ text: " <<neutral>> Anything ^^else^^?" }),
      new LLMFullResponseEndFrame(),
    ],
    pipelineParams: new PipelineParams({ enableExpressiveConversation: true }),
  });

  expect(session.payloads.map((p) => p.text)).toEqual([
    "[sympathetic] I'm sorry. [reset]",
    "[sigh] [sympathetic] Your code is [sympathetic and slow] A B 7. [reset]",
    "Anything ELSE?",
  ]);
});

test("test_a_pause_is_left_out_of_the_words_reported", async () => {
  fakeInworld({
    wordAlignment: {
      words: ["there", ' <break time="500ms"/> ', "friend"],
      wordStartTimeSeconds: [0.1, 0.4, 0.9],
      wordEndTimeSeconds: [0.3, 0.9, 1.2],
    },
  });

  const [down] = await runTest(new InworldTTSService({ apiKey: "key" }), {
    framesToSend: [new TTSSpeakFrame({ text: 'there <break time="500ms"/> friend' })],
  });

  expect(
    down.filter((f) => f instanceof TTSTextFrame).map((f) => (f as TTSTextFrame).text),
  ).toEqual(["there", "friend"]);
});
