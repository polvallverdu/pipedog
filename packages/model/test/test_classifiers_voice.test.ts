// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_classifiers_voice.py

/** Tests for the classifier backed by Pipecat Voice Reader, and for its model. */

import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ChoiceResult,
  ClassifierAudio,
  ClassifierError,
  ScoreQuestion,
  ScoreResult,
  YesNoQuestion,
  YesNoResult,
} from "@pipedog/core/classifiers/base_classifier";
import type { PipecatVoiceClassifier } from "@pipedog/core/classifiers/voice/classifier";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import * as realModels from "@pipedog/core/utils/models";
import type { OnnxBackend, OnnxSession, OnnxTensor } from "@pipedog/onnx";
import { PipecatVoiceReaderModel } from "../src/model.ts";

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

const { PipecatVoiceClassifier: VoiceClassifier } = await import(
  "@pipedog/core/classifiers/voice/classifier"
);
type VoiceClassifierOptions = NonNullable<ConstructorParameters<typeof VoiceClassifier>[0]>;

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

/** Answers every clip with READING, and remembers the clips it was given. */
class FakeVoiceModel {
  sarcasmThreshold = 0.066;
  tones: string[];
  outputs: string[] = Object.keys(READING);
  clips: Uint8Array[] = [];
  #error: Error | null;

  constructor(options: { tones?: string[]; error?: Error | null } = {}) {
    this.tones = options.tones ?? TONES;
    this.#error = options.error ?? null;
  }

  read(audio: Uint8Array) {
    this.clips.push(audio);
    if (this.#error) {
      throw this.#error;
    }
    return READING;
  }
}

let spies: { mockRestore(): void }[] = [];

beforeEach(() => {
  loaded = new Map();
});

afterEach(() => {
  for (const spy of spies) {
    spy.mockRestore();
  }
  spies = [];
});

/** `secs` seconds of a tone as 16-bit mono PCM, lifted off zero by `offset`. */
function _pcm(secs: number, options: { rate?: number; hz?: number; offset?: number } = {}) {
  const rate = options.rate ?? SAMPLE_RATE;
  const hz = options.hz ?? 220.0;
  const offset = options.offset ?? 0.0;
  const n = Math.trunc(secs * rate);
  const samples = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const wave = 0.3 * Math.sin(2 * Math.PI * hz * (i / rate)) + offset;
    samples[i] = Math.trunc(wave * 32767);
  }
  return new Uint8Array(samples.buffer);
}

function _clip(secs: number, options: { rate?: number } = {}): ClassifierAudio {
  const rate = options.rate ?? SAMPLE_RATE;
  return new ClassifierAudio({ audio: _pcm(secs, { rate }), sampleRate: rate });
}

/** Opens the model as upstream's `_open_model` does: from its folder, or downloaded. */
function newClassifier(
  options: VoiceClassifierOptions = {},
  backend?: OnnxBackend,
): PipecatVoiceClassifier {
  return new VoiceClassifier({
    ...options,
    openModel: (settings) =>
      (settings.modelDir
        ? PipecatVoiceReaderModel.load(settings.modelDir, {
            precision: settings.precision,
            threads: settings.threads,
            backend,
          })
        : PipecatVoiceReaderModel.download({
            revision: settings.revision,
            variant: settings.variant,
            precision: settings.precision,
            threads: settings.threads,
          })) as never,
  });
}

/** A classifier set up with `model` as its download. */
async function _classifier(
  model: FakeVoiceModel,
  options: VoiceClassifierOptions = {},
): Promise<PipecatVoiceClassifier> {
  spies.push(
    spyOn(PipecatVoiceReaderModel, "download").mockImplementation((async () => model) as never),
  );
  const classifier = newClassifier(options);
  await classifier.setup(new TaskManager());
  return classifier;
}

test("test_the_questions_are_known_before_the_model_loads", () => {
  const questions = newClassifier().questions;

  expect(Object.keys(questions)).toEqual([
    "tone",
    "sarcasm",
    "laughter",
    "sad",
    "arousal",
    "upset",
    "speech_rate",
  ]);
  expect(Object.keys((questions.tone as { options: object }).options)).toEqual(TONES);
  expect(questions.sarcasm).toBeInstanceOf(YesNoQuestion);
  expect(questions.speech_rate).toBeInstanceOf(ScoreQuestion);
});

test("test_nothing_is_answered_before_the_model_loads", async () => {
  const classifier = newClassifier();

  expect(() => classifier.sarcasmThreshold).toThrow(ClassifierError);
  await expect(classifier.ask({}, classifier.questions, { inputs: [_clip(2)] })).rejects.toThrow(
    ClassifierError,
  );
});

test("test_each_question_is_answered_from_one_read_of_the_clip", async () => {
  const model = new FakeVoiceModel();
  const classifier = await _classifier(model);

  const results = await classifier.ask({}, classifier.questions, { inputs: [_clip(2)] });

  expect(model.clips).toEqual([_pcm(2)]);
  expect(results.tone).toEqual(
    new ChoiceResult({ choice: "frustrated", probabilities: READING.tone, confidence: 0.65 }),
  );
  expect(results.sarcasm).toEqual(new YesNoResult({ probability: 0.3 }));
  expect(results.laughter).toEqual(new YesNoResult({ probability: 0.05 }));
  expect(results.sad).toEqual(new YesNoResult({ probability: 0.02 }));
  const arousal = results.arousal;
  const upset = results.upset;
  expect(arousal).toBeInstanceOf(ScoreResult);
  expect(upset).toBeInstanceOf(ScoreResult);
  expect((arousal as ScoreResult).score).toBeCloseTo(0.4321, 6);
  expect((upset as ScoreResult).score).toBeCloseTo(0.7, 6);
  expect((upset as ScoreResult).probability("unmistakably")).toBeCloseTo(0.7, 6);
});

test("test_a_speech_rate_sits_between_the_levels_around_it", async () => {
  const classifier = await _classifier(new FakeVoiceModel());

  const results = await classifier.score(
    {},
    { rate: classifier.questions.speech_rate as ScoreQuestion },
    { inputs: [_clip(2)] },
  );

  const rate = results.rate as ScoreResult;
  expect(rate.score).toBeCloseTo(3.14, 6);
  expect(rate.probability("3 syllables per second")).toBeCloseTo(0.86, 6);
  expect(rate.probability("4 syllables per second")).toBeCloseTo(0.14, 6);
  expect(rate.confidence).toBeCloseTo(0.86, 6);
});

test("test_a_question_goes_by_what_it_asks_not_its_name", async () => {
  const classifier = await _classifier(new FakeVoiceModel());

  const results = await classifier.ask(
    {},
    { sarcasm_voice: classifier.questions.sarcasm as YesNoQuestion },
    { inputs: [_clip(2)] },
  );

  expect(results).toEqual({ sarcasm_voice: new YesNoResult({ probability: 0.3 }) });
});

test("test_a_clip_at_another_rate_is_resampled_for_the_model", async () => {
  const model = new FakeVoiceModel();
  const classifier = await _classifier(model);

  await classifier.ask({}, classifier.questions, { inputs: [_clip(2, { rate: 48000 })] });

  expect(Math.abs((model.clips[0] as Uint8Array).length - 2 * SAMPLE_RATE * 2)).toBeLessThanOrEqual(
    Math.floor(SAMPLE_RATE / 50),
  );
});

describe("test_a_clip_shorter_or_longer_than_the_model_hears_is_refused", () => {
  for (const secs of [0.5, 9.0]) {
    test(`[${secs}]`, async () => {
      const model = new FakeVoiceModel();
      const classifier = await _classifier(model);

      await expect(
        classifier.ask({}, classifier.questions, { inputs: [_clip(secs)] }),
      ).rejects.toThrow(ClassifierError);

      expect(model.clips).toEqual([]);
    });
  }
});

describe("test_it_answers_about_exactly_one_clip", () => {
  for (const clips of [0, 2]) {
    test(`[${clips}]`, async () => {
      const model = new FakeVoiceModel();
      const classifier = await _classifier(model);

      await expect(
        classifier.ask({}, classifier.questions, {
          inputs: Array.from({ length: clips }, () => _clip(2)),
        }),
      ).rejects.toThrow(ClassifierError);

      expect(model.clips).toEqual([]);
    });
  }
});

test("test_a_question_of_its_own_making_is_refused_before_reading", async () => {
  const model = new FakeVoiceModel();
  const classifier = await _classifier(model);

  await expect(
    classifier.ask(
      {},
      { hurry: new YesNoQuestion({ instructions: "Is the user in a hurry?" }) },
      { inputs: [_clip(2)] },
    ),
  ).rejects.toThrow(ClassifierError);

  expect(model.clips).toEqual([]);
});

test("test_a_question_the_model_has_no_output_for_is_refused_before_reading", async () => {
  const model = new FakeVoiceModel();
  model.outputs = model.outputs.filter((name) => name !== "sad");
  const classifier = await _classifier(model);

  const asked = classifier.ask(
    {},
    { sad: classifier.questions.sad as YesNoQuestion },
    { inputs: [_clip(2)] },
  );
  await expect(asked).rejects.toThrow(ClassifierError);
  await expect(asked).rejects.toThrow(/sad/);

  expect(model.clips).toEqual([]);
});

test("test_a_failed_read_raises_a_classifier_error", async () => {
  const classifier = await _classifier(new FakeVoiceModel({ error: new Error("no session") }));

  await expect(classifier.ask({}, classifier.questions, { inputs: [_clip(2)] })).rejects.toThrow(
    ClassifierError,
  );
});

test("test_a_model_with_other_tones_isnt_set_up", async () => {
  await expect(_classifier(new FakeVoiceModel({ tones: ["calm", "tense"] }))).rejects.toThrow(
    ClassifierError,
  );
});

test("test_a_model_that_cant_load_fails_setup", async () => {
  spies.push(
    spyOn(PipecatVoiceReaderModel, "download").mockImplementation((async () => {
      throw new Error("no network");
    }) as never),
  );

  await expect(newClassifier().setup(new TaskManager())).rejects.toThrow(ClassifierError);
});

test("test_the_sarcasm_threshold_is_the_loaded_models", async () => {
  const classifier = await _classifier(new FakeVoiceModel());

  expect(classifier.sarcasmThreshold).toBe(0.066);
});

test("test_classifiers_share_the_loaded_model_of_their_variant", async () => {
  const loads: (string | undefined)[] = [];
  spies.push(
    spyOn(PipecatVoiceReaderModel, "download").mockImplementation((async (options: {
      variant?: string;
    }) => {
      loads.push(options.variant);
      return new FakeVoiceModel();
    }) as never),
  );
  for (const variant of ["base", "base", "tiny"] as const) {
    await newClassifier({ variant }).setup(new TaskManager());
  }

  expect(loads).toEqual(["base", "tiny"]);
});

test("test_the_model_is_named_by_its_release_and_variant_or_its_folder", async () => {
  const tmpPath = await mkdtemp(join(tmpdir(), "voice-"));

  expect(newClassifier({ variant: "tiny", revision: "rc9" }).model).toBe(
    "pipecat-ai/voice-reader@rc9/tiny",
  );
  expect(newClassifier({ modelDir: tmpPath }).model).toBe(tmpPath);
});

const CONFIG: Record<string, unknown> = {
  window_secs: 8.0,
  read_secs: [4.0, 6.0, 8.0],
  sample_rate: SAMPLE_RATE,
  tones: TONES,
  outputs: {
    tone: { kind: "distribution" },
    sarcasm: { kind: "chance", threshold: 0.066 },
    laughter: { kind: "chance" },
    sad: { kind: "chance" },
    upset: { kind: "level" },
    arousal: { kind: "level" },
    speech_rate: { kind: "rate" },
  },
};

const f32 = (values: number[]): OnnxTensor => ({
  type: "float32",
  data: new Float32Array(values),
  dims: [1, values.length],
});

/** Stands in for the ONNX session: gives READING, and remembers the features it was run on. */
class FakeSession implements OnnxSession {
  path: string;
  features: OnnxTensor[] = [];
  inputNames = ["input_features"];
  outputNames = Object.keys(READING);

  constructor(path: string) {
    this.path = path;
  }

  async run(feeds: Record<string, OnnxTensor>): Promise<Record<string, OnnxTensor>> {
    this.features.push(feeds.input_features as OnnxTensor);
    const [tone, ...numbers] = Object.values(READING);
    const out: Record<string, OnnxTensor> = {
      tone: f32(Object.values(tone as Record<string, number>)),
    };
    this.outputNames.slice(1).forEach((name, i) => {
      out[name] = f32([numbers[i] as number]);
    });
    return out;
  }

  async dispose(): Promise<void> {}
}

/** A backend whose sessions are FakeSessions, which it keeps. */
function _backend(): [OnnxBackend, FakeSession[]] {
  const sessions: FakeSession[] = [];
  const backend: OnnxBackend = {
    name: "fake",
    async createSession(model) {
      sessions.push(new FakeSession(String(model)));
      return sessions[sessions.length - 1] as FakeSession;
    },
  };
  return [backend, sessions];
}

/** A model loaded from a folder with CONFIG, changed by `config`, and its session. */
async function _model(
  tmpPath: string,
  config: Record<string, unknown> = {},
): Promise<[PipecatVoiceReaderModel, FakeSession]> {
  await writeFile(join(tmpPath, "config.json"), JSON.stringify({ ...CONFIG, ...config }), "utf-8");
  const [backend, sessions] = _backend();
  const model = await PipecatVoiceReaderModel.load(tmpPath, { backend });
  return [model, sessions[0] as FakeSession];
}

const tmp = () => mkdtemp(join(tmpdir(), "voice-"));

test("test_the_model_names_each_value_by_its_output", async () => {
  const tmpPath = await tmp();
  const [model, session] = await _model(tmpPath);

  const reading = await model.read(_pcm(2));

  expect(session.path).toBe(join(tmpPath, "model.int8.onnx"));
  expect(model.tones).toEqual(TONES);
  expect(model.outputs).toEqual(Object.keys(READING));
  for (const [name, value] of Object.entries(READING.tone)) {
    expect((reading.tone as Record<string, number>)[name]).toBeCloseTo(value, 6);
  }
  for (const [name, value] of Object.entries(READING)) {
    if (name !== "tone") {
      expect(reading[name] as number).toBeCloseTo(value as number, 6);
    }
  }
  expect(Object.keys(reading).filter((name) => name !== "tone")).toEqual(
    Object.keys(READING).filter((name) => name !== "tone"),
  );
});

describe("test_a_clip_is_read_in_the_shortest_length_that_holds_it", () => {
  for (const [secs, frames] of [
    [1.0, 400],
    [4.0, 400],
    [4.5, 600],
    [6.5, 800],
  ] as const) {
    test(`[${secs}-${frames}]`, async () => {
      const [model, session] = await _model(await tmp());

      await model.read(_pcm(secs));

      expect((session.features[0] as OnnxTensor).dims).toEqual([1, 80, frames]);
    });
  }
});

test("test_a_model_that_names_no_lengths_reads_its_whole_window", async () => {
  const [model, session] = await _model(await tmp(), { read_secs: null });

  await model.read(_pcm(1));

  expect((session.features[0] as OnnxTensor).dims).toEqual([1, 80, 800]);
});

test("test_only_the_last_8_seconds_of_a_clip_are_read", async () => {
  const [model, session] = await _model(await tmp());
  const long = new Uint8Array(_pcm(3, { hz: 660.0 }).length + _pcm(8).length);
  long.set(_pcm(3, { hz: 660.0 }));
  long.set(_pcm(8), _pcm(3, { hz: 660.0 }).length);

  await model.read(long);
  await model.read(_pcm(8));

  const [first, second] = session.features as [OnnxTensor, OnnxTensor];
  expect(first.dims).toEqual(second.dims);
  expect(Array.from(first.data as Float32Array)).toEqual(Array.from(second.data as Float32Array));
});

test("test_a_clip_is_read_without_its_dc_offset", async () => {
  const [model, session] = await _model(await tmp());

  await model.read(_pcm(2, { offset: 0.05 }));

  // The silence after the clip's 200 frames stays at the features' floor.
  const [tensor] = session.features as [OnnxTensor];
  const data = tensor.data as Float32Array;
  const frames = (tensor.dims as number[])[2] as number;
  let min = Number.POSITIVE_INFINITY;
  for (const value of data) {
    min = Math.min(min, value);
  }
  for (let m = 0; m < 80; m++) {
    for (let f = 210; f < frames; f++) {
      expect(data[m * frames + f]).toBe(min);
    }
  }
});

test("test_the_sarcasm_threshold_comes_from_the_models_config", async () => {
  const [model] = await _model(await tmp());

  expect(model.sarcasmThreshold).toBe(0.066);
});

describe("test_a_model_the_class_doesnt_read_is_refused", () => {
  const configs = [{ window_secs: 10.0 }, { outputs: ["tone", "sarcasm", "laughter"] }];
  configs.forEach((config, i) => {
    test(`[config${i}]`, async () => {
      await expect(_model(await tmp(), config)).rejects.toThrow(Error);
    });
  });
});

/** A release whose index names a folder for each variant, and what is asked of the Hub. */
async function _release(tmpPath: string) {
  const index = JSON.stringify({
    variants: { base: { folder: "big" }, tiny: { folder: "small" } },
  });
  const seen: { urls: string[]; dir?: string } = { urls: [] };
  const fakeFetch = (async (url: string | URL | Request) => {
    seen.urls.push(String(url));
    return new Response(
      String(url).endsWith("/config.json") && !String(url).includes("/small/")
        ? index
        : new Uint8Array([1, 2, 3]),
    );
  }) as typeof fetch;
  spies.push(
    spyOn(PipecatVoiceReaderModel, "load").mockImplementation((async (dir: string) => {
      seen.dir = dir;
      return new FakeVoiceModel();
    }) as never),
  );
  return {
    seen,
    options: { downloadRoot: tmpPath, fetch: fakeFetch, endpoint: "https://huggingface.co" },
  };
}

test("test_the_model_downloads_its_files_from_the_folder_the_release_names", async () => {
  const tmpPath = await tmp();
  const { seen, options } = await _release(tmpPath);

  await PipecatVoiceReaderModel.download({ ...options, revision: "rc9", variant: "tiny" });

  expect(seen.urls).toEqual([
    "https://huggingface.co/pipecat-ai/voice-reader/resolve/rc9/config.json",
    "https://huggingface.co/pipecat-ai/voice-reader/resolve/rc9/small/config.json",
    "https://huggingface.co/pipecat-ai/voice-reader/resolve/rc9/small/model.int8.onnx",
  ]);
  expect(seen.dir).toBe(`${tmpPath}/pipecat-ai--voice-reader@rc9/small`);
});

test("test_a_variant_the_release_doesnt_have_is_refused", async () => {
  const { options } = await _release(await tmp());

  await expect(
    PipecatVoiceReaderModel.download({ ...options, variant: "huge" as never }),
  ).rejects.toThrow(/huge/);
});

test("test_a_folder_of_your_own_loads_in_place_of_a_download", async () => {
  const tmpPath = await tmp();
  spies.push(
    spyOn(PipecatVoiceReaderModel, "download").mockImplementation((async () => {
      throw new Error("downloaded");
    }) as never),
  );
  await writeFile(join(tmpPath, "config.json"), JSON.stringify(CONFIG), "utf-8");
  const [backend] = _backend();
  const classifier = newClassifier({ modelDir: tmpPath, precision: "fp32" }, backend);
  await classifier.setup(new TaskManager());

  const results = await classifier.ask(
    {},
    { tone: classifier.questions.tone as never },
    { inputs: [_clip(2)] },
  );

  expect((results.tone as ChoiceResult).choice).toBe("frustrated");
});
