// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/expressive/processors/tone_reader.py

/**
 * The processor that reads how each user turn was meant with Pipecat Tone, and its source.
 *
 * PORTING NOTES:
 * - Upstream defaults `revision` to `TONE_REVISION` from `pipecat.classifiers.tone.model`.
 *   That model lives outside core, so an unset `revision` is passed on unset and
 *   `PipecatToneClassifier` applies the same default.
 */

import type { ClassifierQuestion } from "../../classifiers/base_classifier.ts";
import {
  PipecatToneClassifier,
  type PipecatToneReaderModelOpener,
} from "../../classifiers/tone/classifier.ts";
import type { FrameProcessorOptions } from "../../processors/frame_processor.ts";
import { PerceptionQuestion, PerceptionReader, PerceptionSource } from "./perception_reader.ts";

const _EMOTION =
  "The feeling the words show. Read from the words alone, so neutral means they show no " +
  "strong feeling, not that the user feels none: go by what they say.";
const _SARCASM =
  "The chance the turn is sarcastic, from 0 to 1. Read the emotion together with it: " +
  "a sarcastic turn can read happy.";

/** The weights to load. */
export type PipecatTonePrecision = "fp16" | "fp32";

export interface PipecatToneSourceOptions {
  /** The model's release on Hugging Face, such as `"reader-rc2"`. Defaults to `TONE_REVISION`. */
  revision?: string;
  /**
   * A folder to load the model from instead of downloading one, laid out as a
   * release's `reader`. `revision` is then unused.
   */
  modelDir?: string | null;
  /** The weights to load: `"fp16"` or `"fp32"`. */
  precision?: PipecatTonePrecision;
  /** The CPU threads for one read. */
  threads?: number;
  /** Seconds a transcription waits for its reading, 0.5 by default. */
  timeout?: number | null;
  /** pipedog only: opens the model, see `PipecatToneClassifierOptions.openModel`. */
  openModel?: PipecatToneReaderModelOpener;
}

/**
 * Pipecat Tone as one of a `PerceptionReader`'s sources.
 *
 * Reads each final transcription, with the bot's reply before it, and
 * reports the turn's `emotion`, its two likeliest labels with their
 * confidences, and its `sarcasm`, the chance it's sarcastic. Give it to a
 * reader beside the sources of other classifiers, such as one that hears the
 * user's audio. Another source's signal needs a name other than these two.
 *
 * @example
 * const reader = new PerceptionReader({ sources: [new PipecatToneSource(), hume] });
 */
export class PipecatToneSource extends PerceptionSource {
  protected _tone: PipecatToneClassifier;

  constructor(options: PipecatToneSourceOptions = {}) {
    const tone = new PipecatToneClassifier({
      revision: options.revision,
      modelDir: options.modelDir ?? null,
      precision: options.precision ?? "fp16",
      threads: options.threads ?? 4,
      openModel: options.openModel,
    });
    // Tone's questions come from its model once it's loaded: see `questions`.
    super({ classifier: tone, questions: {}, timeout: options.timeout ?? null });
    this._tone = tone;
  }

  /**
   * Tone's emotion and sarcasm questions, with the loaded model's options.
   *
   * @throws ClassifierError If the model isn't loaded yet.
   */
  override get questions(): Record<string, PerceptionQuestion> {
    const tone: Record<string, ClassifierQuestion> = this._tone.questions;
    return {
      emotion: new PerceptionQuestion({
        question: tone.emotion as ClassifierQuestion,
        description: _EMOTION,
      }),
      sarcasm: new PerceptionQuestion({
        question: tone.sarcasm as ClassifierQuestion,
        description: _SARCASM,
      }),
    };
  }

  /** Tone's signals, `emotion` and `sarcasm`, named before the model loads. */
  override get names(): string[] {
    return ["emotion", "sarcasm"];
  }
}

export interface PipecatToneReaderOptions extends FrameProcessorOptions, PipecatToneSourceOptions {
  /**
   * Whether the reader's reading replaces the one a transcription carries,
   * such as the STT service's, instead of being added to it.
   */
  replacePerception?: boolean;
}

/**
 * Reads how each user turn was meant with Pipecat Tone.
 *
 * Goes between the STT service and the user aggregator. Each final
 * transcription is read, with the bot's reply before it, and the reading is
 * added to its `perception`: the turn's `emotion`, its two likeliest labels
 * with their confidences, and its `sarcasm`, the chance it's sarcastic.
 * The read runs off the event loop, and the transcription waits for it, a
 * few milliseconds. It's a `PerceptionReader` whose one source is a
 * `PipecatToneSource`.
 *
 * The model loads while the pipeline is set up, once a process, and every
 * reader shares it. The first load downloads it from Hugging Face, which holds
 * the pipeline's start, so download it ahead, such as when building the
 * image. A model that can't be loaded is reported as an error that leaves the
 * reader unusable, and transcriptions pass through unread.
 *
 * Part of expressive conversation (alpha): turn it on with
 * `new PipelineParams({ enableExpressiveConversation: true })` for the LLM to
 * read the turns.
 *
 * @example
 * const pipeline = new Pipeline([transport.input(), stt, new PipecatToneReader(), userAggregator, llm]);
 */
export class PipecatToneReader extends PerceptionReader {
  constructor(options: PipecatToneReaderOptions = {}) {
    const { revision, modelDir, precision, threads, timeout, openModel, ...rest } = options;
    const tone = new PipecatToneSource({
      revision,
      modelDir,
      precision,
      threads,
      timeout,
      openModel,
    });
    super({ ...rest, sources: [tone] });
  }
}
