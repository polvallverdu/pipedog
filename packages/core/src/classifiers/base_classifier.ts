// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/classifiers/base_classifier.py

/**
 * Classifiers answer typed questions about some state.
 *
 * A classifier is a plain object. Whoever needs answers creates one, keeps
 * it, and calls it. It does not sit in a pipeline and no frames flow into it.
 * A question is one of `YesNoQuestion`, `ChoiceQuestion` or `ScoreQuestion`.
 * Questions are asked by name, several about one state at once:
 * `BaseClassifier.ask()` takes any mix of kinds, and
 * `BaseClassifier.yesNo()`, `BaseClassifier.choice()` and
 * `BaseClassifier.score()` take questions of one kind and return typed
 * results. Questions can come with inputs alongside the state, of the kinds
 * the classifier takes: images (`ClassifierImage`), clips of audio
 * (`ClassifierAudio`) and files such as PDFs or videos (`ClassifierFile`).
 *
 * PORTING NOTE: the `images` argument of `ask()`, `yesNo()`, `choice()` and
 * `score()` is deprecated upstream (since 1.16.0, removed in 2.0.0) and is
 * not ported: pass images in `inputs`.
 */

import { monotonic } from "@pipedog/asyncio";
import type { BaseAudioResampler } from "../audio/resamplers/base_audio_resampler.ts";
import { createFileResampler } from "../audio/utils.ts";
import type { FileRawFrame, ImageRawFrame } from "../frames/frames.ts";
import {
  type LLMTokenUsage,
  LLMUsageMetricsData,
  type MetricsData,
  ProcessingMetricsData,
} from "../metrics/metrics.ts";
import { BaseObject, type BaseObjectOptions } from "../utils/base_object.ts";
import { base64ToBytes } from "../utils/base64.ts";
import { encodeImage } from "../utils/image.ts";

/** A classifier could not answer a question. */
export class ClassifierError extends Error {
  override name = "ClassifierError";
}

/** What a question, or the state it is about, can be: text or structured data. */
export type ClassifierValue = string | Record<string, unknown> | unknown[];

export interface YesNoQuestionOptions {
  /**
   * What is being checked for, as a yes or no question. Text, or structured
   * data holding the question in one field and what it refers to in others.
   */
  instructions: ClassifierValue;
  /** What counts as a yes, when the question alone leaves it open. */
  yes?: ClassifierValue | null;
  /** What counts as a no. */
  no?: ClassifierValue | null;
}

/** Whether the state meets a condition. */
export class YesNoQuestion {
  instructions: ClassifierValue;
  yes: ClassifierValue | null;
  no: ClassifierValue | null;

  constructor(options: YesNoQuestionOptions) {
    this.instructions = options.instructions;
    this.yes = options.yes ?? null;
    this.no = options.no ?? null;
  }
}

export interface ChoiceQuestionOptions {
  /** What is being decided. */
  instructions: ClassifierValue;
  /**
   * The options to choose from, each mapped to a description of when it
   * applies, or `null` when the option itself says enough.
   */
  options: Record<string, ClassifierValue | null>;
}

/** Which of several options fits the state. */
export class ChoiceQuestion {
  instructions: ClassifierValue;
  options: Record<string, ClassifierValue | null>;

  constructor(options: ChoiceQuestionOptions) {
    this.instructions = options.instructions;
    this.options = options.options;
  }
}

export interface ScoreQuestionOptions {
  /** What is being rated. */
  instructions: ClassifierValue;
  /**
   * The levels of the scale in order, lowest first, each described in a few
   * words or as structured data. At least two.
   */
  levels: ClassifierValue[];
}

/** Where the state falls on an ordered scale. */
export class ScoreQuestion {
  instructions: ClassifierValue;
  levels: ClassifierValue[];

  constructor(options: ScoreQuestionOptions) {
    if (options.levels.length < 2) {
      throw new Error("ScoreQuestion levels should have at least 2 items");
    }
    this.instructions = options.instructions;
    this.levels = options.levels;
  }
}

export type ClassifierQuestion = YesNoQuestion | ChoiceQuestion | ScoreQuestion;

/** The image types every classifier that sees images accepts. */
export type ClassifierImageType = "image/png" | "image/jpeg" | "image/webp";

export interface ClassifierImageOptions {
  /** The encoded image: PNG, JPEG or WebP. */
  data: Uint8Array;
  /** The image's MIME type, read from `data` when not given. */
  contentType?: ClassifierImageType;
}

/** An encoded image the questions can look at, alongside the state. */
export class ClassifierImage {
  data: Uint8Array;
  contentType: ClassifierImageType;

  constructor(options: ClassifierImageOptions) {
    const contentType = options.contentType;
    // Upstream's pydantic Literal rejects any other given type.
    if (
      contentType != null &&
      contentType !== "image/png" &&
      contentType !== "image/jpeg" &&
      contentType !== "image/webp"
    ) {
      throw new Error(`ClassifierImage takes PNG, JPEG or WebP, got ${contentType}`);
    }
    this.data = options.data;
    this.contentType = contentType ?? ClassifierImage._contentType(options.data);
  }

  /**
   * Build an image from an image frame, such as a frame from the user's camera.
   *
   * Raw pixels are encoded as a JPEG. A frame whose format is already a MIME
   * type keeps its bytes.
   *
   * @param frame The image frame.
   * @returns The image.
   */
  static async fromFrame(frame: ImageRawFrame): Promise<ClassifierImage> {
    const [data, contentType] = await encodeImage(frame.image, frame.size, frame.format);
    return new ClassifierImage({ data, contentType: contentType as ClassifierImageType });
  }

  /**
   * The MIME type of the encoded image, or an error if it is not one
   * classifiers take.
   *
   * PORTING NOTE: upstream opens the image with Pillow; this reads the
   * format's signature bytes instead.
   */
  protected static _contentType(data: Uint8Array): ClassifierImageType {
    const contentType = sniffImageType(data);
    if (contentType === null) {
      throw new Error("ClassifierImage data is not an image");
    }
    if (
      contentType !== "image/png" &&
      contentType !== "image/jpeg" &&
      contentType !== "image/webp"
    ) {
      throw new Error(`ClassifierImage takes PNG, JPEG or WebP, got ${contentType}`);
    }
    return contentType;
  }

  toString(): string {
    return `ClassifierImage(content_type='${this.contentType}')`;
  }
}

function startsWith(data: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (data.length < offset + signature.length) {
    return false;
  }
  return signature.every((b, i) => data[offset + i] === b);
}

const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));

/** The MIME type of an encoded image read from its signature, or null if unknown. */
function sniffImageType(data: Uint8Array): string | null {
  if (startsWith(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(data, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(data, ascii("RIFF")) && startsWith(data, ascii("WEBP"), 8)) return "image/webp";
  if (startsWith(data, ascii("GIF87a")) || startsWith(data, ascii("GIF89a"))) return "image/gif";
  if (startsWith(data, ascii("BM"))) return "image/bmp";
  if (startsWith(data, [0x49, 0x49, 0x2a, 0x00]) || startsWith(data, [0x4d, 0x4d, 0x00, 0x2a])) {
    return "image/tiff";
  }
  if (startsWith(data, [0x00, 0x00, 0x01, 0x00])) return "image/x-icon";
  return null;
}

export interface ClassifierAudioOptions {
  /** The clip, as 16-bit mono PCM. */
  audio: Uint8Array;
  /** The clip's sample rate in Hz. */
  sampleRate: number;
}

/** A clip of audio the questions can hear, alongside the state. */
export class ClassifierAudio {
  audio: Uint8Array;
  sampleRate: number;

  constructor(options: ClassifierAudioOptions) {
    this.audio = options.audio;
    this.sampleRate = options.sampleRate;
  }

  /** How long the clip is, in seconds. */
  get durationSecs(): number {
    return this.audio.length / (2 * this.sampleRate);
  }

  toString(): string {
    return `ClassifierAudio(sample_rate=${this.sampleRate})`;
  }
}

export interface ClassifierFileOptions {
  /** The file's MIME type, such as `application/pdf` or `video/mp4`. */
  contentType: string;
  /** The file's bytes. One of `data` and `url` is required. */
  data?: Uint8Array | null;
  /** Where the file can be fetched from, for a classifier whose provider fetches files itself. */
  url?: string | null;
}

/** An encoded file the questions can look at, alongside the state, such as a PDF or a video. */
export class ClassifierFile {
  contentType: string;
  data: Uint8Array | null;
  url: string | null;

  /** @throws Error If the file has both data and a URL, or neither. */
  constructor(options: ClassifierFileOptions) {
    this.contentType = options.contentType;
    this.data = options.data ?? null;
    this.url = options.url ?? null;
    this._hasDataOrUrl();
  }

  /**
   * Build a file from a file frame, such as a file the user sent.
   *
   * @param frame The file frame, holding a base64 data URL or a URL.
   * @returns The file.
   */
  static fromFrame(frame: FileRawFrame): ClassifierFile {
    if (frame.type === "url") {
      return new ClassifierFile({ contentType: frame.format, url: frame.file });
    }
    return new ClassifierFile({
      contentType: frame.format,
      data: ClassifierFile._decode(frame.file),
    });
  }

  /** Throws (upstream's ValueError) if the file has both data and a URL or neither. */
  protected _hasDataOrUrl(): void {
    if ((this.data === null) === (this.url === null)) {
      throw new Error("ClassifierFile takes either data or a url");
    }
  }

  /** The bytes of a base64 data URL, or of plain base64. */
  protected static _decode(file: string): Uint8Array {
    if (file.startsWith("data:")) {
      const comma = file.indexOf(",");
      // Python's split(",", 1)[1] raises IndexError when there is no comma.
      if (comma < 0) {
        throw new Error("list index out of range");
      }
      return base64ToBytes(file.slice(comma + 1));
    }
    return base64ToBytes(file);
  }

  toString(): string {
    return `ClassifierFile(content_type='${this.contentType}', url=${this.url === null ? "None" : `'${this.url}'`})`;
  }
}

/** What can come with the state: an image, a clip of audio or a file. */
export type ClassifierInput = ClassifierImage | ClassifierAudio | ClassifierFile;

/**
 * Python's `format(x, ".2f")`. `toFixed` rounds an exact tie (0.125) up;
 * Python rounds it to even.
 */
function format2f(x: number): string {
  const scaled = x * 100;
  const floor = Math.floor(scaled);
  // An exact tie needs x * 8 to be an integer (x = n + 0.125, 0.375, ...).
  if (Number.isInteger(x * 8) && scaled - floor === 0.5 && floor % 2 === 0) {
    return (floor / 100).toFixed(2);
  }
  return x.toFixed(2);
}

/** Python's `format(x, "g")`: six significant digits, trailing zeros dropped. */
function formatG(x: number): string {
  if (!Number.isFinite(x)) return String(x);
  return String(Number(x.toPrecision(6)));
}

export interface YesNoResultOptions {
  /** How likely the answer is yes, from 0 to 1. */
  probability: number;
}

/** Answer to a `YesNoQuestion`. */
export class YesNoResult {
  probability: number;

  constructor(options: YesNoResultOptions) {
    this.probability = options.probability;
  }

  /**
   * Whether yes is the likelier answer.
   *
   * Callers that need more certainty than that compare `probability` with a
   * threshold of their own.
   */
  get isYes(): boolean {
    return this.probability >= 0.5;
  }
}

export interface ChoiceResultOptions {
  /** The option that fits best. */
  choice: string;
  /** How likely each option is, keyed by option. */
  probabilities: Record<string, number>;
  /** How sure the classifier is of `choice`, from 0 to 1. */
  confidence: number;
}

/** Answer to a `ChoiceQuestion`. */
export class ChoiceResult {
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;

  constructor(options: ChoiceResultOptions) {
    this.choice = options.choice;
    this.probabilities = options.probabilities;
    this.confidence = options.confidence;
  }
}

export interface ScoreLevelOptions {
  /** The level as the question gave it. */
  level: ClassifierValue;
  /** How likely the state is at this level, from 0 to 1. */
  probability: number;
}

/** One level of a `ScoreQuestion`'s scale and how likely it is. */
export class ScoreLevel {
  level: ClassifierValue;
  probability: number;

  constructor(options: ScoreLevelOptions) {
    this.level = options.level;
    this.probability = options.probability;
  }
}

export interface ScoreResultOptions {
  /**
   * Where the state falls on the scale, as a position from 0 (the first
   * level) to one less than the number of levels. It is the
   * probability-weighted position, so it may fall between two levels.
   */
  score: number;
  /** How likely each level is, in the question's order. */
  levels: ScoreLevel[];
  /** How sure the classifier is of `score`, from 0 to 1. */
  confidence: number;
}

/** Answer to a `ScoreQuestion`. */
export class ScoreResult {
  score: number;
  levels: ScoreLevel[];
  confidence: number;

  constructor(options: ScoreResultOptions) {
    this.score = options.score;
    this.levels = options.levels;
    this.confidence = options.confidence;
  }

  /**
   * How likely one level is.
   *
   * @param level The level as the question gave it.
   * @returns The level's probability.
   * @throws Error If the scale has no such level (upstream's KeyError).
   */
  probability(level: ClassifierValue): number {
    for (const item of this.levels) {
      if (deepEqual(item.level, level)) {
        return item.probability;
      }
    }
    throw new Error(`not a level of this scale: ${JSON.stringify(level)}`);
  }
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
  if (typeof a === "object" && typeof b === "object" && a !== null && b !== null) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return (
      ka.length === kb.length &&
      ka.every(
        (k) =>
          Object.hasOwn(b, k) &&
          deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
      )
    );
  }
  return false;
}

export type ClassifierResult = YesNoResult | ChoiceResult | ScoreResult;

/** Options for the questions-asking methods. */
export interface ClassifierAskOptions {
  /** Images, clips of audio and files that come with the state, of the kinds the classifier takes. */
  inputs?: readonly ClassifierInput[] | null;
}

export type BaseClassifierOptions = BaseObjectOptions;

/**
 * Answers typed questions about a state.
 *
 * Every question is about a `state`: plain text, or structured data such as
 * a transcript with speaker labels or a trimmed screen snapshot. `ask()`
 * answers any number of questions about one state, by name; the three typed
 * methods are built on it and take questions of one kind. Subclasses
 * implement `_ask()`.
 *
 * Questions can come with `inputs`: images, clips of audio and files. A
 * classifier says which it takes, in `supportsImages`, `supportsAudio` and
 * `fileTypes`, and refuses the rest. One that hears declares the clips it
 * accepts: from `minAudioSecs` to `maxAudioSecs` long, resampled to
 * `audioSampleRate` before `_ask()` gets them. A clip of another length is
 * refused. It also says how long a clip it answers best, in
 * `preferredAudioSecs`.
 *
 * An owner that runs inside a worker calls `setup()` with its task manager
 * before the first question, and `cleanup()` when it is done.
 *
 * Event handlers available:
 *
 * - on_metrics: Called after every call with its metrics, the time it took
 *   and, when the classifier knows it, the tokens it used. A classifier
 *   cannot push frames, so the owner is the one to put them in a
 *   `MetricsFrame`.
 *
 * @example
 * await this._classifier.setup(this.taskManager);
 *
 * this._classifier.eventHandler("on_metrics", async (classifier, data: MetricsData[]) => {
 *   await this.pushFrame(new MetricsFrame({ data }));
 * });
 */
export abstract class BaseClassifier extends BaseObject {
  protected _resampler: BaseAudioResampler;

  constructor(options: BaseClassifierOptions = {}) {
    super(options);
    this._resampler = createFileResampler();

    this._registerEventHandler("on_metrics");
  }

  /** The model that answers, named in the metrics. */
  get model(): string | null {
    return null;
  }

  /** Whether questions can come with images. */
  get supportsImages(): boolean {
    return false;
  }

  /** Whether questions can come with a clip of audio. */
  get supportsAudio(): boolean {
    return false;
  }

  /** The shortest clip the classifier accepts, in seconds. */
  get minAudioSecs(): number {
    return 0.0;
  }

  /** The longest clip the classifier accepts, in seconds, or null for no limit. */
  get maxAudioSecs(): number | null {
    return null;
  }

  /** How long a clip the classifier answers best, in seconds: its shortest by default. */
  get preferredAudioSecs(): number {
    return this.minAudioSecs;
  }

  /** The sample rate clips are resampled to, or null to keep their own. */
  get audioSampleRate(): number | null {
    return null;
  }

  /** The MIME types of the files questions can come with; none by default. */
  get fileTypes(): ReadonlySet<string> {
    return new Set<string>();
  }

  /**
   * Answer several questions about one state.
   *
   * @param state What the questions are about.
   * @param questions The questions, by name.
   * @param options `inputs`: images, clips of audio and files that come
   *   with the state, of the kinds the classifier takes.
   * @returns One result per question, by the same names, each of the type
   *   its question calls for.
   * @throws ClassifierError If the answers could not be produced, or not in
   *   time: every classifier answers or raises within a bound of its own, so
   *   a caller waiting on it is never left hanging. Also if an input is of a
   *   kind the classifier doesn't take, or a clip of a length it doesn't
   *   accept.
   */
  async ask(
    state: ClassifierValue,
    questions: Readonly<Record<string, ClassifierQuestion>>,
    options: ClassifierAskOptions = {},
  ): Promise<Record<string, ClassifierResult>> {
    const checked: ClassifierInput[] = [];
    for (const item of options.inputs ?? []) {
      checked.push(await this._check(item));
    }
    const started = monotonic();
    const [results, usage] = await this._ask(state, questions, checked);
    await this._callEventHandler("on_metrics", this._metrics(monotonic() - started, usage));
    return results;
  }

  /**
   * Ask whether the state meets each condition.
   *
   * @param state What the questions are about.
   * @param questions The questions, by name.
   * @param options `inputs`: images, clips of audio and files that come
   *   with the state, of the kinds the classifier takes.
   * @returns How likely each answer is yes, by the same names.
   * @throws ClassifierError If the answers could not be produced.
   */
  async yesNo(
    state: ClassifierValue,
    questions: Readonly<Record<string, YesNoQuestion>>,
    options: ClassifierAskOptions = {},
  ): Promise<Record<string, YesNoResult>> {
    return this._typed(await this.ask(state, questions, options), YesNoResult);
  }

  /**
   * Ask which option fits the state, for each question.
   *
   * @param state What the questions are about.
   * @param questions The questions, by name.
   * @param options `inputs`: images, clips of audio and files that come
   *   with the state, of the kinds the classifier takes.
   * @returns The option that fits and how likely each one is, by the same
   *   names.
   * @throws ClassifierError If the answers could not be produced.
   */
  async choice(
    state: ClassifierValue,
    questions: Readonly<Record<string, ChoiceQuestion>>,
    options: ClassifierAskOptions = {},
  ): Promise<Record<string, ChoiceResult>> {
    return this._typed(await this.ask(state, questions, options), ChoiceResult);
  }

  /**
   * Ask where the state falls on each scale.
   *
   * @param state What the questions are about.
   * @param questions The questions, by name.
   * @param options `inputs`: images, clips of audio and files that come
   *   with the state, of the kinds the classifier takes.
   * @returns The position on each scale and how likely each level is, by
   *   the same names.
   * @throws ClassifierError If the answers could not be produced.
   */
  async score(
    state: ClassifierValue,
    questions: Readonly<Record<string, ScoreQuestion>>,
    options: ClassifierAskOptions = {},
  ): Promise<Record<string, ScoreResult>> {
    return this._typed(await this.ask(state, questions, options), ScoreResult);
  }

  /**
   * Answer the questions, and say what tokens the call used if that is known.
   *
   * `inputs` holds only the kinds the classifier takes, each clip of an
   * accepted length and at `audioSampleRate`.
   */
  protected abstract _ask(
    state: ClassifierValue,
    questions: Readonly<Record<string, ClassifierQuestion>>,
    inputs?: readonly ClassifierInput[],
  ): Promise<[Record<string, ClassifierResult>, LLMTokenUsage | null]>;

  /** The input as `_ask()` gets it, or a ClassifierError if it isn't taken. */
  protected async _check(item: ClassifierInput): Promise<ClassifierInput> {
    if (item instanceof ClassifierAudio) {
      return await this._clip(item);
    }
    if (item instanceof ClassifierImage && !this.supportsImages) {
      throw new ClassifierError(`${this} cannot see images`);
    }
    if (item instanceof ClassifierFile && !this.fileTypes.has(item.contentType)) {
      throw new ClassifierError(`${this} doesn't take ${item.contentType} files`);
    }
    return item;
  }

  /** The clip at `audioSampleRate`, or a ClassifierError if it isn't accepted. */
  protected async _clip(audio: ClassifierAudio): Promise<ClassifierAudio> {
    if (!this.supportsAudio) {
      throw new ClassifierError(`${this} cannot hear audio`);
    }
    const duration = audio.durationSecs;
    if (duration < this.minAudioSecs) {
      throw new ClassifierError(
        `${this} needs at least ${formatG(this.minAudioSecs)}s of audio, got ${format2f(duration)}s`,
      );
    }
    const maxAudioSecs = this.maxAudioSecs;
    if (maxAudioSecs !== null && duration > maxAudioSecs) {
      throw new ClassifierError(
        `${this} takes at most ${formatG(maxAudioSecs)}s of audio, got ${format2f(duration)}s`,
      );
    }
    const audioSampleRate = this.audioSampleRate;
    if (audioSampleRate && audio.sampleRate !== audioSampleRate) {
      const resampled = await this._resampler.resample(
        audio.audio,
        audio.sampleRate,
        audioSampleRate,
      );
      audio = new ClassifierAudio({ audio: resampled, sampleRate: audioSampleRate });
    }
    return audio;
  }

  protected _metrics(seconds: number, usage: LLMTokenUsage | null): MetricsData[] {
    const data: MetricsData[] = [
      new ProcessingMetricsData({ processor: this.name, model: this.model, value: seconds }),
    ];
    if (usage) {
      data.push(new LLMUsageMetricsData({ processor: this.name, model: this.model, value: usage }));
    }
    return data;
  }

  protected _typed<R extends ClassifierResult>(
    results: Record<string, ClassifierResult>,
    resultType: new (...args: never[]) => R,
  ): Record<string, R> {
    const typed: Record<string, R> = {};
    for (const [name, result] of Object.entries(results)) {
      if (!(result instanceof resultType)) {
        throw new ClassifierError(
          `expected a ${resultType.name} for '${name}', got ${(result as object).constructor.name}`,
        );
      }
      typed[name] = result;
    }
    return typed;
  }
}
