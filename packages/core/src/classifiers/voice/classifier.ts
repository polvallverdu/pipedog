// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/classifiers/voice/classifier.py

/**
 * Classifier backed by Pipecat Voice Reader, a local model of how a clip of speech sounds.
 *
 * Pipecat Voice Reader (https://huggingface.co/pipecat-ai/voice-reader) hears
 * up to the last 8 seconds of a speaker's turn and returns their tone of
 * voice, how sarcastic, sad and upset they sound, whether they laugh, how
 * activated the voice is and how fast they speak. It runs on the CPU in
 * roughly a tenth of a second.
 *
 * **Alpha.** These types are likely to change between releases.
 *
 * PORTING NOTES:
 * - The model (`pipecat.classifiers.voice.model`) runs on ONNX, so it lives in
 *   its own package, which depends on core: core can't import it statically.
 *   The classifier loads `@pipedog/voice-reader/model` when it's installed,
 *   or uses the `openModel` option. The model's constants the classifier
 *   needs before loading it (`VOICE_REPO`, `VOICE_REVISION`,
 *   `VOICE_SAMPLE_RATE`, `VOICE_WINDOW_SECS`) are mirrored here.
 * - Upstream reads off the event loop (`asyncio.to_thread`); here the model's
 *   `read` is awaited (ONNX runtimes for JavaScript run asynchronously).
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
  ClassifierAudio,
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
} from "../base_classifier.ts";
import { errorRepr, isDict } from "../http_client.ts";

/** The model's repository on Hugging Face. */
// Mirrors `VOICE_REPO` in `pipecat.classifiers.voice.model`.
export const VOICE_REPO = "pipecat-ai/voice-reader";
/** The model's release on Hugging Face that the classifier loads by default. */
// Mirrors `VOICE_REVISION` in `pipecat.classifiers.voice.model`.
export const VOICE_REVISION = "rc6";
/** The sample rate the model hears audio at, in Hz. */
// Mirrors `VOICE_SAMPLE_RATE` in `pipecat.classifiers.voice.model`.
export const VOICE_SAMPLE_RATE = 16000;
/** The most audio the model hears, in seconds. */
// Mirrors `VOICE_WINDOW_SECS` in `pipecat.classifiers.voice.model`.
export const VOICE_WINDOW_SECS = 8.0;

/** The top of the `speech_rate` scale, in syllables per second. */
const MAX_SPEECH_RATE = 12;

/** The model's questions, each named after the output that answers it. */
const QUESTIONS: Readonly<Record<string, ClassifierQuestion>> = {
  tone: new ChoiceQuestion({
    instructions: "How does the voice sound?",
    options: {
      positive: "warm, bright, pleased",
      neutral: null,
      sad: "low, deflated",
      frustrated: "tense, irritated, clipped",
    },
  }),
  sarcasm: new YesNoQuestion({ instructions: "Would a listener hear the turn as sarcastic?" }),
  laughter: new YesNoQuestion({ instructions: "Is there laughter in the turn?" }),
  sad: new YesNoQuestion({ instructions: "Would a listener hear sadness in the turn?" }),
  arousal: new ScoreQuestion({
    instructions: "How activated does the voice sound?",
    levels: ["flat, low energy", "highly animated"],
  }),
  upset: new ScoreQuestion({
    instructions: "How clearly is the speaker upset?",
    levels: ["not at all", "unmistakably"],
  }),
  speech_rate: new ScoreQuestion({
    instructions: "How fast is the speech, in syllables per second?",
    levels: Array.from(
      { length: MAX_SPEECH_RATE + 1 },
      (_, rate) => `${rate} syllables per second`,
    ),
  }),
};

/** The model's size. */
export type PipecatVoiceReaderVariant = "base" | "tiny";

/** The weights to load. */
export type PipecatVoiceReaderPrecision = "int8" | "fp32";

/** The part of `PipecatVoiceReaderModel` (`pipecat.classifiers.voice.model`) the classifier uses. */
export interface PipecatVoiceReaderModel {
  /** The tones the model reads, in its order. */
  readonly tones: readonly string[];
  /** The model's outputs, by name. */
  readonly outputs: readonly string[];
  /** The `sarcasm` probability from which the model's release counts a turn as sarcastic. */
  readonly sarcasmThreshold: number;
  /** The model's value for each of its outputs, for a clip of 16 kHz mono 16-bit PCM. */
  read(audio: Uint8Array): Record<string, unknown> | Promise<Record<string, unknown>>;
}

/** How to open the classifier's model. */
export interface PipecatVoiceReaderModelSettings {
  variant: PipecatVoiceReaderVariant;
  revision: string;
  modelDir: string | null;
  precision: PipecatVoiceReaderPrecision;
  threads: number;
}

/** Opens the classifier's model. */
export type PipecatVoiceReaderModelOpener = (
  settings: PipecatVoiceReaderModelSettings,
) => PipecatVoiceReaderModel | Promise<PipecatVoiceReaderModel>;

// Held in a variable so bundlers leave the import alone.
const VOICE_MODEL_MODULE = "@pipedog/voice-reader/model";

/** Opens the model with its package, as upstream's `_open_model` does. */
const packageModelOpener: PipecatVoiceReaderModelOpener = async (settings) => {
  const mod = await import(VOICE_MODEL_MODULE);
  const Model = mod.PipecatVoiceReaderModel;
  if (settings.modelDir) {
    return await Model.load(settings.modelDir, {
      precision: settings.precision,
      threads: settings.threads,
    });
  }
  return await Model.download({
    revision: settings.revision,
    variant: settings.variant,
    precision: settings.precision,
    threads: settings.threads,
  });
};

export interface PipecatVoiceClassifierOptions extends BaseClassifierOptions {
  /**
   * The model's size: `"base"` reads tone and sadness best, and `"tiny"`
   * costs about half the CPU.
   */
  variant?: PipecatVoiceReaderVariant;
  /**
   * The model's release on Hugging Face, such as `"rc6"`. By default the one
   * this version of Pipecat was tested with. `"main"` follows the latest.
   */
  revision?: string;
  /**
   * A folder to load the model from instead of downloading one, laid out as
   * one of a release's variants. `variant` and `revision` are then unused.
   */
  modelDir?: string | null;
  /** The weights to load: `"int8"` or `"fp32"`. */
  precision?: PipecatVoiceReaderPrecision;
  /** The CPU threads for one read. */
  threads?: number;
  /**
   * pipedog only: opens the model. By default the model package's
   * `PipecatVoiceReaderModel`, from `modelDir` or downloaded.
   */
  openModel?: PipecatVoiceReaderModelOpener;
}

/**
 * Answers Pipecat Voice Reader's own questions about a clip of speech.
 *
 * It answers only the questions built into the model, the ones in
 * `questions`: the speaker's `tone` of voice, the chance a listener would
 * hear the turn as sarcastic (`sarcasm`), hear `laughter` in it or hear
 * sadness (`sad`), how activated the voice is (`arousal`), how clearly the
 * speaker is `upset`, and their `speech_rate` in syllables per second. Any
 * other question throws a `ClassifierError`. A question is known by what it
 * asks, so it can be asked under any name.
 *
 * Every call needs exactly one clip in its `inputs`, from 0.8 to 8 seconds
 * long: any other number is refused with a `ClassifierError`. The model hears
 * the audio alone, so the state isn't read. One read of the clip answers
 * every question asked.
 *
 * The model's `sarcasm` rarely passes 0.5, so `YesNoResult.isYes` is seldom
 * true of it: compare its probability with `sarcasmThreshold` instead.
 *
 * The model loads in `setup()`, once a process, and every classifier of the
 * same variant shares it. The first load downloads it from Hugging Face.
 *
 * @example
 * const classifier = new PipecatVoiceClassifier();
 * await classifier.setup(taskManager);
 *
 * const results = await classifier.ask({}, classifier.questions, {
 *   inputs: [new ClassifierAudio({ audio: pcm, sampleRate: 16000 })],
 * });
 * const tone = (results.tone as ChoiceResult).choice;
 */
export class PipecatVoiceClassifier extends BaseClassifier {
  protected _variant: PipecatVoiceReaderVariant;
  protected _revision: string;
  protected _modelDir: string | null;
  protected _precision: PipecatVoiceReaderPrecision;
  protected _threads: number;
  protected _model: PipecatVoiceReaderModel | null = null;
  #openModel: PipecatVoiceReaderModelOpener;

  constructor(options: PipecatVoiceClassifierOptions = {}) {
    super(options);
    this._variant = options.variant ?? "base";
    this._revision = options.revision ?? VOICE_REVISION;
    this._modelDir = options.modelDir || null;
    this._precision = options.precision ?? "int8";
    this._threads = options.threads ?? 2;
    this.#openModel = options.openModel ?? packageModelOpener;
  }

  /** The model's folder, or its release and variant on Hugging Face. */
  override get model(): string {
    if (this._modelDir) {
      return this._modelDir;
    }
    return `${VOICE_REPO}@${this._revision}/${this._variant}`;
  }

  /** The questions the model answers, by name. */
  get questions(): Record<string, ClassifierQuestion> {
    return { ...QUESTIONS };
  }

  /**
   * The `sarcasm` probability from which the model's release counts a turn as sarcastic.
   *
   * @throws ClassifierError If the model isn't loaded yet.
   */
  get sarcasmThreshold(): number {
    if (!this._model) {
      throw new ClassifierError(`${this}: the threshold comes from the model, loaded in setup()`);
    }
    return this._model.sarcasmThreshold;
  }

  /** The model hears audio. */
  override get supportsAudio(): boolean {
    return true;
  }

  /** The model's readings mean little under 0.8 seconds of audio. */
  override get minAudioSecs(): number {
    return 0.8;
  }

  /** The model hears at most 8 seconds of audio. */
  override get maxAudioSecs(): number {
    return VOICE_WINDOW_SECS;
  }

  /** The model hears audio at 16 kHz. */
  override get audioSampleRate(): number {
    return VOICE_SAMPLE_RATE;
  }

  /**
   * Load the model, or share the one already loaded.
   *
   * @param taskManager The task manager of the owner.
   * @throws ClassifierError If the model can't be loaded, or its tones aren't
   *   the options of the `tone` question.
   */
  override async setup(taskManager: BaseTaskManager): Promise<void> {
    await super.setup(taskManager);
    const key = [
      "voice-reader",
      this._modelDir || [this._revision, this._variant],
      this._precision,
      this._threads,
    ];
    let model: PipecatVoiceReaderModel;
    try {
      model = await loadSharedModel(key, () => this._openModel());
    } catch (e) {
      rethrowIfCancelled(e);
      throw new ClassifierError(`couldn't load Pipecat Voice Reader: ${errorRepr(e)}`, {
        cause: e,
      });
    }
    const options = Object.keys(this._toneQuestion().options);
    const tones = [...model.tones];
    if (tones.length !== options.length || tones.some((tone, i) => tone !== options[i])) {
      throw new ClassifierError(
        `${this}: the model's tones are ${pyListRepr(tones)}, ` +
          `and the tone question's ${pyListRepr(options)}`,
      );
    }
    this._model = model;
  }

  /** Answer the questions with one read of the clip. */
  protected async _ask(
    _state: ClassifierValue,
    questions: Readonly<Record<string, ClassifierQuestion>>,
    inputs: readonly ClassifierInput[] = [],
  ): Promise<[Record<string, ClassifierResult>, LLMTokenUsage | null]> {
    if (!this._model) {
      throw new ClassifierError(`${this}: the model isn't loaded, see setup()`);
    }
    const clips = inputs.filter((item) => item instanceof ClassifierAudio);
    if (clips.length !== 1) {
      throw new ClassifierError(
        `${this} answers questions about one clip of audio, got ${clips.length}`,
      );
    }
    const heads: Record<string, string> = {};
    for (const [name, question] of Object.entries(questions)) {
      heads[name] = this._head(question);
    }
    const reading = await this._read(clips[0] as ClassifierAudio);
    const results: Record<string, ClassifierResult> = {};
    for (const [name, head] of Object.entries(heads)) {
      results[name] = this._result(head, reading);
    }
    return [results, null];
  }

  /** The model from its folder, or downloaded from Hugging Face. */
  protected _openModel(): PipecatVoiceReaderModel | Promise<PipecatVoiceReaderModel> {
    return this.#openModel({
      variant: this._variant,
      revision: this._revision,
      modelDir: this._modelDir,
      precision: this._precision,
      threads: this._threads,
    });
  }

  /** The `tone` question, whose options are the model's tones. */
  protected _toneQuestion(): ChoiceQuestion {
    return QUESTIONS.tone as ChoiceQuestion;
  }

  /** Which of the model's outputs answers the question, or a ClassifierError if none. */
  protected _head(question: ClassifierQuestion): string {
    const model = this._model as PipecatVoiceReaderModel;
    const head = Object.entries(QUESTIONS).find(([, own]) => sameQuestion(own, question))?.[0];
    if (head === undefined) {
      throw new ClassifierError(
        `${this} answers only its own questions, from PipecatVoiceClassifier.questions`,
      );
    }
    if (!model.outputs.includes(head)) {
      throw new ClassifierError(`${this}: the model has no '${head}' output`);
    }
    return head;
  }

  /** The model's values for the clip. */
  protected async _read(clip: ClassifierAudio): Promise<Record<string, unknown>> {
    const model = this._model as PipecatVoiceReaderModel;
    try {
      return await model.read(clip.audio);
    } catch (e) {
      rethrowIfCancelled(e);
      throw new ClassifierError(`couldn't read the clip: ${errorRepr(e)}`, { cause: e });
    }
  }

  /** The answer to one of the model's questions, from its values for the clip. */
  protected _result(head: string, reading: Record<string, unknown>): ClassifierResult {
    const question = QUESTIONS[head] as ClassifierQuestion;
    const value = reading[head];
    if (question instanceof ChoiceQuestion) {
      const probabilities = value as Record<string, number>;
      // The first of the likeliest, as Python's max() picks it.
      let choice: string | null = null;
      for (const [option, probability] of Object.entries(probabilities)) {
        if (choice === null || probability > (probabilities[choice] as number)) {
          choice = option;
        }
      }
      if (choice === null) {
        throw new ValueError("max() iterable argument is empty");
      }
      return new ChoiceResult({
        choice,
        probabilities,
        confidence: probabilities[choice] as number,
      });
    }
    if (question instanceof YesNoQuestion) {
      return new YesNoResult({ probability: value as number });
    }
    return this._score(question, value as number);
  }

  /**
   * A value as a position on the question's scale, between the two levels around it.
   *
   * `arousal` and `upset` run from 0 to 1 over two levels, and `speech_rate`
   * is in syllables per second, where each level is one more.
   */
  protected _score(question: ScoreQuestion, value: number): ScoreResult {
    const score = Math.min(Math.max(value, 0.0), question.levels.length - 1.0);
    const low = Math.trunc(score);
    const above = score - low;
    const levels = question.levels.map(
      (level, i) =>
        new ScoreLevel({
          level,
          probability: i === low ? 1 - above : i === low + 1 ? above : 0.0,
        }),
    );
    return new ScoreResult({ score, levels, confidence: Math.max(above, 1 - above) });
  }
}

/** Python's ValueError, for `max()` of nothing. */
class ValueError extends Error {
  override name = "ValueError";
}

/** Python's `repr()` of a list of strings. */
function pyListRepr(items: readonly string[]): string {
  return `[${items.map((item) => `'${item}'`).join(", ")}]`;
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
