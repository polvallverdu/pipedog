// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_zoom_ai_decisions.py

/**
 * Tests for converting classifier questions and results to Zoom Decisions' format.
 *
 * Porting notes:
 * - `pytest.mark.parametrize` → one test per case, named with pytest's ids.
 */

import { expect, test } from "bun:test";
import {
  ChoiceQuestion,
  ChoiceResult,
  ClassifierError,
  type ClassifierQuestion,
  ScoreLevel,
  ScoreQuestion,
  ScoreResult,
  YesNoQuestion,
  YesNoResult,
} from "@pipedog/core/classifiers/base_classifier";
import { questionsToWire, questionToWire, resultFromWire } from "../src/decisions.ts";

const _CHOICE = new ChoiceQuestion({
  instructions: "Which resolution?",
  options: { refund: null, replacement: "A new one." },
});
const _SCORE = new ScoreQuestion({
  instructions: "How urgent?",
  levels: ["Low", "Medium", "High"],
});

test("test_a_yes_no_question_is_a_predicate_with_its_criteria_in_the_instructions", () => {
  const question = new YesNoQuestion({
    instructions: "Did they agree?",
    yes: "They said yes.",
    no: "Anything else.",
  });
  expect(questionToWire("agreed", question)).toEqual({
    type: "predicate",
    name: "agreed",
    instructions: "Did they agree?\nYes means: They said yes.\nNo means: Anything else.",
  });
});

test("test_choice_and_score_questions_keep_their_options_and_levels_in_order", () => {
  expect(questionsToWire({ resolution: _CHOICE, urgency: _SCORE })).toEqual([
    {
      type: "choice",
      name: "resolution",
      instructions: "Which resolution?",
      choices: [{ value: "refund" }, { value: "replacement", description: "A new one." }],
    },
    {
      type: "score",
      name: "urgency",
      instructions: "How urgent?",
      levels: [{ label: "Low" }, { label: "Medium" }, { label: "High" }],
    },
  ]);
});

test("test_structured_instructions_are_sent_as_json", () => {
  const question = new YesNoQuestion({
    instructions: { question: "Is it late?", order: "1001" },
  });
  const wire = questionToWire("late", question);
  expect(wire.instructions).toContain('"question": "Is it late?"');
});

test("test_a_predicate_answer_is_a_yes_no_result", () => {
  const answer = { type: "predicate", name: "agreed", probability: 0.8 };
  expect(resultFromWire("agreed", new YesNoQuestion({ instructions: "?" }), answer)).toEqual(
    new YesNoResult({ probability: 0.8 }),
  );
});

test("test_a_choice_answer_with_probabilities_is_a_choice_result", () => {
  const answer = {
    type: "choice",
    choice: "refund",
    probabilities: [
      { value: "refund", probability: 0.7 },
      { value: "replacement", probability: 0.3 },
    ],
  };
  expect(resultFromWire("resolution", _CHOICE, answer)).toEqual(
    new ChoiceResult({
      choice: "refund",
      probabilities: { refund: 0.7, replacement: 0.3 },
      confidence: 0.7,
    }),
  );
});

test("test_a_score_answer_maps_level_positions_back_to_the_levels", () => {
  const answer = {
    type: "score",
    score: 1.2,
    probabilities: [
      { value: 0, probability: 0.1 },
      { value: 1, probability: 0.6 },
      { value: 2, probability: 0.3 },
    ],
  };
  expect(resultFromWire("urgency", _SCORE, answer)).toEqual(
    new ScoreResult({
      score: 1.2,
      levels: [
        new ScoreLevel({ level: "Low", probability: 0.1 }),
        new ScoreLevel({ level: "Medium", probability: 0.6 }),
        new ScoreLevel({ level: "High", probability: 0.3 }),
      ],
      confidence: 0.6,
    }),
  );
});

const doesntFit: [string, ClassifierQuestion, Record<string, unknown>][] = [
  ["question0-answer0", _CHOICE, { type: "refusal", name: "resolution" }],
  ["question1-answer1", _CHOICE, { type: "choice", choice: "store_credit", probability: 0.9 }],
  ["question2-answer2", new YesNoQuestion({ instructions: "?" }), { type: "predicate" }],
  ["question3-answer3", _SCORE, { type: "score", probabilities: [] }],
];
for (const [id, question, answer] of doesntFit) {
  test(`test_an_answer_that_doesnt_fit_its_question_raises[${id}]`, () => {
    expect(() => resultFromWire("q", question, answer)).toThrow(ClassifierError);
  });
}
