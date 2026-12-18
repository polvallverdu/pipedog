// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/classifiers/google/decisions/classifier.py

/**
 * Classifier backed by Google's Decisions API.
 *
 * `GoogleDecisionsClassifier` turns each question into a request and each
 * reply into a result, through a `GoogleDecisionsClient`.
 */

import { rethrowIfCancelled } from "@pipedog/asyncio";
import { pcmToWav } from "../../../audio/utils.ts";
import { LLMTokenUsage } from "../../../metrics/metrics.ts";
import type { BaseTaskManager } from "../../../utils/asyncio/task_manager.ts";
import { bytesToBase64 } from "../../../utils/base64.ts";
import { logger } from "../../../utils/logger.ts";
import { pyJsonDumps } from "../../../utils/py_json.ts";
import {
  BaseClassifier,
  type BaseClassifierOptions,
  ChoiceQuestion,
  ChoiceResult,
  ClassifierAudio,
  ClassifierError,
  type ClassifierFile,
  ClassifierImage,
  type ClassifierInput,
  type ClassifierQuestion,
  type ClassifierResult,
  type ClassifierValue,
  ScoreLevel,
  type ScoreQuestion,
  ScoreResult,
  YesNoQuestion,
  YesNoResult,
} from "../../base_classifier.ts";
import { isDict, toFloat } from "../../http_client.ts";
import {
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT,
  type GoogleDecisionsAnswer,
  GoogleDecisionsClient,
} from "./client.ts";

/** The most options the Decisions API takes in one choice question. */
export const GOOGLE_DECISIONS_MAX_CHOICE_OPTIONS = 255;

/** Every file type the Decisions API reads, by MIME type, and the content block it goes in. */
export const GOOGLE_DECISIONS_FILE_TYPES: Readonly<Record<string, string>> = {
  "application/pdf": "document",
  ...Object.fromEntries(
    ["png", "jpeg", "webp", "heic", "heif", "gif", "bmp", "tiff"].map((kind) => [
      `image/${kind}`,
      "image",
    ]),
  ),
  ...Object.fromEntries(
    [
      "wav",
      "mp3",
      "mpeg",
      "aiff",
      "aac",
      "ogg",
      "flac",
      "m4a",
      "opus",
      "webm",
      "l16",
      "alaw",
      "mulaw",
    ].map((kind) => [`audio/${kind}`, "audio"]),
  ),
  ...Object.fromEntries(
    ["mp4", "mpeg", "mov", "avi", "webm", "wmv", "x-flv", "3gpp"].map((kind) => [
      `video/${kind}`,
      "video",
    ]),
  ),
};

export interface GoogleDecisionsClassifierOptions extends BaseClassifierOptions {
  /** Gemini API key, when the classifier should have a client of its own. */
  apiKey?: string | null;
  /** A client to share. One of `apiKey` and `client` is required. */
  client?: GoogleDecisionsClient | null;
  /** The decision model a client of its own asks. */
  model?: string;
  /** Seconds a client of its own waits for an answer. */
  timeout?: number;
}

/**
 * Answers questions by asking Google's Decisions API.
 *
 * Structured state, instructions and descriptions are sent as JSON text.
 * Build one with a Gemini API key to get a client of its own, or pass a
 * `GoogleDecisionsClient` to share one between several classifiers. A client
 * the classifier created is closed in `cleanup()`; a shared one is left to
 * whoever made it.
 *
 * The Decisions API sees images, hears clips of audio, sent as 16 kHz WAV,
 * and reads files of the types in `GOOGLE_DECISIONS_FILE_TYPES`: PDFs,
 * videos, and images and audio in other formats, as bytes or by URL. The
 * inputs follow the state in the order they're given.
 *
 * @example
 * const classifier = new GoogleDecisionsClassifier({ apiKey: process.env.GOOGLE_API_KEY });
 */
export class GoogleDecisionsClassifier extends BaseClassifier {
  protected _ownsClient: boolean;
  protected _client: GoogleDecisionsClient;

  /**
   * Initialize the classifier.
   *
   * @throws Error If neither `apiKey` nor `client` is given (upstream's ValueError).
   */
  constructor(options: GoogleDecisionsClassifierOptions = {}) {
    super(options);
    this._ownsClient = options.client == null;
    let client = options.client ?? null;
    if (!client) {
      if (!options.apiKey) {
        throw new Error("GoogleDecisionsClassifier needs an API key or a GoogleDecisionsClient");
      }
      client = new GoogleDecisionsClient({
        apiKey: options.apiKey,
        model: options.model ?? DEFAULT_MODEL,
        timeout: options.timeout ?? DEFAULT_TIMEOUT,
      });
    }
    this._client = client;
  }

  /** The client this classifier asks through. */
  get client(): GoogleDecisionsClient {
    return this._client;
  }

  /**
   * Open the connection to Google ahead of the first question.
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

  /** The Decisions API can hear audio. */
  override get supportsAudio(): boolean {
    return true;
  }

  /** Clips are sent at 16 kHz, which keeps requests small. */
  override get audioSampleRate(): number {
    return 16000;
  }

  /** The Decisions API reads PDFs, videos, and images and audio in many formats. */
  override get fileTypes(): ReadonlySet<string> {
    return new Set(Object.keys(GOOGLE_DECISIONS_FILE_TYPES));
  }

  /** Answer the questions in one request. */
  protected async _ask(
    state: ClassifierValue,
    questions: Readonly<Record<string, ClassifierQuestion>>,
    inputs: readonly ClassifierInput[] = [],
  ): Promise<[Record<string, ClassifierResult>, LLMTokenUsage]> {
    const googleQuestions: Record<string, Record<string, unknown>> = {};
    for (const [name, question] of Object.entries(questions)) {
      googleQuestions[name] = this._toGoogle(question);
    }
    const [answers, usage] = await this._client.ask(this._input(state, inputs), googleQuestions);
    const results: Record<string, ClassifierResult> = {};
    for (const [name, question] of Object.entries(questions)) {
      results[name] = this._fromGoogle(question, answers[name]);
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

  /** The request's input: the state as text, then a block for each input, in order. */
  protected _input(
    state: ClassifierValue,
    inputs: readonly ClassifierInput[],
  ): string | Record<string, unknown>[] {
    const text = this._text(state);
    if (inputs.length === 0) {
      return text;
    }
    return [{ type: "text", text }, ...inputs.map((item) => this._block(item))];
  }

  /** An input as one of the Decisions API's content blocks. */
  protected _block(item: ClassifierInput): Record<string, unknown> {
    if (item instanceof ClassifierImage) {
      return {
        type: "image",
        data: this._base64(item.data),
        mime_type: item.contentType,
      };
    }
    if (item instanceof ClassifierAudio) {
      const wav = pcmToWav(item.audio, item.sampleRate);
      return { type: "audio", data: this._base64(wav), mime_type: "audio/wav" };
    }
    const file = item as ClassifierFile;
    const source = file.data !== null ? { data: this._base64(file.data) } : { uri: file.url };
    return {
      type: GOOGLE_DECISIONS_FILE_TYPES[file.contentType],
      mime_type: file.contentType,
      ...source,
    };
  }

  /** Bytes as the base64 text the Decisions API takes. */
  protected _base64(data: Uint8Array): string {
    return bytesToBase64(data);
  }

  /** A question in the Decisions API's own format. */
  protected _toGoogle(question: ClassifierQuestion): Record<string, unknown> {
    const google: Record<string, unknown> = { instructions: this._text(question.instructions) };
    if (question instanceof YesNoQuestion) {
      google.type = "noul";
      const criteria: Record<string, string> = {};
      for (const [key, value] of [
        ["true_description", question.yes],
        ["false_description", question.no],
      ] as const) {
        if (value !== null) {
          criteria[key] = this._text(value);
        }
      }
      if (Object.keys(criteria).length > 0) {
        google.criteria = criteria;
      }
    } else if (question instanceof ChoiceQuestion) {
      const count = Object.keys(question.options).length;
      if (count > GOOGLE_DECISIONS_MAX_CHOICE_OPTIONS) {
        throw new ClassifierError(
          `Google Decisions takes at most ${GOOGLE_DECISIONS_MAX_CHOICE_OPTIONS} ` +
            `options, got ${count}`,
        );
      }
      google.type = "choice";
      google.criteria = Object.fromEntries(
        Object.entries(question.options).map(([option, description]) => [
          option,
          description === null ? "" : this._text(description),
        ]),
      );
    } else {
      google.type = "score";
      google.criteria = (question as ScoreQuestion).levels.map((level) => this._text(level));
    }
    return google;
  }

  /** A result built from the Decisions API's answer to the question. */
  protected _fromGoogle(
    question: ClassifierQuestion,
    answer: GoogleDecisionsAnswer | undefined,
  ): ClassifierResult {
    if (question instanceof YesNoQuestion) {
      return new YesNoResult({ probability: this._number(answer, "noul") });
    }
    if (question instanceof ChoiceQuestion) {
      const raw = answer?.choice;
      // Python's str(getattr(answer, "choice", None)).
      const choice = raw === undefined || raw === null ? "None" : String(raw);
      if (!Object.hasOwn(question.options, choice)) {
        throw new ClassifierError(`Google Decisions chose '${choice}', which is not an option`);
      }
      return new ChoiceResult({
        choice,
        probabilities: this._probabilities(answer, Object.keys(question.options)),
        confidence: this._number(answer, "confidence"),
      });
    }
    // The Decisions API keys level probabilities by position.
    const levels = (question as ScoreQuestion).levels;
    const positions = levels.map((_, index) => String(index));
    const probabilities = this._probabilities(answer, positions);
    return new ScoreResult({
      score: this._number(answer, "score"),
      levels: levels.map(
        (level, i) =>
          new ScoreLevel({ level, probability: probabilities[positions[i] as string] as number }),
      ),
      confidence: this._number(answer, "confidence"),
    });
  }

  /** Text for the Decisions API: a string as is, structured data as JSON. */
  protected _text(value: unknown): string {
    return typeof value === "string" ? value : pyJsonDumps(value);
  }

  /** The number the API gave as `field`, or a ClassifierError if it gave none. */
  protected _number(answer: GoogleDecisionsAnswer | undefined, field: string): number {
    try {
      return toFloat(answer?.[field]);
    } catch (e) {
      rethrowIfCancelled(e);
      throw new ClassifierError(`Google Decisions reply has no usable '${field}'`, { cause: e });
    }
  }

  /** The probability the API gave for each key, 0 for the ones it left out. */
  protected _probabilities(
    answer: GoogleDecisionsAnswer | undefined,
    keys: string[],
  ): Record<string, number> {
    const raw = answer?.probabilities;
    const given = isDict(raw) ? raw : {};
    try {
      return Object.fromEntries(
        keys.map((key) => [key, toFloat(Object.hasOwn(given, key) ? given[key] : 0.0)]),
      );
    } catch (e) {
      rethrowIfCancelled(e);
      throw new ClassifierError(
        `Google Decisions reply has an unusable probability: ${(e as Error).message}`,
        { cause: e },
      );
    }
  }
}
