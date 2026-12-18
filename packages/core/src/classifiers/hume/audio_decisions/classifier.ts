// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/classifiers/hume/audio_decisions/classifier.py

/**
 * Classifier backed by Hume's Audio Decisions API, which answers questions about audio.
 *
 * `HumeAudioClassifier` turns each question into a request and each reply
 * into a result, through a `HumeAudioDecisionsClient`.
 */

import { rethrowIfCancelled } from "@pipedog/asyncio";
import { pcmToWav } from "../../../audio/utils.ts";
import { LLMTokenUsage } from "../../../metrics/metrics.ts";
import type { BaseTaskManager } from "../../../utils/asyncio/task_manager.ts";
import { logger } from "../../../utils/logger.ts";
import { pyJsonDumps } from "../../../utils/py_json.ts";
import {
  BaseClassifier,
  type BaseClassifierOptions,
  ChoiceQuestion,
  ChoiceResult,
  ClassifierAudio,
  ClassifierError,
  type ClassifierInput,
  type ClassifierQuestion,
  type ClassifierResult,
  type ClassifierValue,
  ScoreLevel,
  ScoreResult,
  YesNoQuestion,
  YesNoResult,
} from "../../base_classifier.ts";
import { isDict, pyTruthy, toFloat } from "../../http_client.ts";
import { DEFAULT_BASE_URL, DEFAULT_TIMEOUT, HumeAudioDecisionsClient } from "./client.ts";

/** The longest context Hume reads, in characters. */
export const HUME_MAX_CONTEXT = 1000;

export interface HumeAudioClassifierOptions extends BaseClassifierOptions {
  /** Hume API key, when the classifier should have a client of its own. */
  apiKey?: string | null;
  /** A client to share. One of `apiKey` and `client` is required. */
  client?: HumeAudioDecisionsClient | null;
  /** Where a client of its own sends its questions. */
  baseUrl?: string;
  /** Seconds a client of its own waits for an answer. */
  timeout?: number;
}

/**
 * Answers questions about a clip of audio by asking Hume's Audio Decisions API.
 *
 * Hume hears the clip, 1 second to 5 minutes of it, and answers most
 * questions best with 5 seconds or more. It reads the state as the clip's
 * `context`, such as who is speaking and what they said. Every call needs
 * exactly one clip in its `inputs`: any other number is refused with a
 * `ClassifierError`. A state longer than Hume reads keeps its last 1000
 * characters. Its probabilities estimate the share of human raters who would
 * give each answer. Clips are sent as 16 kHz mono WAV, which is how the model
 * hears them.
 *
 * Build one with an API key to get a client of its own, or pass a
 * `HumeAudioDecisionsClient` to share one between several classifiers. A
 * client the classifier created is closed in `cleanup()`; a shared one is
 * left to whoever made it.
 *
 * @example
 * const classifier = new HumeAudioClassifier({ apiKey: process.env.HUME_API_KEY });
 */
export class HumeAudioClassifier extends BaseClassifier {
  protected _ownsClient: boolean;
  protected _client: HumeAudioDecisionsClient;

  constructor(options: HumeAudioClassifierOptions = {}) {
    super(options);
    this._ownsClient = options.client == null;
    let client = options.client ?? null;
    if (!client) {
      if (!options.apiKey) {
        throw new Error("HumeAudioClassifier needs an API key or a client");
      }
      client = new HumeAudioDecisionsClient({
        apiKey: options.apiKey,
        baseUrl: options.baseUrl ?? DEFAULT_BASE_URL,
        timeout: options.timeout ?? DEFAULT_TIMEOUT,
      });
    }
    this._client = client;
  }

  /** The client this classifier asks through. */
  get client(): HumeAudioDecisionsClient {
    return this._client;
  }

  /** Hume hears audio. */
  override get supportsAudio(): boolean {
    return true;
  }

  /** Hume hears at least 1 second of audio. */
  override get minAudioSecs(): number {
    return 1.0;
  }

  /** Hume hears at most 5 minutes of audio. */
  override get maxAudioSecs(): number {
    return 300.0;
  }

  /** Hume answers most questions best with at least 5 seconds of audio. */
  override get preferredAudioSecs(): number {
    return 5.0;
  }

  /** Hume's model hears audio at 16 kHz. */
  override get audioSampleRate(): number {
    return 16000;
  }

  /**
   * Open the connection to Hume ahead of the first question.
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

  /** Answer the questions about the clip in one request. */
  protected async _ask(
    state: ClassifierValue,
    questions: Readonly<Record<string, ClassifierQuestion>>,
    inputs: readonly ClassifierInput[] = [],
  ): Promise<[Record<string, ClassifierResult>, LLMTokenUsage]> {
    const clips = inputs.filter((item) => item instanceof ClassifierAudio);
    if (clips.length !== 1) {
      throw new ClassifierError(
        `${this} answers questions about one clip of audio, got ${clips.length}`,
      );
    }
    const audio = clips[0] as ClassifierAudio;
    const hume: Record<string, Record<string, unknown>> = {};
    for (const [name, question] of Object.entries(questions)) {
      hume[name] = this._toHume(question);
    }
    const [answers, usage] = await this._client.ask(
      pcmToWav(audio.audio, audio.sampleRate),
      hume,
      this._context(state),
    );
    const results: Record<string, ClassifierResult> = {};
    for (const [name, question] of Object.entries(questions)) {
      results[name] = this._fromHume(question, answers[name] as Record<string, unknown>);
    }
    return [
      results,
      new LLMTokenUsage({
        promptTokens: usage.inputTokens,
        completionTokens: 0,
        totalTokens: usage.inputTokens,
      }),
    ];
  }

  /** The state as Hume's context: its text, or its JSON, and its last characters only. */
  protected _context(state: ClassifierValue): string | null {
    if (!pyTruthy(state)) {
      return null;
    }
    const text = typeof state === "string" ? state : pyJsonDumps(state);
    // Python slices by code point.
    return Array.from(text).slice(-HUME_MAX_CONTEXT).join("");
  }

  /** Text, or structured data as its JSON, for a field Hume reads as text. */
  protected _text(value: ClassifierValue): string {
    return typeof value === "string" ? value : pyJsonDumps(value);
  }

  /** A question in Hume's own format. */
  protected _toHume(question: ClassifierQuestion): Record<string, unknown> {
    const hume: Record<string, unknown> = { instructions: this._text(question.instructions) };
    if (question instanceof YesNoQuestion) {
      hume.type = "noul";
      const criteria: Record<string, string> = {};
      for (const [key, value] of [
        ["true", question.yes],
        ["false", question.no],
      ] as const) {
        if (value !== null) {
          criteria[key] = this._text(value);
        }
      }
      if (Object.keys(criteria).length > 0) {
        hume.criteria = criteria;
      }
    } else if (question instanceof ChoiceQuestion) {
      hume.type = "choice";
      hume.criteria = Object.entries(question.options).map(([name, description]) =>
        this._option(name, description),
      );
    } else {
      hume.type = "score";
      hume.criteria = question.levels.map((level) => this._text(level));
    }
    return hume;
  }

  /** A choice option in Hume's own format. */
  protected _option(name: string, description: ClassifierValue | null): Record<string, string> {
    const option: Record<string, string> = { name };
    if (description !== null) {
      option.description = this._text(description);
    }
    return option;
  }

  /** A result built from Hume's answer to the question. */
  protected _fromHume(
    question: ClassifierQuestion,
    answer: Record<string, unknown>,
  ): ClassifierResult {
    if (question instanceof YesNoQuestion) {
      return new YesNoResult({ probability: this._number(answer, "noul") });
    }
    if (question instanceof ChoiceQuestion) {
      const choice = String(answer.choice ?? "");
      if (!Object.hasOwn(question.options, choice)) {
        throw new ClassifierError(`Hume chose '${choice}', which is not an option`);
      }
      return new ChoiceResult({
        choice,
        probabilities: this._probabilities(answer, Object.keys(question.options)),
        confidence: this._number(answer, "confidence"),
      });
    }
    // Hume keys level probabilities by position.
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

  /** The number Hume wrote under `key`, or a ClassifierError if it did not. */
  protected _number(answer: Record<string, unknown>, key: string): number {
    try {
      if (!Object.hasOwn(answer, key)) {
        throw new RangeError(key);
      }
      return toFloat(answer[key]);
    } catch (e) {
      rethrowIfCancelled(e);
      throw new ClassifierError(`Hume reply has no usable '${key}'`, { cause: e });
    }
  }

  /** The probability Hume wrote for each key, 0 for the ones it left out. */
  protected _probabilities(
    answer: Record<string, unknown>,
    keys: string[],
  ): Record<string, number> {
    const given = pyTruthy(answer.probabilities) ? answer.probabilities : {};
    try {
      if (!isDict(given)) {
        // Upstream calls `.get` on it, which only a dict has.
        throw new TypeError(
          `'${Array.isArray(given) ? "list" : typeof given}' object has no attribute 'get'`,
        );
      }
      return Object.fromEntries(
        keys.map((key) => [key, toFloat(Object.hasOwn(given, key) ? given[key] : 0.0)]),
      );
    } catch (e) {
      rethrowIfCancelled(e);
      throw new ClassifierError(`Hume reply has an unusable probability: ${(e as Error).message}`, {
        cause: e,
      });
    }
  }
}
