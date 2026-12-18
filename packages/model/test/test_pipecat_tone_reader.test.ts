// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_pipecat_tone_reader.py

/** Tests for the processor that reads each user turn with Pipecat Tone. */

import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BaseClassifier,
  type ClassifierQuestion,
  type ClassifierResult,
  YesNoQuestion,
  YesNoResult,
} from "@pipedog/core/classifiers/base_classifier";
import { PerceptionSignal } from "@pipedog/core/expressive/perception";
import {
  PerceptionQuestion,
  PerceptionReader,
  PerceptionSource,
} from "@pipedog/core/expressive/processors/perception_reader";
import {
  ErrorFrame,
  InterimTranscriptionFrame,
  LLMContextAssistantTurnFrame,
  PerceptionFrame,
  PerceptionMetadataFrame,
  TranscriptionFrame,
} from "@pipedog/core/frames/frames";
import { runTest } from "@pipedog/core/tests/utils";
import * as realModels from "@pipedog/core/utils/models";
import { PipecatToneReaderModel } from "../src/model.ts";

// Each test loads its own model, shared only within the test: the patched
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

const { PipecatToneReader, PipecatToneSource } = await import(
  "@pipedog/core/expressive/processors/tone_reader"
);
type PipecatToneReaderOptions = NonNullable<ConstructorParameters<typeof PipecatToneReader>[0]>;

const TAGS = {
  emotion: {
    label: "angry",
    intensity: "low",
    confidence: 0.71,
    probabilities: { neutral: 0.2, happy: 0.04, angry: 0.71, sad: 0.05 },
  },
  move: { label: "other", confidence: 0.92, probabilities: {} },
  sarcasm: { sarcastic: true, probability: 0.99 },
  backchannel: { is_backchannel: false, probability: 0.01 },
};

class FakeReaderModel {
  emotions = ["neutral", "happy", "angry", "sad"];
  moves = ["asks", "answers", "other"];
  reads: [string, string | null | undefined][] = [];
  #error: Error | null;

  constructor(error: Error | null = null) {
    this.#error = error;
  }

  tag(text: string, previous?: string | null) {
    this.reads.push([text, previous]);
    if (this.#error) {
      throw this.#error;
    }
    return TAGS;
  }
}

beforeEach(() => {
  loaded = new Map();
});

const spies: { mockRestore(): void }[] = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

function patchDownload(impl: (options?: any) => unknown) {
  spies.push(spyOn(PipecatToneReaderModel, "download").mockImplementation(impl as never));
}

/** The sources open their model with `PipecatToneReaderModel.download`, as upstream does. */
const openToneModel = (settings: {
  revision: string;
  modelDir: string | null;
  precision: "fp16" | "fp32";
  threads: number;
}) =>
  (settings.modelDir
    ? PipecatToneReaderModel.load(settings.modelDir, {
        precision: settings.precision,
        threads: settings.threads,
      })
    : PipecatToneReaderModel.download({
        revision: settings.revision,
        precision: settings.precision,
        threads: settings.threads,
      })) as never;

function newReader(options: PipecatToneReaderOptions = {}) {
  return new PipecatToneReader({ openModel: openToneModel, ...options });
}

/** A reader whose model downloads as `model`. */
function _reader(model: FakeReaderModel) {
  patchDownload(() => model);
  return newReader();
}

function _transcription(text: string) {
  return new TranscriptionFrame({ text, userId: "", timestamp: "now" });
}

test("test_the_signals_are_declared_at_start", async () => {
  const [down] = await runTest(_reader(new FakeReaderModel()), { framesToSend: [] });

  const metadata = down.filter((f) => f instanceof PerceptionMetadataFrame);
  expect(metadata[0]?.perception.signals.map((t) => [t.name, t.labels])).toEqual([
    ["emotion", ["neutral", "happy", "angry", "sad"]],
    ["sarcasm", []],
  ]);
});

test("test_the_reading_is_set_on_its_transcription", async () => {
  const [down] = await runTest(_reader(new FakeReaderModel()), {
    framesToSend: [_transcription("Oh great, a forty minute wait.")],
    expectedDownFrames: [PerceptionMetadataFrame, PerceptionFrame, TranscriptionFrame],
  });

  expect((down[2] as TranscriptionFrame).perception).toEqual([
    new PerceptionSignal({
      name: "emotion",
      labels: [
        ["angry", 0.71],
        ["neutral", 0.2],
      ],
    }),
    new PerceptionSignal({ name: "sarcasm", value: 0.99 }),
  ]);
});

test("test_a_turn_is_read_against_the_bots_words_before_it", async () => {
  const model = new FakeReaderModel();

  await runTest(_reader(model), {
    framesToSend: [
      new LLMContextAssistantTurnFrame({
        text: "The next visit is in forty minutes. Sorry.",
        timestamp: "now",
      }),
      _transcription("Oh great."),
    ],
  });

  expect(model.reads).toEqual([["Oh great.", "The next visit is in forty minutes. Sorry."]]);
});

test("test_interim_transcriptions_are_not_read", async () => {
  const model = new FakeReaderModel();

  await runTest(_reader(model), {
    framesToSend: [new InterimTranscriptionFrame({ text: "Oh", userId: "", timestamp: "now" })],
  });

  expect(model.reads).toEqual([]);
});

test("test_a_failed_read_is_reported_and_the_transcription_still_passes", async () => {
  const [down, up] = await runTest(_reader(new FakeReaderModel(new Error("no session"))), {
    framesToSend: [_transcription("Hello.")],
    expectedDownFrames: [PerceptionMetadataFrame, TranscriptionFrame],
  });

  expect(up.filter((f) => f instanceof ErrorFrame).length).toBeGreaterThan(0);
  expect((down[1] as TranscriptionFrame).perception).toBeNull();
});

test("test_a_model_that_cant_load_leaves_the_reader_unusable_and_the_pipeline_running", async () => {
  patchDownload(() => {
    throw new Error("no network");
  });
  const reader = newReader();

  const [down, up] = await runTest(reader, { framesToSend: [_transcription("Hello there.")] });

  expect(reader.isUsable).toBe(false);
  expect(up.filter((f) => f instanceof ErrorFrame).length).toBeGreaterThan(0);
  expect(down.filter((f) => f instanceof PerceptionMetadataFrame)).toEqual([]);
  expect(
    down
      .filter((f) => f instanceof TranscriptionFrame)
      .map((f) => (f as TranscriptionFrame).perception),
  ).toEqual([null]);
});

test("test_the_model_downloads_at_the_release_asked_for", async () => {
  const asked: { revision?: string }[] = [];

  patchDownload((options) => {
    asked.push(options);
    return new FakeReaderModel();
  });
  for (const reader of [newReader(), newReader({ revision: "reader-rc9" })]) {
    await runTest(reader, { framesToSend: [] });
  }

  expect(asked.map((a) => a.revision)).toEqual(["reader-rc2", "reader-rc9"]);
});

test("test_the_model_downloads_its_files_from_the_reader_folder", async () => {
  const downloadRoot = await mkdtemp(join(tmpdir(), "tone-"));
  const urls: string[] = [];
  const seen: { dir?: string; precision?: string } = {};
  spies.push(
    spyOn(PipecatToneReaderModel, "load").mockImplementation((async (
      dir: string,
      options?: { precision?: string },
    ) => {
      seen.dir = dir;
      seen.precision = options?.precision;
      return new FakeReaderModel();
    }) as never),
  );
  const fakeFetch = (async (url: string | URL | Request) => {
    urls.push(String(url));
    return new Response(new Uint8Array([1, 2, 3]));
  }) as typeof fetch;

  await PipecatToneReaderModel.download({
    downloadRoot,
    fetch: fakeFetch,
    endpoint: "https://huggingface.co",
  });

  expect(urls).toEqual([
    "https://huggingface.co/pipecat-ai/tone-models/resolve/reader-rc2/reader/config.json",
    "https://huggingface.co/pipecat-ai/tone-models/resolve/reader-rc2/reader/tokenizer.json",
    "https://huggingface.co/pipecat-ai/tone-models/resolve/reader-rc2/reader/model_fp16.onnx",
  ]);
  expect(seen.dir).toBe(`${downloadRoot}/pipecat-ai--tone-models@reader-rc2/reader`);
  expect(seen.precision).toBeUndefined();
});

test("test_a_folder_of_your_own_loads_in_place_of_a_download", async () => {
  const loadedWith: [string, string | undefined][] = [];
  const modelDir = await mkdtemp(join(tmpdir(), "tone-"));

  patchDownload(() => {
    throw new Error("no network");
  });
  spies.push(
    spyOn(PipecatToneReaderModel, "load").mockImplementation((async (
      dir: string,
      options?: { precision?: string },
    ) => {
      loadedWith.push([dir, options?.precision]);
      return { emotions: ["neutral", "happy"], moves: ["asks", "other"], tag: () => TAGS };
    }) as never),
  );

  const [down] = await runTest(newReader({ modelDir, precision: "fp32" }), { framesToSend: [] });

  expect(loadedWith).toEqual([[modelDir, "fp32"]]);
  expect(down.filter((f) => f instanceof PerceptionMetadataFrame).length).toBeGreaterThan(0);
});

/** Answers every question with the same chance. */
class FakeYesNoClassifier extends BaseClassifier {
  protected override async _ask(
    _state: unknown,
    questions: Readonly<Record<string, ClassifierQuestion>>,
  ): Promise<[Record<string, ClassifierResult>, null]> {
    const results: Record<string, ClassifierResult> = {};
    for (const name of Object.keys(questions)) {
      results[name] = new YesNoResult({ probability: 0.3 });
    }
    return [results, null];
  }
}

/** A reader that asks Pipecat Tone and another classifier, whose signal is `name`. */
function _beside_tone(name: string) {
  patchDownload(() => new FakeReaderModel());
  const question = new PerceptionQuestion({
    question: new YesNoQuestion({ instructions: "Is the user unsure?" }),
  });
  const other = new PerceptionSource({
    classifier: new FakeYesNoClassifier(),
    questions: { [name]: question },
  });
  return new PerceptionReader({
    sources: [new PipecatToneSource({ openModel: openToneModel }), other],
  });
}

test("test_tone_reads_a_turn_beside_another_classifier", async () => {
  const [down] = await runTest(_beside_tone("hesitation"), {
    framesToSend: [_transcription("Oh great, a forty minute wait.")],
  });

  const metadata = down.filter((f) => f instanceof PerceptionMetadataFrame);
  expect(metadata[0]?.perception.signals.map((t) => t.name)).toEqual([
    "emotion",
    "sarcasm",
    "hesitation",
  ]);
  expect(
    down
      .filter((f) => f instanceof TranscriptionFrame)
      .map((f) => (f as TranscriptionFrame).perception),
  ).toEqual([
    [
      new PerceptionSignal({
        name: "emotion",
        labels: [
          ["angry", 0.71],
          ["neutral", 0.2],
        ],
      }),
      new PerceptionSignal({ name: "sarcasm", value: 0.99 }),
      new PerceptionSignal({ name: "hesitation", value: 0.3 }),
    ],
  ]);
});

test("test_a_source_beside_tone_cant_report_a_signal_of_tones_name", () => {
  expect(() => _beside_tone("sarcasm")).toThrow(/sarcasm/);
});

test("test_tones_names_are_its_questions_once_the_model_loads", async () => {
  const reader = _reader(new FakeReaderModel());

  await runTest(reader, { framesToSend: [] });

  const tone = reader.sources[0] as InstanceType<typeof PipecatToneSource>;
  expect(tone.names).toEqual(Object.keys(tone.questions));
});

test("test_the_readers_timeout_is_its_sources", () => {
  expect(new PipecatToneReader().sources[0]?.timeout).toBe(0.5);
  expect(new PipecatToneReader({ timeout: 0.2 }).sources[0]?.timeout).toBe(0.2);
});
