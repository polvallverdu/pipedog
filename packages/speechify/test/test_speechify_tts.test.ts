// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_speechify_tts.py

/**
 * Tests for Speechify TTS speech-mark and Server-Sent Events handling.
 *
 * Porting notes:
 * - `@pytest.mark.parametrize` becomes a loop over the cases.
 * - Upstream's `_FakeSession` (an aiohttp session) becomes a fake `fetch`, which is what
 *   `SpeechifyHttpTTSService` takes in place of `aiohttp_session`.
 * - The tests marked "Not in upstream" drive the service against a local `Bun.serve` fake
 *   of the SSE endpoint, or test the accumulator directly.
 */

import { describe, expect, test } from "bun:test";
import {
  ErrorFrame,
  type Frame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
  TTSAudioRawFrame,
  TTSSpeakFrame,
  TTSStoppedFrame,
  TTSTextFrame,
} from "@pipedog/core/frames/frames";
import { runTest } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import {
  _SpeechMarkAccumulator,
  languageToSpeechifyLanguage,
  SPEECHIFY_API_VERSION,
  SpeechifyHttpTTSService,
} from "../src/tts.ts";

type Dict = Record<string, any>;

const TEXT = "Hello world.";

const AUDIO = Uint8Array.from({ length: 4800 }, (_, i) => i % 2);

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function repeat(bytes: number[], times: number): Uint8Array {
  return Uint8Array.from({ length: bytes.length * times }, (_, i) => bytes[i % bytes.length]!);
}

/** A fake `fetch` that answers each request with the next body and records the payloads. */
class FakeSession {
  #bodies: string[];
  payloads: Dict[] = [];

  constructor(bodies: string[]) {
    this.#bodies = [...bodies];
  }

  fetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    this.payloads.push(JSON.parse(init!.body as string));
    return new Response(this.#bodies.shift()!, { status: 200 });
  };
}

/** Build one Server-Sent Events block. */
function event(name: string, data: Dict): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/** Build a speech.chunk event carrying audio and speech marks. */
function chunk(marks: Dict[] | null = null, audio: Uint8Array = AUDIO): string {
  return event("speech.chunk", { audio: b64(audio), speech_marks: marks });
}

/** Build a speech.done event. */
function done(audioDurationMs: number): string {
  return event("speech.done", { audio_duration_ms: audioDurationMs });
}

/** Build a word speech mark. */
function mark(value: string, start: number, end: number, startTime = 0, endTime = 0): Dict {
  return {
    type: "word",
    value,
    start,
    end,
    start_time: startTime,
    end_time: endTime,
  };
}

// The speech marks Speechify streams for TEXT.
const STREAMING_MARKS = [mark("Hello", 0, 5, 0, 469), mark("world.", 6, 12, 469, 1152)];

/**
 * Speak one bot reply, one sentence per response body.
 *
 * @returns The frames pushed downstream and upstream, and the session that served them.
 */
async function speak(
  bodies: string[],
  { sentences, sampleRate }: { sentences?: string[]; sampleRate?: number | null } = {},
): Promise<[Frame[], Frame[], FakeSession]> {
  const spoken = sentences ?? bodies.map(() => TEXT);
  const session = new FakeSession(bodies);
  const service = new SpeechifyHttpTTSService({
    apiKey: "test-key",
    fetch: session.fetch as typeof fetch,
    sampleRate: sampleRate ?? null,
  });
  const [down, up] = await runTest(service, {
    framesToSend: [
      new LLMFullResponseStartFrame(),
      ...spoken.map((sentence) => new LLMTextFrame({ text: `${sentence} ` })),
      new LLMFullResponseEndFrame(),
    ],
  });
  return [[...down], [...up], session];
}

/** The spoken words, each with its time in seconds after the first word. */
function wordTimes(frames: Frame[]): [string, number][] {
  const words = frames.filter((f) => f instanceof TTSTextFrame) as TTSTextFrame[];
  if (words.length === 0) return [];
  const first = words[0]!.pts as number;
  return words.map((word) => [word.text, Math.round(((word.pts as number) - first) / 1e6) / 1e3]);
}

/** The spoken words. */
function words(frames: Frame[]): string[] {
  return wordTimes(frames).map(([word]) => word);
}

function audioFrames(frames: Frame[]): TTSAudioRawFrame[] {
  return frames.filter((f) => f instanceof TTSAudioRawFrame) as TTSAudioRawFrame[];
}

function errorFrames(frames: Frame[]): Frame[] {
  return frames.filter((f) => f instanceof ErrorFrame);
}

describe("TestSpeechMarks", () => {
  // Speech marks become words timed from the start of the turn.

  test("test_marks_convert_milliseconds_to_seconds", async () => {
    const [down] = await speak([chunk(STREAMING_MARKS)]);

    expect(wordTimes(down)).toEqual([
      ["Hello", 0.0],
      ["world.", 0.469],
    ]);
  });

  test("test_later_utterances_are_offset_by_the_earlier_ones", async () => {
    // Speech-mark times restart for each request within a turn.
    const [down] = await speak([chunk(STREAMING_MARKS), chunk(STREAMING_MARKS)]);

    expect(wordTimes(down)).toEqual([
      ["Hello", 0.0],
      ["world.", 0.469],
      ["Hello", 1.152],
      ["world.", 1.621],
    ]);
  });

  test("test_utterance_duration_is_the_last_marks_end", async () => {
    // Each utterance adds its own duration once, not the offset it started at.
    const [down] = await speak([
      chunk(STREAMING_MARKS),
      chunk(STREAMING_MARKS),
      chunk(STREAMING_MARKS),
    ]);

    expect(wordTimes(down)[4]).toEqual(["Hello", 2.304]);
  });

  test("test_non_word_marks_are_skipped", async () => {
    const marks = [
      { type: "sentence", start: 0, end: 12, start_time: 0, end_time: 1152 },
      ...STREAMING_MARKS,
    ];
    const [down] = await speak([chunk(marks)]);

    expect(words(down)).toEqual(["Hello", "world."]);
  });

  for (const marks of [null, [], [{}], [{ type: "word", value: "" }]] as (Dict[] | null)[]) {
    test(`test_empty_marks_time_no_words[${JSON.stringify(marks)}]`, async () => {
      // Text no mark times is still spoken, as one piece at the end.
      const [down] = await speak([chunk(marks)]);

      expect(words(down)).toEqual([TEXT]);
    });
  }
});

describe("TestWordRecovery", () => {
  // Words come from the synthesized text, not from the mark's normalized value.

  test("test_normalized_value_is_replaced_by_the_original_spelling", async () => {
    // Speechify flattens typographic apostrophes; the offsets recover them.
    const [down] = await speak([chunk([mark("you'd", 0, 5)])], { sentences: ["you’d like."] });

    expect(words(down)).toEqual(["you’d", "like."]);
  });

  const unusableCases: Dict[] = [
    {}, // No offsets at all.
    { start: 6, end: 99 }, // End past the text.
    { start: 6, end: 6 }, // Empty span.
    { start: "6", end: "12" }, // Offsets not integers.
  ];
  for (const unusable of unusableCases) {
    test(`test_unusable_offsets_fall_back_to_the_value[${JSON.stringify(unusable)}]`, async () => {
      const unusableMark = { type: "word", value: "world.", start_time: 469, ...unusable };
      const [down] = await speak([chunk([STREAMING_MARKS[0]!, unusableMark])]);

      expect(wordTimes(down)).toEqual([
        ["Hello", 0.0],
        ["world.", 0.469],
      ]);
    });
  }

  test("offsets count code points, as Python indexes a str", () => {
    // Not in upstream: an astral character is one Python character but two UTF-16 units.
    const accumulator = new _SpeechMarkAccumulator("😀 hi there");
    const result = [
      ...accumulator.add([mark("hi", 2, 4), mark("there", 5, 10)]),
      ...accumulator.flush(),
    ];
    expect(result).toEqual([
      ["hi", 0.0],
      ["there", 0.0],
    ]);
  });
});

describe("TestSplitWords", () => {
  // Marks that abut in the text are one word, even across chunk boundaries.

  // Speechify marks "text-to-speech" as five separate marks.
  const HYPHENATED = "I like text-to-speech systems.";

  // The marks for "I like", which precede the hyphenated word.
  const LEADING_MARKS = [mark("I", 0, 1), mark("like", 2, 6)];

  test("test_abutting_marks_join_into_one_word", async () => {
    const marks = [
      ...LEADING_MARKS,
      mark("text", 7, 11),
      mark("-", 11, 12),
      mark("to", 12, 14),
      mark("-", 14, 15),
      mark("speech", 15, 21),
      mark("systems.", 22, 30),
    ];
    const [down] = await speak([chunk(marks)], { sentences: [HYPHENATED] });

    expect(words(down)).toEqual(["I", "like", "text-to-speech", "systems."]);
  });

  test("test_a_split_word_is_joined_across_chunks", async () => {
    // A run of abutting marks can straddle two speech.chunk events.
    const body =
      chunk([
        ...LEADING_MARKS,
        mark("text", 7, 11),
        mark("-", 11, 12),
        mark("to", 12, 14),
        mark("-", 14, 15),
      ]) + chunk([mark("speech", 15, 21), mark("systems.", 22, 30)]);
    const [down] = await speak([body], { sentences: [HYPHENATED] });

    expect(words(down)).toEqual(["I", "like", "text-to-speech", "systems."]);
  });

  test("test_a_joined_word_keeps_the_first_marks_timestamp", async () => {
    const marks = [...LEADING_MARKS, mark("text", 7, 11, 500), mark("-", 11, 12, 900)];
    const [down] = await speak([chunk(marks)], { sentences: [HYPHENATED] });

    expect(wordTimes(down).slice(0, 3)).toEqual([
      ["I", 0.0],
      ["like", 0.0],
      ["text-", 0.5],
    ]);
  });

  test("test_a_word_is_released_as_soon_as_the_text_shows_it_cannot_continue", async () => {
    // Only words the text can still extend are held back for the next chunk.
    const body = chunk(LEADING_MARKS) + chunk([mark("text", 7, 11), mark("-", 11, 12)]);
    const [down] = await speak([body], { sentences: [HYPHENATED] });

    const spoken = down
      .filter((f) => f instanceof TTSTextFrame || f instanceof TTSAudioRawFrame)
      .map((f) => (f instanceof TTSTextFrame ? f.text : "<audio>"));
    expect(spoken.slice(0, 5)).toEqual(["<audio>", "I", "like", "<audio>", "text-"]);
  });

  test("test_a_word_left_pending_at_the_end_of_the_stream_is_flushed", async () => {
    // The text ends mid-run when the trailing mark is not the final character.
    const marks = [...LEADING_MARKS, mark("text", 7, 11), mark("-", 11, 12)];
    const [down] = await speak([chunk(marks)], { sentences: [HYPHENATED] });

    // The words no mark timed follow, untimed.
    expect(words(down)).toEqual(["I", "like", "text-", "to-speech systems."]);
  });
});

describe("TestSSEParsing", () => {
  // Server-Sent Events blocks decode to an event name and payload.

  test("test_chunk_with_audio_and_marks", async () => {
    const [down] = await speak([chunk(STREAMING_MARKS, repeat([1, 2], 100))]);

    const audio = audioFrames(down).map((f) => f.audio);
    expect(audio.length).toBe(1);
    expect(bytesEqual(audio[0]!, repeat([1, 2], 100))).toBe(true);
    expect(words(down)).toEqual(["Hello", "world."]);
  });

  test("test_done_event_sets_the_utterance_duration", async () => {
    const [down] = await speak([chunk(STREAMING_MARKS) + done(4350), chunk(STREAMING_MARKS)]);

    expect(wordTimes(down)[2]).toEqual(["Hello", 4.35]);
  });

  test("test_unknown_event_is_ignored", async () => {
    const unknown = event("speech.something-new", { audio: b64(AUDIO), audio_duration_ms: 4350 });
    const [down, up] = await speak([unknown + chunk(STREAMING_MARKS), chunk(STREAMING_MARKS)]);

    expect(audioFrames(down).length).toBe(2);
    expect(wordTimes(down)[2]).toEqual(["Hello", 1.152]);
    expect(errorFrames(up).length).toBe(0);
  });

  test("test_multi_line_data_is_joined", async () => {
    const body = `${chunk(STREAMING_MARKS)}event: speech.done\ndata: {"audio_duration_ms":\ndata: 4350}\n\n`;
    const [down] = await speak([body, chunk(STREAMING_MARKS)]);

    expect(wordTimes(down)[2]).toEqual(["Hello", 4.35]);
  });

  test("test_comment_lines_are_ignored", async () => {
    const body = `${chunk(STREAMING_MARKS)}: keep-alive\n${done(4350)}`;
    const [down] = await speak([body, chunk(STREAMING_MARKS)]);

    expect(wordTimes(down)[2]).toEqual(["Hello", 4.35]);
  });

  for (const block of [
    "event: speech.done\n\n", // No data field.
    'data: {"audio":\n\n', // Truncated JSON.
    "\n",
  ]) {
    test(`test_undecodable_blocks_are_skipped[${JSON.stringify(block)}]`, async () => {
      const [down, up] = await speak([block + chunk(STREAMING_MARKS)]);

      expect(words(down)).toEqual(["Hello", "world."]);
      expect(errorFrames(up).length).toBe(0);
    });
  }
});

describe("TestOutputFormat", () => {
  // Sample rates map to Speechify's PCM output formats.

  for (const sampleRate of [8000, 16000, 22050, 24000, 44100, 48000]) {
    test(`test_supported_sample_rates_pass_through[${sampleRate}]`, async () => {
      const [down, , session] = await speak([chunk(STREAMING_MARKS)], { sampleRate });

      expect(session.payloads[0]!.output_format).toBe(`pcm_${sampleRate}`);
      const rates = new Set(audioFrames(down).map((f) => f.sampleRate));
      expect(rates).toEqual(new Set([sampleRate]));
    });
  }

  test("test_unsupported_sample_rate_falls_back", async () => {
    // Speechify has no pcm_32000, so its 24 kHz audio is resampled to 32 kHz.
    const [down, , session] = await speak([chunk(STREAMING_MARKS)], { sampleRate: 32000 });

    expect(session.payloads[0]!.output_format).toBe("pcm_24000");
    const audio = audioFrames(down);
    expect(new Set(audio.map((f) => f.sampleRate))).toEqual(new Set([32000]));
    expect(audio.reduce((n, f) => n + f.audio.length, 0)).toBeGreaterThan(AUDIO.length);
  });
});

describe("TestLanguageMapping", () => {
  // Languages resolve to the regional tags Speechify documents.

  test("test_base_languages_resolve_to_supported_regional_tags", () => {
    expect(languageToSpeechifyLanguage(Language.EN)).toBe("en-US");
    expect(languageToSpeechifyLanguage(Language.PT)).toBe("pt-BR");
    expect(languageToSpeechifyLanguage(Language.DE)).toBe("de-DE");
  });

  test("test_regional_variants_are_preserved", () => {
    expect(languageToSpeechifyLanguage(Language.ES_MX)).toBe("es-MX");
    expect(languageToSpeechifyLanguage(Language.EN_GB)).toBe("en-GB");
  });

  test("test_unmapped_languages_pass_through_as_bcp47_tags", () => {
    expect(languageToSpeechifyLanguage(Language.JA_JP)).toBe("ja-JP");
  });
});

//
// Not in upstream: the service against a fake SSE endpoint.
//

function sse(event: string, data: Dict): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

async function withSseServer<T>(
  respond: () => Response,
  fn: (baseUrl: string, requests: { headers: Headers; body: Dict }[]) => Promise<T>,
): Promise<T> {
  const requests: { headers: Headers; body: Dict }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push({ headers: request.headers, body: (await request.json()) as Dict });
      return respond();
    },
  });
  try {
    return await fn(`http://127.0.0.1:${server.port}`, requests);
  } finally {
    server.stop(true);
  }
}

describe("TestSpeechifyHttpTTSService", () => {
  const PCM = Uint8Array.from({ length: 960 }, (_, i) => (i * 7) & 0xff);

  test("streams audio and word timestamps over SSE and sends the pinned headers", async () => {
    const body =
      sse("speech.chunk", {
        type: "speech.chunk",
        audio: b64(PCM),
        speech_marks: [mark("Hello", 0, 5, 0, 469)],
      }) +
      sse("speech.chunk", {
        type: "speech.chunk",
        speech_marks: [mark("world.", 6, 12, 469, 1152)],
      }) +
      sse("speech.done", { type: "speech.done", audio_duration_ms: 1200 });
    await withSseServer(
      () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
      async (baseUrl, requests) => {
        const tts = new SpeechifyHttpTTSService({
          apiKey: "k",
          baseUrl,
          sampleRate: 24000,
          settings: new SpeechifyHttpTTSService.Settings({
            language: "en-US",
            textNormalization: true,
          }),
        });
        const [down] = await runTest(tts, {
          framesToSend: [new TTSSpeakFrame({ text: TEXT })],
        });
        expect(requests.length).toBe(1);
        const { headers, body: payload } = requests[0]!;
        expect(headers.get("authorization")).toBe("Bearer k");
        expect(headers.get("speechify-version")).toBe(SPEECHIFY_API_VERSION);
        expect(headers.get("speechify-caller")).toBe("pipecat");
        expect(headers.get("speechify-caller-version")).toBeTruthy();
        expect(payload).toEqual({
          input: TEXT,
          voice_id: "geffen_32",
          model: "simba-3.5",
          output_format: "pcm_24000",
          language: "en-US",
          options: { text_normalization: true },
        });
        const audio = down.filter((f) => f instanceof TTSAudioRawFrame) as TTSAudioRawFrame[];
        expect(audio.length).toBe(1);
        expect(audio[0]!.audio).toEqual(PCM);
        expect(audio[0]!.sampleRate).toBe(24000);
        const words = down.filter((f) => f instanceof TTSTextFrame) as TTSTextFrame[];
        expect(words.map((f) => f.text)).toEqual(["Hello", "world."]);
        expect(down.some((f) => f instanceof TTSStoppedFrame)).toBe(true);
      },
    );
  });

  test("a non-200 response becomes an ErrorFrame", async () => {
    await withSseServer(
      () => new Response("nope", { status: 401 }),
      async (baseUrl) => {
        const tts = new SpeechifyHttpTTSService({ apiKey: "k", baseUrl, sampleRate: 24000 });
        const [down, up] = await runTest(tts, {
          framesToSend: [new TTSSpeakFrame({ text: TEXT })],
        });
        expect([...down, ...up].some((f) => f instanceof ErrorFrame)).toBe(true);
      },
    );
  });
});
