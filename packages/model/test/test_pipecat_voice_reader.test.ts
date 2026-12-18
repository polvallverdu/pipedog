// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_pipecat_voice_reader.py

/** Tests for the processor that hears each user turn with Pipecat Voice Reader. */

import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { PerceptionSignal } from "@pipedog/core/expressive/perception";
import { PerceptionReader } from "@pipedog/core/expressive/processors/perception_reader";
import { PipecatToneSource } from "@pipedog/core/expressive/processors/tone_reader";
import {
  ErrorFrame,
  InputAudioRawFrame,
  PerceptionMetadataFrame,
  TranscriptionFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import { runTest } from "@pipedog/core/tests/utils";
import * as realModels from "@pipedog/core/utils/models";
import { PipecatToneReaderModel, PipecatVoiceReaderModel, VOICE_REVISION } from "../src/model.ts";

// Each test loads its own models, shared only within the test: the patched
// `loadSharedModel` keeps its models in a map that `beforeEach` replaces.
let loaded = new Map<string, unknown>();
mock.module("@pipedog/core/utils/models", () => ({
  ...realModels,
  loadSharedModel: async (key: unknown, load: () => unknown) => {
    const k = JSON.stringify(key);
    if (!loaded.has(k)) {
      loaded.set(k, await load());
    }
    return loaded.get(k);
  },
}));
afterAll(() => {
  mock.module("@pipedog/core/utils/models", () => realModels);
});

const { PipecatVoiceReader, PipecatVoiceSource } = await import(
  "@pipedog/core/expressive/processors/voice_reader"
);
type PipecatVoiceReaderOptions = ConstructorParameters<typeof PipecatVoiceReader>[0];

const SAMPLE_RATE = 16000;

const TONES = ["positive", "neutral", "sad", "frustrated"];

const READING = {
  tone: { positive: 0.1, neutral: 0.2, sad: 0.05, frustrated: 0.65 },
  sarcasm: 0.3,
  laughter: 0.05,
  sad: 0.02,
  upset: 0.7,
  arousal: 0.4321,
  speech_rate: 3.14,
};

const HEARD = [
  new PerceptionSignal({
    name: "tone",
    labels: [
      ["frustrated", 0.65],
      ["neutral", 0.2],
    ],
  }),
  new PerceptionSignal({ name: "arousal", value: 0.43 }),
  new PerceptionSignal({ name: "laughter", value: 0.05 }),
  new PerceptionSignal({ name: "speech_rate", value: 3.14 }),
  new PerceptionSignal({ name: "sarcasm_voice", value: 0.3 }),
];

/** Answers every clip with READING, and remembers the clips it was given. */
class FakeVoiceModel {
  tones = TONES;
  outputs = Object.keys(READING);
  sarcasmThreshold = 0.066;
  clips: Uint8Array[] = [];
  #error: Error | null;

  constructor(error: Error | null = null) {
    this.#error = error;
  }

  read(audio: Uint8Array) {
    this.clips.push(audio);
    if (this.#error) {
      throw this.#error;
    }
    return READING;
  }
}

/** Stands in for Pipecat Tone's reader: every turn reads angry and sarcastic. */
class FakeToneModel {
  emotions = ["neutral", "happy", "angry", "sad"];
  moves = ["asks", "answers", "other"];

  tag(_text: string, _previous?: string | null) {
    return {
      emotion: {
        label: "angry",
        confidence: 0.71,
        probabilities: { neutral: 0.2, happy: 0.04, angry: 0.71, sad: 0.05 },
      },
      sarcasm: { probability: 0.99 },
    };
  }
}

beforeEach(() => {
  loaded = new Map();
});

const spies: { mockRestore(): void }[] = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

function patchVoiceDownload(impl: (options?: any) => unknown) {
  spies.push(spyOn(PipecatVoiceReaderModel, "download").mockImplementation(impl as never));
}

/** The sources open their model with `PipecatVoiceReaderModel.download`, as upstream does. */
const openVoiceModel = (settings: {
  variant: "base" | "tiny";
  revision: string;
  precision: "int8" | "fp32";
  threads: number;
}) =>
  PipecatVoiceReaderModel.download({
    revision: settings.revision,
    variant: settings.variant,
    precision: settings.precision,
    threads: settings.threads,
  }) as never;

const openToneModel = (settings: {
  revision: string;
  precision: "fp16" | "fp32";
  threads: number;
}) =>
  PipecatToneReaderModel.download({
    revision: settings.revision,
    precision: settings.precision,
    threads: settings.threads,
  }) as never;

/** A reader whose model downloads as `model`. */
function _reader(model: FakeVoiceModel, options: PipecatVoiceReaderOptions = {}) {
  patchVoiceDownload(() => model);
  return new PipecatVoiceReader({ openModel: openVoiceModel, ...options });
}

/** `secs` seconds of the user's speech, then its transcription. */
function _speech(text: string, secs = 2.0) {
  const audio = new Uint8Array(Math.floor(SAMPLE_RATE * secs) * 2).fill(1);
  return [
    new VADUserStartedSpeakingFrame(),
    new InputAudioRawFrame({ audio, sampleRate: SAMPLE_RATE, numChannels: 1 }),
    new VADUserStoppedSpeakingFrame(),
    new TranscriptionFrame({ text, userId: "", timestamp: "now" }),
  ];
}

function _perception(frames: unknown[]) {
  return frames.filter((f) => f instanceof TranscriptionFrame).map((f) => f.perception);
}

test("test_the_signals_are_declared_at_start", async () => {
  const [down] = await runTest(_reader(new FakeVoiceModel()), { framesToSend: [] });

  const metadata = down.filter((f) => f instanceof PerceptionMetadataFrame);
  expect(metadata[0]?.perception.signals.map((t) => [t.name, t.labels])).toEqual([
    ["tone", TONES],
    ["arousal", []],
    ["laughter", []],
    ["speech_rate", []],
    ["sarcasm_voice", []],
  ]);
  expect(metadata[0]?.perception.signals.every((term) => term.description)).toBe(true);
});

test("test_what_the_model_heard_is_set_on_the_transcription_of_the_speech", async () => {
  const model = new FakeVoiceModel();

  const [down] = await runTest(_reader(model), { framesToSend: _speech("Oh, great.") });

  expect(model.clips.length).toBe(1);
  expect(_perception(down)).toEqual([HEARD]);
});

test("test_sadness_is_reported_when_asked_for", async () => {
  const [down] = await runTest(_reader(new FakeVoiceModel(), { sad: true }), {
    framesToSend: _speech("Fine."),
  });

  expect(_perception(down)).toEqual([
    [...HEARD, new PerceptionSignal({ name: "sad", value: 0.02 })],
  ]);
});

test("test_speech_too_short_for_the_model_isnt_read", async () => {
  const model = new FakeVoiceModel();

  const [down] = await runTest(_reader(model), { framesToSend: _speech("No.", 0.5) });

  expect(model.clips).toEqual([]);
  expect(_perception(down)).toEqual([null]);
});

test("test_the_voice_is_heard_beside_a_reading_of_the_words", async () => {
  spies.push(
    spyOn(PipecatToneReaderModel, "download").mockImplementation(
      (async () => new FakeToneModel()) as never,
    ),
  );
  patchVoiceDownload(() => new FakeVoiceModel());
  const reader = new PerceptionReader({
    sources: [
      new PipecatToneSource({ openModel: openToneModel }),
      new PipecatVoiceSource({ openModel: openVoiceModel }),
    ],
  });

  const [down] = await runTest(reader, { framesToSend: _speech("Oh, great.") });

  expect(_perception(down)).toEqual([
    [
      new PerceptionSignal({
        name: "emotion",
        labels: [
          ["angry", 0.71],
          ["neutral", 0.2],
        ],
      }),
      new PerceptionSignal({ name: "sarcasm", value: 0.99 }),
      ...HEARD,
    ],
  ]);
});

test("test_a_failed_read_is_reported_and_the_transcription_still_passes", async () => {
  const [down, up] = await runTest(_reader(new FakeVoiceModel(new Error("no session"))), {
    framesToSend: _speech("Hello."),
  });

  expect(up.filter((f) => f instanceof ErrorFrame).length).toBeGreaterThan(0);
  expect(_perception(down)).toEqual([null]);
});

test("test_a_model_that_cant_load_leaves_the_reader_unusable_and_the_pipeline_running", async () => {
  const fail = () => {
    throw new Error("no network");
  };

  patchVoiceDownload(fail);
  const reader = new PipecatVoiceReader({ openModel: openVoiceModel });

  const [down, up] = await runTest(reader, { framesToSend: _speech("Hello there.") });

  expect(reader.isUsable).toBe(false);
  expect(up.filter((f) => f instanceof ErrorFrame).length).toBeGreaterThan(0);
  expect(down.filter((f) => f instanceof PerceptionMetadataFrame)).toEqual([]);
  expect(_perception(down)).toEqual([null]);
});

test("test_the_model_downloads_at_the_release_and_variant_asked_for", async () => {
  const asked: { revision?: string; variant?: string }[] = [];

  const download = (options?: unknown) => {
    asked.push(options as { revision?: string; variant?: string });
    return new FakeVoiceModel();
  };

  patchVoiceDownload(download);
  for (const reader of [
    new PipecatVoiceReader({ openModel: openVoiceModel }),
    new PipecatVoiceReader({ variant: "tiny", revision: "rc9", openModel: openVoiceModel }),
  ]) {
    await runTest(reader, { framesToSend: [] });
  }

  expect(asked.map((a) => [a.revision, a.variant])).toEqual([
    [VOICE_REVISION, "base"],
    ["rc9", "tiny"],
  ]);
});
