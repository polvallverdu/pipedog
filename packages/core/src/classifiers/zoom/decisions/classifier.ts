// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/classifiers/zoom/decisions/classifier.py

/**
 * Classifier backed by the Zoom Decisions API.
 *
 * `ZoomDecisionsClassifier` asks every question in one request, through a
 * `ZoomDecisionsClient`. Questions and answers are converted to and from
 * Zoom's format by `pipecat.services.zoom_ai.decisions`.
 *
 * PORTING NOTE: `pipecat.services.zoom_ai.decisions` lives in
 * `@pipedog/zoom-ai`, which depends on core, so core can't import it
 * statically. The classifier loads `@pipedog/zoom-ai/decisions` the first time
 * it asks, or uses the `wire` option.
 */

import { LLMTokenUsage } from "../../../metrics/metrics.ts";
import type { BaseTaskManager } from "../../../utils/asyncio/task_manager.ts";
import { bytesToBase64 } from "../../../utils/base64.ts";
import { logger } from "../../../utils/logger.ts";
import { pyJsonDumps } from "../../../utils/py_json.ts";
import {
  BaseClassifier,
  type BaseClassifierOptions,
  ChoiceQuestion,
  ClassifierError,
  ClassifierImage,
  type ClassifierInput,
  type ClassifierQuestion,
  type ClassifierResult,
  type ClassifierValue,
  ScoreQuestion,
} from "../../base_classifier.ts";
import { DEFAULT_MODEL, DEFAULT_TIMEOUT, DEFAULT_URL, ZoomDecisionsClient } from "./client.ts";

/** The most questions the Decisions API takes in one request. */
export const ZOOM_DECISIONS_MAX_QUESTIONS = 10;

/** The most options the Decisions API takes in one choice question. */
export const ZOOM_DECISIONS_MAX_CHOICE_OPTIONS = 255;

/** The most levels the Decisions API takes in one score question. */
export const ZOOM_DECISIONS_MAX_SCORE_LEVELS = 10;

/** The most images the Decisions API takes in one request. */
export const ZOOM_DECISIONS_MAX_IMAGES = 4;

/**
 * The part of `@pipedog/zoom-ai/decisions` (upstream's
 * `pipecat.services.zoom_ai.decisions`) the classifier uses.
 */
export interface ZoomDecisionsWire {
  /** The questions in Zoom's format, in order, each named by its key. */
  questionsToWire(
    questions: Readonly<Record<string, ClassifierQuestion>>,
  ): Record<string, unknown>[];
  /** The result for one question, from Zoom's answer to it. */
  resultFromWire(
    name: string,
    question: ClassifierQuestion,
    answer: Readonly<Record<string, unknown>>,
  ): ClassifierResult;
}

// Held in a variable so bundlers leave the import alone.
const ZOOM_DECISIONS_MODULE = "@pipedog/zoom-ai/decisions";

let packageWire: Promise<ZoomDecisionsWire> | null = null;

/** `@pipedog/zoom-ai/decisions`, loaded once a process. */
function loadPackageWire(): Promise<ZoomDecisionsWire> {
  if (packageWire === null) {
    const loading = (async () => (await import(ZOOM_DECISIONS_MODULE)) as ZoomDecisionsWire)();
    packageWire = loading;
    // A load that failed is tried again next time.
    loading.catch(() => {
      if (packageWire === loading) {
        packageWire = null;
      }
    });
  }
  return packageWire;
}

export interface ZoomDecisionsClassifierOptions extends BaseClassifierOptions {
  /** Zoom AI Services API key, when the classifier should have a client of its own. */
  apiKey?: string | null;
  /** A client to share. One of `apiKey` and `client` is required. */
  client?: ZoomDecisionsClient | null;
  /**
   * The decision model a client of its own asks: `zoom-decisions` or
   * `zoom-decisions-pro`.
   */
  model?: string;
  /** Where a client of its own sends its questions. */
  url?: string;
  /** Seconds a client of its own waits for an answer, retries included. */
  timeout?: number;
  /**
   * pipedog only: the conversions to and from Zoom's format. By default,
   * `@pipedog/zoom-ai/decisions`, loaded the first time the classifier asks.
   */
  wire?: ZoomDecisionsWire | null;
}

/**
 * Answers questions by asking the Zoom Decisions API.
 *
 * Structured state, instructions and descriptions are sent as JSON. Build one
 * with an API key to get a client of its own, or pass a `ZoomDecisionsClient`
 * to share one between several classifiers. A client the classifier created
 * is closed in `cleanup()`; a shared one is left to whoever made it.
 *
 * One request takes up to `ZOOM_DECISIONS_MAX_QUESTIONS` questions, a choice
 * question up to `ZOOM_DECISIONS_MAX_CHOICE_OPTIONS` options, and a score
 * question up to `ZOOM_DECISIONS_MAX_SCORE_LEVELS` levels. The Decisions API
 * can see images: up to `ZOOM_DECISIONS_MAX_IMAGES` per call.
 *
 * @example
 * const classifier = new ZoomDecisionsClassifier({ apiKey: process.env.ZOOM_AI_API_KEY });
 */
export class ZoomDecisionsClassifier extends BaseClassifier {
  protected _ownsClient: boolean;
  protected _client: ZoomDecisionsClient;
  #wire: ZoomDecisionsWire | null;

  constructor(options: ZoomDecisionsClassifierOptions = {}) {
    super(options);
    this._ownsClient = options.client == null;
    let client = options.client ?? null;
    if (!client) {
      if (!options.apiKey) {
        throw new Error("ZoomDecisionsClassifier needs an API key or a ZoomDecisionsClient");
      }
      client = new ZoomDecisionsClient({
        apiKey: options.apiKey,
        model: options.model ?? DEFAULT_MODEL,
        url: options.url ?? DEFAULT_URL,
        timeout: options.timeout ?? DEFAULT_TIMEOUT,
      });
    }
    this._client = client;
    this.#wire = options.wire ?? null;
  }

  /** The client this classifier asks through. */
  get client(): ZoomDecisionsClient {
    return this._client;
  }

  /**
   * Open the connection to Zoom ahead of the first question.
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

  /** The Decisions API can see images. */
  override get supportsImages(): boolean {
    return true;
  }

  /** Answer the questions in one request. */
  protected async _ask(
    state: ClassifierValue,
    questions: Readonly<Record<string, ClassifierQuestion>>,
    inputs: readonly ClassifierInput[] = [],
  ): Promise<[Record<string, ClassifierResult>, LLMTokenUsage]> {
    const images = inputs.filter((item) => item instanceof ClassifierImage);
    this._checkLimits(questions, images);
    const wire = await this._wire();
    // Zoom reads images only when the request asks it to.
    const options = images.length > 0 ? { enable_image_input: true } : {};
    const [answers, usage] = await this._client.ask(
      this._input(state, images),
      wire.questionsToWire(questions),
      options,
    );
    const results: Record<string, ClassifierResult> = {};
    for (const [name, question] of Object.entries(questions)) {
      results[name] = wire.resultFromWire(name, question, answers[name] as Record<string, unknown>);
    }
    return [
      results,
      new LLMTokenUsage({
        promptTokens: usage.inputTokens,
        completionTokens: usage.outputTokens,
        totalTokens: usage.inputTokens + usage.outputTokens,
        cacheReadInputTokens: usage.cachedInputTokens || null,
      }),
    ];
  }

  /** The conversions to and from Zoom's format. */
  protected async _wire(): Promise<ZoomDecisionsWire> {
    if (this.#wire === null) {
      this.#wire = await loadPackageWire();
    }
    return this.#wire;
  }

  /** Throw a ClassifierError if the request is more than Zoom takes in one. */
  protected _checkLimits(
    questions: Readonly<Record<string, ClassifierQuestion>>,
    images: readonly ClassifierImage[],
  ): void {
    if (images.length > ZOOM_DECISIONS_MAX_IMAGES) {
      throw new ClassifierError(
        `Zoom Decisions takes at most ${ZOOM_DECISIONS_MAX_IMAGES} images, got ${images.length}`,
      );
    }
    const total = Object.keys(questions).length;
    if (total > ZOOM_DECISIONS_MAX_QUESTIONS) {
      throw new ClassifierError(
        `Zoom Decisions takes at most ${ZOOM_DECISIONS_MAX_QUESTIONS} questions ` +
          `per request, got ${total}`,
      );
    }
    for (const [name, question] of Object.entries(questions)) {
      if (question instanceof ChoiceQuestion) {
        const count = Object.keys(question.options).length;
        if (count > ZOOM_DECISIONS_MAX_CHOICE_OPTIONS) {
          throw new ClassifierError(
            `Zoom Decisions takes at most ${ZOOM_DECISIONS_MAX_CHOICE_OPTIONS} ` +
              `options, got ${count} for '${name}'`,
          );
        }
      }
      if (
        question instanceof ScoreQuestion &&
        question.levels.length > ZOOM_DECISIONS_MAX_SCORE_LEVELS
      ) {
        throw new ClassifierError(
          `Zoom Decisions takes at most ${ZOOM_DECISIONS_MAX_SCORE_LEVELS} ` +
            `levels, got ${question.levels.length} for '${name}'`,
        );
      }
    }
  }

  /** The request's input: the state as text, or a user message with any images first. */
  protected _input(
    state: ClassifierValue,
    images: readonly ClassifierImage[],
  ): string | Record<string, unknown>[] {
    const text = typeof state === "string" ? state : pyJsonDumps(state, { indent: 2 });
    if (images.length === 0) {
      return text;
    }
    const content: Record<string, unknown>[] = images.map((image) => ({
      type: "input_image",
      image_url: `data:${image.contentType};base64,${bytesToBase64(image.data)}`,
    }));
    content.push({ type: "input_text", text });
    return [{ role: "user", content }];
  }
}
