// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_soniox_tts.py

/**
 * Tests for the Soniox TTS service.
 *
 * Porting notes:
 * - `monkeypatch.setattr("...websocket_connect", ...)` assigns the instance's `_websocketConnect`.
 * - `asyncio.wait_for(..., timeout=5)` is `timeout(5, ...)`.
 * - `await __aiter__` of the fake connection is an async iterator over its queue.
 */

import { expect, test } from "bun:test";
import { Queue, timeout } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  AggregatedTextProgressFrame,
  ErrorFrame,
  type Frame,
  InterruptionFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
  TTSSpeakFrame,
  TTSStoppedFrame,
  TTSTextFrame,
  TTSUpdateSettingsFrame,
} from "@pipedog/core/frames/frames";
import { FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { TextAggregationMode } from "@pipedog/core/services/tts_service";
import { State } from "@pipedog/core/services/websocket_service";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { concatenateAggregatedText, TextPartForConcatenation } from "@pipedog/core/utils/string";
import { languageToSonioxTtsLanguage, SonioxTTSService } from "../src/tts.ts";

type Dict = Record<string, any>;
type Replies = (streamId: string, text: string) => Dict[];

function frameProcessorSetup(taskManager: TaskManager): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    taskManager,
  });
}

function timestamps(text: string, start = 0.0): Dict {
  const chars = Array.from(text);
  return {
    characters: chars,
    character_start_times_seconds: chars.map((_, i) => Math.round((start + i * 0.1) * 10) / 10),
  };
}

function audio(streamId: string): Dict {
  return {
    stream_id: streamId,
    audio: Buffer.from(new Uint8Array(480)).toString("base64"),
  };
}

function terminated(streamId: string): Dict {
  return { stream_id: streamId, terminated: true };
}

/** Audio, a timestamp for every character of `text` and the stream's end. */
function spoken(streamId: string, text: string): Dict[] {
  return [
    audio(streamId),
    { stream_id: streamId, timestamps: timestamps(`${text} `) },
    terminated(streamId),
  ];
}

/** Answer a finished stream with audio, the given timestamp chunks and its end. */
function replyingInChunks(...chunks: Dict[]): Replies {
  return (streamId, _text) => [
    audio(streamId),
    ...chunks.map((chunk) => ({ stream_id: streamId, timestamps: chunk })),
    terminated(streamId),
  ];
}

function streamNotFound(streamId: string): Dict {
  return {
    stream_id: streamId,
    error_code: 400,
    error_type: "invalid_stream_state",
    error_message: `Stream ${streamId} not found. Send a start message first.`,
  };
}

interface FakeSonioxOptions {
  greeting?: Dict[];
  onTextEnd?: Replies;
  onCancel?: (streamId: string) => Dict[];
}

/**
 * A Soniox TTS connection that records what the service sends and answers it.
 *
 * `greeting` is sent as soon as the connection opens. When a stream ends
 * (`text_end`), `onTextEnd(streamId, text)` gives the messages to send back,
 * and when one is cancelled, `onCancel(streamId)` does.
 */
class FakeSoniox {
  state: State = State.OPEN;
  sent: Dict[] = [];
  #onTextEnd: Replies;
  #onCancel: (streamId: string) => Dict[];
  #texts = new Map<string, string>();
  #incoming = new Queue<string | null>();

  constructor(options: FakeSonioxOptions = {}) {
    this.#onTextEnd = options.onTextEnd ?? spoken;
    this.#onCancel = options.onCancel ?? (() => []);
    this.#reply(options.greeting ?? []);
  }

  #reply(messages: Dict[]): void {
    for (const message of messages) {
      this.#incoming.putNowait(JSON.stringify(message));
    }
  }

  async send(data: string): Promise<void> {
    const message = JSON.parse(data) as Dict;
    this.sent.push(message);
    const streamId = message.stream_id;
    if ("text" in message) {
      this.#texts.set(streamId, (this.#texts.get(streamId) ?? "") + message.text);
    }
    if (message.text_end) {
      this.#reply(this.#onTextEnd(streamId, this.#texts.get(streamId) ?? ""));
    }
    if (message.cancel) {
      this.#reply(this.#onCancel(streamId));
    }
  }

  async ping(): Promise<void> {}

  async close(): Promise<void> {
    this.state = State.CLOSED;
    this.#incoming.putNowait(null);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<string, void, unknown> {
    for (;;) {
      const message = await this.#incoming.get();
      if (message === null) return;
      yield message;
    }
  }
}

class FailingSoniox extends FakeSoniox {
  override async send(_data: string): Promise<void> {
    throw new ConnectionError("socket closed");
  }
}

class ConnectionError extends Error {
  override name = "ConnectionError";
}

class TimeoutErr extends Error {
  override name = "TimeoutError";
}

/** Have the service connect to `connections`, one per connection it opens. */
function connectTo(service: SonioxTTSService, ...connections: FakeSoniox[]): void {
  const pending = [...connections];
  service._websocketConnect = async () =>
    (pending.length > 1 ? pending.shift() : pending[0]) as never;
}

interface RunOptions extends FakeSonioxOptions {
  language?: string;
  textAggregationMode?: TextAggregationMode | null;
}

async function run(
  frames: Frame[],
  options: RunOptions = {},
): Promise<[Frame[], Frame[], FakeSoniox]> {
  const { language = "en", textAggregationMode = null, ...fakeOptions } = options;
  const fake = new FakeSoniox(fakeOptions);
  const service = new SonioxTTSService({
    apiKey: "test-key",
    settings: new SonioxTTSService.Settings({ language }),
    textAggregationMode,
  });
  connectTo(service, fake);
  const [down, up] = await timeout(5, () => runTest(service, { framesToSend: frames }));
  return [down, up, fake];
}

function words(frames: Frame[]): TTSTextFrame[] {
  return frames.filter((frame): frame is TTSTextFrame => frame instanceof TTSTextFrame);
}

/** Each word with its start, in seconds after the first word's. */
function wordTimes(frames: Frame[]): [string, number][] {
  const ws = words(frames);
  const first = ws.length ? (ws[0]!.pts ?? 0) : 0;
  return ws.map((word) => [word.text, Math.round(((word.pts ?? 0) - first) / 1e8) / 10]);
}

function errors(frames: Frame[]): ErrorFrame[] {
  return frames.filter((frame): frame is ErrorFrame => frame instanceof ErrorFrame);
}

function speak(text: string): TTSSpeakFrame {
  return new TTSSpeakFrame({ text });
}

test("test_soniox_english_characters_assemble_into_words", async () => {
  const [down] = await run([speak("Hi world.")]);

  expect(wordTimes(down)).toEqual([
    ["Hi", 0.0],
    ["world.", 0.3],
  ]);
});

test("test_soniox_audio_tag_is_one_word_with_its_spaces", async () => {
  const [down] = await run([speak("7. [neutral][long pause] Hi")]);

  expect(words(down).map((word) => word.text)).toEqual(["7.", "[neutral][long pause]", "Hi"]);
});

test("test_soniox_stressed_word_is_reported_without_its_asterisks", async () => {
  const [down] = await run([speak("*Really* good")]);

  expect(wordTimes(down)).toEqual([
    ["Really", 0.0],
    ["good", 0.8],
  ]);
});

test("test_soniox_english_partial_word_carries_across_messages", async () => {
  const [down] = await run([speak("Hello you")], {
    onTextEnd: replyingInChunks(timestamps("Hel"), timestamps("lo you ", 0.3)),
  });

  expect(wordTimes(down)).toEqual([
    ["Hello", 0.0],
    ["you", 0.6],
  ]);
});

test("test_soniox_english_final_partial_word_is_reported_when_the_stream_ends", async () => {
  // No trailing space closes "you", so it is held until Soniox sends `terminated`.
  const [down] = await run([speak("Hi you")], {
    onTextEnd: replyingInChunks(timestamps("Hi you")),
  });

  expect(wordTimes(down)).toEqual([
    ["Hi", 0.0],
    ["you", 0.3],
  ]);
});

test("test_soniox_streams_buffer_partial_words_independently", async () => {
  const finished: string[] = [];

  function interleaved(streamId: string, _text: string): Dict[] {
    finished.push(streamId);
    if (finished.length < 2) return [];
    const [first, second] = finished as [string, string];

    const stamps = (id: string, text: string, start: number): Dict => ({
      stream_id: id,
      timestamps: timestamps(text, start),
    });

    return [
      audio(first),
      audio(second),
      stamps(first, "Hel", 0.0),
      stamps(second, "wor", 1.0),
      stamps(first, "lo ", 0.3),
      stamps(second, "ld ", 1.3),
      terminated(first),
      terminated(second),
    ];
  }

  const [down] = await run([speak("Hello"), speak("world")], { onTextEnd: interleaved });

  expect(finished.length).toBe(2);
  expect(wordTimes(down)).toEqual([
    ["Hello", 0.0],
    ["world", 1.0],
  ]);
});

test("test_soniox_timestamp_length_mismatch_is_dropped", async () => {
  const [down] = await run([speak("Hi there")], {
    onTextEnd: replyingInChunks(
      { characters: ["H", "i"], character_start_times_seconds: [0.0] },
      timestamps(" there ", 0.2),
    ),
  });

  // The mismatched message times no word, so "Hi" goes out with the next one.
  expect(words(down).map((word) => word.text)).toEqual(["Hi there"]);
});

test("test_soniox_japanese_timestamps_emit_per_character", async () => {
  const [down] = await run([speak("こんにちは、私")], { language: "ja" });

  const ws = words(down);
  expect(wordTimes(down)).toEqual([
    ["こ", 0.0],
    ["ん", 0.1],
    ["に", 0.2],
    ["ち", 0.3],
    ["は", 0.4],
    ["私", 0.6],
  ]);
  expect(ws.every((word) => word.includesInterFrameSpaces)).toBe(true);
  expect(
    concatenateAggregatedText(
      ws.map(
        (word) =>
          new TextPartForConcatenation({
            text: word.text,
            includesInterPartSpaces: word.includesInterFrameSpaces,
          }),
      ),
    ),
  ).toBe("こんにちは私");
});

test("test_soniox_chinese_timestamps_emit_per_character", async () => {
  const [down] = await run([speak("你好，世界。")], { language: "zh" });

  expect(wordTimes(down)).toEqual([
    ["你", 0.0],
    ["好", 0.1],
    ["世", 0.3],
    ["界", 0.4],
  ]);
});

test("test_soniox_japanese_punctuation_recovered_in_the_progress", async () => {
  // Per-character words skip punctuation, and the progress frames still cover
  // the whole text, punctuation included.
  const text = "こんにちは、私はAIです。";
  const [down] = await run([speak(text)], { language: "ja" });

  const progress = down.filter(
    (frame): frame is AggregatedTextProgressFrame => frame instanceof AggregatedTextProgressFrame,
  );
  expect(progress[progress.length - 1]!.accumulatedText).toBe(text);
});

for (const [id, makeDelta] of [
  ["voice", () => new SonioxTTSService.Settings({ voice: "Emma" })],
  ["speed", () => new SonioxTTSService.Settings({ speed: 1.2 })],
] as const) {
  test(`test_soniox_settings_change_finalizes_the_pending_sentence[${id}]`, async () => {
    // A mid-reply change opens a new stream for the rest of the reply. The old
    // stream's pending sentence is finalized first, so the words Soniox times
    // for it still reach the transcript.
    const delta = makeDelta();
    const [down, , fake] = await run(
      [
        new LLMFullResponseStartFrame(),
        new LLMTextFrame({ text: "Hi" }),
        new LLMTextFrame({ text: " there" }),
        new SleepFrame({ sleep: 0.1 }),
        new TTSUpdateSettingsFrame({ delta }),
        new LLMTextFrame({ text: " Bye." }),
        new LLMFullResponseEndFrame(),
      ],
      { textAggregationMode: TextAggregationMode.TOKEN },
    );

    const configs = fake.sent.filter((message) => "model" in message);
    const old = configs[0]!.stream_id;
    const fresh = configs[1]!.stream_id;
    expect(old).not.toBe(fresh);
    expect(fake.sent).toContainEqual({ text: "", text_end: true, stream_id: old });
    if (delta.voice === "Emma") {
      expect(configs[1]!.voice).toBe("Emma");
    } else {
      expect(configs[1]!.speed).toBe(1.2);
    }

    const oldWords = words(down)
      .filter((word) => word.contextId === old)
      .map((word) => word.text);
    expect(oldWords).toEqual(["Hi", "there"]);
    const oldProgress = down
      .filter(
        (frame): frame is AggregatedTextProgressFrame =>
          frame instanceof AggregatedTextProgressFrame && frame.contextId === old,
      )
      .map((frame) => frame.accumulatedText);
    expect(oldProgress).toEqual(["Hi", "Hi there"]);
  });
}

test("test_soniox_run_tts_configures_a_stream_it_has_not_opened", async () => {
  // A stream ID first seen on this connection (e.g. after a reconnect) must
  // be configured before its text, or Soniox rejects it.
  const fake = new FakeSoniox({ onTextEnd: () => [] });
  const service = new SonioxTTSService({ apiKey: "test-key" });
  connectTo(service, fake);
  const manager = new TaskManager();
  await service.setup(frameProcessorSetup(manager));
  try {
    for await (const _ of service.runTts("Hello.", "stream-1")) {
      // drain
    }
    for await (const _ of service.runTts("Again.", "stream-1")) {
      // drain
    }
  } finally {
    await service.cleanup();
    for (const task of [...manager.currentTasks()]) {
      await manager.cancelTask(task);
    }
  }

  expect(fake.sent.map((m) => m.stream_id)).toEqual(["stream-1", "stream-1", "stream-1"]);
  expect(fake.sent[0]).not.toHaveProperty("text");
  expect(fake.sent.slice(1).map((m) => m.text)).toEqual(["Hello.", "Again."]);
});

test("test_soniox_error_code_sets_category", async () => {
  const [, up] = await run([new SleepFrame({ sleep: 0.2 })], {
    greeting: [
      { error_code: 402, error_type: "organization_balance_exhausted" },
      { error_code: 401, error_type: "unauthorized" },
      { error_code: "oops" },
    ],
  });

  expect(errors(up).map((error) => error.category)).toEqual([
    ErrorCategory.QUOTA,
    ErrorCategory.AUTHENTICATION,
    ErrorCategory.UNKNOWN,
  ]);
});

test("test_soniox_cancel_crossing_the_stream_end_is_not_an_error", async () => {
  // The stream ends on Soniox's side as the interruption cancels it: Soniox's
  // `terminated` is on its way, and the cancel then finds no stream.
  const [, up, fake] = await run(
    [
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Hello." }),
      new SleepFrame({ sleep: 0.1 }),
      new InterruptionFrame(),
      new SleepFrame({ sleep: 0.1 }),
    ],
    {
      textAggregationMode: TextAggregationMode.TOKEN,
      onTextEnd: () => [],
      onCancel: (streamId) => [terminated(streamId), streamNotFound(streamId)],
    },
  );

  const streamId = fake.sent[0]!.stream_id;
  expect(fake.sent).toContainEqual({ stream_id: streamId, cancel: true });
  expect(errors(up)).toEqual([]);
});

test("test_soniox_stream_not_found_for_a_stream_not_cancelled_is_an_error", async () => {
  const [, up] = await run([new SleepFrame({ sleep: 0.2 })], {
    greeting: [streamNotFound("stream-1")],
  });

  expect(errors(up).map((error) => error.category)).toEqual([ErrorCategory.INVALID_REQUEST]);
});

test("test_soniox_run_tts_send_failure_yields_error_with_exception", async () => {
  const service = new SonioxTTSService({ apiKey: "test-key" });
  connectTo(service, new FailingSoniox(), new FakeSoniox());
  const manager = new TaskManager();
  await service.setup(frameProcessorSetup(manager));
  const frames: Frame[] = [];
  try {
    for await (const frame of service.runTts("Hello.", "stream-1")) {
      if (frame !== null) frames.push(frame);
    }
  } finally {
    await service.cleanup();
    for (const task of [...manager.currentTasks()]) {
      await manager.cancelTask(task);
    }
  }

  expect(frames[0]).toBeInstanceOf(ErrorFrame);
  expect((frames[0] as ErrorFrame).exception).toBeInstanceOf(ConnectionError);
  expect(frames[1]).toBeInstanceOf(TTSStoppedFrame);
});

test("test_soniox_connect_failure_reports_error_with_exception", async () => {
  const service = new SonioxTTSService({ apiKey: "test-key" });
  service._websocketConnect = async () => {
    throw new TimeoutErr("no answer");
  };

  const [, up] = await timeout(5, () => runTest(service, { framesToSend: [speak("Hello.")] }));

  // The first error is the connection failing as the service starts, and it
  // carries the exception that failed it.
  expect(errors(up)[0]!.exception).toBeInstanceOf(TimeoutErr);
});

for (const language of [Language.NB, Language.NB_NO]) {
  test(`test_norwegian_bokmal_maps_to_soniox_norwegian[${language}]`, () => {
    expect(languageToSonioxTtsLanguage(language)).toBe("no");
  });
}
