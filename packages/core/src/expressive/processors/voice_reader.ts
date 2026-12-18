// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/expressive/processors/voice_reader.py

/**
 * The processor that hears how each user turn sounded with Pipecat Voice Reader, and its source.
 *
 * PORTING NOTES:
 * - Upstream defaults `revision` to `VOICE_REVISION` from `pipecat.classifiers.voice.model`.
 *   That model lives outside core, so an unset `revision` is passed on unset and
 *   `PipecatVoiceClassifier` applies the same default.
 */

import type { ClassifierQuestion } from "../../classifiers/base_classifier.ts";
import {
  PipecatVoiceClassifier,
  type PipecatVoiceReaderModelOpener,
} from "../../classifiers/voice/classifier.ts";
import type { FrameProcessorOptions } from "../../processors/frame_processor.ts";
import { PerceptionQuestion, PerceptionReader, PerceptionSource } from "./perception_reader.ts";

const _TONE =
  "How the user's voice sounds, from the audio alone, not the words: positive (warm, bright, " +
  "pleased), neutral, sad (low, deflated), frustrated (tense, irritated, clipped). Read it " +
  "with the emotion the words show.";
const _AROUSAL =
  "How activated the voice sounds, from 0 (flat, low energy) to 1 (highly animated).";
const _LAUGHTER = "The chance the turn has laughter in it, from 0 to 1.";
const _SPEECH_RATE =
  "Speaking rate in syllables per second; relaxed conversation is about 4, slow deliberate " +
  "speech under 3.";
const _SARCASM_VOICE =
  "The chance the delivery alone sounds sarcastic, from 0 to 1: flat or drawn-out while the " +
  "words are bright, or a mock-cheerful lift. Weak on its own: weigh it with sarcasm from the " +
  "words, and act when both point the same way or the words are plainly positive while the " +
  "voice is flat or frustrated.";
const _SAD =
  "How many listeners would hear sadness in the delivery, from 0 to 1, from the audio alone: " +
  "0.5 means about half of them. Most turns read near 0. A graded cue for one turn, not a " +
  "diagnosis: quiet speech can raise it, so read it with the words and the turns before.";

/** The model's size. */
export type PipecatVoiceVariant = "base" | "tiny";

/** The weights to load. */
export type PipecatVoicePrecision = "int8" | "fp32";

export interface PipecatVoiceSourceOptions {
  /**
   * The model's size: `"base"` reads tone and sadness best, and `"tiny"` costs
   * about half the CPU.
   */
  variant?: PipecatVoiceVariant;
  /**
   * The model's release on Hugging Face, such as `"rc6"`. By default the one
   * this version of Pipecat was tested with (`VOICE_REVISION`). `"main"`
   * follows the latest.
   */
  revision?: string;
  /**
   * A folder to load the model from instead of downloading one, laid out as
   * one of a release's variants. `variant` and `revision` are then unused.
   */
  modelDir?: string | null;
  /** The weights to load: `"int8"` or `"fp32"`. */
  precision?: PipecatVoicePrecision;
  /** The CPU threads for one read. */
  threads?: number;
  /** Whether to also report `sad`, the chance a listener would hear sadness in the turn. */
  sad?: boolean;
  /**
   * Seconds a transcription waits for its reading after the user stops
   * speaking, 2 by default.
   */
  timeout?: number | null;
  /** pipedog only: opens the model, see `PipecatVoiceClassifierOptions.openModel`. */
  openModel?: PipecatVoiceReaderModelOpener;
}

/**
 * Pipecat Voice Reader as one of a `PerceptionReader`'s sources.
 *
 * Hears the user's speech each time they stop and reports how it sounded:
 * their `tone` of voice, its two likeliest labels with their confidences,
 * the voice's `arousal`, the chance of `laughter`, their `speech_rate`
 * in syllables per second and `sarcasm_voice`, the chance the delivery
 * sounds sarcastic. The model's sarcasm is reported as `sarcasm_voice` so
 * it can go beside a source that reads the words, such as
 * `PipecatToneSource`, which reports a `sarcasm` of its own. Another
 * source's signal needs a name other than these.
 *
 * The reader needs the user's audio and the VAD's frames, so the pipeline
 * needs a VAD.
 *
 * @example
 * const reader = new PerceptionReader({
 *   sources: [new PipecatToneSource(), new PipecatVoiceSource()],
 * });
 */
export class PipecatVoiceSource extends PerceptionSource {
  constructor(options: PipecatVoiceSourceOptions = {}) {
    const voice = new PipecatVoiceClassifier({
      variant: options.variant ?? "base",
      revision: options.revision,
      modelDir: options.modelDir ?? null,
      precision: options.precision ?? "int8",
      threads: options.threads ?? 2,
      openModel: options.openModel,
    });
    const asked: Record<string, ClassifierQuestion> = voice.questions;
    const question = (name: string) => asked[name] as ClassifierQuestion;
    const questions: Record<string, PerceptionQuestion> = {
      tone: new PerceptionQuestion({ question: question("tone"), description: _TONE }),
      arousal: new PerceptionQuestion({ question: question("arousal"), description: _AROUSAL }),
      laughter: new PerceptionQuestion({ question: question("laughter"), description: _LAUGHTER }),
      speech_rate: new PerceptionQuestion({
        question: question("speech_rate"),
        description: _SPEECH_RATE,
      }),
      sarcasm_voice: new PerceptionQuestion({
        question: question("sarcasm"),
        description: _SARCASM_VOICE,
      }),
    };
    if (options.sad) {
      questions.sad = new PerceptionQuestion({ question: question("sad"), description: _SAD });
    }
    super({ classifier: voice, questions, timeout: options.timeout ?? null });
  }
}

export interface PipecatVoiceReaderOptions
  extends FrameProcessorOptions,
    PipecatVoiceSourceOptions {
  /**
   * Whether the reader's reading replaces the one a transcription carries,
   * such as the STT service's, instead of being added to it.
   */
  replacePerception?: boolean;
}

/**
 * Hears how each user turn sounded with Pipecat Voice Reader.
 *
 * Goes between the STT service and the user aggregator, in a pipeline with a
 * VAD. Each time the user stops speaking, their speech is heard, up to its
 * last 8 seconds, and the reading goes in the `perception` of its
 * transcriptions: the user's `tone` of voice, its two likeliest labels
 * with their confidences, the voice's `arousal`, the chance of
 * `laughter`, their `speech_rate` and `sarcasm_voice`, the chance the
 * delivery sounds sarcastic. The read runs off the event loop, and the
 * transcriptions wait for it, about a tenth of a second. Speech shorter than
 * 0.8 seconds isn't read. It's a `PerceptionReader` whose one source is a
 * `PipecatVoiceSource`.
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
 * const pipeline = new Pipeline([transport.input(), stt, new PipecatVoiceReader(), userAggregator, llm]);
 */
export class PipecatVoiceReader extends PerceptionReader {
  constructor(options: PipecatVoiceReaderOptions = {}) {
    const { variant, revision, modelDir, precision, threads, sad, timeout, openModel, ...rest } =
      options;
    const voice = new PipecatVoiceSource({
      variant,
      revision,
      modelDir,
      precision,
      threads,
      sad,
      timeout,
      openModel,
    });
    super({ ...rest, sources: [voice] });
  }
}
