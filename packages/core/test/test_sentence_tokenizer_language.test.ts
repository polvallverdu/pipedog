// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_sentence_tokenizer_language.py

/** Sentence language selection from ordered TTS settings in streaming text. */

import { describe, expect, test } from "bun:test";

import {
  AggregatedTextFrame,
  type Frame,
  InterruptionFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
  TextType,
  TTSTextFrame,
  TTSUpdateSettingsFrame,
} from "../src/frames/frames.ts";
import { TTSSettings } from "../src/services/settings.ts";
import { TTSService, type TTSServiceOptions } from "../src/services/tts_service.ts";
import { runTest, SleepFrame } from "../src/tests/utils.ts";
import { Language } from "../src/transcriptions/language.ts";
import { AggregatedFrameSequencer } from "../src/utils/context/aggregated_frame_sequencer.ts";
import { matchEndofsentence, resolveSentenceTokenizerLanguage } from "../src/utils/string.ts";
import { SimpleTextAggregator } from "../src/utils/text/simple_text_aggregator.ts";

/** The sentences a streaming sequencer announced among `frames`. */
function promotedSentences(frames: Frame[]): string[] {
  return frames
    .filter((f) => f.constructor === AggregatedTextFrame)
    .map((f) => (f as AggregatedTextFrame).text.trim());
}

/** Capture aggregation results without a provider connection. */
class RecordingTTS extends TTSService {
  sentences: [string, string][] = [];

  constructor(language: Language | string | null = Language.DE, options: TTSServiceOptions = {}) {
    super({ ...options, settings: new TTSSettings({ language, voice: null, model: null }) });
  }

  override languageToServiceLanguage(language: Language): string | null {
    return `provider-${language}`;
  }

  async *runTts(_text: string, _contextId: string): AsyncGenerator<Frame | null, void> {
    yield null;
  }

  protected override async _handleAggregatedText(
    frame: AggregatedTextFrame,
    _contextId: string | null = null,
  ): Promise<void> {
    this.sentences.push([frame.text, this.textAggregationLanguage]);
  }
}

async function collect<T>(gen: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of gen) out.push(x);
  return out;
}

describe("test_language_resolution", () => {
  const cases: [Language | string | null, string][] = [
    [Language.DE, "de"],
    ["de-DE", "de"],
    ["de_AT", "de"],
    ["pt-BR", "pt"],
    [Language.TR_TR, "tr"],
    ["nb-NO", "nb"],
    ["nn", "nn"],
    ["sl", "sl"],
    ["ml", "ml"],
    ["unknown", "unknown"],
    ["ja", "ja"],
    ["auto", "en"],
    [null, "en"],
  ];
  for (const [language, model] of cases) {
    test(`test_language_resolution[${language}-${model}]`, () => {
      expect(resolveSentenceTokenizerLanguage(language)).toEqual(model);
    });
  }
});

test("test_tts_preserves_language_before_provider_conversion", () => {
  const tts = new RecordingTTS(Language.DE);
  expect(tts.settings.language).toEqual("provider-de");
  expect(tts.textAggregationLanguage).toEqual("de");
});

test("test_streaming_models_are_independent", async () => {
  const german = new SimpleTextAggregator({ language: "de" });
  const english = new SimpleTextAggregator({ language: "en" });
  expect((await collect(german.aggregate("Das ist bzw. w"))).map((a) => a.text)).toEqual([]);
  expect((await collect(english.aggregate("Das ist bzw. w"))).map((a) => a.text)).toEqual([
    "Das ist bzw.",
  ]);
  expect((await collect(german.aggregate("ichtig. Weiter"))).map((a) => a.text)).toEqual([
    "Das ist bzw. wichtig.",
  ]);
  expect(matchEndofsentence("こんにちは。次", { language: "ja" })).toEqual("こんにちは。".length);
});

test("test_language_update_applies_to_following_text_and_preserves_buffer", async () => {
  const tts = new RecordingTTS();
  const frames = [
    new LLMFullResponseStartFrame(),
    new LLMTextFrame({ text: "Das ist bzw." }),
    new TTSUpdateSettingsFrame({ delta: new TTSSettings({ language: Language.EN }) }),
    new LLMTextFrame({ text: " wichtig." }),
    new LLMFullResponseEndFrame(),
    new LLMFullResponseStartFrame(),
    new LLMTextFrame({ text: "Das ist bzw. wichtig." }),
    new LLMFullResponseEndFrame(),
  ];
  await runTest(tts, { framesToSend: frames });
  expect(tts.sentences).toEqual([
    ["Das ist bzw.", "en"],
    ["wichtig.", "en"],
    ["Das ist bzw.", "en"],
    ["wichtig.", "en"],
  ]);
});

test("test_unspecified_language_defaults_to_english_and_updates_without_start_frame", async () => {
  const tts = new RecordingTTS(null);
  expect(tts.textAggregationLanguage).toEqual("en");
  await runTest(tts, {
    framesToSend: [
      new LLMTextFrame({ text: "Das ist bzw. wichtig." }),
      new LLMFullResponseEndFrame(),
      new TTSUpdateSettingsFrame({ delta: new TTSSettings({ language: Language.DE }) }),
      new LLMTextFrame({ text: "Das ist bzw. wichtig." }),
      new LLMFullResponseEndFrame(),
      new TTSUpdateSettingsFrame({ delta: new TTSSettings({ language: null }) }),
      new LLMTextFrame({ text: "Das ist bzw. wichtig." }),
      new LLMFullResponseEndFrame(),
    ],
  });
  expect(tts.sentences).toEqual([
    ["Das ist bzw.", "en"],
    ["wichtig.", "en"],
    ["Das ist bzw. wichtig.", "de"],
    ["Das ist bzw.", "en"],
    ["wichtig.", "en"],
  ]);
});

test("test_parallel_channels_use_the_same_language_for_slicing", async () => {
  const sequencer = new AggregatedFrameSequencer({ streaming: true });
  const text = "Das ist bzw. wichtig. Weiter geht es. N";
  const frames = await sequencer.registerSpoken(
    new AggregatedTextFrame({ text, textType: TextType.TOKEN }),
    "context",
    text,
    true,
    { language: "de" },
  );
  const sentences = ["Das ist bzw. wichtig.", "Weiter geht es."];
  expect(promotedSentences(frames)).toEqual(sentences);
  expect(frames.map((f) => (f as AggregatedTextFrame).rawText.trim())).toEqual(sentences);
  // With no words reported, the rest of each sentence's TTS text is emitted.
  const spoken = sequencer.forceComplete("context", 0);
  expect(
    spoken.filter((f) => f instanceof TTSTextFrame).map((f) => (f as TTSTextFrame).text),
  ).toEqual(sentences);
});

test("test_targeted_update_does_not_change_other_service", async () => {
  const tts = new RecordingTTS();
  const other = new RecordingTTS(Language.EN);
  await runTest(tts, {
    framesToSend: [
      new TTSUpdateSettingsFrame({
        service: other,
        delta: new TTSSettings({ language: Language.EN }),
      }),
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Das ist bzw. wichtig." }),
      new LLMFullResponseEndFrame(),
    ],
  });
  expect(tts.sentences).toEqual([["Das ist bzw. wichtig.", "de"]]);
});

test("test_interruption_discards_buffer_and_allows_new_language", async () => {
  const tts = new RecordingTTS();
  await runTest(tts, {
    framesToSend: [
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Das ist bzw." }),
      new SleepFrame({ sleep: 0.05 }),
      new InterruptionFrame(),
      new SleepFrame({ sleep: 0.05 }),
      new TTSUpdateSettingsFrame({ delta: new TTSSettings({ language: Language.EN }) }),
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Das ist bzw. wichtig." }),
      new LLMFullResponseEndFrame(),
    ],
  });
  expect(tts.sentences).toEqual([
    ["Das ist bzw.", "en"],
    ["wichtig.", "en"],
  ]);
});

test("test_streaming_context_retains_language_after_another_context_starts", async () => {
  const sequencer = new AggregatedFrameSequencer({ streaming: true });

  async function feed(context: string, text: string, language: string): Promise<Frame[]> {
    return await sequencer.registerSpoken(
      new AggregatedTextFrame({ text, textType: TextType.TOKEN }),
      context,
      text,
      true,
      { language },
    );
  }

  let frames = await feed("de", "Das ist bzw.", "de");
  frames = frames.concat(await feed("en", "Hello. Next", "en"));
  frames = frames.concat(await feed("de", " wichtig. Weiter", "de"));
  expect(promotedSentences(frames)).toEqual(["Hello.", "Das ist bzw. wichtig."]);
});

test("test_streaming_context_language_updates_with_incoming_text", async () => {
  const sequencer = new AggregatedFrameSequencer({ streaming: true });
  let frames: Frame[] = [];
  for (const [text, language] of [
    ["Das ist bzw.", "de"],
    [" wichtig. Weiter", "en"],
  ] as const) {
    frames = frames.concat(
      await sequencer.registerSpoken(
        new AggregatedTextFrame({ text, textType: TextType.TOKEN }),
        "context",
        text,
        true,
        { language },
      ),
    );
  }
  expect(promotedSentences(frames)).toEqual(["Das ist bzw.", "wichtig."]);
});
