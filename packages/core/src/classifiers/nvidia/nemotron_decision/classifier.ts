// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/classifiers/nvidia/nemotron_decision/classifier.py

/**
 * Classifier backed by NVIDIA Nemotron Decision.
 *
 * `NemotronDecisionClassifier` turns each question into a request and each
 * reply into a result, through a `NemotronDecisionClient`.
 */

import { rethrowIfCancelled } from "@pipedog/asyncio";
import { LLMTokenUsage } from "../../../metrics/metrics.ts";
import type { BaseTaskManager } from "../../../utils/asyncio/task_manager.ts";
import { logger } from "../../../utils/logger.ts";
import { pyJsonDumps } from "../../../utils/py_json.ts";
import {
  BaseClassifier,
  type BaseClassifierOptions,
  ChoiceQuestion,
  ChoiceResult,
  ClassifierError,
  type ClassifierInput,
  type ClassifierQuestion,
  type ClassifierResult,
  type ClassifierValue,
  ScoreLevel,
  ScoreQuestion,
  ScoreResult,
  YesNoQuestion,
  YesNoResult,
} from "../../base_classifier.ts";
import { isDict, toFloat } from "../../http_client.ts";
import {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT,
  NemotronDecisionClient,
} from "./client.ts";

/** The most questions Nemotron Decision takes in one request. */
export const NEMOTRON_DECISION_MAX_QUESTIONS = 512;

/** The most options a choice question, or levels a score question, can have. */
export const NEMOTRON_DECISION_MAX_OPTIONS = 256;

export interface NemotronDecisionClassifierOptions extends BaseClassifierOptions {
  /**
   * NVIDIA API key, when the classifier should have a client of its own that
   * asks NVIDIA's API catalog.
   */
  apiKey?: string | null;
  /**
   * A client to share. Without one, the classifier makes its own from
   * `apiKey`, `model`, `baseUrl` and `timeout`.
   */
  client?: NemotronDecisionClient | null;
  /** The decision model a client of its own asks. */
  model?: string;
  /**
   * Where a client of its own sends its questions: NVIDIA's API catalog by
   * default, or a self-hosted server.
   */
  baseUrl?: string;
  /** Seconds a client of its own waits for an answer, retries included. */
  timeout?: number;
}

/**
 * Answers questions by asking NVIDIA Nemotron Decision.
 *
 * Nemotron Decision is an open model that scores the options it is given in
 * one forward pass instead of writing text, so it answers in tens of
 * milliseconds: fast enough to decide something on every turn of a voice
 * conversation. It reads text only.
 *
 * Structured state, instructions and descriptions are sent as JSON. Build
 * one with an API key to ask NVIDIA's API catalog, with a `baseUrl` to ask a
 * model you run yourself (llama.cpp's `llama-server`, SGLang or vLLM), or
 * pass a `NemotronDecisionClient` to share one between several classifiers.
 * A client the classifier created is closed in `cleanup()`; a shared one is
 * left to whoever made it.
 *
 * One request takes up to `NEMOTRON_DECISION_MAX_QUESTIONS` questions, and a
 * choice or score question up to `NEMOTRON_DECISION_MAX_OPTIONS` options or
 * levels.
 *
 * @example
 * const classifier = new NemotronDecisionClassifier({ apiKey: process.env.NVIDIA_API_KEY });
 *
 * // A model you run yourself, here with llama.cpp's llama-server. No key needed.
 * const local = new NemotronDecisionClassifier({ baseUrl: "http://localhost:8080/v1" });
 */
export class NemotronDecisionClassifier extends BaseClassifier {
  protected _ownsClient: boolean;
  protected _client: NemotronDecisionClient;

  /**
   * @throws Error If there is no client, and no API key for NVIDIA's API
   *   catalog.
   */
  constructor(options: NemotronDecisionClassifierOptions = {}) {
    super(options);
    this._ownsClient = options.client == null;
    this._client =
      options.client ??
      new NemotronDecisionClient({
        apiKey: options.apiKey ?? null,
        model: options.model ?? DEFAULT_MODEL,
        baseUrl: options.baseUrl ?? DEFAULT_BASE_URL,
        timeout: options.timeout ?? DEFAULT_TIMEOUT,
      });
  }

  /** The client this classifier asks through. */
  get client(): NemotronDecisionClient {
    return this._client;
  }

  /**
   * Open the connection to the server ahead of the first question.
   *
   * A connection that cannot be opened now is only a warning: the first
   * question opens it itself.
   *
   * @param taskManager The task manager of the owner.
   */
  override async setup(taskManager: BaseTaskManager): Promise<void> {
    await super.setup(taskManager);
    try {
      await this._client.connect();
    } catch (e) {
      if (!(e instanceof ClassifierError)) {
        throw e;
      }
      logger.warning(`${this}: ${e.message}`);
    }
  }

  /** Close the client if this classifier created it. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    if (this._ownsClient) {
      await this._client.close();
    }
  }

  /** The decision model the questions go to. */
  override get model(): string {
    return this._client.model;
  }

  /** Answer the questions in one request. */
  protected async _ask(
    state: ClassifierValue,
    questions: Readonly<Record<string, ClassifierQuestion>>,
    _inputs: readonly ClassifierInput[] = [],
  ): Promise<[Record<string, ClassifierResult>, LLMTokenUsage]> {
    this._checkLimits(questions);
    const wire: Record<string, Record<string, unknown>> = {};
    for (const [name, question] of Object.entries(questions)) {
      wire[name] = this._toWire(question);
    }
    const [answers, usage] = await this._client.ask(this._text(state), wire);
    const results: Record<string, ClassifierResult> = {};
    for (const [name, question] of Object.entries(questions)) {
      results[name] = this._fromWire(name, question, answers[name] as Record<string, unknown>);
    }
    return [
      results,
      new LLMTokenUsage({
        promptTokens: usage.inputTokens,
        completionTokens: usage.outputTokens,
        totalTokens: usage.inputTokens + usage.outputTokens,
      }),
    ];
  }

  /** Throw a ClassifierError if the request is more than the model takes in one. */
  protected _checkLimits(questions: Readonly<Record<string, ClassifierQuestion>>): void {
    const total = Object.keys(questions).length;
    if (total > NEMOTRON_DECISION_MAX_QUESTIONS) {
      throw new ClassifierError(
        `Nemotron Decision takes at most ${NEMOTRON_DECISION_MAX_QUESTIONS} questions ` +
          `per request, got ${total}`,
      );
    }
    for (const [name, question] of Object.entries(questions)) {
      let count: number;
      if (question instanceof ChoiceQuestion) {
        count = Object.keys(question.options).length;
      } else if (question instanceof ScoreQuestion) {
        count = question.levels.length;
      } else {
        continue;
      }
      if (count > NEMOTRON_DECISION_MAX_OPTIONS) {
        throw new ClassifierError(
          `Nemotron Decision takes at most ${NEMOTRON_DECISION_MAX_OPTIONS} ` +
            `options or levels, got ${count} for '${name}'`,
        );
      }
    }
  }

  /** A question in the `systemone` format. */
  protected _toWire(question: ClassifierQuestion): Record<string, unknown> {
    const instructions = this._text(question.instructions);
    if (question instanceof YesNoQuestion) {
      const wire: Record<string, unknown> = { type: "noul", instructions };
      if (question.yes !== null && question.no !== null) {
        wire.criteria = { true: this._text(question.yes), false: this._text(question.no) };
      } else if (question.yes !== null || question.no !== null) {
        // The criteria describe both answers, so a description of one goes in
        // the instructions.
        const lines = [instructions];
        if (question.yes !== null) {
          lines.push(`Yes means: ${this._text(question.yes)}`);
        }
        if (question.no !== null) {
          lines.push(`No means: ${this._text(question.no)}`);
        }
        wire.instructions = lines.join("\n");
      }
      return wire;
    }
    if (question instanceof ChoiceQuestion) {
      // Each option needs a description; one without says itself.
      const criteria: Record<string, string> = {};
      for (const [option, description] of Object.entries(question.options)) {
        criteria[option] = description === null ? option : this._text(description);
      }
      return { type: "choice", instructions, criteria };
    }
    return {
      type: "score",
      instructions,
      criteria: question.levels.map((level) => this._text(level)),
    };
  }

  /** A result built from the model's answer to the question. */
  protected _fromWire(
    name: string,
    question: ClassifierQuestion,
    answer: Record<string, unknown>,
  ): ClassifierResult {
    if (question instanceof YesNoQuestion) {
      // `noul` is the probability of yes.
      return new YesNoResult({ probability: this._number(answer, "noul") });
    }
    if (question instanceof ChoiceQuestion) {
      const choice = String(answer.choice ?? "");
      if (!Object.hasOwn(question.options, choice)) {
        throw new ClassifierError(
          `Nemotron Decision chose '${choice}' for '${name}', which is not an option`,
        );
      }
      return new ChoiceResult({
        choice,
        probabilities: this._probabilities(answer, Object.keys(question.options)),
        confidence: this._number(answer, "confidence"),
      });
    }
    // Level probabilities are keyed by position: "0" for the lowest level.
    const positions = question.levels.map((_level, index) => String(index));
    const probabilities = this._probabilities(answer, positions);
    return new ScoreResult({
      score: this._number(answer, "score"),
      levels: question.levels.map(
        (level, index) =>
          new ScoreLevel({ level, probability: probabilities[positions[index] as string] ?? 0 }),
      ),
      confidence: this._number(answer, "confidence"),
    });
  }

  /** Text for the model: a string as is, structured data as JSON. */
  protected _text(value: unknown): string {
    return typeof value === "string" ? value : pyJsonDumps(value, { indent: 2 });
  }

  /** The number the model gave under `key`, or a ClassifierError if it did not. */
  protected _number(answer: Record<string, unknown>, key: string): number {
    try {
      if (!Object.hasOwn(answer, key)) {
        throw new RangeError(key);
      }
      return toFloat(answer[key]);
    } catch (e) {
      rethrowIfCancelled(e);
      throw new ClassifierError(`Nemotron Decision reply has no usable '${key}'`, { cause: e });
    }
  }

  /** The probability the model gave for each key, 0 for the ones it left out. */
  protected _probabilities(
    answer: Record<string, unknown>,
    keys: string[],
  ): Record<string, number> {
    const given = isDict(answer.probabilities) ? answer.probabilities : {};
    try {
      return Object.fromEntries(
        keys.map((key) => [key, toFloat(Object.hasOwn(given, key) ? given[key] : 0.0)]),
      );
    } catch (e) {
      rethrowIfCancelled(e);
      throw new ClassifierError(
        `Nemotron Decision reply has an unusable probability: ${(e as Error).message}`,
        { cause: e },
      );
    }
  }
}
