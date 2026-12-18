// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/expressive/processors/perception_reader.py

/**
 * The processor that reads how each user turn was said by asking classifiers.
 *
 * PORTING NOTES:
 * - Sources are Map keys (upstream keys dicts by the source object), so they are
 *   compared by identity, as upstream's default `__hash__` does.
 * - `_SPEECH_END_WAIT_SECS` is read through the reader's `_speechEndWaitSecs`, so a
 *   test can shorten it on one reader where upstream monkeypatches the module.
 */

import {
  currentTask,
  Event,
  monotonic,
  sleep,
  type Task,
  TimeoutError,
  wait,
  waitFor,
} from "@pipedog/asyncio";
import { SpeechSegmentBuffer } from "../../audio/speech_segment_buffer.ts";
import {
  type BaseClassifier,
  ChoiceQuestion,
  ChoiceResult,
  ClassifierAudio,
  ClassifierError,
  type ClassifierQuestion,
  type ClassifierResult,
  ScoreResult,
  type YesNoResult,
} from "../../classifiers/base_classifier.ts";
import {
  BotStoppedSpeakingFrame,
  EndFrame,
  type Frame,
  InputAudioRawFrame,
  LLMContextAssistantTurnFrame,
  MetricsFrame,
  PerceptionFrame,
  PerceptionMetadataFrame,
  STTMetadataFrame,
  StartFrame,
  TranscriptionFrame,
  UserMuteStartedFrame,
  UserMuteStoppedFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "../../frames/frames.ts";
import type { MetricsData } from "../../metrics/metrics.ts";
import {
  FrameDirection,
  FrameProcessor,
  type FrameProcessorOptions,
  type FrameProcessorSetup,
} from "../../processors/frame_processor.ts";
import { ValidationError } from "../../processors/frameworks/rtvi/models.ts";
import { logger } from "../../utils/logger.ts";
import { isSpace } from "../../utils/text/alnum_utils.ts";
import {
  mergePerception,
  PerceptionCapabilities,
  PerceptionSignal,
  PerceptionTerm,
} from "../perception.ts";

/** Characters a signal's name can't have, besides whitespace. */
const _SIGNAL_NAME_FORBIDDEN = "=,[]()";

/**
 * The longest a transcription waits for the user to stop speaking, in seconds:
 * as long as the user aggregator keeps a turn open without user activity by
 * default (`user_turn_stop_timeout`).
 */
export const _SPEECH_END_WAIT_SECS = 5.0;

export interface PerceptionQuestionOptions {
  /**
   * What the classifier is asked. A choice is reported as its likeliest
   * options, a yes/no as its probability and a score as its position on the
   * scale.
   */
  question: ClassifierQuestion;
  /** A short line telling the LLM how to read the signal, such as its range, or empty. */
  description?: string;
  /** The most options a choice reports, likeliest first. At least 1. */
  maxLabels?: number;
}

/** One signal a `PerceptionReader` reports, and the question it asks for it. */
export class PerceptionQuestion {
  /** What the classifier is asked. */
  question: ClassifierQuestion;
  /** A short line telling the LLM how to read the signal, or empty. */
  description: string;
  /** The most options a choice reports, likeliest first. */
  maxLabels: number;

  constructor(options: PerceptionQuestionOptions) {
    const maxLabels = options.maxLabels ?? 2;
    // Validated as pydantic's Field(ge=1) does.
    if (!(maxLabels >= 1)) {
      throw new ValidationError("PerceptionQuestion", [
        { loc: ["max_labels"], msg: "Input should be greater than or equal to 1" },
      ]);
    }
    this.question = options.question;
    this.description = options.description ?? "";
    this.maxLabels = maxLabels;
  }
}

export interface PerceptionSourceOptions {
  /** What answers the questions about each turn. */
  classifier: BaseClassifier;
  /** The questions, by the name of the signal each reports. */
  questions: Readonly<Record<string, PerceptionQuestion>>;
  /**
   * Seconds a transcription waits for the classifier's answers. By default 0.5
   * for a text classifier, counted from when the transcription arrives, and 2
   * for an audio classifier, counted from when the user stops speaking.
   */
  timeout?: number | null;
}

/**
 * One classifier a `PerceptionReader` asks, and the questions it's asked.
 *
 * A reader with several sources asks each one about the same turn and writes
 * their answers in one reading, so a signal's name belongs to one source. The
 * classifier says how its source reads: a text classifier reads each final
 * transcription, and one that can hear, as its `supportsAudio` says, hears
 * the user's audio.
 *
 * A classifier whose questions aren't known until it's set up gets a subclass
 * that overrides `questions`, and `names` to name its signals before then.
 *
 * @example
 * const hume = new PerceptionSource({
 *   classifier: new HumeAudioClassifier({ apiKey: process.env.HUME_API_KEY }),
 *   questions: {
 *     hesitation: new PerceptionQuestion({
 *       question: new YesNoQuestion({ instructions: "Does the speaker sound unsure?" }),
 *       description: "The chance the user sounded unsure, from 0 to 1.",
 *     }),
 *   },
 * });
 */
export class PerceptionSource {
  protected _classifier: BaseClassifier;
  protected _questions: Record<string, PerceptionQuestion>;
  protected _timeout: number;

  /**
   * Initialize the source.
   *
   * @throws Error If a name can't be written in a reading.
   */
  constructor(options: PerceptionSourceOptions) {
    for (const name of Object.keys(options.questions)) {
      if (!_isSignalName(name)) {
        throw new Error(`${_pyStrRepr(name)} can't name a signal: it has a space or one of =,[]()`);
      }
    }
    this._classifier = options.classifier;
    this._questions = { ...options.questions };
    this._timeout = options.timeout ?? (options.classifier.supportsAudio ? 2.0 : 0.5);
  }

  /** The classifier that answers the questions. */
  get classifier(): BaseClassifier {
    return this._classifier;
  }

  /** The questions asked about each turn, by the name of the signal each reports. */
  get questions(): Record<string, PerceptionQuestion> {
    return this._questions;
  }

  /** The names of the signals the source reports, known before it's set up. */
  get names(): string[] {
    return Object.keys(this.questions);
  }

  /** Seconds a transcription waits for the classifier's answers. */
  get timeout(): number {
    return this._timeout;
  }
}

export interface PerceptionReaderOptions extends FrameProcessorOptions {
  /** The classifiers to ask, each with its questions and its timeout. */
  sources: readonly PerceptionSource[];
  /**
   * Whether the reader's reading replaces the one a transcription carries,
   * such as the STT service's, instead of being added to it.
   */
  replacePerception?: boolean;
}

/** A source's read of a turn: its signals, or null when its classifier failed or it was superseded. */
type Read = Task<PerceptionSignal[] | null | undefined>;

/** What each source read in a turn: its signals, or null when it read nothing. */
type Readings = Map<PerceptionSource, PerceptionSignal[] | null>;

/**
 * Reads how each user turn was said by asking classifiers.
 *
 * Goes between the STT service and the user aggregator. Each final
 * transcription gets the classifiers' answers as its `perception`, one
 * signal per question, named after it. Every classifier's reading is also
 * broadcast in a `PerceptionFrame` as soon as it's made, and the signals are
 * declared at start in a `PerceptionMetadataFrame`.
 *
 * A text classifier reads each final transcription, with the bot's reply
 * before it. A classifier that can hear, as its `supportsAudio` says, hears
 * the user's speech each time they stop: the latest, topped up with the end
 * of what they said before it since the bot last spoke when that's shorter
 * than the classifier answers best. It hears one clip at a time, and of the
 * clips that come while it's busy, only the newest. The transcriptions of
 * that speech wait for its answers, up to its source's `timeout` after the
 * user stopped.
 *
 * A reader asks each of its `sources`, a classifier with its own questions,
 * about the same turn, all at once, and their signals go in the turn's one
 * reading, in the sources' order. A transcription goes on once every source
 * has read it or run out of time. A source that's late or whose classifier
 * fails leaves its signals out, and a transcription none of them read passes
 * unread. A classifier that can't be set up leaves the reader unusable.
 *
 * A transcription that already carries a reading, such as the STT service's,
 * gets the reader's added to it, and the reader declares the signals declared
 * before it together with its own. With `replacePerception`, the reader's
 * reading replaces the one the transcription carries instead.
 *
 * Part of expressive conversation (alpha): turn it on with
 * `new PipelineParams({ enableExpressiveConversation: true })` for the LLM to
 * read the turns.
 *
 * @example
 * const reader = new PerceptionReader({
 *   sources: [
 *     new PerceptionSource({
 *       classifier: new JevClassifier({ apiKey: process.env.TYPESAFE_API_KEY }),
 *       questions: {
 *         frustration: new PerceptionQuestion({
 *           question: new YesNoQuestion({ instructions: "Is the user frustrated?" }),
 *           description: "The chance the user is frustrated, from 0 to 1.",
 *         }),
 *       },
 *     }),
 *   ],
 * });
 *
 * const pipeline = new Pipeline([transport.input(), stt, reader, userAggregator, llm]);
 *
 * @example
 * // A reader that reads each turn's words and hears its audio.
 * const reader = new PerceptionReader({
 *   sources: [
 *     new PipecatToneSource(),
 *     new PerceptionSource({
 *       classifier: new HumeAudioClassifier({ apiKey: process.env.HUME_API_KEY }),
 *       questions: {
 *         hesitation: new PerceptionQuestion({
 *           question: new YesNoQuestion({ instructions: "Does the speaker sound unsure?" }),
 *           description: "The chance the user sounded unsure, from 0 to 1.",
 *         }),
 *       },
 *     }),
 *   ],
 * });
 */
export class PerceptionReader extends FrameProcessor {
  // Who to ask: the sources that read transcriptions, and the ones that hear.
  protected _sources: PerceptionSource[];
  protected _textSources: PerceptionSource[];
  protected _audioSources: PerceptionSource[];
  // Whether the reader's reading replaces the one a transcription
  // carries, and the signals declared before the reader, which its
  // transcriptions can carry too.
  protected _replacePerception: boolean;
  protected _declaredBefore: PerceptionCapabilities | null;
  // The bot's last reply, which the user's turn is read against.
  protected _previous: string | null;
  // For the sources that hear: the user's recent speech, their reads of
  // the clips that end with the user's latest speech, and each one's
  // latest read, which its next one waits for.
  protected _audio: _RecentSpeech;
  protected _clipReads: _Reads | null;
  protected _clipTasks: Map<PerceptionSource, Read>;
  // Transcriptions held until their speech is read, and the task that
  // pushes them on once the STT's latency has passed.
  protected _held: _HeldTranscription[];
  protected _releaseTask: Task<unknown> | null;
  protected _sttLatency: number;
  // Every read still running.
  protected _reads: Set<Read>;
  /** The longest a transcription waits for the user to stop speaking, in seconds. */
  protected _speechEndWaitSecs: number = _SPEECH_END_WAIT_SECS;

  /**
   * Initialize the processor.
   *
   * @throws Error If there are no sources, or if two report the same signal
   *   or ask the same classifier.
   */
  constructor(options: PerceptionReaderOptions) {
    super(options);
    const sources = options.sources;
    if (!sources || sources.length === 0) {
      throw new Error(`${this} needs at least one source`);
    }
    if (new Set(sources.map((source) => source.classifier)).size < sources.length) {
      throw new Error(`${this}: a classifier goes in one source, with all its questions`);
    }
    const names = sources.flatMap((source) => source.names);
    const clash = names.find((name) => names.filter((n) => n === name).length > 1);
    if (clash !== undefined) {
      throw new Error(
        `${this}: two sources report ${_pyStrRepr(clash)}, and a reading has one signal of a name`,
      );
    }
    this._sources = [...sources];
    this._textSources = this._sources.filter((s) => !s.classifier.supportsAudio);
    this._audioSources = this._sources.filter((s) => s.classifier.supportsAudio);
    this._replacePerception = options.replacePerception ?? false;
    this._declaredBefore = null;
    this._previous = null;
    this._audio = new _RecentSpeech(this._audioSources.map((source) => source.classifier));
    this._clipReads = null;
    this._clipTasks = new Map();
    this._held = [];
    this._releaseTask = null;
    this._sttLatency = 0.0;
    this._reads = new Set();
    for (const source of this._sources) {
      source.classifier.addEventHandler("on_metrics", (classifier, data) =>
        this._onClassifierMetrics(classifier as BaseClassifier, data as MetricsData[]),
      );
    }
  }

  /** The classifiers asked about each turn, each with its questions. */
  get sources(): PerceptionSource[] {
    return [...this._sources];
  }

  /**
   * Set up the processor and its classifiers.
   *
   * @param setup Configuration object containing setup parameters.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    this._audio.setSampleRate(setup.audioInSampleRate);
    try {
      for (const source of this._sources) {
        await source.classifier.setup(this.taskManager);
      }
    } catch (e) {
      if (!(e instanceof ClassifierError)) throw e;
      await this.pushError(`${this}: ${e.message}`, { exception: e, forceTreatAsPermanent: true });
    }
  }

  /** Clean up the processor and its classifiers. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    if (this._releaseTask) {
      await this.cancelTask(this._releaseTask);
    }
    for (const read of [...this._reads]) {
      await this.cancelTask(read);
    }
    this._clipReads = null;
    for (const source of this._sources) {
      await source.classifier.cleanup();
    }
  }

  /**
   * Read the user's turns, and keep the bot's replies to read them against.
   *
   * @param frame The frame to process.
   * @param direction The direction of frame processing.
   */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);

    if (frame instanceof InputAudioRawFrame) {
      await this._handleAudio(frame);
      await this.pushFrame(frame, direction);
    } else if (frame instanceof StartFrame) {
      // The declaration follows the StartFrame, which must reach every
      // processor before anything else.
      await this.pushFrame(frame, direction);
      await this._declareSignals();
    } else if (frame instanceof EndFrame) {
      // The transcriptions held go on before the pipeline ends.
      if (this._releaseTask) {
        await this._releaseTask;
      }
      await this.pushFrame(frame, direction);
    } else if (frame instanceof TranscriptionFrame && this._holds(frame)) {
      // Pushed on with the reading once the user's speech is over.
      await this._holdTranscription(frame);
    } else if (frame instanceof TranscriptionFrame) {
      await this._handleTranscription(frame);
      await this.pushFrame(frame, direction);
    } else if (
      frame instanceof PerceptionMetadataFrame &&
      direction === FrameDirection.DOWNSTREAM
    ) {
      // Declared again with the reader's signals, which its transcriptions carry too.
      await this._handlePerceptionMetadata(frame);
      await this._declareSignals();
    } else if (frame instanceof STTMetadataFrame) {
      await this._handleSttMetadata(frame);
      await this.pushFrame(frame, direction);
    } else if (frame instanceof VADUserStartedSpeakingFrame) {
      await this._handleVadUserStartedSpeaking(frame);
      await this.pushFrame(frame, direction);
    } else if (frame instanceof VADUserStoppedSpeakingFrame) {
      await this._handleVadUserStoppedSpeaking(frame);
      await this.pushFrame(frame, direction);
    } else if (frame instanceof UserMuteStartedFrame || frame instanceof UserMuteStoppedFrame) {
      await this._handleMute(frame);
      await this.pushFrame(frame, direction);
    } else if (frame instanceof BotStoppedSpeakingFrame) {
      await this._handleBotStoppedSpeaking(frame);
      await this.pushFrame(frame, direction);
    } else if (frame instanceof LLMContextAssistantTurnFrame) {
      await this._handleAssistantTurn(frame);
      await this.pushFrame(frame, direction);
    } else {
      await this.pushFrame(frame, direction);
    }
  }

  protected async _handleAudio(frame: InputAudioRawFrame): Promise<void> {
    if (this._audioSources.length > 0) {
      this._audio.append(frame.audio);
    }
  }

  /** Whether the transcription waits for an audio reading. */
  protected _holds(frame: TranscriptionFrame): boolean {
    return this._audioSources.length > 0 && _hasWords(frame.text) && this.isUsable;
  }

  protected async _holdTranscription(frame: TranscriptionFrame): Promise<void> {
    // The text sources read it while it waits for its speech to be heard.
    this._held.push(new _HeldTranscription(frame, this._readText(frame.text)));
    if (!this._releaseTask) {
      this._releaseTask = this.createTask(
        () => this._releaseTranscriptions(),
        "_releaseTranscriptions",
      );
    }
  }

  protected async _handleTranscription(frame: TranscriptionFrame): Promise<void> {
    if (_hasWords(frame.text) && this.isUsable) {
      const reading = this._reading(await this._wait(this._readText(frame.text)));
      this._setReading(frame, reading);
    }
  }

  protected async _handlePerceptionMetadata(frame: PerceptionMetadataFrame): Promise<void> {
    this._declaredBefore = frame.perception;
  }

  protected async _handleSttMetadata(frame: STTMetadataFrame): Promise<void> {
    this._sttLatency = frame.ttfsP99Latency;
    // Transcriptions held for an audio reading reach the user aggregator up
    // to the longest timeout later than the STT sends them, so the stop
    // strategies wait that much longer.
    if (this._audioSources.length > 0 && this.isUsable) {
      frame.ttfsP99Latency += Math.max(...this._sources.map((source) => source.timeout));
    }
  }

  protected async _handleVadUserStartedSpeaking(
    _frame: VADUserStartedSpeakingFrame,
  ): Promise<void> {
    this._audio.start();
  }

  protected async _handleVadUserStoppedSpeaking(frame: VADUserStoppedSpeakingFrame): Promise<void> {
    this._audio.stop(frame.stopSecs);
    if (this._audioSources.length > 0 && this.isUsable) {
      this._readSpeech();
    }
  }

  protected async _handleMute(frame: UserMuteStartedFrame | UserMuteStoppedFrame): Promise<void> {
    const muted = frame instanceof UserMuteStartedFrame;
    this._audio.mute(muted);
    if (muted) {
      await this._cancelClipReads();
    }
  }

  protected async _handleBotStoppedSpeaking(_frame: BotStoppedSpeakingFrame): Promise<void> {
    this._audio.botStoppedSpeaking();
  }

  protected async _handleAssistantTurn(frame: LLMContextAssistantTurnFrame): Promise<void> {
    this._previous = frame.text;
  }

  /** Push the signals the reader's transcriptions can carry, if any. */
  protected async _declareSignals(): Promise<void> {
    const capabilities = this._capabilities();
    if (capabilities.signals.length > 0) {
      await this.pushFrame(
        new PerceptionMetadataFrame({ serviceName: this.name, perception: capabilities }),
      );
    }
  }

  /** The signals declared before the reader, and its sources' when it can report them. */
  protected _capabilities(): PerceptionCapabilities {
    const own = new PerceptionCapabilities();
    if (this.isUsable) {
      own.signals = this._sources.flatMap((source) =>
        Object.entries(source.questions).map(
          ([name, question]) =>
            new PerceptionTerm({
              name,
              description: question.description,
              labels: this._labels(question.question),
            }),
        ),
      );
    }
    return this._declaredBefore ? this._declaredBefore.merge(own) : own;
  }

  /** The labels a signal can report: a choice's options, or none. */
  protected _labels(question: ClassifierQuestion): string[] {
    return question instanceof ChoiceQuestion ? Object.keys(question.options) : [];
  }

  /** Start each text source's read of a transcription, with the bot's reply before it. */
  protected _readText(text: string): _Reads {
    const state: Record<string, unknown> = this._previous
      ? { assistant: this._previous, user: text }
      : { user: text };
    const reads = new Map<PerceptionSource, Read>();
    for (const source of this._textSources) {
      reads.set(
        source,
        this._startRead(() => this._read(source, state), "_read"),
      );
    }
    return new _Reads(monotonic(), reads);
  }

  /** Start each audio source's read of the clip that ends with the speech just finished. */
  protected _readSpeech(): void {
    this._clipReads = null;
    const endedAt = this._audio.endedAt;
    if (endedAt === null) {
      return;
    }
    const state: Record<string, unknown> = this._previous ? { assistant: this._previous } : {};
    const reads = new Map<PerceptionSource, Read>();
    for (const source of this._audioSources) {
      // Each classifier takes clips of its own lengths.
      const clip = this._audio.clip(source.classifier);
      if (clip) {
        logger.debug(
          `${this}: ${source.classifier} is reading ${clip.durationSecs.toFixed(1)}s ` +
            "of the user's audio",
        );
        reads.set(source, this._readClip(source, state, clip));
      }
    }
    if (reads.size > 0) {
      this._clipReads = new _Reads(endedAt, reads);
    }
  }

  /** Start a source's read of a clip, which asks once the source's earlier read is done. */
  protected _readClip(
    source: PerceptionSource,
    state: Record<string, unknown>,
    clip: ClassifierAudio,
  ): Read {
    const earlier = this._clipTasks.get(source) ?? null;
    const read = this._startRead(
      () => this._readInTurn(earlier, source, state, clip),
      "_readInTurn",
    );
    this._clipTasks.set(source, read);
    return read;
  }

  /**
   * A source's reading of a clip after its earlier read, or null if a newer clip came first.
   *
   * A classifier that hears is asked about one clip at a time, as Hume's
   * Audio Decisions asks of live audio, and of the clips that came while it
   * was busy, only about the newest.
   */
  protected async _readInTurn(
    earlier: Read | null,
    source: PerceptionSource,
    state: Record<string, unknown>,
    clip: ClassifierAudio,
  ): Promise<PerceptionSignal[] | null> {
    if (earlier) {
      // A wait that doesn't cancel the earlier read, nor fails when a
      // mute cancels it.
      await wait([earlier]);
    }
    const superseded = earlier !== null && this._clipTasks.get(source) !== currentTask();
    return superseded ? null : await this._read(source, state, [clip]);
  }

  /** Run a read in a task of its own, kept until it's done so cleanup can stop it. */
  protected _startRead(read: () => Promise<PerceptionSignal[] | null>, name: string): Read {
    const task = this.createTask(read, name);
    this._reads.add(task);
    task.addDoneCallback((done) => {
      this._reads.delete(done);
    });
    return task;
  }

  /** A source's reading, broadcast once made, late or not, or null when its classifier fails. */
  protected async _read(
    source: PerceptionSource,
    state: Record<string, unknown>,
    inputs: readonly ClassifierAudio[] = [],
  ): Promise<PerceptionSignal[] | null> {
    const questions = source.questions;
    let signals: PerceptionSignal[] | null = null;
    try {
      const results = await source.classifier.ask(state, this._classifierQuestions(questions), {
        inputs,
      });
      signals = this._signals(results, questions);
      await this.broadcastFrame(PerceptionFrame, { perception: signals });
    } catch (e) {
      if (!(e instanceof ClassifierError)) throw e;
      await this.pushError(`${this}: ${e.message}`, { exception: e });
    }
    return signals;
  }

  /** Push the held transcriptions on with the reading, in order. */
  protected async _releaseTranscriptions(): Promise<void> {
    try {
      while (this._held.length > 0) {
        await this._releaseSpeech();
      }
    } finally {
      this._releaseTask = null;
    }
  }

  /** Push the transcriptions of the user's speech on together, once it's over and read. */
  protected async _releaseSpeech(): Promise<void> {
    const speechEnd = await this._waitForSpeechEnd();
    const held = this._held;
    this._held = [];
    const heard = await this._wait(this._takeClipReads(speechEnd));
    const readings: (PerceptionSignal[] | null)[] = [];
    for (const transcription of held) {
      const own = await this._wait(transcription.reads);
      readings.push(this._reading(new Map([...heard, ...own])));
    }
    // The stop strategies end the turn at once on a finalized transcription,
    // so only the speech's last one is, and none when the user has spoken
    // again since.
    const over = speechEnd !== null && this._audio.endedAt === speechEnd;
    for (let i = 0; i < held.length; i++) {
      const transcription = held[i] as _HeldTranscription;
      const frame = transcription.frame;
      this._setReading(frame, readings[i] ?? null);
      frame.finalized = over && transcription === held.at(-1);
      await this.pushFrame(frame);
    }
  }

  /** When the user stopped speaking, once the STT's latency has passed; null if not yet. */
  protected async _waitForSpeechEnd(): Promise<number | null> {
    if (this._audio.speaking) {
      logger.debug(`${this}: transcriptions are waiting for the user to stop speaking`);
    }
    const speechEnd = await this._audio.waitForEnd(this._speechEndWaitSecs);
    if (speechEnd !== null) {
      await sleep(Math.max(0.0, speechEnd + this._sttLatency - monotonic()));
    }
    return speechEnd;
  }

  /** The reads of the clips that end with the speech, if any. */
  protected _takeClipReads(speechEnd: number | null): _Reads | null {
    // Reads are used once, and only for the speech their clips end with, so
    // a transcription of no new speech gets no reading.
    const clipReads = this._clipReads;
    this._clipReads = null;
    return clipReads && clipReads.startedAt === speechEnd ? clipReads : null;
  }

  /** What each source read, waited for up to its timeout from when the reads started. */
  protected async _wait(reads: _Reads | null): Promise<Readings> {
    const readings: Readings = new Map();
    if (reads === null) {
      return readings;
    }
    for (const [source, read] of reads.tasks) {
      const deadline = reads.startedAt + source.timeout;
      // A wait that doesn't cancel a late read, which still broadcasts its
      // reading, nor fails when a mute cancels it.
      await wait([read], { timeout: Math.max(0.0, deadline - monotonic()) });
      if (!read.done()) {
        logger.warning(
          `${this}: no reading from ${source.classifier} after ${_pyFloatStr(source.timeout)}s, ` +
            "the turn goes on without it",
        );
      }
    }
    for (const [source, read] of reads.tasks) {
      readings.set(source, this._found(read));
    }
    return readings;
  }

  /** What a read found, or null when it's late, was stopped or failed. */
  protected _found(read: Read): PerceptionSignal[] | null {
    if (read.done() && !read.cancelled() && read.exception() === undefined) {
      return read.result() ?? null;
    }
    return null;
  }

  /** The sources' readings as one, in the sources' order, or null when none read the turn. */
  protected _reading(readings: Readings): PerceptionSignal[] | null {
    const read: PerceptionSignal[][] = [];
    for (const source of this._sources) {
      const signals = readings.get(source);
      if (signals !== undefined && signals !== null) {
        read.push(signals);
      }
    }
    return read.length > 0 ? read.flat() : null;
  }

  /** Set the reading on a transcription, replacing or added to the one it carries. */
  protected _setReading(frame: TranscriptionFrame, reading: PerceptionSignal[] | null): void {
    if (!reading || reading.length === 0) {
      return;
    }
    if (this._replacePerception) {
      frame.perception = reading;
    } else {
      frame.perception = mergePerception(frame.perception ?? null, reading);
    }
  }

  /** Stop the reads of the latest clips still running, if any. */
  protected async _cancelClipReads(): Promise<void> {
    if (this._clipReads) {
      for (const read of this._clipReads.tasks.values()) {
        if (!read.done()) {
          logger.debug(`${this}: dropping a clip still being read`);
          await this.cancelTask(read);
        }
      }
    }
    this._clipReads = null;
  }

  /** The questions as the classifier is asked them. */
  protected _classifierQuestions(
    questions: Readonly<Record<string, PerceptionQuestion>>,
  ): Record<string, ClassifierQuestion> {
    return Object.fromEntries(
      Object.entries(questions).map(([name, question]) => [name, question.question]),
    );
  }

  /** The answers as the signals they report, in the questions' order. */
  protected _signals(
    results: Readonly<Record<string, ClassifierResult>>,
    questions: Readonly<Record<string, PerceptionQuestion>>,
  ): PerceptionSignal[] {
    return Object.keys(questions).map((name) => {
      if (!Object.hasOwn(results, name)) {
        // Python's KeyError on results[name].
        throw new Error(`KeyError: ${_pyStrRepr(name)}`);
      }
      return this._signal(
        name,
        results[name] as ClassifierResult,
        questions[name] as PerceptionQuestion,
      );
    });
  }

  /** One answer as the signal it reports. */
  protected _signal(
    name: string,
    result: ClassifierResult,
    question: PerceptionQuestion,
  ): PerceptionSignal {
    let signal: PerceptionSignal;
    if (result instanceof ChoiceResult) {
      // A stable sort, as Python's sorted.
      const likeliest = Object.entries(result.probabilities).sort((a, b) => b[1] - a[1]);
      signal = new PerceptionSignal({ name, labels: likeliest.slice(0, question.maxLabels) });
    } else if (result instanceof ScoreResult) {
      signal = new PerceptionSignal({ name, value: _pyRound2(result.score) });
    } else {
      signal = new PerceptionSignal({
        name,
        value: _pyRound2((result as YesNoResult).probability),
      });
    }
    return signal;
  }

  /** Push the classifier's metrics into the pipeline, when metrics are on. */
  protected async _onClassifierMetrics(
    _classifier: BaseClassifier,
    data: MetricsData[],
  ): Promise<void> {
    if (this.metricsEnabled) {
      await this.pushFrame(new MetricsFrame({ data }));
    }
  }
}

/**
 * The sources' reads of a turn, and when they started: each timeout counts from then.
 *
 * A transcription's reads start when it arrives, and the reads of the clips
 * of the user's speech when the user stopped it.
 */
export class _Reads {
  readonly startedAt: number;
  readonly tasks: Map<PerceptionSource, Read>;

  constructor(startedAt: number, tasks: Map<PerceptionSource, Read>) {
    this.startedAt = startedAt;
    this.tasks = tasks;
  }
}

/** A transcription held until its speech is read, and the text sources' reads of it. */
export class _HeldTranscription {
  readonly frame: TranscriptionFrame;
  readonly reads: _Reads;

  constructor(frame: TranscriptionFrame, reads: _Reads) {
    this.frame = frame;
    this.reads = reads;
  }
}

/**
 * The user's recent speech, kept to cut a clip from each time they stop speaking.
 *
 * Each stretch of speech is kept with the silence around it: up to a second
 * of the audio heard before the VAD reported it, and the silence the VAD
 * waited for after it. A classifier's clip is the latest stretch whole,
 * topped up from the end of the speech before it until it's as long as the
 * classifier answers best. Speech from before the bot stopped speaking or
 * before a mute is never joined to speech after it, so a reply is heard on
 * its own: speech from before or during the bot's turn says how the user
 * sounded then, not how they reply. Audio heard while the user is muted isn't
 * kept.
 */
export class _RecentSpeech {
  #reachSecs: number;
  #segment: SpeechSegmentBuffer;
  #sampleRate = 0;
  // The user's recent stretches of speech, the latest last.
  #stretches: Uint8Array[] = [];
  #muted = false;
  // Set while the user is silent, and when they stopped speaking.
  #ended = new Event();
  #endedAt: number | null = null;

  constructor(classifiers: readonly BaseClassifier[]) {
    // How much speech the classifiers' clips reach back for between them,
    // and the longest a stretch of speech is kept.
    const preferred = classifiers.map((classifier) => classifier.preferredAudioSecs);
    const longest = classifiers.map((classifier) => classifier.maxAudioSecs);
    const bounded = longest.filter((secs): secs is number => secs !== null && secs !== undefined);
    this.#reachSecs = preferred.length > 0 ? Math.max(...preferred) : 0.0;
    const maxSecs =
      bounded.length > 0 && bounded.length === longest.length ? Math.max(...bounded) : null;
    this.#segment = new SpeechSegmentBuffer({ maxSecs });
    this.#ended.set();
  }

  /** Whether the user is speaking. */
  get speaking(): boolean {
    return !this.#ended.isSet();
  }

  /** When the user stopped speaking, or null while they speak and before they ever have. */
  get endedAt(): number | null {
    return this.#endedAt;
  }

  /** Set the sample rate of the user's audio. */
  setSampleRate(sampleRate: number): void {
    this.#sampleRate = sampleRate;
    this.#segment.setSampleRate(sampleRate);
  }

  /** Add the user's audio, unless they're muted. */
  append(audio: Uint8Array): void {
    if (!this.#muted) {
      this.#segment.append(audio);
    }
  }

  /** Mark the start of the user's speech. */
  start(): void {
    this.#segment.start();
    this.#ended.clear();
    this.#endedAt = null;
  }

  /** Keep the user's speech, which ended stopSecs before the VAD said so. */
  stop(stopSecs: number): void {
    if (this.speaking) {
      this.#keep(this.#segment.stop());
    }
    // The stop strategies count from when the user stopped, too.
    this.#endedAt = monotonic() - stopSecs;
    this.#ended.set();
  }

  /** A classifier's clip of the user's latest speech, or null if it's too short for it. */
  clip(classifier: BaseClassifier): ClassifierAudio | null {
    let audio = this.#latest(classifier.preferredAudioSecs);
    const maxSecs = classifier.maxAudioSecs;
    if (maxSecs !== null && maxSecs !== undefined) {
      // As Python's audio[-n:], which keeps it all for n == 0.
      audio = audio.subarray(-this.#bytes(maxSecs));
    }
    const longEnough = audio.length > 0 && audio.length >= this.#bytes(classifier.minAudioSecs);
    return longEnough ? new ClassifierAudio({ audio, sampleRate: this.#sampleRate }) : null;
  }

  /**
   * Keep the speech from before and during the bot's turn out of the clips after it.
   *
   * Speech the user is in the middle of is kept whole.
   */
  botStoppedSpeaking(): void {
    this.#stretches = [];
  }

  /** Drop the speech kept when the user is muted, and end any speech they're in. */
  mute(muted: boolean): void {
    this.#muted = muted;
    if (muted) {
      this.#segment.stop();
      this.#stretches = [];
      if (this.speaking) {
        this.#endedAt = monotonic();
        this.#ended.set();
      }
    }
  }

  /** When the user stopped speaking, waiting up to timeout for it; null if they still speak. */
  async waitForEnd(timeout: number): Promise<number | null> {
    if (this.speaking) {
      try {
        await waitFor(() => this.#ended.wait(), timeout);
      } catch (e) {
        if (!(e instanceof TimeoutError)) throw e;
      }
    }
    return this.#endedAt;
  }

  /** Keep a stretch of speech, and the ones before it a clip can still reach. */
  #keep(stretch: Uint8Array): void {
    if (stretch.length > 0) {
      this.#stretches.push(stretch);
    }
    const reach = this.#bytes(this.#reachSecs);
    while (
      this.#stretches.length > 1 &&
      this.#stretches.slice(1).reduce((total, s) => total + s.length, 0) >= reach
    ) {
      this.#stretches.shift();
    }
  }

  /** The latest stretch of speech, topped up from the end of the ones before it to last secs. */
  #latest(secs: number): Uint8Array {
    if (this.#stretches.length === 0) {
      return new Uint8Array(0);
    }
    const earlier = this.#stretches.slice(0, -1);
    const latest = this.#stretches.at(-1) as Uint8Array;
    const missing = Math.max(0, this.#bytes(secs) - latest.length);
    const topUp = missing ? _concat(earlier).subarray(-missing) : new Uint8Array(0);
    return _concat([topUp, latest]);
  }

  /** How many bytes of 16-bit mono audio make secs seconds. */
  #bytes(secs: number): number {
    return Math.trunc(secs * this.#sampleRate) * 2;
  }
}

/** Python's `_SIGNAL_NAME.fullmatch(name)`: no whitespace and none of =,[](). */
function _isSignalName(name: string): boolean {
  if (name.length === 0) return false;
  for (const ch of name) {
    if (isSpace(ch) || _SIGNAL_NAME_FORBIDDEN.includes(ch)) return false;
  }
  return true;
}

/** Python's `bool(text.strip())`: whether the text has anything but whitespace. */
function _hasWords(text: string): boolean {
  for (const ch of text) {
    if (!isSpace(ch)) return true;
  }
  return false;
}

/** Byte strings joined, as Python's `b"".join(...)`. */
function _concat(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

/** Python's `round(value, 2)`: an exact tie rounded to even. */
function _pyRound2(value: number): number {
  if (!Number.isFinite(value)) return value;
  // Only a value in eighths can be an exact tie at two decimals.
  if (Number.isInteger(value * 8)) {
    const scaled = value * 100;
    if (Math.abs(scaled % 1) === 0.5) {
      const down = Math.trunc(scaled);
      const even = down % 2 === 0 ? down : down + Math.sign(scaled);
      return even / 100;
    }
  }
  return Number(value.toFixed(2));
}

/** A float as Python's `str()` writes it: `2.0`, `0.5`. */
function _pyFloatStr(value: number): string {
  return Number.isInteger(value) ? value.toFixed(1) : String(value);
}

/** Python's `repr()` of a string. */
function _pyStrRepr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of s) {
    const code = ch.codePointAt(0) as number;
    if (ch === quote || ch === "\\") out += `\\${ch}`;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, "0")}`;
    else out += ch;
  }
  return out + quote;
}
