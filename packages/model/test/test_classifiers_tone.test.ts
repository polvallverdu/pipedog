// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_classifiers_tone.py

/** Tests for the classifier backed by Pipecat Tone's reader. */

import { afterAll, beforeEach, expect, mock, spyOn, test } from "bun:test";
import {
  ChoiceQuestion,
  ChoiceResult,
  ClassifierError,
  YesNoQuestion,
  YesNoResult,
} from "@pipedog/core/classifiers/base_classifier";
import type { PipecatToneClassifier } from "@pipedog/core/classifiers/tone/classifier";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import * as realModels from "@pipedog/core/utils/models";
import { PipecatToneReaderModel } from "../src/model.ts";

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

const { PipecatToneClassifier: ToneClassifier } = await import(
  "@pipedog/core/classifiers/tone/classifier"
);

const TAGS = {
  emotion: {
    label: "angry",
    intensity: "low",
    confidence: 0.71,
    probabilities: { neutral: 0.2, happy: 0.04, angry: 0.71, sad: 0.05 },
  },
  move: {
    label: "answers",
    confidence: 0.8,
    probabilities: { asks: 0.1, answers: 0.8, other: 0.1 },
  },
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

type DownloadOptions = Parameters<typeof PipecatToneReaderModel.download>[0];

/** The classifier opens its model with `PipecatToneReaderModel.download`, as upstream does. */
function newClassifier(): PipecatToneClassifier {
  return new ToneClassifier({
    openModel: (settings) =>
      PipecatToneReaderModel.download({
        revision: settings.revision,
        precision: settings.precision,
        threads: settings.threads,
      }) as never,
  });
}

/** A classifier set up with `model` as its download. */
async function _classifier(model: FakeReaderModel): Promise<PipecatToneClassifier> {
  spyOn(PipecatToneReaderModel, "download").mockImplementation((async () => model) as never);
  const classifier = newClassifier();
  await classifier.setup(new TaskManager());
  return classifier;
}

test("test_the_questions_come_from_the_loaded_model", async () => {
  const classifier = await _classifier(new FakeReaderModel());

  const questions = classifier.questions;

  expect(Object.keys(questions)).toEqual(["emotion", "move", "sarcasm", "backchannel"]);
  expect(Object.keys((questions.emotion as ChoiceQuestion).options)).toEqual([
    "neutral",
    "happy",
    "angry",
    "sad",
  ]);
  expect(Object.keys((questions.move as ChoiceQuestion).options)).toEqual([
    "asks",
    "answers",
    "other",
  ]);
  expect(questions.sarcasm).toBeInstanceOf(YesNoQuestion);
});

test("test_nothing_is_answered_before_the_model_loads", async () => {
  const classifier = newClassifier();

  expect(() => classifier.questions).toThrow(ClassifierError);
  await expect(
    classifier.ask("Hello.", { sarcasm: new YesNoQuestion({ instructions: "Is it sarcastic?" }) }),
  ).rejects.toThrow(ClassifierError);
});

test("test_each_question_is_answered_from_one_read_of_the_turn", async () => {
  const model = new FakeReaderModel();
  const classifier = await _classifier(model);

  const results = await classifier.ask("Oh great.", classifier.questions);

  expect(model.reads).toEqual([["Oh great.", null]]);
  expect(results.emotion).toEqual(
    new ChoiceResult({
      choice: "angry",
      probabilities: TAGS.emotion.probabilities,
      confidence: 0.71,
    }),
  );
  expect((results.move as ChoiceResult).choice).toBe("answers");
  expect(results.sarcasm).toEqual(new YesNoResult({ probability: 0.99 }));
  expect(results.backchannel).toEqual(new YesNoResult({ probability: 0.01 }));
});

test("test_a_turn_is_read_with_the_bots_words_before_it", async () => {
  const model = new FakeReaderModel();
  const classifier = await _classifier(model);

  await classifier.ask(
    { assistant: "Your next visit is in forty minutes.", user: "Oh great." },
    { sarcasm: classifier.questions.sarcasm as YesNoQuestion },
  );

  expect(model.reads).toEqual([["Oh great.", "Your next visit is in forty minutes."]]);
});

test("test_a_question_of_its_own_making_is_refused_before_reading", async () => {
  const model = new FakeReaderModel();
  const classifier = await _classifier(model);

  await expect(
    classifier.ask("Oh great.", {
      tone: new ChoiceQuestion({ instructions: "How is the user?", options: { fine: null } }),
    }),
  ).rejects.toThrow(ClassifierError);

  expect(model.reads).toEqual([]);
});

test("test_a_state_that_isnt_a_turn_is_refused", async () => {
  const classifier = await _classifier(new FakeReaderModel());

  await expect(classifier.ask({ transcript: "Oh great." }, classifier.questions)).rejects.toThrow(
    ClassifierError,
  );
});

test("test_a_failed_read_raises_a_classifier_error", async () => {
  const classifier = await _classifier(new FakeReaderModel(new Error("no session")));

  await expect(classifier.ask("Hello.", classifier.questions)).rejects.toThrow(ClassifierError);
});

test("test_a_model_that_cant_load_fails_setup", async () => {
  spyOn(PipecatToneReaderModel, "download").mockImplementation((async () => {
    throw new Error("no network");
  }) as never);

  await expect(newClassifier().setup(new TaskManager())).rejects.toThrow(ClassifierError);
});

test("test_every_classifier_shares_the_loaded_model", async () => {
  const loads: DownloadOptions[] = [];
  spyOn(PipecatToneReaderModel, "download").mockImplementation((async (
    options: DownloadOptions,
  ) => {
    loads.push(options);
    return new FakeReaderModel();
  }) as never);
  for (const classifier of [newClassifier(), newClassifier()]) {
    await classifier.setup(new TaskManager());
  }

  expect(loads.length).toBe(1);
});
