// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_smallest_tts.py

/**
 * Tests for SmallestTTSService word-timestamp and continuation handling.
 *
 * Porting notes:
 * - `monkeypatch.setattr("...websocket_connect", ...)` becomes assigning the
 *   service's `_websocketConnect` (see `speak`/`firstTextMessage`, which take
 *   the fake socket explicitly instead of a pytest fixture).
 * - The fake socket is a duck-typed object with `state`, `send`, `close` and
 *   `[Symbol.asyncIterator]`.
 * - Parametrized tests become a loop with the case in the test name.
 */

import { expect, test } from "bun:test";
import { Queue } from "@pipedog/asyncio";
import {
  AggregatedTextFrame,
  type Frame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
  TTSAudioRawFrame,
  TTSSpeakFrame,
  TTSTextFrame,
} from "@pipedog/core/frames/frames";
import { State } from "@pipedog/core/services/websocket_service";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import { SmallestTTSService } from "../src/tts.ts";

const AUDIO = new Uint8Array(3200).map((_, i) => i % 2);

type Words = [string, number, number][];

/**
 * A Smallest socket that records each message and answers each text request.
 *
 * Each request is answered with audio and the timestamps of its words, as
 * `[word, start, end]` from `words`, or with its first word at 0 s. Every
 * request gets its own `request_id`.
 */
class FakeSmallest {
  state: State = State.OPEN;
  sent: Record<string, any>[] = [];
  words: Words[];
  requests = 0;
  readonly #messages = new Queue<string>();

  constructor(words: Words[] = []) {
    this.words = [...words];
  }

  /** The messages that ask for text to be synthesized or flushed. */
  get texts(): Record<string, any>[] {
    return this.sent.filter((message) => "context_id" in message);
  }

  async send(data: string): Promise<void> {
    const message = JSON.parse(data);
    this.sent.push(message);
    if (!("context_id" in message)) {
      return;
    }
    if (message.text.trim()) {
      this.#answer(message.text);
    } else if (message.continue === false) {
      this.#messages.putNowait(JSON.stringify({ status: "complete" }));
    }
  }

  #answer(text: string): void {
    const words = this.words.length ? this.words.shift()! : [[text.split(/\s+/)[0]!, 0.0, 0.1]];
    const requestId = `request-${this.requests}`;
    this.requests += 1;
    const audio = Buffer.from(AUDIO).toString("base64");
    this.#messages.putNowait(JSON.stringify({ status: "chunk", data: { audio } }));
    words.forEach(([word, start, end], wordId) => {
      const data = { id: wordId, word, start, end };
      this.#messages.putNowait(
        JSON.stringify({ request_id: requestId, status: "word_timestamp", data }),
      );
    });
  }

  async close(): Promise<void> {
    this.state = State.CLOSED;
  }

  [Symbol.asyncIterator]() {
    return {
      next: async () => ({ value: await this.#messages.get(), done: false as const }),
    };
  }
}

/** An LLM reply, one sentence per text frame. */
function reply(...sentences: string[]): Frame[] {
  return [
    new LLMFullResponseStartFrame(),
    ...sentences.map((sentence) => new LLMTextFrame({ text: `${sentence} ` })),
    new LLMFullResponseEndFrame(),
  ];
}

async function speak(
  smallest: FakeSmallest,
  frames: Frame[],
  options: Record<string, any> = {},
): Promise<Frame[]> {
  // Smallest doesn't say when a context's audio is done; it ends once audio stops.
  const service: any = new SmallestTTSService({
    apiKey: "test-key",
    sampleRate: 16000,
    stopFrameTimeoutS: 0.2,
    ...options,
  });
  service._websocketConnect = async () => smallest;
  const [down] = await runTest(service, {
    framesToSend: [...frames, new SleepFrame({ sleep: 0.2 })],
  });
  return [...down];
}

/** The first text request a service built with `options` sends. */
async function firstTextMessage(
  smallest: FakeSmallest,
  options: Record<string, any> = {},
): Promise<Record<string, any>> {
  await speak(smallest, [new TTSSpeakFrame({ text: "Hi." })], options);
  return smallest.texts[0]!;
}

/** Each spoken word with its time, in seconds, after the first word. */
function wordTimes(frames: Frame[]): [string, number][] {
  const words = frames.filter((frame) => frame instanceof TTSTextFrame) as TTSTextFrame[];
  const first = words[0]!.pts as number;
  return words.map((word) => [word.text, Math.round(((word.pts as number) - first) / 1e6) / 1e3]);
}

const textsOf = (down: Frame[]) =>
  down.filter((f) => f instanceof TTSTextFrame).map((f) => (f as TTSTextFrame).text);

test("test_word_timestamps_enabled_by_default", async () => {
  // Word timestamps are on by default and the word events produce the text frames.
  const smallest = new FakeSmallest();
  smallest.words = [
    [
      ["Hello", 0.0, 0.3],
      ["there.", 0.3, 0.6],
    ],
  ];

  const down = await speak(smallest, [new TTSSpeakFrame({ text: "Hello there." })]);

  expect(smallest.texts[0]!.word_timestamps).toBe(true);
  expect(textsOf(down)).toEqual(["Hello", "there."]);
});

test("test_word_timestamps_disabled_pushes_whole_text", async () => {
  // Disabling word timestamps flips the service back to whole-text frames.
  const smallest = new FakeSmallest();
  smallest.words = [[]];

  const down = await speak(smallest, [new TTSSpeakFrame({ text: "Hello there." })], {
    wordTimestamps: false,
  });

  expect("word_timestamps" in smallest.texts[0]!).toBe(false);
  // The whole text is pushed as it is sent, ahead of its audio.
  const spoken = down
    .filter((f) => f instanceof TTSTextFrame || f instanceof TTSAudioRawFrame)
    .map((f) => f.constructor);
  expect(spoken).toEqual([TTSTextFrame, TTSAudioRawFrame]);
  expect(textsOf(down)).toEqual(["Hello there."]);
});

test("test_fragments_continue_the_context_until_the_flush_closes_it", async () => {
  // A turn's fragments share its context; the flush is an empty `continue: false` one.
  const smallest = new FakeSmallest();
  await speak(smallest, reply("Hello.", "World."));

  const [hello, world, flush] = smallest.texts as Record<string, any>[];
  expect([hello!.text, hello!.continue]).toEqual(["Hello.", true]);
  expect([world!.text, world!.continue]).toEqual(["World.", true]);
  expect([flush!.text, flush!.continue]).toEqual(["", false]);
  expect(hello!.context_id).toBe(world!.context_id);
  expect(world!.context_id).toBe(flush!.context_id);
});

test("test_flush_audio_is_a_noop_without_a_connection", async () => {
  // No message is sent if the websocket isn't connected.
  const service = new SmallestTTSService({ apiKey: "test-key" });

  // Should not raise even though there's nowhere to send.
  await service.flushAudio("ctx-1");
});

for (const field of ["max_buffer_delay_ms", "content_filter", "number_pronunciation_language"]) {
  test(`test_optional_fields_are_omitted_by_default[${field}]`, async () => {
    // The server's own defaults apply unless a value is set.
    expect(field in (await firstTextMessage(new FakeSmallest()))).toBe(false);
  });
}

test("test_complete_backoff_is_omitted_by_default", async () => {
  // The server's own backoff before the `complete` status applies unless set.
  expect("complete_backoff_ms" in (await firstTextMessage(new FakeSmallest()))).toBe(false);
});

test("test_buffer_delay_is_sent_when_set", async () => {
  const message = await firstTextMessage(new FakeSmallest(), { maxBufferDelayMs: 1500 });

  expect(message.max_buffer_delay_ms).toBe(1500);
});

for (const action of ["reject", "flag"]) {
  test(`test_content_filter_is_enabled_with_its_action[${action}]`, async () => {
    const message = await firstTextMessage(new FakeSmallest(), {
      settings: new SmallestTTSService.Settings({ contentFilter: action }),
    });

    expect(message.content_filter).toEqual({ enabled: true, action });
  });
}

const languageCases: [string, Language | string, string][] = [
  ["hi-IN", Language.HI_IN, "hi"],
  ["auto", "auto", "auto"],
];
for (const [id, language, code] of languageCases) {
  test(`test_number_pronunciation_language_is_mapped[${id}-${code}]`, async () => {
    // A Language is mapped to the provider's code, a raw code is sent as-is.
    const message = await firstTextMessage(new FakeSmallest(), {
      settings: new SmallestTTSService.Settings({ numberPronunciationLanguage: language }),
    });

    expect(message.number_pronunciation_language).toBe(code);
  });
}

test("test_complete_backoff_is_sent_when_set", async () => {
  const message = await firstTextMessage(new FakeSmallest(), {
    settings: new SmallestTTSService.Settings({ completeBackoffMs: 500 }),
  });

  expect(message.complete_backoff_ms).toBe(500);
});

test("test_word_timestamps_offset_across_requests", async () => {
  // Later requests in a turn are shifted onto the turn's playback timeline.
  //
  // Smallest reports per-request timestamps that reset to ~0 each request and
  // only emits one `complete` for the whole turn, so the request boundary is
  // detected by a change in `request_id`. The second request's words must be
  // offset by the prior request's last-word `end`.
  const smallest = new FakeSmallest();
  smallest.words = [[["Hello.", 0.0, 0.5]], [["World.", 0.1, 0.4]]];

  const down = await speak(smallest, reply("Hello.", "World."));

  expect(wordTimes(down)).toEqual([
    ["Hello.", 0.0],
    ["World.", 0.6],
  ]);
});

test("test_offset_accumulates_across_multiple_requests", async () => {
  // The offset compounds across three sequential requests in one turn.
  const smallest = new FakeSmallest();
  smallest.words = [
    [["One.", 0.0, 1.0]],
    [["Two.", 0.0, 2.0]], // offset by 1.0
    [["Three.", 0.5, 1.0]], // offset by 1.0 + 2.0
  ];

  const down = await speak(smallest, reply("One.", "Two.", "Three."));

  expect(wordTimes(down)).toEqual([
    ["One.", 0.0],
    ["Two.", 1.0],
    ["Three.", 3.5],
  ]);
});

test("test_multiple_words_in_one_request_share_offset", async () => {
  // All words within a request use the same offset; only `end` grows.
  const smallest = new FakeSmallest();
  smallest.words = [
    [
      ["Hi", 0.0, 0.4],
      ["there.", 0.4, 0.9],
    ],
    [["Bye.", 0.1, 0.5]], // offset by 0.9
  ];

  const down = await speak(smallest, reply("Hi there.", "Bye."));

  expect(wordTimes(down)).toEqual([
    ["Hi", 0.0],
    ["there.", 0.4],
    ["Bye.", 1.0],
  ]);
});

test("test_word_timestamp_offset_resets_on_new_turn", async () => {
  // A new LLM turn starts its words at its own start, not after the last turn's.
  const smallest = new FakeSmallest();
  smallest.words = [[["Hello.", 0.0, 3.0]], [["Fresh.", 0.0, 0.3]]];

  const down = await speak(smallest, [
    ...reply("Hello."),
    new SleepFrame({ sleep: 0.2 }),
    ...reply("Fresh."),
  ]);

  // The second turn's text is timed from when it is spoken; its word is due then too.
  const spoken = down.find((f) => f instanceof AggregatedTextFrame && f.text === "Fresh.")!;
  const fresh = down.find((f) => f instanceof TTSTextFrame && f.text === "Fresh.")!;
  expect((fresh.pts as number) - (spoken.pts as number)).toBeLessThan(1e9);
});

test("test_speaks_with_word_timestamps", async () => {
  // Spoken text produces audio and a word frame for each timed word.
  const down = await speak(new FakeSmallest(), [new TTSSpeakFrame({ text: "Hello." })]);

  expect(down.some((f) => f instanceof TTSAudioRawFrame)).toBe(true);
  expect(textsOf(down)).toEqual(["Hello."]);
});
