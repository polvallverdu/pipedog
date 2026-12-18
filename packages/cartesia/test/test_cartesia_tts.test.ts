// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_cartesia_tts.py

/**
 * Porting notes:
 * - `monkeypatch.setattr("...websocket_connect", ...)` is `mock.module` over the
 *   websocket service module, as in `test_cartesia_stt`.
 * - `CartesiaHttpTTSService(aiohttp_session=session)` is the `fetch` option; the mock
 *   session is a recording `fetch` answering 200 with two zero bytes.
 */

import { afterEach, describe, expect, mock, test } from "bun:test";
import { Queue } from "@pipedog/asyncio";
import { DeliveryScope } from "@pipedog/core/expressive/expression";
import {
  AggregatedTextFrame,
  AggregatedTextProgressFrame,
  type Frame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
  TTSSpeakFrame,
  TTSTextFrame,
  TTSUpdateSettingsFrame,
} from "@pipedog/core/frames/frames";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { TextAggregationMode } from "@pipedog/core/services/tts_service";
import * as websocketServiceModule from "@pipedog/core/services/websocket_service";
import { State } from "@pipedog/core/services/websocket_service";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import { concatenateAggregatedText, TextPartForConcatenation } from "@pipedog/core/utils/string";

import { CartesiaExpressionAdapter } from "../src/cartesia_adapter.ts";
import {
  CartesiaHttpTTSService,
  CartesiaTTSService,
  GenerationConfig,
  languageToCartesiaLanguage,
} from "../src/tts.ts";

type AnyService = any;
type Dict = Record<string, any>;

// Snapshot before any test mocks the module: mock.module also changes the namespace object.
const originalWebsocketServiceModule = { ...websocketServiceModule };

afterEach(() => {
  mock.module("@pipedog/core/services/websocket_service", () => originalWebsocketServiceModule);
});

// 20 ms of 24 kHz silence, sent for every transcript.
const AUDIO = new Uint8Array(480 * 2);

function _timestamps(words: string[], starts?: number[] | null, ends?: number[] | null): Dict {
  /** A ``word_timestamps`` payload; every word starts at 0 unless given. */
  const stamps: Dict = { words, start: starts ?? words.map(() => 0.0) };
  if (ends != null) {
    stamps.end = ends;
  }
  return stamps;
}

/**
 * A Cartesia connection that answers like the server.
 *
 * Each transcript gets a chunk of audio. The n-th context flush (an empty
 * transcript with ``continue`` off) gets the n-th list of timestamp payloads
 * in ``flushes``, then ``done``.
 */
class FakeCartesiaWebsocket {
  state: State = State.OPEN;
  #requests: Dict[];
  #flushes: Dict[][];
  #incoming = new Queue<string>();

  constructor(requests: Dict[], flushes: Dict[][]) {
    this.#requests = requests;
    this.#flushes = flushes;
  }

  #feed(message: Dict): void {
    this.#incoming.putNowait(JSON.stringify(message));
  }

  async send(data: string): Promise<void> {
    const message = JSON.parse(data);
    this.#requests.push(message);
    const contextId = message.context_id;
    if (message.transcript) {
      const audio = Buffer.from(AUDIO).toString("base64");
      this.#feed({ type: "chunk", context_id: contextId, data: audio });
    } else if (message.continue === false) {
      for (const stamps of this.#flushes.length ? this.#flushes.shift()! : []) {
        this.#feed({ type: "timestamps", context_id: contextId, word_timestamps: stamps });
      }
      this.#feed({ type: "done", context_id: contextId });
    }
  }

  async ping(): Promise<void> {}

  async close(): Promise<void> {
    this.state = State.CLOSED;
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: async () => ({ done: false, value: await this.#incoming.get() }),
    };
  }
}

/** Stands in for Cartesia's websocket API and records the requests. */
class FakeCartesia {
  requests: Dict[] = [];
  #flushes: Dict[][];

  constructor(flushes?: Dict[][] | null) {
    this.#flushes = [...(flushes ?? [])];
    mock.module("@pipedog/core/services/websocket_service", () => ({
      ...originalWebsocketServiceModule,
      websocketConnect: this.connect,
    }));
  }

  connect = async (_uri: string, _kwargs?: unknown): Promise<unknown> => {
    return new FakeCartesiaWebsocket(this.requests, this.#flushes);
  };

  get transcripts(): Dict[] {
    return this.requests.filter((r) => r.transcript);
  }

  get flushedContextIds(): string[] {
    return this.requests.filter((r) => r.continue === false).map((r) => r.context_id);
  }
}

async function _run(
  service: AnyService,
  frames: Frame[],
  kwargs: Dict = {},
): Promise<[Frame[], Frame[]]> {
  return await Promise.race([
    runTest(service, { framesToSend: frames, ...kwargs }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 10_000)),
  ]);
}

/** Speak ``frames`` through a server answering with ``flushes``; return the words. */
async function _spokenWords(
  language: string,
  frames: Frame[],
  flushes: Dict[][],
): Promise<TTSTextFrame[]> {
  new FakeCartesia(flushes);
  const service = new CartesiaTTSService({
    apiKey: "test",
    sampleRate: 24000,
    settings: new CartesiaTTSService.Settings({ voice: "voice", language: language as Language }),
  });
  const [down] = await _run(service, [...frames, new SleepFrame({ sleep: 0.2 })]);
  return down.filter((f): f is TTSTextFrame => f instanceof TTSTextFrame);
}

function _texts(words: TTSTextFrame[]): string[] {
  return words.map((f) => f.text);
}

/** Each word's start, in seconds after the first word's. */
function _startOffsets(words: TTSTextFrame[]): number[] {
  const pts = words.map((f) => f.pts || 0);
  return pts.map((p) => (p - pts[0]!) / 1e9);
}

function _contextText(words: TTSTextFrame[]): string {
  return concatenateAggregatedText(
    words
      .filter((f) => f.appendToContext)
      .map(
        (f) =>
          new TextPartForConcatenation({
            text: f.rawText || f.text,
            includesInterPartSpaces: f.includesInterFrameSpaces,
          }),
      ),
  );
}

function _reply(...texts: string[]): Frame[] {
  return [
    new LLMFullResponseStartFrame(),
    ...texts.map((t) => new LLMTextFrame({ text: t })),
    new LLMFullResponseEndFrame(),
  ];
}

function _approx(actual: number[], expected: number[]): void {
  expect(actual.length).toEqual(expected.length);
  actual.forEach((a, i) => {
    expect(Math.abs(a - expected[i]!)).toBeLessThan(1e-6);
  });
}

/** The request a service sends for "Hello" after ``frames``. */
async function _requestPayload(
  serviceCls: AnyService,
  settings: AnyService,
  frames?: Frame[] | null,
): Promise<Dict> {
  const server = new FakeCartesia();
  const session = mock(
    async (_url: string, _init?: RequestInit) =>
      new Response(new Uint8Array([0, 0]), { status: 200 }),
  );
  let service: AnyService;
  if (serviceCls === CartesiaTTSService) {
    service = new CartesiaTTSService({ apiKey: "test", sampleRate: 24000, settings });
  } else {
    service = new CartesiaHttpTTSService({
      apiKey: "test",
      sampleRate: 24000,
      fetch: session as unknown as typeof fetch,
      settings,
    });
  }
  await _run(service, [
    ...(frames ?? []),
    new TTSSpeakFrame({ text: "Hello" }),
    new SleepFrame({ sleep: 0.1 }),
  ]);
  if (serviceCls === CartesiaTTSService) {
    return server.transcripts[0]!;
  }
  const init = session.mock.calls.at(-1)?.[1] as RequestInit;
  return JSON.parse(init.body as string);
}

for (const [language, expected] of [
  [Language.ES, "es"],
  [Language.ES_MX, "es-MX"],
  [Language.EN_GB, "en-GB"],
  [Language.ES_AR, "es-AR"],
  [Language.ZH_TW, "zh"],
  [Language.ES_BO, "es"],
  [Language.DE_CH, "de"],
  [Language.NB, "no"],
  [Language.NB_NO, "no-NO"],
  [Language.FIL, "tl"],
  [Language.FIL_PH, "tl-PH"],
] as [Language, string][]) {
  test(`test_language_to_cartesia_language_keeps_supported_locales[${language}-${expected}]`, () => {
    expect(languageToCartesiaLanguage(language)).toEqual(expected);
  });
}

for (const serviceCls of [CartesiaTTSService, CartesiaHttpTTSService] as AnyService[]) {
  for (const model of ["sonic-3.6", "sonic-3"]) {
    for (const [language, expected] of [
      [Language.ES_MX, "es-MX"],
      ["en-GB", "en-GB"],
      [Language.DE_CH, "de"],
      [null, null],
    ] as [Language | null, string | null][]) {
      for (const update of [false, true]) {
        test(`test_requests_send_the_mapped_language[${update}-${language}-${expected}-${model}-${serviceCls.name}]`, async () => {
          const settings = new serviceCls.Settings({
            model,
            voice: "voice",
            language: update ? "en" : language,
          });
          const frames = update
            ? [new TTSUpdateSettingsFrame({ delta: new serviceCls.Settings({ language }) })]
            : [];

          const payload = await _requestPayload(serviceCls, settings, frames);

          expect(payload.language ?? null).toEqual(expected);
          expect("locale" in payload).toBe(false);
        });
      }
    }
  }
}

for (const serviceCls of [CartesiaTTSService, CartesiaHttpTTSService] as AnyService[]) {
  for (const [accent, expected] of [
    ["british", "british"],
    [null, null],
  ]) {
    test(`test_requests_send_the_accent_only_when_set[${accent}-${expected}-${serviceCls.name}]`, async () => {
      const settings = new serviceCls.Settings({ voice: "voice", accent });

      const payload = await _requestPayload(serviceCls, settings);

      expect("accent" in payload ? payload.accent : "unset").toEqual(expected || "unset");
    });
  }
}

for (const serviceCls of [CartesiaTTSService, CartesiaHttpTTSService] as AnyService[]) {
  for (const [normalization, expected] of [
    ["off", "off"],
    [null, null],
  ]) {
    test(`test_requests_send_the_normalization_only_when_set[${normalization}-${expected}-${serviceCls.name}]`, async () => {
      const settings = new serviceCls.Settings({ voice: "voice", normalization });

      const payload = await _requestPayload(serviceCls, settings);

      expect("normalization" in payload ? payload.normalization : "unset").toEqual(
        expected || "unset",
      );
    });
  }
}

function _tokenService(settings: Dict = {}): CartesiaTTSService {
  return new CartesiaTTSService({
    apiKey: "test",
    sampleRate: 24000,
    textAggregationMode: TextAggregationMode.TOKEN,
    settings: new CartesiaTTSService.Settings({ model: "sonic-3.6", voice: "voice", ...settings }),
  });
}

for (const [language, delta, expected, rotated] of [
  ["en-US", { language: "en-GB" }, "en-GB", true],
  ["en-US", { language: Language.ES_MX }, "es-MX", true],
  ["en-US", { language: Language.DE_CH }, "de", true],
  ["en-US", { language: "en-US" }, "en-US", false],
] as [string, { language: string }, string, boolean][]) {
  test(`test_locale_update_rotates_context[${language}-${JSON.stringify(delta)}-${expected}-${rotated}]`, async () => {
    const server = new FakeCartesia();

    await _run(_tokenService({ language }), [
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Hello" }),
      new TTSUpdateSettingsFrame({ delta: new CartesiaTTSService.Settings({ ...delta }) }),
      new LLMTextFrame({ text: " there" }),
      new LLMFullResponseEndFrame(),
      new SleepFrame({ sleep: 0.1 }),
    ]);

    const [before, after] = server.transcripts as [Dict, Dict];
    expect(after.context_id !== before.context_id).toBe(rotated);
    // The old context is flushed when the change rotates it, otherwise at the end.
    expect(server.flushedContextIds[0]).toEqual(before.context_id);
    expect(server.flushedContextIds.length).toEqual(rotated ? 2 : 1);
    expect(after.language).toEqual(expected);
  });
}

/**
 * A mid-reply voice/model/language change re-mints the turn context. The old
 * context's still-pending sentence must be finalized first, or the already-heard
 * prefix's word-timestamps land on no slot and drop out of the transcript.
 */
test("test_voice_change_finalizes_and_rescues_prefix", async () => {
  // The word timestamp for the prefix arrives on the old context once it's flushed.
  const server = new FakeCartesia([[_timestamps(["Hi"])]]);

  const [down] = await _run(_tokenService({ language: Language.EN }), [
    new LLMFullResponseStartFrame(),
    new LLMTextFrame({ text: "Hi" }),
    new LLMTextFrame({ text: " there" }),
    new TTSUpdateSettingsFrame({ delta: new CartesiaTTSService.Settings({ voice: "voiceB" }) }),
    new SleepFrame({ sleep: 0.2 }),
    new LLMFullResponseEndFrame(),
  ]);

  const oldContextId = server.transcripts[0]!.context_id;
  expect(server.flushedContextIds[0]).toEqual(oldContextId);
  expect(
    down.some((f) => f.constructor === AggregatedTextFrame && (f as TextLike).text === "Hi there"),
  ).toBe(true);
  const words = down.filter((f): f is TTSTextFrame => f instanceof TTSTextFrame);
  expect(words.map((f) => [f.text, f.contextId]).slice(0, 1)).toEqual([["Hi", oldContextId]]);
  const progress = down.filter((f) => f instanceof AggregatedTextProgressFrame);
  expect(progress.map((f) => f.accumulatedText).slice(0, 1)).toEqual(["Hi"]);
});

type TextLike = { text: string };

test("test_non_remint_change_does_not_finalize", async () => {
  // A change that does not re-mint the context (e.g. pronunciation_dict_id)
  // must NOT finalize, which would prematurely promote and mis-segment the
  // ongoing reply.
  const server = new FakeCartesia();

  const [down] = await _run(_tokenService({ language: Language.EN }), [
    new LLMFullResponseStartFrame(),
    new LLMTextFrame({ text: "Hi" }),
    new LLMTextFrame({ text: " there" }),
    new TTSUpdateSettingsFrame({
      delta: new CartesiaTTSService.Settings({ pronunciationDictId: "dict-1" }),
    }),
    new LLMTextFrame({ text: " friend." }),
    new LLMFullResponseEndFrame(),
    new SleepFrame({ sleep: 0.1 }),
  ]);

  const contextIds = [...new Set(server.transcripts.map((r) => r.context_id))];
  expect(contextIds.length).toEqual(1);
  expect(server.flushedContextIds).toEqual(contextIds);
  expect(server.transcripts.at(-1)!.pronunciation_dict_id).toEqual("dict-1");
  const sentences = down
    .filter((f) => f.constructor === AggregatedTextFrame)
    .map((f) => (f as unknown as TextLike).text);
  expect(sentences).toEqual(["Hi there friend."]);
});

/**
 * Word ends Cartesia reports go along with their words, tags stripped, so the
 * next context's words start where these end.
 */
test("test_word_timestamps_keep_their_ends", async () => {
  const words = await _spokenWords(
    "en",
    [new TTSSpeakFrame({ text: "Hello world" }), new TTSSpeakFrame({ text: "Bye" })],
    [
      [_timestamps(["Hello", '<break time="1s"/>', "world"], [0.0, 0.4, 1.4], [0.4, 1.4, 1.8])],
      [_timestamps(["Bye"], [0.0], [0.3])],
    ],
  );

  expect(_texts(words)).toEqual(["Hello", "world", "Bye"]);
  _approx(_startOffsets(words), [0.0, 1.4, 1.8]);
});

test("test_cartesia_chinese_word_timestamps_keep_one_entry_per_character", async () => {
  const words = await _spokenWords(
    "zh",
    [new TTSSpeakFrame({ text: "你好。" })],
    [[_timestamps(["你", "好", "。"], [0.0, 0.1, 0.2])]],
  );

  // The final mark goes with the character before it.
  expect(_texts(words)).toEqual(["你", "好。"]);
  _approx(_startOffsets(words), [0.0, 0.1]);
});

test("test_cartesia_japanese_word_timestamps_keep_one_entry_per_character", async () => {
  const words = await _spokenWords(
    "ja",
    [new TTSSpeakFrame({ text: "こんにちは。" })],
    [[_timestamps(["こ", "ん", "に", "ち", "は", "。"], [0.0, 0.1, 0.2, 0.3, 0.4, 0.5])]],
  );

  expect(_texts(words)).toEqual(["こ", "ん", "に", "ち", "は。"]);
  _approx(_startOffsets(words), [0.0, 0.1, 0.2, 0.3, 0.4]);
});

test("test_cartesia_korean_word_timestamps_preserve_words_and_timestamps", async () => {
  const words = await _spokenWords(
    "ko",
    [new TTSSpeakFrame({ text: "안녕하세요 반갑습니다" })],
    [[_timestamps(["안녕하세요", "반갑습니다"], [0.0, 0.2])]],
  );

  expect(_texts(words)).toEqual(["안녕하세요", "반갑습니다"]);
  _approx(_startOffsets(words), [0.0, 0.2]);
});

test("test_cartesia_korean_word_timestamps_do_not_join_latin_and_hangul", async () => {
  const words = await _spokenWords(
    "ko",
    [new TTSSpeakFrame({ text: "AI 어시스턴트입니다." })],
    [[_timestamps(["AI", "어시스턴트입니다."], [3.7026982, 4.1999383])]],
  );

  expect(_texts(words)).toEqual(["AI", "어시스턴트입니다."]);
  _approx(_startOffsets(words), [0.0, 4.1999383 - 3.7026982]);
});

test("test_cartesia_japanese_timestamp_groups_reassemble_without_spaces", async () => {
  const words = await _spokenWords(
    "ja",
    [new TTSSpeakFrame({ text: "こんにちは、私はあなたの" })],
    [
      [
        _timestamps(["こ", "ん", "に", "ち", "は", "、", "私"]),
        _timestamps(["は", "あ", "な", "た", "の"]),
      ],
    ],
  );

  expect(_contextText(words)).toEqual("こんにちは、私はあなたの");
});

test("test_cartesia_chinese_timestamp_groups_reassemble_without_spaces", async () => {
  const words = await _spokenWords(
    "zh",
    [new TTSSpeakFrame({ text: "你好，我是你的智能" })],
    [[_timestamps(["你", "好", "，", "我", "是"]), _timestamps(["你", "的", "智", "能"])]],
  );

  expect(_contextText(words)).toEqual("你好，我是你的智能");
});

test("test_cartesia_korean_timestamp_groups_reassemble_with_spaces", async () => {
  const words = await _spokenWords(
    "ko",
    [new TTSSpeakFrame({ text: "저는 여러분의 AI 어시스턴트입니다." })],
    [[_timestamps(["저는"]), _timestamps(["여러분의"]), _timestamps(["AI", "어시스턴트입니다."])]],
  );

  expect(_contextText(words)).toEqual("저는 여러분의 AI 어시스턴트입니다.");
});

test("test_cartesia_spell_tag_keeps_its_word_attached_to_following_punctuation", async () => {
  const words = await _spokenWords(
    "en",
    [new TTSSpeakFrame({ text: "Call <spell>1234</spell>." })],
    [[_timestamps(["Call", "<spell>1234</spell>."])]],
  );

  expect(_texts(words)).toEqual(["Call", "1234."]);
});

test("test_cartesia_tag_between_two_words_keeps_them_separated", async () => {
  const words = await _spokenWords(
    "en",
    [new TTSSpeakFrame({ text: "Dial to <spell>1234</spell>" })],
    [[_timestamps(["Dial", "to<spell>1234</spell>"])]],
  );

  expect(_texts(words)).toEqual(["Dial", "to 1234"]);
});

test("test_cartesia_tag_only_token_is_dropped", async () => {
  const words = await _spokenWords(
    "en",
    [new TTSSpeakFrame({ text: "Hi there" })],
    [[_timestamps(["Hi", "there", '<break time="80ms"/>'], [0.0, 0.2, 0.3])]],
  );

  expect(_texts(words)).toEqual(["Hi", "there"]);
});

/** It marks when the laughter sound is performed. */
test("test_cartesia_laughter_token_is_kept", async () => {
  const words = await _spokenWords(
    "en",
    [new TTSSpeakFrame({ text: "ancient. [laughter] Let" })],
    [[_timestamps(["ancient.", "[laughter]", "Let"], [0.0, 0.5, 1.0])]],
  );

  expect(_texts(words)).toEqual(["ancient.", "[laughter]", "Let"]);
  _approx(_startOffsets(words), [0.0, 0.5, 1.0]);
});

describe("TestCartesiaExpressionAdapter", () => {
  test("test_capabilities", () => {
    const capabilities = new CartesiaExpressionAdapter().capabilities();
    const delivery = capabilities.delivery.map((term) => term.name);
    expect(delivery).toContain("excited");
    expect(delivery).not.toContain("neutral");
    expect(capabilities.sounds.map((term) => term.name)).toEqual(["laughter"]);
    expect(capabilities.deliveryScope).toEqual(DeliveryScope.SENTENCE);
    expect(capabilities.emphasis).toBeFalsy();
  });

  test("test_emotion_formatted_where_it_changes", () => {
    const adapter = new CartesiaExpressionAdapter();
    expect(adapter.formatText("Hi.", ["excited"], null)).toEqual('<emotion value="excited"/> Hi.');
    expect(adapter.formatText("Hi.", ["excited"], ["excited"])).toEqual("Hi.");
    expect(adapter.formatText("Hi.", ["sad"], ["excited"])).toEqual('<emotion value="sad"/> Hi.');
    expect(adapter.formatText("Hi.", [], null)).toEqual("Hi.");
  });

  test("test_return_to_baseline_formats_neutral", () => {
    const adapter = new CartesiaExpressionAdapter();
    expect(adapter.formatText("Hi.", [], ["sad"])).toEqual('<emotion value="neutral"/> Hi.');
  });

  test("test_of_several_delivery_names_the_first_is_formatted", () => {
    const adapter = new CartesiaExpressionAdapter();
    expect(adapter.formatText("Hi.", ["sad", "calm"], null)).toEqual('<emotion value="sad"/> Hi.');
    expect(adapter.formatText("Hi.", ["sad", "tired"], ["sad", "calm"])).toEqual("Hi.");
  });

  test("test_slow_and_fast_set_the_speed_not_the_emotion", () => {
    const adapter = new CartesiaExpressionAdapter();
    const names = new Set(adapter.capabilities().delivery.map((term) => term.name));
    expect(names.has("slow") && names.has("fast")).toBe(true);
    expect(adapter.formatText("Hi.", ["slow", "sad"], null)).toEqual('<emotion value="sad"/> Hi.');
    expect(adapter.formatText("Hi.", ["sad", "slow"], ["sad"])).toEqual("Hi.");
    expect(adapter.requestSettings(["sad", "slow"])).toEqual({ speed: 0.7 });
    expect(adapter.requestSettings(["fast"])).toEqual({ speed: 1.3 });
    expect(adapter.requestSettings(["sad"])).toEqual({});
  });

  test("test_sounds_and_pauses", () => {
    const adapter = new CartesiaExpressionAdapter();
    expect(adapter.formatSound("laughter")).toEqual(" [laughter] ");
    expect(adapter.formatPause(600)).toEqual(' <break time="600ms"/> ');
  });
});

for (const [generationConfig, text, expected] of [
  [null, "<<slow>> Hello.", { speed: 0.7 }],
  [new GenerationConfig({ volume: 1.2 }), "<<fast>> Hello.", { volume: 1.2, speed: 1.3 }],
  // Without a speed delivery, the configured speed is kept.
  [new GenerationConfig({ speed: 0.9 }), "Hello.", { speed: 0.9 }],
  [null, "Hello.", null],
] as [GenerationConfig | null, string, Dict | null][]) {
  test(`test_a_request_in_a_speed_delivery_states_its_speed[${text}-${JSON.stringify(expected)}]`, async () => {
    const server = new FakeCartesia();
    const service = new CartesiaTTSService({
      apiKey: "test",
      sampleRate: 24000,
      settings: new CartesiaTTSService.Settings({ voice: "voice", generationConfig }),
    });

    await _run(service, [..._reply(text), new SleepFrame({ sleep: 0.1 })], {
      pipelineParams: new PipelineParams({ enableExpressiveConversation: true }),
    });

    expect(server.transcripts.length).toEqual(1);
    const [request] = server.transcripts;
    expect(request!.generation_config ?? null).toEqual(expected);
  });
}

/**
 * Every normalized token has to be recognised by the word tracker.
 *
 * A token the tracker cannot place force-completes the slot, which emits all the
 * text left unspoken, synthesis tags included, as one TTSTextFrame, ending the
 * turn's word-level tracking.
 */
test("test_cartesia_spell_token_matches_the_text_sent_for_synthesis", async () => {
  const text = "Hello, I love to <spell>1234</spell>.";

  const words = await _spokenWords(
    "en",
    [new TTSSpeakFrame({ text })],
    [[_timestamps(["Hello,", "I", "love", "to", "<spell>1234</spell>."])]],
  );

  expect(_texts(words)).toEqual(["Hello,", "I", "love", "to", "1234."]);
});

/**
 * Cartesia reports a Japanese sentence's final mark as its own token. Each mark
 * must reach the conversation context exactly once, whether it arrives with the
 * character before it or opens the next timestamps message.
 */
test("test_cjk_marks_attach_to_the_preceding_character", async () => {
  const words = await _spokenWords(
    "ja",
    [new TTSSpeakFrame({ text: "です。歯科" })],
    [[_timestamps(["で", "す", "。"]), _timestamps(["歯", "科"])]],
  );

  expect(_texts(words)).toEqual(["で", "す。", "歯", "科"]);
  expect(words.every((f) => f.includesInterFrameSpaces)).toBe(true);
});

test("test_cjk_context_matches_llm_text", async () => {
  const sentences = ["です。", "歯科ですか？"];

  const words = await _spokenWords("ja", _reply(...sentences), [
    [
      _timestamps(["で", "す", "。"]),
      _timestamps(["歯", "科"]),
      _timestamps(["で", "す"]),
      _timestamps(["か"]),
      _timestamps(["？"]),
    ],
  ]);

  expect(_contextText(words)).toEqual(sentences.join(""));
});

/**
 * Cartesia reports Thai one character at a time, one message per word.
 *
 * Each vowel or tone mark and each punctuation mark is a token of its own, and
 * the spaces between phrases are never reported. The batches below are
 * Cartesia's output for these sentences.
 */
test("test_thai_marks_attach_to_the_preceding_character", async () => {
  const words = await _spokenWords(
    "th-TH",
    [new TTSSpeakFrame({ text: "สวัสดีค่ะ!" })],
    [[_timestamps(["ส", "ว", "ั", "ส", "ด", "ี"]), _timestamps(["ค", "่", "ะ", "!"])]],
  );

  expect(_texts(words)).toEqual(["ส", "วั", "ส", "ดี", "ค่", "ะ!"]);
  expect(words.every((f) => f.includesInterFrameSpaces)).toBe(true);
});

test("test_thai_spaces_between_phrases_reach_the_transcript", async () => {
  const sentence = "สวัสดีค่ะ คุณต้องการความช่วยเหลืออะไรคะ";

  const words = await _spokenWords(
    "th-TH",
    [new TTSSpeakFrame({ text: sentence })],
    [
      [
        _timestamps(["ส", "ว", "ั", "ส", "ด", "ี"]),
        _timestamps(["ค", "่", "ะ"]),
        _timestamps(["ค", "ุ", "ณ"]),
        _timestamps(["ต", "้", "อ", "ง", "ก", "า", "ร"]),
        _timestamps(["ค", "ว", "า", "ม", "ช", "่", "ว", "ย", "เ", "ห", "ล", "ื", "อ"]),
        _timestamps(["อ", "ะ", "ไ", "ร"]),
        _timestamps(["ค", "ะ"]),
      ],
    ],
  );

  expect(_contextText(words)).toEqual(sentence);
  expect(words.map((f) => f.text).join("")).toEqual(sentence);
});

test("test_thai_numbers_and_latin_letters_keep_their_spaces", async () => {
  const sentence = "ราคา 500 บาท VAT";

  const words = await _spokenWords(
    "th-TH",
    [new TTSSpeakFrame({ text: sentence })],
    [
      [
        _timestamps(["ร", "า", "ค", "า"]),
        _timestamps(["500"]),
        _timestamps(["บ", "า", "ท"]),
        _timestamps(["V", "A", "T"]),
      ],
    ],
  );

  expect(_contextText(words)).toEqual(sentence);
  expect(words.map((f) => f.text).join("")).toEqual(sentence);
});

test("test_spell_tag_aggregator_keeps_the_settings_language", async () => {
  // French doesn't end a sentence at the abbreviation "env.", English does.
  const server = new FakeCartesia();
  const service = new CartesiaTTSService({
    apiKey: "test-api-key",
    sampleRate: 24000,
    settings: new CartesiaTTSService.Settings({ voice: "voice", language: Language.FR }),
  });

  await _run(service, [..._reply("C'est env. 5 km. "), new SleepFrame({ sleep: 0.1 })]);

  expect(server.transcripts.map((r) => r.transcript.trim())).toEqual(["C'est env. 5 km."]);
});
