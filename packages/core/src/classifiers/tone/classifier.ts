// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/classifiers/tone/classifier.py

/**
 * Classifier backed by Pipecat Tone's reader, a local model of how one turn of text was meant.
 *
 * Pipecat Tone (https://huggingface.co/pipecat-ai/tone-models) reads one turn
 * of text, with the turn before it, and returns the speaker's emotion,
 * whether the turn is sarcastic, the move it makes and whether it's only a
 * listening sound, each with a calibrated confidence. It runs on the CPU in a
 * few milliseconds.
 *
 * **Alpha.** These types are likely to change between releases.
 *
 * PORTING NOTES:
 * - The model (`pipecat.classifiers.tone.model`) runs on ONNX and lives in
 *   `@pipedog/tone`, which depends on core, so core can't import it
 *   statically. The classifier loads `@pipedog/tone/reader/model` (where
 *   pipedog keeps Pipecat Tone's reader model) when it's installed, or uses
 *   the `openModel` option.
 * - Upstream reads off the event loop (`asyncio.to_thread`); here the model's
 *   `tag` is awaited (ONNX runtimes for JavaScript run asynchronously).
 */

import { rethrowIfCancelled } from "@pipedog/asyncio";
import type { LLMTokenUsage } from "../../metrics/metrics.ts";
import type { BaseTaskManager } from "../../utils/asyncio/task_manager.ts";
import { loadSharedModel } from "../../utils/models.ts";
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
  YesNoQuestion,
  YesNoResult,
} from "../base_classifier.ts";
import { errorRepr, isDict } from "../http_client.ts";

/** The model's repository on Hugging Face. */
// Mirrors `TONE_REPO` in `pipecat.classifiers.tone.model` (`@pipedog/tone`).
export const TONE_REPO = "pipecat-ai/tone-models";
/** The model's release on Hugging Face that the classifier loads by default. */
// Mirrors `TONE_REVISION` in `pipecat.classifiers.tone.model` (`@pipedog/tone`).
export const TONE_REVISION = "reader-rc2";

/** The weights to load. */
export type PipecatToneReaderPrecision = "fp16" | "fp32";

/** The model's tag for one of its choice questions: a label, with its probabilities. */
export interface PipecatToneChoiceTag {
  label: string;
  probabilities: Record<string, number>;
  confidence: number;
}

/** The model's tag for one of its yes or no questions. */
export interface PipecatToneYesNoTag {
  probability: number;
}

/** The part of `PipecatToneReaderModel` (`@pipedog/tone`) the classifier uses. */
export interface PipecatToneReaderModel {
  /** The emotions the model reads. */
  readonly emotions: readonly string[];
  /** The moves the model reads, such as `asks` or `hedges`. */
  readonly moves: readonly string[];
  /** Read one turn, with the bot's words before it, if there are any. */
  tag(
    text: string,
    previous?: string | null,
  ): Record<string, unknown> | Promise<Record<string, unknown>>;
}

/** How to open the classifier's model. */
export interface PipecatToneReaderModelSettings {
  revision: string;
  modelDir: string | null;
  precision: PipecatToneReaderPrecision;
  threads: number;
}

/** Opens the classifier's model. */
export type PipecatToneReaderModelOpener = (
  settings: PipecatToneReaderModelSettings,
) => PipecatToneReaderModel | Promise<PipecatToneReaderModel>;

// Held in a variable so bundlers leave the import alone.
const TONE_MODEL_MODULE = "@pipedog/tone/reader/model";

/** Opens the model with `@pipedog/tone`, as upstream's `_open_model` does. */
const packageModelOpener: PipecatToneReaderModelOpener = async (settings) => {
  const mod = await import(TONE_MODEL_MODULE);
  const Model = mod.PipecatToneReaderModel;
  if (settings.modelDir) {
    return await Model.load(settings.modelDir, {
      precision: settings.precision,
      threads: settings.threads,
    });
  }
  return await Model.download({
    revision: settings.revision,
    precision: settings.precision,
    threads: settings.threads,
  });
};

export interface PipecatToneClassifierOptions extends BaseClassifierOptions {
  /** The model's release on Hugging Face, such as `"reader-rc2"`. */
  revision?: string;
  /**
   * A folder to load the model from instead of downloading one, laid out as a
   * release's `reader`. `revision` is then unused.
   */
  modelDir?: string | null;
  /** The weights to load: `"fp16"` or `"fp32"`. */
  precision?: PipecatToneReaderPrecision;
  /** The CPU threads for one read. */
  threads?: number;
  /**
   * pipedog only: opens the model. By default `@pipedog/tone`'s
   * `PipecatToneReaderModel`, from `modelDir` or downloaded.
   */
  openModel?: PipecatToneReaderModelOpener;
}

/**
 * Answers Pipecat Tone's own questions about one turn of text.
 *
 * It answers only the questions built into Tone's model, the ones in
 * `questions`: the turn's `emotion` and `move`, whether it's sarcastic
 * (`sarcasm`), and whether it's only a listening sound such as "mhm"
 * (`backchannel`). Any other question throws a `ClassifierError`. The
 * questions take their options from the model, which `setup()` loads.
 *
 * The state is the turn's text, or `{ user: ..., assistant: ... }` to read it
 * with the bot's words before it.
 *
 * The model loads in `setup()`, once a process, and every classifier shares
 * it. The first load downloads it from Hugging Face.
 *
 * @example
 * const classifier = new PipecatToneClassifier();
 * await classifier.setup(taskManager);
 *
 * const results = await classifier.ask(
 *   { assistant: "Your next visit is in forty minutes.", user: "Oh great." },
 *   classifier.questions,
 * );
 * const sarcastic = (results.sarcasm as YesNoResult).probability;
 */
export class PipecatToneClassifier extends BaseClassifier {
  protected _revision: string;
  protected _modelDir: string | null;
  protected _precision: PipecatToneReaderPrecision;
  protected _threads: number;
  protected _model: PipecatToneReaderModel | null = null;
  protected _questions: Record<string, ClassifierQuestion> = {};
  #openModel: PipecatToneReaderModelOpener;

  constructor(options: PipecatToneClassifierOptions = {}) {
    super(options);
    this._revision = options.revision ?? TONE_REVISION;
    this._modelDir = options.modelDir || null;
    this._precision = options.precision ?? "fp16";
    this._threads = options.threads ?? 4;
    this.#openModel = options.openModel ?? packageModelOpener;
  }

  /** The model's folder, or its release on Hugging Face. */
  override get model(): string {
    return this._modelDir ? this._modelDir : `${TONE_REPO}@${this._revision}`;
  }

  /**
   * The questions the model answers, by name.
   *
   * @throws ClassifierError If the model isn't loaded yet.
   */
  get questions(): Record<string, ClassifierQuestion> {
    if (!this._model) {
      throw new ClassifierError(`${this}: the questions come from the model, loaded in setup()`);
    }
    return { ...this._questions };
  }

  /**
   * Load the model, or share the one already loaded.
   *
   * @param taskManager The task manager of the owner.
   * @throws ClassifierError If the model can't be loaded.
   */
  override async setup(taskManager: BaseTaskManager): Promise<void> {
    await super.setup(taskManager);
    const key = ["reader", this._modelDir || this._revision, this._precision, this._threads];
    let model: PipecatToneReaderModel;
    try {
      model = await loadSharedModel(key, () => this._openModel());
      this._questions = this._modelQuestions(model);
    } catch (e) {
      rethrowIfCancelled(e);
      throw new ClassifierError(`couldn't load Pipecat Tone: ${errorRepr(e)}`, { cause: e });
    }
    this._model = model;
  }

  /** Answer the questions with one read of the turn. */
  protected async _ask(
    state: ClassifierValue,
    questions: Readonly<Record<string, ClassifierQuestion>>,
    _inputs: readonly ClassifierInput[] = [],
  ): Promise<[Record<string, ClassifierResult>, LLMTokenUsage | null]> {
    if (!this._model) {
      throw new ClassifierError(`${this}: the model isn't loaded, see setup()`);
    }
    const heads: Record<string, string> = {};
    for (const [name, question] of Object.entries(questions)) {
      heads[name] = this._head(question);
    }
    const [text, previous] = this._turn(state);
    const tags = await this._tag(text, previous);
    const results: Record<string, ClassifierResult> = {};
    for (const [name, head] of Object.entries(heads)) {
      results[name] = this._result(head, tags);
    }
    return [results, null];
  }

  /** The model from its folder, or downloaded from Hugging Face. */
  protected _openModel(): PipecatToneReaderModel | Promise<PipecatToneReaderModel> {
    return this.#openModel({
      revision: this._revision,
      modelDir: this._modelDir,
      precision: this._precision,
      threads: this._threads,
    });
  }

  /** The questions the model answers, with its own options. */
  protected _modelQuestions(model: PipecatToneReaderModel): Record<string, ClassifierQuestion> {
    return {
      emotion: new ChoiceQuestion({
        instructions: "Which feeling the turn's words show.",
        options: Object.fromEntries(model.emotions.map((emotion) => [emotion, null])),
      }),
      move: new ChoiceQuestion({
        instructions: "What the turn does in the conversation.",
        options: Object.fromEntries(model.moves.map((move) => [move, null])),
      }),
      sarcasm: new YesNoQuestion({ instructions: "Is the turn sarcastic?" }),
      backchannel: new YesNoQuestion({
        instructions:
          'Is the turn only a listening sound, such as "mhm", that acknowledges ' +
          "the speaker without taking the turn?",
      }),
    };
  }

  /** Which of the model's questions this is, by name, or a ClassifierError if none. */
  protected _head(question: ClassifierQuestion): string {
    const head = Object.entries(this._questions).find(([, own]) =>
      sameQuestion(own, question),
    )?.[0];
    if (head === undefined) {
      throw new ClassifierError(
        `${this} answers only its own questions, from PipecatToneClassifier.questions`,
      );
    }
    return head;
  }

  /** The turn's text and the bot's words before it. */
  protected _turn(state: ClassifierValue): [string, string | null] {
    if (typeof state === "string") {
      return [state, null];
    }
    if (isDict(state) && typeof state.user === "string") {
      const assistant = Object.hasOwn(state, "assistant") ? state.assistant : "";
      if (typeof assistant === "string" || assistant === null) {
        return [state.user, Object.hasOwn(state, "assistant") ? assistant : null];
      }
    }
    throw new ClassifierError(
      `${this} reads a turn: text, or a dict with 'user' and optionally 'assistant'`,
    );
  }

  /** The model's tags for the turn. */
  protected async _tag(text: string, previous: string | null): Promise<Record<string, unknown>> {
    const model = this._model as PipecatToneReaderModel;
    try {
      return await model.tag(text, previous);
    } catch (e) {
      rethrowIfCancelled(e);
      throw new ClassifierError(`couldn't read the turn: ${errorRepr(e)}`, { cause: e });
    }
  }

  /** The answer to one of the model's questions, from its tags. */
  protected _result(head: string, tags: Record<string, unknown>): ClassifierResult {
    if (this._questions[head] instanceof ChoiceQuestion) {
      const tag = tags[head] as PipecatToneChoiceTag;
      return new ChoiceResult({
        choice: tag.label,
        probabilities: tag.probabilities,
        confidence: tag.confidence,
      });
    }
    const tag = tags[head] as PipecatToneYesNoTag;
    return new YesNoResult({ probability: tag.probability });
  }
}

/** Python's `==` on two questions: the same kind, with equal fields. */
function sameQuestion(a: ClassifierQuestion, b: ClassifierQuestion): boolean {
  return a.constructor === b.constructor && deepEqual({ ...a }, { ...b });
}

/** Python `==` on JSON-like values: dicts compare regardless of key order. */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((v, i) => deepEqual(v, b[i]))
    );
  }
  if (isDict(a) && isDict(b)) {
    const ka = Object.keys(a);
    return (
      ka.length === Object.keys(b).length &&
      ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]))
    );
  }
  return false;
}
