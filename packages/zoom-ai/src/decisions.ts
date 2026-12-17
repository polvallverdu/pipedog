// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/zoom_ai/decisions.py

/**
 * Zoom Decisions questions and answers in Pipecat's classifier types.
 *
 * Pipecat asks Decisions-style questions as `ClassifierQuestion` values, by
 * name, and reads the answers as `ClassifierResult` values. These
 * functions convert between those types and the question and answer format of
 * the Zoom Decisions API, for everything in Pipecat that asks it.
 *
 * See https://developers.zoom.us/docs/ai-services/decisions/
 *
 * Porting notes:
 * - Python's `Mapping[str, ...]` is a plain object, in key order. As in any JS
 *   object, integer-like keys sort first.
 * - `float(x)` is `toFloat()` from the classifiers' HTTP client helpers.
 */

import {
  ChoiceQuestion,
  ChoiceResult,
  ClassifierError,
  type ClassifierQuestion,
  type ClassifierResult,
  ScoreLevel,
  ScoreResult,
  YesNoQuestion,
  YesNoResult,
} from "@pipedog/core/classifiers/base_classifier";
import { isDict, toFloat } from "@pipedog/core/classifiers/http_client";
import { pyJsonDumps } from "@pipedog/core/utils/py_json";

type Dict = Record<string, any>;

/**
 * The questions in Zoom's format, in order, each named by its key.
 *
 * @param questions The questions, by name.
 * @returns One Zoom question per entry.
 */
export function questionsToWire(questions: Readonly<Record<string, ClassifierQuestion>>): Dict[] {
  return Object.entries(questions).map(([name, question]) => questionToWire(name, question));
}

/**
 * One question in Zoom's format.
 *
 * A `YesNoQuestion` becomes a `predicate`, a `ChoiceQuestion` a `choice` and a
 * `ScoreQuestion` a `score`. Structured instructions, descriptions and levels are
 * sent as JSON.
 *
 * @param name Names the answer.
 * @param question The question.
 * @returns The question as Zoom takes it.
 */
export function questionToWire(name: string, question: ClassifierQuestion): Dict {
  if (question instanceof YesNoQuestion) {
    // A predicate has no field for what counts as each answer, so it goes
    // in the instructions.
    const lines = [text(question.instructions)];
    if (question.yes !== null) {
      lines.push(`Yes means: ${text(question.yes)}`);
    }
    if (question.no !== null) {
      lines.push(`No means: ${text(question.no)}`);
    }
    return { type: "predicate", name, instructions: lines.join("\n") };
  }
  if (question instanceof ChoiceQuestion) {
    return {
      type: "choice",
      name,
      instructions: text(question.instructions),
      choices: Object.entries(question.options).map(([option, description]) =>
        description === null
          ? { value: option }
          : { value: option, description: text(description) },
      ),
    };
  }
  return {
    type: "score",
    name,
    instructions: text(question.instructions),
    levels: question.levels.map((level) => ({ label: text(level) })),
  };
}

/**
 * The result for one question, from Zoom's answer to it.
 *
 * @param name The question's name.
 * @param question The question that was asked.
 * @param answer Zoom's answer to it.
 * @returns The result of the type the question calls for.
 * @throws ClassifierError If Zoom refused the question, or the answer doesn't fit it.
 */
export function resultFromWire(
  name: string,
  question: ClassifierQuestion,
  answer: Readonly<Record<string, unknown>>,
): ClassifierResult {
  // Zoom gives no confidence. A choice's is the chosen option's probability,
  // and a score's the likeliest level's.
  if (answer.type === "refusal") {
    throw new ClassifierError(`Zoom Decisions refused to answer '${name}'`);
  }
  if (question instanceof YesNoQuestion) {
    return new YesNoResult({ probability: numberOf(answer, "probability") });
  }
  if (question instanceof ChoiceQuestion) {
    const choice = pyStr(Object.hasOwn(answer, "choice") ? answer.choice : "");
    if (!Object.hasOwn(question.options, choice)) {
      throw new ClassifierError(`Zoom Decisions chose '${choice}', which is not an option`);
    }
    const probabilities = probabilitiesOf(answer, Object.keys(question.options));
    return new ChoiceResult({
      choice,
      probabilities,
      confidence: probabilities[choice] as number,
    });
  }
  // Zoom keys level probabilities by position.
  const positions = question.levels.map((_, index) => String(index));
  const probabilities = probabilitiesOf(answer, positions);
  return new ScoreResult({
    score: numberOf(answer, "score"),
    levels: question.levels.map(
      (level, index) =>
        new ScoreLevel({
          level,
          probability: probabilities[positions[index] as string] as number,
        }),
    ),
    confidence: Math.max(...Object.values(probabilities)),
  });
}

/** Python's `str(value)` for the JSON values an answer holds. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "string") return value;
  if (typeof value === "object") return pyJsonDumps(value);
  return String(value);
}

/** Text for Zoom: a string as is, structured data as JSON. */
function text(value: unknown): string {
  return typeof value === "string" ? value : pyJsonDumps(value, { indent: 2 });
}

/** The number Zoom wrote under `key`, or a ClassifierError if it did not. */
function numberOf(answer: Readonly<Record<string, unknown>>, key: string): number {
  try {
    if (!Object.hasOwn(answer, key)) {
      throw new TypeError(`'${key}'`);
    }
    return toFloat(answer[key]);
  } catch (e) {
    if (e instanceof TypeError || e instanceof RangeError) {
      throw new ClassifierError(`Zoom Decisions answer has no usable '${key}'`, { cause: e });
    }
    throw e;
  }
}

/**
 * The probability Zoom gave for each key, 0 for the ones it left out.
 *
 * Zoom lists probabilities as `{"value", "probability"}` items, where the
 * value is a choice's option or a level's position.
 */
function probabilitiesOf(
  answer: Readonly<Record<string, unknown>>,
  keys: string[],
): Record<string, number> {
  const given = answer.probabilities;
  const byValue = new Map<string, unknown>();
  if (Array.isArray(given)) {
    for (const item of given) {
      if (isDict(item)) {
        byValue.set(pyStr(item.value), item.probability ?? null);
      }
    }
  }
  try {
    const result: Record<string, number> = {};
    for (const key of keys) {
      result[key] = toFloat(byValue.has(key) ? byValue.get(key) : 0.0);
    }
    return result;
  } catch (e) {
    if (e instanceof TypeError || e instanceof RangeError) {
      throw new ClassifierError(`Zoom Decisions answer has an unusable probability: ${e.message}`, {
        cause: e,
      });
    }
    throw e;
  }
}
