// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_perception_reader.py

/** Tests for the processor that reads each user turn by asking a classifier. */

import { describe, expect, test } from "bun:test";

import { Event, sleep } from "@pipedog/asyncio";

import {
  BaseClassifier,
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
} from "../src/classifiers/base_classifier.ts";
import {
  PerceptionCapabilities,
  PerceptionSignal,
  PerceptionTerm,
} from "../src/expressive/perception.ts";
import {
  PerceptionQuestion,
  PerceptionReader,
  PerceptionSource,
} from "../src/expressive/processors/perception_reader.ts";
import {
  BotStartedSpeakingFrame,
  BotStoppedSpeakingFrame,
  EagerTranscriptionFrame,
  ErrorFrame,
  type Frame,
  InputAudioRawFrame,
  InterimTranscriptionFrame,
  InterruptionFrame,
  LLMContextAssistantTurnFrame,
  MetricsFrame,
  PerceptionFrame,
  PerceptionMetadataFrame,
  STTMetadataFrame,
  TranscriptionFrame,
  UserMuteStartedFrame,
  UserMuteStoppedFrame,
  UserStoppedSpeakingFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "../src/frames/frames.ts";
import type { LLMTokenUsage } from "../src/metrics/metrics.ts";
import { PipelineParams } from "../src/pipeline/worker.ts";
import { runTest, SleepFrame } from "../src/tests/utils.ts";
import type { BaseTaskManager } from "../src/utils/asyncio/task_manager.ts";

type Asked = [ClassifierValue, Record<string, ClassifierQuestion>];

function signal(
  name: string,
  options: { labels?: [string, number][]; value?: number } = {},
): PerceptionSignal {
  return new PerceptionSignal({ name, ...options });
}

const QUESTIONS: Record<string, PerceptionQuestion> = {
  tone: new PerceptionQuestion({
    question: new ChoiceQuestion({
      instructions: "How does the user sound?",
      options: { calm: null, frustrated: null, confused: null },
    }),
    description: "How the user sounded.",
  }),
  hesitation: new PerceptionQuestion({
    question: new YesNoQuestion({ instructions: "Does the user sound unsure?" }),
    description: "The chance the user sounded unsure, from 0 to 1.",
  }),
  energy: new PerceptionQuestion({
    question: new ScoreQuestion({
      instructions: "How energetic is the user?",
      levels: ["low", "high"],
    }),
    description: "From 0, low, to 1, high.",
  }),
};

const RESULTS: Record<string, ClassifierResult> = {
  tone: new ChoiceResult({
    choice: "frustrated",
    probabilities: { calm: 0.1, frustrated: 0.7, confused: 0.2 },
    confidence: 0.6,
  }),
  hesitation: new YesNoResult({ probability: 0.6432 }),
  energy: new ScoreResult({
    score: 0.678,
    levels: [
      new ScoreLevel({ level: "low", probability: 0.32 }),
      new ScoreLevel({ level: "high", probability: 0.68 }),
    ],
    confidence: 0.4,
  }),
};

function pick(
  results: Record<string, ClassifierResult>,
  questions: Readonly<Record<string, ClassifierQuestion>>,
): Record<string, ClassifierResult> {
  const picked: Record<string, ClassifierResult> = {};
  for (const name of Object.keys(questions)) {
    picked[name] = results[name] as ClassifierResult;
  }
  return picked;
}

class FakeClassifier extends BaseClassifier {
  asked: Asked[] = [];
  #error: Error | null;
  #setupError: Error | null;
  #delay: number;

  constructor(options: { error?: Error | null; setupError?: Error | null; delay?: number } = {}) {
    super();
    this.#error = options.error ?? null;
    this.#setupError = options.setupError ?? null;
    this.#delay = options.delay ?? 0.0;
  }

  override async setup(taskManager: BaseTaskManager | unknown): Promise<void> {
    await super.setup(taskManager);
    if (this.#setupError) {
      throw this.#setupError;
    }
  }

  protected async _ask(
    state: ClassifierValue,
    questions: Readonly<Record<string, ClassifierQuestion>>,
    _inputs: readonly ClassifierInput[] = [],
  ): Promise<[Record<string, ClassifierResult>, LLMTokenUsage | null]> {
    this.asked.push([state, { ...questions }]);
    await sleep(this.#delay);
    if (this.#error) {
      throw this.#error;
    }
    return [pick(RESULTS, questions), null];
  }
}

function _transcription(text: string, options: { finalized?: boolean } = {}): TranscriptionFrame {
  return new TranscriptionFrame({
    text,
    userId: "",
    timestamp: "now",
    finalized: options.finalized ?? false,
  });
}

function _finalized(frames: Frame[]): boolean[] {
  return frames.filter((f) => f instanceof TranscriptionFrame).map((f) => f.finalized);
}

/** A reader with one source, which asks `classifier` these questions. */
function _reader(options: {
  classifier: BaseClassifier;
  questions: Record<string, PerceptionQuestion>;
  timeout?: number | null;
}): PerceptionReader {
  const source = new PerceptionSource({
    classifier: options.classifier,
    questions: options.questions,
    timeout: options.timeout ?? null,
  });
  return new PerceptionReader({ sources: [source] });
}

/** Upstream monkeypatches the module's `_SPEECH_END_WAIT_SECS`; the port reads it per reader. */
function _setSpeechEndWaitSecs(reader: PerceptionReader, secs: number): PerceptionReader {
  (reader as unknown as { _speechEndWaitSecs: number })._speechEndWaitSecs = secs;
  return reader;
}

function _errors(frames: Frame[]): Frame[] {
  return frames.filter((f) => f instanceof ErrorFrame);
}

function _stt_latencies(frames: Frame[]): number[] {
  return frames.filter((f) => f instanceof STTMetadataFrame).map((f) => f.ttfsP99Latency);
}

function _expectApprox(actual: number[], expected: number[]): void {
  expect(actual.length).toBe(expected.length);
  actual.forEach((value, i) => {
    expect(value).toBeCloseTo(expected[i] as number, 6);
  });
}

/** The order the transcriptions and the bot's replies went on in. */
function _released(frames: Frame[]): unknown[] {
  return frames
    .filter((f) => f instanceof TranscriptionFrame || f instanceof LLMContextAssistantTurnFrame)
    .map((f) => f.constructor);
}

/** The sample rate of the pipeline's input audio in these tests. */
const SAMPLE_RATE = 16000;

const AUDIO_QUESTIONS: Record<string, PerceptionQuestion> = {
  hesitation: QUESTIONS.hesitation as PerceptionQuestion,
};

/** Answers every clip with RESULTS, or the nth clip's hesitation with `probabilities[n]`. */
class FakeAudioClassifier extends BaseClassifier {
  clips: (ClassifierInput | null)[] = [];
  states: ClassifierValue[] = [];
  #minSecs: number;
  #maxSecs: number | null;
  #preferredSecs: number;
  #delays: number[];
  #probabilities: number[] | null;
  #setupError: Error | null;

  constructor(
    options: {
      minSecs?: number;
      maxSecs?: number | null;
      preferredSecs?: number | null;
      delays?: number[] | null;
      probabilities?: number[] | null;
      setupError?: Error | null;
    } = {},
  ) {
    super();
    this.#minSecs = options.minSecs ?? 1.0;
    this.#maxSecs = options.maxSecs ?? null;
    this.#preferredSecs = options.preferredSecs ?? this.#minSecs;
    this.#delays = options.delays ?? [];
    this.#probabilities = options.probabilities ?? null;
    this.#setupError = options.setupError ?? null;
  }

  override async setup(taskManager: BaseTaskManager | unknown): Promise<void> {
    await super.setup(taskManager);
    if (this.#setupError) {
      throw this.#setupError;
    }
  }

  override get supportsAudio(): boolean {
    return true;
  }

  override get minAudioSecs(): number {
    return this.#minSecs;
  }

  override get maxAudioSecs(): number | null {
    return this.#maxSecs;
  }

  override get preferredAudioSecs(): number {
    return this.#preferredSecs;
  }

  protected async _ask(
    state: ClassifierValue,
    questions: Readonly<Record<string, ClassifierQuestion>>,
    inputs: readonly ClassifierInput[] = [],
  ): Promise<[Record<string, ClassifierResult>, LLMTokenUsage | null]> {
    const call = this.clips.length;
    this.clips.push(inputs[0] ?? null);
    this.states.push(state);
    await sleep(call < this.#delays.length ? (this.#delays[call] as number) : 0.0);
    const results = { ...RESULTS };
    if (this.#probabilities && this.#probabilities.length > 0) {
      results.hesitation = new YesNoResult({ probability: this.#probabilities[call] as number });
    }
    return [pick(results, questions), null];
  }
}

/** `secs` seconds of input audio whose every byte is `value`. */
function _audio(value: number, secs: number): InputAudioRawFrame {
  const audio = new Uint8Array(Math.trunc(SAMPLE_RATE * secs) * 2).fill(value);
  return new InputAudioRawFrame({ audio, sampleRate: SAMPLE_RATE, numChannels: 1 });
}

function _pcm(value: number, secs: number): Uint8Array {
  return _audio(value, secs).audio;
}

function _concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function _clip(...parts: Uint8Array[]): ClassifierAudio {
  return new ClassifierAudio({ audio: _concat(...parts), sampleRate: SAMPLE_RATE });
}

function _perception(frames: Frame[]): (PerceptionSignal[] | null)[] {
  return frames.filter((f) => f instanceof TranscriptionFrame).map((f) => f.perception);
}

function _readings(frames: Frame[]): PerceptionSignal[][] {
  return frames.filter((f) => f instanceof PerceptionFrame).map((f) => f.perception);
}

const HESITATION_064 = (): PerceptionSignal[] => [signal("hesitation", { value: 0.64 })];

describe("test_perception_reader", () => {
  test("test_the_signals_are_declared_at_start", async () => {
    const reader = _reader({ classifier: new FakeClassifier(), questions: QUESTIONS });

    const [down] = await runTest(reader, { framesToSend: [] });

    const metadata = down.filter((f) => f instanceof PerceptionMetadataFrame);
    expect(
      (metadata[0] as PerceptionMetadataFrame).perception.signals.map((t) => [
        t.name,
        t.description,
        t.labels,
      ]),
    ).toEqual([
      ["tone", "How the user sounded.", ["calm", "frustrated", "confused"]],
      ["hesitation", "The chance the user sounded unsure, from 0 to 1.", []],
      ["energy", "From 0, low, to 1, high.", []],
    ]);
  });

  test("test_each_answer_is_set_as_a_signal_on_its_transcription", async () => {
    const [down] = await runTest(
      _reader({ classifier: new FakeClassifier(), questions: QUESTIONS }),
      {
        framesToSend: [_transcription("I already gave you my order number.")],
        expectedDownFrames: [PerceptionMetadataFrame, PerceptionFrame, TranscriptionFrame],
      },
    );

    expect((down[2] as TranscriptionFrame).perception).toEqual([
      signal("tone", {
        labels: [
          ["frustrated", 0.7],
          ["confused", 0.2],
        ],
      }),
      signal("hesitation", { value: 0.64 }),
      signal("energy", { value: 0.68 }),
    ]);
  });

  test("test_a_choice_reports_at_most_its_max_labels", async () => {
    const tone = QUESTIONS.tone as PerceptionQuestion;
    const question = new PerceptionQuestion({
      question: tone.question,
      description: tone.description,
      maxLabels: 1,
    });

    const [down] = await runTest(
      _reader({ classifier: new FakeClassifier(), questions: { tone: question } }),
      {
        framesToSend: [_transcription("Hello.")],
        expectedDownFrames: [PerceptionMetadataFrame, PerceptionFrame, TranscriptionFrame],
      },
    );

    expect((down[2] as TranscriptionFrame).perception).toEqual([
      signal("tone", { labels: [["frustrated", 0.7]] }),
    ]);
  });

  test("test_a_turn_is_asked_about_with_the_bots_words_before_it", async () => {
    const classifier = new FakeClassifier();

    await runTest(_reader({ classifier, questions: QUESTIONS }), {
      framesToSend: [
        _transcription("Hi."),
        new LLMContextAssistantTurnFrame({ text: "What's your order number?", timestamp: "now" }),
        _transcription("I already gave it to you."),
      ],
    });

    expect(classifier.asked.map(([state]) => state)).toEqual([
      { user: "Hi." },
      { assistant: "What's your order number?", user: "I already gave it to you." },
    ]);
  });

  test("test_a_late_reading_lets_the_transcription_pass_unread", async () => {
    const [down, up] = await runTest(
      _reader({
        classifier: new FakeClassifier({ delay: 1.0 }),
        questions: QUESTIONS,
        timeout: 0.05,
      }),
      {
        framesToSend: [_transcription("Hello.")],
        expectedDownFrames: [PerceptionMetadataFrame, TranscriptionFrame],
      },
    );

    expect((down[1] as TranscriptionFrame).perception).toBeNull();
    expect(_errors(up)).toEqual([]);
  });

  test("test_a_late_reading_is_still_broadcast_once_made", async () => {
    const [down] = await runTest(
      _reader({
        classifier: new FakeClassifier({ delay: 0.2 }),
        questions: QUESTIONS,
        timeout: 0.05,
      }),
      {
        framesToSend: [_transcription("Hello."), new SleepFrame({ sleep: 0.3 })],
        expectedDownFrames: [PerceptionMetadataFrame, TranscriptionFrame, PerceptionFrame],
      },
    );

    expect((down[1] as TranscriptionFrame).perception).toBeNull();
  });

  test("test_a_failed_reading_is_reported_and_the_transcription_still_passes", async () => {
    const [down, up] = await runTest(
      _reader({
        classifier: new FakeClassifier({ error: new ClassifierError("down") }),
        questions: QUESTIONS,
      }),
      {
        framesToSend: [_transcription("Hello.")],
        expectedDownFrames: [PerceptionMetadataFrame, TranscriptionFrame],
      },
    );

    expect((down[1] as TranscriptionFrame).perception).toBeNull();
    expect(_errors(up).length).toBeGreaterThan(0);
  });

  test("test_a_classifier_that_cant_be_set_up_leaves_the_reader_unusable", async () => {
    const classifier = new FakeClassifier({ setupError: new ClassifierError("no model") });
    const reader = _reader({ classifier, questions: QUESTIONS });

    const [down, up] = await runTest(reader, { framesToSend: [_transcription("Hello.")] });

    expect(reader.isUsable).toBe(false);
    expect(_errors(up).length).toBeGreaterThan(0);
    expect(down.filter((f) => f instanceof PerceptionMetadataFrame)).toEqual([]);
    expect(_perception(down)).toEqual([null]);
    expect(classifier.asked).toEqual([]);
  });

  test("test_the_classifiers_metrics_are_pushed_when_metrics_are_on", async () => {
    const frames = (): Frame[] => [_transcription("Hello."), new SleepFrame({ sleep: 0.2 })];

    const [withMetrics] = await runTest(
      _reader({ classifier: new FakeClassifier(), questions: QUESTIONS }),
      { framesToSend: frames(), pipelineParams: new PipelineParams({ enableMetrics: true }) },
    );
    const [withoutMetrics] = await runTest(
      _reader({ classifier: new FakeClassifier(), questions: QUESTIONS }),
      { framesToSend: frames() },
    );

    expect(withMetrics.filter((f) => f instanceof MetricsFrame).length).toBeGreaterThan(0);
    expect(withoutMetrics.filter((f) => f instanceof MetricsFrame)).toEqual([]);
  });

  test("test_a_text_reading_goes_on_as_soon_as_its_read", async () => {
    const [down] = await runTest(
      _reader({ classifier: new FakeClassifier(), questions: QUESTIONS }),
      {
        framesToSend: [
          new STTMetadataFrame({ serviceName: "stt", ttfsP99Latency: 0.3 }),
          new VADUserStartedSpeakingFrame(),
          _transcription("I already gave you my order number.", { finalized: true }),
          new SleepFrame({ sleep: 0.2 }),
          new LLMContextAssistantTurnFrame({ text: "Let me check.", timestamp: "now" }),
          new VADUserStoppedSpeakingFrame(),
        ],
      },
    );

    // It doesn't wait for the user to stop speaking, and leaves the STT's
    // finalized and latency as they are.
    expect(_released(down)).toEqual([TranscriptionFrame, LLMContextAssistantTurnFrame]);
    expect(_finalized(down)).toEqual([true]);
    _expectApprox(_stt_latencies(down), [0.3]);
  });

  test("test_an_audio_classifier_hears_the_users_speech", async () => {
    const classifier = new FakeAudioClassifier();

    const [down] = await runTest(_reader({ classifier, questions: AUDIO_QUESTIONS }), {
      framesToSend: [
        new LLMContextAssistantTurnFrame({ text: "What's your order number?", timestamp: "now" }),
        new SleepFrame({ sleep: 0.05 }),
        _audio(1, 2),
        new VADUserStartedSpeakingFrame(),
        _audio(2, 2),
        new VADUserStoppedSpeakingFrame(),
        _transcription("I already gave it to you."),
      ],
    });

    // The speech, with the second heard before the VAD reported it.
    expect(classifier.clips).toEqual([_clip(_pcm(1, 1), _pcm(2, 2))]);
    expect(classifier.states).toEqual([{ assistant: "What's your order number?" }]);
    expect(_perception(down)).toEqual([HESITATION_064()]);
  });

  test("test_a_short_stop_is_heard_with_the_users_speech_before_it", async () => {
    const classifier = new FakeAudioClassifier({ minSecs: 1.5 });

    const [down] = await runTest(_reader({ classifier, questions: AUDIO_QUESTIONS }), {
      framesToSend: [
        new VADUserStartedSpeakingFrame(),
        _audio(1, 0.5),
        new VADUserStoppedSpeakingFrame(),
        new VADUserStartedSpeakingFrame(),
        _audio(2, 1),
        new VADUserStoppedSpeakingFrame(),
        _transcription("I want to... cancel my order."),
      ],
    });

    // The first stop's half second is shorter than the classifier takes.
    expect(classifier.clips).toEqual([_clip(_pcm(1, 0.5), _pcm(2, 1))]);
    expect(_perception(down)).toEqual([HESITATION_064()]);
  });

  test("test_a_short_turn_at_the_start_of_a_call_is_heard_without_silence", async () => {
    const classifier = new FakeAudioClassifier({ minSecs: 1.0, preferredSecs: 5.0 });

    const [down] = await runTest(_reader({ classifier, questions: AUDIO_QUESTIONS }), {
      framesToSend: [
        new VADUserStartedSpeakingFrame(),
        _audio(1, 1),
        new VADUserStoppedSpeakingFrame(),
        _transcription("Fine."),
      ],
    });

    expect(classifier.clips).toEqual([_clip(_pcm(1, 1))]);
    expect(_perception(down)).toEqual([HESITATION_064()]);
  });

  test("test_speech_shorter_than_the_classifier_takes_isnt_read", async () => {
    const classifier = new FakeAudioClassifier({ minSecs: 1.0 });

    const [down] = await runTest(_reader({ classifier, questions: AUDIO_QUESTIONS }), {
      framesToSend: [
        new VADUserStartedSpeakingFrame(),
        _audio(1, 0.5),
        new VADUserStoppedSpeakingFrame(),
        _transcription("No."),
      ],
    });

    expect(classifier.clips).toEqual([]);
    expect(_perception(down)).toEqual([null]);
  });

  /** Two user turns, the first read before the second, with the second's transcription. */
  function _two_turns(first: InputAudioRawFrame, second: InputAudioRawFrame): Frame[] {
    return [
      new VADUserStartedSpeakingFrame(),
      first,
      new VADUserStoppedSpeakingFrame(),
      new SleepFrame({ sleep: 0.1 }),
      new UserStoppedSpeakingFrame(),
      new VADUserStartedSpeakingFrame(),
      second,
      new VADUserStoppedSpeakingFrame(),
      _transcription("No!"),
    ];
  }

  test("test_a_short_turn_is_heard_with_the_users_speech_before_it", async () => {
    const classifier = new FakeAudioClassifier({ probabilities: [0.2, 0.9] });

    const [down] = await runTest(_reader({ classifier, questions: AUDIO_QUESTIONS }), {
      framesToSend: _two_turns(_audio(1, 2), _audio(2, 0.2)),
    });

    expect(classifier.clips[1]).toEqual(_clip(_pcm(1, 0.8), _pcm(2, 0.2)));
    expect(_perception(down)).toEqual([[signal("hesitation", { value: 0.9 })]]);
  });

  test("test_a_new_turn_doesnt_get_the_last_turns_reading", async () => {
    const [down] = await runTest(
      _reader({
        classifier: new FakeAudioClassifier({ delays: [0.0, 1.0], probabilities: [0.2, 0.9] }),
        questions: AUDIO_QUESTIONS,
        timeout: 0.05,
      }),
      { framesToSend: _two_turns(_audio(1, 2), _audio(2, 0.2)) },
    );

    expect(_perception(down)).toEqual([null]);
  });

  test("test_the_quiet_between_the_users_speech_is_shortened", async () => {
    const classifier = new FakeAudioClassifier({ minSecs: 3.0 });

    await runTest(_reader({ classifier, questions: AUDIO_QUESTIONS }), {
      framesToSend: [
        new VADUserStartedSpeakingFrame(),
        _audio(1, 1),
        new VADUserStoppedSpeakingFrame(),
        _audio(9, 3),
        new VADUserStartedSpeakingFrame(),
        _audio(2, 1),
        new VADUserStoppedSpeakingFrame(),
        _transcription("Hello?"),
      ],
    });

    // The reply keeps a second of the quiet before it, and the speech before that.
    expect(classifier.clips).toEqual([_clip(_pcm(1, 1), _pcm(9, 1), _pcm(2, 1))]);
  });

  test("test_speech_before_a_mute_isnt_joined_to_speech_after_it", async () => {
    const classifier = new FakeAudioClassifier({ minSecs: 1.0, preferredSecs: 5.0 });

    await runTest(_reader({ classifier, questions: AUDIO_QUESTIONS }), {
      framesToSend: [
        new VADUserStartedSpeakingFrame(),
        _audio(1, 2),
        new VADUserStoppedSpeakingFrame(),
        new SleepFrame({ sleep: 0.1 }),
        new UserMuteStartedFrame(),
        _audio(2, 0.5),
        new UserMuteStoppedFrame(),
        new VADUserStartedSpeakingFrame(),
        _audio(3, 1),
        new VADUserStoppedSpeakingFrame(),
        _transcription("Hello?"),
      ],
    });

    // Nor is the audio heard while the user was muted.
    expect(classifier.clips).toEqual([_clip(_pcm(1, 2)), _clip(_pcm(3, 1))]);
  });

  test("test_speech_before_the_bots_turn_isnt_joined_to_speech_after_it", async () => {
    const classifier = new FakeAudioClassifier({ minSecs: 1.0, preferredSecs: 5.0 });

    await runTest(_reader({ classifier, questions: AUDIO_QUESTIONS }), {
      framesToSend: [
        new VADUserStartedSpeakingFrame(),
        _audio(1, 2),
        new VADUserStoppedSpeakingFrame(),
        new BotStartedSpeakingFrame(),
        new BotStoppedSpeakingFrame(),
        new VADUserStartedSpeakingFrame(),
        _audio(2, 1),
        new VADUserStoppedSpeakingFrame(),
        _transcription("Yes."),
      ],
    });

    expect(classifier.clips).toEqual([_clip(_pcm(1, 2)), _clip(_pcm(2, 1))]);
  });

  test("test_speech_during_the_bots_turn_isnt_joined_to_the_reply_after_it", async () => {
    const classifier = new FakeAudioClassifier({ minSecs: 1.0, preferredSecs: 5.0 });

    await runTest(_reader({ classifier, questions: AUDIO_QUESTIONS }), {
      framesToSend: [
        new BotStartedSpeakingFrame(),
        new VADUserStartedSpeakingFrame(),
        _audio(1, 1.5),
        new VADUserStoppedSpeakingFrame(),
        new BotStoppedSpeakingFrame(),
        new VADUserStartedSpeakingFrame(),
        _audio(2, 1),
        new VADUserStoppedSpeakingFrame(),
        _transcription("Yes."),
      ],
    });

    expect(classifier.clips).toEqual([_clip(_pcm(1, 1.5)), _clip(_pcm(2, 1))]);
  });

  test("test_speech_the_user_is_in_when_the_bot_stops_is_kept", async () => {
    const classifier = new FakeAudioClassifier({ minSecs: 1.0, preferredSecs: 5.0 });

    await runTest(_reader({ classifier, questions: AUDIO_QUESTIONS }), {
      framesToSend: [
        new VADUserStartedSpeakingFrame(),
        _audio(1, 2),
        new VADUserStoppedSpeakingFrame(),
        new VADUserStartedSpeakingFrame(),
        _audio(2, 1),
        new BotStoppedSpeakingFrame(),
        _audio(2, 1),
        new VADUserStoppedSpeakingFrame(),
        _transcription("Wait, no."),
      ],
    });

    expect(classifier.clips).toEqual([_clip(_pcm(1, 2)), _clip(_pcm(2, 2))]);
  });

  test("test_speech_while_the_user_is_muted_isnt_read", async () => {
    const classifier = new FakeAudioClassifier();

    const [down] = await runTest(_reader({ classifier, questions: AUDIO_QUESTIONS }), {
      framesToSend: [
        new UserMuteStartedFrame(),
        new VADUserStartedSpeakingFrame(),
        _audio(1, 2),
        new VADUserStoppedSpeakingFrame(),
        _transcription("Hello?"),
      ],
    });

    expect(classifier.clips).toEqual([]);
    expect(_perception(down)).toEqual([null]);
  });

  test("test_a_late_audio_reading_lets_the_transcription_pass_unread", async () => {
    const [down, up] = await runTest(
      _reader({
        classifier: new FakeAudioClassifier({ delays: [1.0] }),
        questions: AUDIO_QUESTIONS,
        timeout: 0.05,
      }),
      {
        framesToSend: [
          new VADUserStartedSpeakingFrame(),
          _audio(1, 2),
          new VADUserStoppedSpeakingFrame(),
          _transcription("Hello."),
        ],
      },
    );

    expect(_perception(down)).toEqual([null]);
    expect(_errors(up)).toEqual([]);
  });

  /** A turn with a pause after each stretch of speech, the first read before the second. */
  function _two_pauses(first: InputAudioRawFrame, second: InputAudioRawFrame): Frame[] {
    return [
      new VADUserStartedSpeakingFrame(),
      first,
      new VADUserStoppedSpeakingFrame(),
      new SleepFrame({ sleep: 0.1 }),
      new VADUserStartedSpeakingFrame(),
      second,
      new VADUserStoppedSpeakingFrame(),
      _transcription("I already told you. No!"),
    ];
  }

  test("test_each_pause_sends_the_audio_since_the_turns_last_clip", async () => {
    const classifier = new FakeAudioClassifier();

    await runTest(_reader({ classifier, questions: AUDIO_QUESTIONS }), {
      framesToSend: _two_pauses(_audio(1, 2), _audio(2, 3)),
    });

    expect(classifier.clips).toEqual([_clip(_pcm(1, 2)), _clip(_pcm(2, 3))]);
  });

  test("test_a_short_last_stretch_reaches_back_into_the_turn", async () => {
    const classifier = new FakeAudioClassifier({ minSecs: 2.0 });

    await runTest(_reader({ classifier, questions: AUDIO_QUESTIONS }), {
      framesToSend: _two_pauses(_audio(1, 3), _audio(2, 0.5)),
    });

    // Only as much of the earlier speech as the clip needs, from its end.
    expect(classifier.clips[1]).toEqual(_clip(_pcm(1, 1.5), _pcm(2, 0.5)));
  });

  test("test_a_transcription_gets_the_answers_about_the_turns_latest_clip", async () => {
    const [down] = await runTest(
      _reader({
        classifier: new FakeAudioClassifier({ probabilities: [0.2, 0.9] }),
        questions: AUDIO_QUESTIONS,
      }),
      { framesToSend: _two_pauses(_audio(1, 2), _audio(2, 2)) },
    );

    expect(_perception(down)).toEqual([[signal("hesitation", { value: 0.9 })]]);
  });

  test("test_a_late_clip_leaves_its_speech_unread", async () => {
    const [down] = await runTest(
      _reader({
        classifier: new FakeAudioClassifier({ delays: [0.0, 1.0], probabilities: [0.2, 0.9] }),
        questions: AUDIO_QUESTIONS,
        timeout: 0.05,
      }),
      { framesToSend: _two_pauses(_audio(1, 2), _audio(2, 2)) },
    );

    // The earlier clip's reading is the earlier speech's, not this one's.
    expect(_perception(down)).toEqual([null]);
  });

  test("test_a_stop_during_an_earlier_read_is_read_once_its_done", async () => {
    const classifier = new FakeAudioClassifier({ delays: [0.3] });

    await runTest(_reader({ classifier, questions: AUDIO_QUESTIONS }), {
      framesToSend: [
        new VADUserStartedSpeakingFrame(),
        _audio(1, 2),
        new VADUserStoppedSpeakingFrame(),
        new VADUserStartedSpeakingFrame(),
        _audio(2, 2),
        new VADUserStoppedSpeakingFrame(),
        _transcription("Hello?"),
      ],
    });

    expect(classifier.clips).toEqual([_clip(_pcm(1, 2)), _clip(_pcm(2, 2))]);
  });

  test("test_of_the_stops_during_an_earlier_read_only_the_newest_is_read", async () => {
    const classifier = new FakeAudioClassifier({ delays: [0.3], probabilities: [0.2, 0.9] });

    const [down] = await runTest(_reader({ classifier, questions: AUDIO_QUESTIONS }), {
      framesToSend: [
        new VADUserStartedSpeakingFrame(),
        _audio(1, 1),
        new VADUserStoppedSpeakingFrame(),
        new VADUserStartedSpeakingFrame(),
        _audio(2, 1),
        new VADUserStoppedSpeakingFrame(),
        new VADUserStartedSpeakingFrame(),
        _audio(3, 1),
        new VADUserStoppedSpeakingFrame(),
        _transcription("Hello?"),
      ],
    });

    // The classifier hears one clip at a time, so the second stop's is dropped.
    expect(classifier.clips).toEqual([_clip(_pcm(1, 1)), _clip(_pcm(3, 1))]);
    expect(_perception(down)).toEqual([[signal("hesitation", { value: 0.9 })]]);
  });

  test("test_a_stop_during_an_earlier_read_gets_its_own_clips_reading", async () => {
    const [down] = await runTest(
      _reader({
        classifier: new FakeAudioClassifier({ delays: [0.5, 0.0], probabilities: [0.2, 0.9] }),
        questions: AUDIO_QUESTIONS,
      }),
      {
        framesToSend: [
          new VADUserStartedSpeakingFrame(),
          _audio(1, 2),
          new VADUserStoppedSpeakingFrame(),
          new VADUserStartedSpeakingFrame(),
          _audio(2, 2),
          new VADUserStoppedSpeakingFrame(),
          _transcription("I already told you. No!"),
          new SleepFrame({ sleep: 0.6 }),
        ],
      },
    );

    expect(_perception(down)).toEqual([[signal("hesitation", { value: 0.9 })]]);
  });

  test("test_a_transcription_of_no_new_speech_gets_no_reading", async () => {
    const [down] = await runTest(
      _reader({ classifier: new FakeAudioClassifier(), questions: AUDIO_QUESTIONS }),
      {
        framesToSend: [
          new VADUserStartedSpeakingFrame(),
          _audio(1, 2),
          new VADUserStoppedSpeakingFrame(),
          _transcription("Can you check my order?"),
          new SleepFrame({ sleep: 0.1 }),
          // A soft reply the VAD missed: the earlier speech's reading isn't its.
          _transcription("Yes."),
        ],
      },
    );

    expect(_perception(down)).toEqual([HESITATION_064(), null]);
  });

  test("test_a_text_reading_is_broadcast_both_ways", async () => {
    const [down, up] = await runTest(
      _reader({
        classifier: new FakeClassifier(),
        questions: { hesitation: AUDIO_QUESTIONS.hesitation as PerceptionQuestion },
      }),
      { framesToSend: [_transcription("Hello.")] },
    );

    const reading = HESITATION_064();
    expect(_readings(down)).toEqual([reading]);
    expect(_readings(up)).toEqual([reading]);
  });

  test("test_every_clip_reading_is_broadcast", async () => {
    const [down, up] = await runTest(
      _reader({
        classifier: new FakeAudioClassifier({ probabilities: [0.2, 0.9] }),
        questions: AUDIO_QUESTIONS,
      }),
      { framesToSend: _two_pauses(_audio(1, 2), _audio(2, 2)) },
    );

    const readings = [
      [signal("hesitation", { value: 0.2 })],
      [signal("hesitation", { value: 0.9 })],
    ];
    expect(_readings(down)).toEqual(readings);
    expect(_readings(up)).toEqual(readings);
  });

  test("test_a_transcription_waits_for_the_user_to_stop_speaking", async () => {
    const [down] = await runTest(
      _reader({ classifier: new FakeAudioClassifier(), questions: AUDIO_QUESTIONS }),
      {
        framesToSend: [
          new VADUserStartedSpeakingFrame(),
          _audio(1, 2),
          _transcription("I already told you."),
          new SleepFrame({ sleep: 0.1 }),
          new VADUserStoppedSpeakingFrame(),
        ],
      },
    );

    expect(_perception(down)).toEqual([HESITATION_064()]);
  });

  test("test_the_timeout_counts_from_when_the_user_stops_speaking", async () => {
    const [down] = await runTest(
      _reader({ classifier: new FakeAudioClassifier(), questions: AUDIO_QUESTIONS, timeout: 0.2 }),
      {
        framesToSend: [
          new VADUserStartedSpeakingFrame(),
          _audio(1, 2),
          _transcription("I already told you."),
          new SleepFrame({ sleep: 0.5 }),
          new VADUserStoppedSpeakingFrame(),
        ],
      },
    );

    expect(_perception(down)).toEqual([HESITATION_064()]);
  });

  for (const [stopSecs, read, id] of [
    [0.0, true, "0.0-True"],
    [0.3, false, "0.3-False"],
  ] as const) {
    test(`test_the_timeout_counts_from_stop_secs_before_the_vad_stop[${id}]`, async () => {
      const [down] = await runTest(
        _reader({
          classifier: new FakeAudioClassifier({ delays: [0.3] }),
          questions: AUDIO_QUESTIONS,
          timeout: 0.45,
        }),
        {
          framesToSend: [
            new VADUserStartedSpeakingFrame(),
            _audio(1, 2),
            new VADUserStoppedSpeakingFrame({ stopSecs }),
            _transcription("I already told you."),
            new SleepFrame({ sleep: 0.6 }),
          ],
        },
      );

      const reading = read ? HESITATION_064() : null;
      expect(_perception(down)).toEqual([reading]);
    });
  }

  test("test_transcriptions_of_the_same_speech_share_one_deadline", async () => {
    const [down] = await runTest(
      _reader({
        classifier: new FakeAudioClassifier({ delays: [0.3] }),
        questions: AUDIO_QUESTIONS,
        timeout: 0.2,
      }),
      {
        framesToSend: [
          new VADUserStartedSpeakingFrame(),
          _audio(1, 2),
          _transcription("Just perfect."),
          _transcription("Exactly what I needed today."),
          new SleepFrame({ sleep: 0.05 }),
          new VADUserStoppedSpeakingFrame(),
          new SleepFrame({ sleep: 0.6 }),
        ],
      },
    );

    // The second waits no longer than the first, so neither gets the late clip.
    expect(_perception(down)).toEqual([null, null]);
  });

  test("test_a_transcription_stops_waiting_for_a_user_who_keeps_speaking", async () => {
    const reader = _setSpeechEndWaitSecs(
      _reader({ classifier: new FakeAudioClassifier(), questions: AUDIO_QUESTIONS }),
      0.1,
    );

    const [down] = await runTest(reader, {
      framesToSend: [
        new VADUserStartedSpeakingFrame(),
        _audio(1, 2),
        _transcription("I already told you."),
        new SleepFrame({ sleep: 0.5 }),
        new VADUserStoppedSpeakingFrame(),
      ],
    });

    expect(_perception(down)).toEqual([null]);
  });

  test("test_a_user_who_keeps_speaking_doesnt_get_their_earlier_speechs_reading", async () => {
    const reader = _setSpeechEndWaitSecs(
      _reader({ classifier: new FakeAudioClassifier(), questions: AUDIO_QUESTIONS }),
      0.1,
    );

    const [down] = await runTest(reader, {
      framesToSend: [
        new VADUserStartedSpeakingFrame(),
        _audio(1, 2),
        new VADUserStoppedSpeakingFrame(),
        new SleepFrame({ sleep: 0.1 }),
        new VADUserStartedSpeakingFrame(),
        _audio(2, 2),
        _transcription("And another thing."),
        new SleepFrame({ sleep: 0.5 }),
        new VADUserStoppedSpeakingFrame(),
      ],
    });

    expect(_perception(down)).toEqual([null]);
  });

  test("test_a_clip_read_after_its_turn_is_still_broadcast", async () => {
    const [down] = await runTest(
      _reader({
        classifier: new FakeAudioClassifier({ delays: [0.3] }),
        questions: AUDIO_QUESTIONS,
        timeout: 0.05,
      }),
      {
        framesToSend: [
          new VADUserStartedSpeakingFrame(),
          _audio(1, 2),
          new VADUserStoppedSpeakingFrame(),
          _transcription("Hello."),
          new UserStoppedSpeakingFrame(),
          new SleepFrame({ sleep: 0.5 }),
        ],
      },
    );

    expect(_perception(down)).toEqual([null]);
    expect(_readings(down)).toEqual([HESITATION_064()]);
  });

  test("test_an_interruption_doesnt_drop_a_transcription_waiting_for_its_reading", async () => {
    const [down] = await runTest(
      _reader({
        classifier: new FakeAudioClassifier({ delays: [0.2] }),
        questions: AUDIO_QUESTIONS,
      }),
      {
        framesToSend: [
          new VADUserStartedSpeakingFrame(),
          _audio(1, 2),
          new VADUserStoppedSpeakingFrame(),
          _transcription("I've been on hold for an hour."),
          new SleepFrame({ sleep: 0.05 }),
          new InterruptionFrame(),
          new SleepFrame({ sleep: 0.4 }),
        ],
      },
    );

    expect(_perception(down)).toEqual([HESITATION_064()]);
  });

  test("test_only_the_last_transcription_of_the_users_speech_is_finalized", async () => {
    const [down] = await runTest(
      _reader({ classifier: new FakeAudioClassifier(), questions: AUDIO_QUESTIONS }),
      {
        framesToSend: [
          new VADUserStartedSpeakingFrame(),
          _audio(1, 2),
          _transcription("Just perfect.", { finalized: true }),
          _transcription("Exactly what I needed today."),
          new SleepFrame({ sleep: 0.05 }),
          new VADUserStoppedSpeakingFrame(),
          new SleepFrame({ sleep: 0.1 }),
        ],
      },
    );

    expect(_finalized(down)).toEqual([false, true]);
  });

  test("test_a_transcription_sent_within_the_stts_latency_goes_with_the_rest", async () => {
    const [down] = await runTest(
      _reader({ classifier: new FakeAudioClassifier(), questions: AUDIO_QUESTIONS }),
      {
        framesToSend: [
          new STTMetadataFrame({ serviceName: "stt", ttfsP99Latency: 0.3 }),
          new VADUserStartedSpeakingFrame(),
          _audio(1, 2),
          _transcription("This is ridiculous."),
          new VADUserStoppedSpeakingFrame(),
          new SleepFrame({ sleep: 0.15 }),
          _transcription("Nobody can tell me anything."),
          new SleepFrame({ sleep: 0.4 }),
        ],
      },
    );

    expect(_finalized(down)).toEqual([false, true]);
  });

  test("test_no_transcription_is_finalized_when_the_user_speaks_again_before_the_reading", async () => {
    const [down] = await runTest(
      _reader({
        classifier: new FakeAudioClassifier({ delays: [0.2] }),
        questions: AUDIO_QUESTIONS,
      }),
      {
        framesToSend: [
          new VADUserStartedSpeakingFrame(),
          _audio(1, 2),
          new VADUserStoppedSpeakingFrame(),
          _transcription("This is ridiculous."),
          new SleepFrame({ sleep: 0.05 }),
          new VADUserStartedSpeakingFrame(),
          new SleepFrame({ sleep: 0.3 }),
          new VADUserStoppedSpeakingFrame(),
        ],
      },
    );

    expect(_finalized(down)).toEqual([false]);
  });

  test("test_an_audio_reader_adds_its_wait_to_the_stt_latency_it_passes_on", async () => {
    const [down] = await runTest(
      _reader({ classifier: new FakeAudioClassifier(), questions: AUDIO_QUESTIONS, timeout: 0.5 }),
      { framesToSend: [new STTMetadataFrame({ serviceName: "stt", ttfsP99Latency: 0.3 })] },
    );

    _expectApprox(_stt_latencies(down), [0.8]);
  });

  test("test_an_unusable_audio_reader_passes_the_stt_latency_on_as_it_is", async () => {
    const [down] = await runTest(
      _reader({
        classifier: new FakeAudioClassifier({ setupError: new ClassifierError("no key") }),
        questions: AUDIO_QUESTIONS,
      }),
      { framesToSend: [new STTMetadataFrame({ serviceName: "stt", ttfsP99Latency: 0.3 })] },
    );

    _expectApprox(_stt_latencies(down), [0.3]);
  });

  const TONE = signal("tone", {
    labels: [
      ["frustrated", 0.7],
      ["confused", 0.2],
    ],
  });
  const HESITATION = signal("hesitation", { value: 0.64 });
  const ENERGY = signal("energy", { value: 0.68 });

  /** A source that asks `classifier` the questions with these names. */
  function _source(
    classifier: BaseClassifier,
    names: string[],
    options: { timeout?: number | null } = {},
  ): PerceptionSource {
    const questions: Record<string, PerceptionQuestion> = {};
    for (const name of names) {
      questions[name] = QUESTIONS[name] as PerceptionQuestion;
    }
    return new PerceptionSource({ classifier, questions, timeout: options.timeout ?? null });
  }

  /** Two seconds of the user's speech, then its transcription. */
  function _speech(text: string): Frame[] {
    return [
      new VADUserStartedSpeakingFrame(),
      _audio(1, 2),
      new VADUserStoppedSpeakingFrame(),
      _transcription(text),
    ];
  }

  /** Answers once another classifier has been asked too, so only when both are asked at once. */
  class MeetingClassifier extends FakeClassifier {
    askedNow = new Event();
    other: MeetingClassifier | null = null;

    protected override async _ask(
      state: ClassifierValue,
      questions: Readonly<Record<string, ClassifierQuestion>>,
      inputs: readonly ClassifierInput[] = [],
    ): Promise<[Record<string, ClassifierResult>, LLMTokenUsage | null]> {
      this.askedNow.set();
      if (!this.other) {
        throw new Error("assert self.other");
      }
      await this.other.askedNow.wait();
      return await super._ask(state, questions, inputs);
    }
  }

  test("test_the_sources_signals_are_declared_together", async () => {
    const reader = new PerceptionReader({
      sources: [
        _source(new FakeClassifier(), ["tone"]),
        _source(new FakeAudioClassifier(), ["hesitation", "energy"]),
      ],
    });

    const [down] = await runTest(reader, { framesToSend: [] });

    const metadata = down.filter((f) => f instanceof PerceptionMetadataFrame);
    expect(metadata.map((f) => f.perception.signals.map((t) => t.name))).toEqual([
      ["tone", "hesitation", "energy"],
    ]);
  });

  test("test_text_sources_write_one_reading_in_their_order", async () => {
    const [down] = await runTest(
      new PerceptionReader({
        sources: [
          _source(new FakeClassifier(), ["hesitation"]),
          _source(new FakeClassifier(), ["tone", "energy"]),
        ],
      }),
      { framesToSend: [_transcription("I already gave you my order number.")] },
    );

    expect(_perception(down)).toEqual([[HESITATION, TONE, ENERGY]]);
  });

  test("test_text_sources_are_asked_at_the_same_time", async () => {
    const first = new MeetingClassifier();
    const second = new MeetingClassifier();
    first.other = second;
    second.other = first;

    const [down] = await runTest(
      new PerceptionReader({
        sources: [_source(first, ["tone"]), _source(second, ["hesitation"])],
      }),
      { framesToSend: [_transcription("Hello.")] },
    );

    expect(_perception(down)).toEqual([[TONE, HESITATION]]);
  });

  test("test_a_source_reads_the_words_while_another_hears_them", async () => {
    const words = new FakeClassifier();
    const voice = new FakeAudioClassifier();

    const [down] = await runTest(
      new PerceptionReader({ sources: [_source(words, ["tone"]), _source(voice, ["hesitation"])] }),
      {
        framesToSend: [
          new LLMContextAssistantTurnFrame({ text: "What's your order number?", timestamp: "now" }),
          new SleepFrame({ sleep: 0.05 }),
          ..._speech("I already gave it to you."),
        ],
      },
    );

    expect(words.asked.map(([state]) => state)).toEqual([
      { assistant: "What's your order number?", user: "I already gave it to you." },
    ]);
    expect(voice.clips).toEqual([_clip(_pcm(1, 2))]);
    expect(_perception(down)).toEqual([[TONE, HESITATION]]);
  });

  test("test_a_reading_follows_the_sources_order_not_the_order_they_read_in", async () => {
    const [down] = await runTest(
      new PerceptionReader({
        sources: [
          _source(new FakeAudioClassifier({ delays: [0.2] }), ["hesitation"]),
          _source(new FakeClassifier(), ["tone"]),
        ],
      }),
      { framesToSend: _speech("I already told you.") },
    );

    expect(_perception(down)).toEqual([[HESITATION, TONE]]);
  });

  test("test_a_held_transcription_waits_for_its_words_to_be_read", async () => {
    const [down] = await runTest(
      new PerceptionReader({
        sources: [
          _source(new FakeClassifier({ delay: 0.2 }), ["tone"]),
          _source(new FakeAudioClassifier(), ["hesitation"]),
        ],
      }),
      { framesToSend: _speech("I already told you.") },
    );

    expect(_perception(down)).toEqual([[TONE, HESITATION]]);
  });

  test("test_each_transcription_of_a_speech_gets_its_own_words_reading_and_the_clips", async () => {
    const words = new FakeClassifier();

    const [down] = await runTest(
      new PerceptionReader({
        sources: [_source(words, ["tone"]), _source(new FakeAudioClassifier(), ["hesitation"])],
      }),
      {
        framesToSend: [
          new VADUserStartedSpeakingFrame(),
          _audio(1, 2),
          _transcription("I already told you."),
          _transcription("Twice."),
          new VADUserStoppedSpeakingFrame(),
        ],
      },
    );

    expect(words.asked.map(([state]) => state)).toEqual([
      { user: "I already told you." },
      { user: "Twice." },
    ]);
    expect(_perception(down)).toEqual([
      [TONE, HESITATION],
      [TONE, HESITATION],
    ]);
  });

  test("test_a_late_source_leaves_only_its_signals_out", async () => {
    const [down, up] = await runTest(
      new PerceptionReader({
        sources: [
          _source(new FakeClassifier({ delay: 1.0 }), ["tone"], { timeout: 0.05 }),
          _source(new FakeClassifier(), ["hesitation"]),
        ],
      }),
      { framesToSend: [_transcription("Hello.")] },
    );

    expect(_perception(down)).toEqual([[HESITATION]]);
    expect(_errors(up)).toEqual([]);
  });

  test("test_a_failed_source_is_reported_and_leaves_only_its_signals_out", async () => {
    const [down, up] = await runTest(
      new PerceptionReader({
        sources: [
          _source(new FakeClassifier({ error: new ClassifierError("down") }), ["tone"]),
          _source(new FakeClassifier(), ["hesitation"]),
        ],
      }),
      { framesToSend: [_transcription("Hello.")] },
    );

    expect(_perception(down)).toEqual([[HESITATION]]);
    expect(_errors(up).length).toBeGreaterThan(0);
  });

  test("test_a_late_clip_reading_leaves_the_words_reading", async () => {
    const [down] = await runTest(
      new PerceptionReader({
        sources: [
          _source(new FakeClassifier(), ["tone"]),
          _source(new FakeAudioClassifier({ delays: [1.0] }), ["hesitation"], { timeout: 0.05 }),
        ],
      }),
      { framesToSend: _speech("Hello.") },
    );

    expect(_perception(down)).toEqual([[TONE]]);
  });

  test("test_a_late_words_reading_leaves_the_clips_reading", async () => {
    const [down] = await runTest(
      new PerceptionReader({
        sources: [
          _source(new FakeClassifier({ delay: 1.0 }), ["tone"], { timeout: 0.05 }),
          _source(new FakeAudioClassifier(), ["hesitation"]),
        ],
      }),
      { framesToSend: _speech("Hello.") },
    );

    expect(_perception(down)).toEqual([[HESITATION]]);
  });

  test("test_a_transcription_no_source_read_passes_unread", async () => {
    const [down] = await runTest(
      new PerceptionReader({
        sources: [
          _source(new FakeClassifier({ delay: 1.0 }), ["tone"], { timeout: 0.05 }),
          _source(new FakeAudioClassifier({ delays: [1.0] }), ["hesitation"], { timeout: 0.05 }),
        ],
      }),
      { framesToSend: _speech("Hello.") },
    );

    expect(_perception(down)).toEqual([null]);
  });

  test("test_each_audio_source_hears_a_clip_of_the_length_its_classifier_takes", async () => {
    const whole = new FakeAudioClassifier({ minSecs: 0.5 });
    const short = new FakeAudioClassifier({ minSecs: 0.5, maxSecs: 1.0 });
    const long = new FakeAudioClassifier({ minSecs: 3.0 });

    await runTest(
      new PerceptionReader({
        sources: [
          _source(whole, ["tone"]),
          _source(short, ["hesitation"]),
          _source(long, ["energy"]),
        ],
      }),
      {
        framesToSend: [
          new VADUserStartedSpeakingFrame(),
          _audio(1, 1),
          new VADUserStoppedSpeakingFrame(),
          new VADUserStartedSpeakingFrame(),
          _audio(2, 1),
          _audio(3, 1),
          new VADUserStoppedSpeakingFrame(),
          _transcription("I already told you."),
        ],
      },
    );

    // The latest speech, its last second, and the latest with the speech before it.
    expect(whole.clips.at(-1)).toEqual(_clip(_pcm(2, 1), _pcm(3, 1)));
    expect(short.clips.at(-1)).toEqual(_clip(_pcm(3, 1)));
    expect(long.clips).toEqual([_clip(_pcm(1, 1), _pcm(2, 1), _pcm(3, 1))]);
  });

  test("test_each_sources_reading_is_broadcast_as_its_own", async () => {
    const [down, up] = await runTest(
      new PerceptionReader({
        sources: [
          _source(new FakeClassifier(), ["tone"]),
          _source(new FakeAudioClassifier(), ["hesitation"]),
        ],
      }),
      { framesToSend: _speech("Hello.") },
    );

    for (const readings of [_readings(down), _readings(up)]) {
      const sorted = [...readings].sort((a, b) =>
        (a[0] as PerceptionSignal).name < (b[0] as PerceptionSignal).name ? -1 : 1,
      );
      expect(sorted).toEqual([[HESITATION], [TONE]]);
    }
  });

  test("test_every_classifiers_metrics_are_pushed", async () => {
    const words = new FakeClassifier();
    const voice = new FakeAudioClassifier();

    const [down] = await runTest(
      new PerceptionReader({ sources: [_source(words, ["tone"]), _source(voice, ["hesitation"])] }),
      {
        framesToSend: [..._speech("Hello."), new SleepFrame({ sleep: 0.2 })],
        pipelineParams: new PipelineParams({ enableMetrics: true }),
      },
    );

    const measured = new Set(
      down.filter((f) => f instanceof MetricsFrame).flatMap((f) => f.data.map((d) => d.processor)),
    );
    expect(measured.has(words.name)).toBe(true);
    expect(measured.has(voice.name)).toBe(true);
  });

  for (const [wordsTimeout, expected, id] of [
    [0.1, 1.0, "0.1-1.0"],
    [0.9, 1.2, "0.9-1.2"],
  ] as const) {
    test(`test_a_reader_that_hears_adds_its_longest_wait_to_the_stt_latency[${id}]`, async () => {
      const [down] = await runTest(
        new PerceptionReader({
          sources: [
            _source(new FakeClassifier(), ["tone"], { timeout: wordsTimeout }),
            _source(new FakeAudioClassifier(), ["hesitation"], { timeout: 0.2 }),
            _source(new FakeAudioClassifier(), ["energy"], { timeout: 0.7 }),
          ],
        }),
        { framesToSend: [new STTMetadataFrame({ serviceName: "stt", ttfsP99Latency: 0.3 })] },
      );

      _expectApprox(_stt_latencies(down), [expected]);
    });
  }

  test("test_a_source_that_cant_be_set_up_leaves_the_reader_unusable", async () => {
    const words = new FakeClassifier();
    const reader = new PerceptionReader({
      sources: [
        _source(words, ["tone"]),
        _source(new FakeAudioClassifier({ setupError: new ClassifierError("no key") }), [
          "hesitation",
        ]),
      ],
    });

    const [down, up] = await runTest(reader, { framesToSend: _speech("Hello.") });

    expect(reader.isUsable).toBe(false);
    expect(_errors(up).length).toBeGreaterThan(0);
    expect(down.filter((f) => f instanceof PerceptionMetadataFrame)).toEqual([]);
    expect(_perception(down)).toEqual([null]);
    expect(words.asked).toEqual([]);
  });

  test("test_two_sources_cant_report_a_signal_of_the_same_name", () => {
    expect(
      () =>
        new PerceptionReader({
          sources: [
            _source(new FakeClassifier(), ["tone", "hesitation"]),
            _source(new FakeAudioClassifier(), ["hesitation"]),
          ],
        }),
    ).toThrow(/hesitation/);
  });

  test("test_a_classifier_goes_in_one_source", () => {
    const classifier = new FakeClassifier();

    expect(
      () =>
        new PerceptionReader({
          sources: [_source(classifier, ["tone"]), _source(classifier, ["energy"])],
        }),
    ).toThrow(Error);
  });

  test("test_a_reader_needs_a_source", () => {
    expect(() => new PerceptionReader({ sources: [] })).toThrow(Error);
  });

  test("test_a_source_takes_its_classifiers_default_timeout", () => {
    expect(_source(new FakeClassifier(), ["tone"]).timeout).toBe(0.5);
    expect(_source(new FakeAudioClassifier(), ["tone"]).timeout).toBe(2.0);
    expect(_source(new FakeAudioClassifier(), ["tone"], { timeout: 0.3 }).timeout).toBe(0.3);
  });

  test("test_a_sources_name_that_cant_be_written_in_a_reading_is_refused", () => {
    expect(
      () =>
        new PerceptionSource({
          classifier: new FakeClassifier(),
          questions: { "speech rate": QUESTIONS.energy as PerceptionQuestion },
        }),
    ).toThrow(Error);
  });

  const SPEECH_RATE = signal("speech_rate", { value: 4.1 });
  const STT_SIGNALS = new PerceptionCapabilities({
    signals: [new PerceptionTerm({ name: "speech_rate", description: "Words per second." })],
  });

  /** The frame, carrying the STT service's reading. */
  function _read_by_the_stt<
    F extends TranscriptionFrame | InterimTranscriptionFrame | EagerTranscriptionFrame,
  >(frame: F): F {
    frame.perception = [SPEECH_RATE];
    return frame;
  }

  function _declared(frames: Frame[]): string[][] {
    return frames
      .filter((f) => f instanceof PerceptionMetadataFrame)
      .map((f) => f.perception.signals.map((term) => term.name));
  }

  test("test_a_reading_is_added_to_the_one_the_transcription_carries", async () => {
    const [down] = await runTest(
      new PerceptionReader({ sources: [_source(new FakeClassifier(), ["hesitation"])] }),
      { framesToSend: [_read_by_the_stt(_transcription("Hello."))] },
    );

    expect(_perception(down)).toEqual([[SPEECH_RATE, HESITATION]]);
  });

  test("test_a_signal_read_before_the_reader_too_keeps_the_higher_of_each_label", async () => {
    const frame = _transcription("Hello.");
    frame.perception = [
      signal("tone", {
        labels: [
          ["calm", 0.9],
          ["frustrated", 0.1],
        ],
      }),
    ];

    const [down] = await runTest(
      new PerceptionReader({ sources: [_source(new FakeClassifier(), ["tone"])] }),
      { framesToSend: [frame] },
    );

    expect(_perception(down)).toEqual([
      [
        signal("tone", {
          labels: [
            ["calm", 0.9],
            ["frustrated", 0.7],
            ["confused", 0.2],
          ],
        }),
      ],
    ]);
  });

  test("test_a_transcription_the_reader_doesnt_read_keeps_the_reading_it_carries", async () => {
    const [down] = await runTest(
      new PerceptionReader({
        sources: [_source(new FakeClassifier({ delay: 1.0 }), ["hesitation"], { timeout: 0.05 })],
      }),
      { framesToSend: [_read_by_the_stt(_transcription("Hello."))] },
    );

    expect(_perception(down)).toEqual([[SPEECH_RATE]]);
  });

  test("test_a_held_transcription_gets_the_heard_reading_added_to_its_own", async () => {
    const speech = _speech("Hello.");
    const transcription = speech.pop() as TranscriptionFrame;

    const [down] = await runTest(
      new PerceptionReader({ sources: [_source(new FakeAudioClassifier(), ["hesitation"])] }),
      { framesToSend: [...speech, _read_by_the_stt(transcription)] },
    );

    expect(_perception(down)).toEqual([[SPEECH_RATE, HESITATION]]);
  });

  test("test_provisional_readings_and_readings_made_before_the_reader_pass_on", async () => {
    const [down] = await runTest(
      new PerceptionReader({ sources: [_source(new FakeClassifier(), ["hesitation"])] }),
      {
        framesToSend: [
          new PerceptionFrame({ perception: [SPEECH_RATE] }),
          _read_by_the_stt(
            new InterimTranscriptionFrame({ text: "Hel", userId: "", timestamp: "now" }),
          ),
          _read_by_the_stt(
            new EagerTranscriptionFrame({ text: "Hello.", userId: "", timestamp: "now" }),
          ),
        ],
      },
    );

    expect(down.filter((f) => f instanceof PerceptionFrame).map((f) => f.perception)).toEqual([
      [SPEECH_RATE],
    ]);
    const provisional = down.filter(
      (f) => f instanceof InterimTranscriptionFrame || f instanceof EagerTranscriptionFrame,
    );
    expect(provisional.map((f) => f.perception)).toEqual([[SPEECH_RATE], [SPEECH_RATE]]);
  });

  test("test_the_signals_declared_before_the_reader_are_declared_with_its_own", async () => {
    const reader = new PerceptionReader({
      sources: [_source(new FakeClassifier(), ["hesitation"])],
    });

    const [down] = await runTest(reader, {
      framesToSend: [new PerceptionMetadataFrame({ serviceName: "stt", perception: STT_SIGNALS })],
    });

    expect(_declared(down)).toEqual([["hesitation"], ["speech_rate", "hesitation"]]);
    expect(
      new Set(down.filter((f) => f instanceof PerceptionMetadataFrame).map((f) => f.serviceName)),
    ).toEqual(new Set([reader.name]));
  });

  test("test_an_unusable_reader_declares_the_signals_declared_before_it", async () => {
    const [down] = await runTest(
      new PerceptionReader({
        sources: [
          _source(new FakeClassifier({ setupError: new ClassifierError("no model") }), ["tone"]),
        ],
      }),
      {
        framesToSend: [
          new PerceptionMetadataFrame({ serviceName: "stt", perception: STT_SIGNALS }),
          _read_by_the_stt(_transcription("Hello.")),
        ],
      },
    );

    expect(_declared(down)).toEqual([["speech_rate"]]);
    expect(_perception(down)).toEqual([[SPEECH_RATE]]);
  });

  test("test_a_replacing_reader_replaces_the_reading_the_transcription_carries", async () => {
    const [down] = await runTest(
      new PerceptionReader({
        sources: [_source(new FakeClassifier(), ["hesitation"])],
        replacePerception: true,
      }),
      {
        framesToSend: [
          new PerceptionMetadataFrame({ serviceName: "stt", perception: STT_SIGNALS }),
          _read_by_the_stt(_transcription("Hello.")),
        ],
      },
    );

    // A turn it doesn't read keeps the STT's reading, so both are still declared.
    expect(_declared(down)).toEqual([["hesitation"], ["speech_rate", "hesitation"]]);
    expect(_perception(down)).toEqual([[HESITATION]]);
  });

  test("test_a_replacing_reader_keeps_the_reading_of_a_turn_it_doesnt_read", async () => {
    const [down] = await runTest(
      new PerceptionReader({
        sources: [_source(new FakeClassifier({ delay: 1.0 }), ["hesitation"], { timeout: 0.05 })],
        replacePerception: true,
      }),
      { framesToSend: [_read_by_the_stt(_transcription("Hello."))] },
    );

    expect(_perception(down)).toEqual([[SPEECH_RATE]]);
  });
});
