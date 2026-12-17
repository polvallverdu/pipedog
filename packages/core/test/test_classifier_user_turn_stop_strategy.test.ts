// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_classifier_user_turn_stop_strategy.py

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { sleep } from "@pipedog/asyncio";

import {
  BaseClassifier,
  type ChoiceQuestion,
  ChoiceResult,
  ClassifierError,
  type ClassifierQuestion,
  type ClassifierResult,
  type ClassifierValue,
} from "../src/classifiers/base_classifier.ts";
import { SystemClock } from "../src/clocks/system_clock.ts";
import {
  type Frame,
  InterimTranscriptionFrame,
  MetricsFrame,
  ProposedUserStartedSpeakingFrame,
  ProposedUserStoppedSpeakingFrame,
  STTMetadataFrame,
  TranscriptionFinalizedFrame,
  TranscriptionFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "../src/frames/frames.ts";
import type { LLMTokenUsage } from "../src/metrics/metrics.ts";
import { ProcessingMetricsData } from "../src/metrics/metrics.ts";
import { LLMContext } from "../src/processors/aggregators/llm_context.ts";
import {
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "../src/processors/frame_processor.ts";
import { VADUserTurnStartStrategy } from "../src/turns/user_start/index.ts";
import { TURN_COMPLETION_QUESTION } from "../src/turns/user_stop/classifier_user_turn_stop_strategy.ts";
import {
  BaseUserTurnStopStrategy,
  ClassifierUserTurnStopStrategy,
  TurnAnalyzerUserTurnStopStrategy,
} from "../src/turns/user_stop/index.ts";
import { UserTurnController } from "../src/turns/user_turn_controller.ts";
import {
  ClassifierUserTurnStrategies,
  MergeMode,
  UserTurnStrategies,
  UserTurnStrategiesParams,
} from "../src/turns/user_turn_strategies.ts";
import { type BaseTaskManager, TaskManager } from "../src/utils/asyncio/task_manager.ts";

/** Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`. */
function frameProcessorSetup(
  taskManager: BaseTaskManager | null = null,
  options: Partial<FrameProcessorSetupOptions> = {},
): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    ...options,
    taskManager: taskManager as BaseTaskManager,
  });
}

const SETTLE = 0.1;

type Answer = string | Error;

class _FakeClassifier extends BaseClassifier {
  answers: Answer[];
  delay: number;
  asked: ClassifierValue[] = [];
  setUpWith: unknown = null;
  cleanedUp = false;

  constructor(answers: Answer[] = [], options: { delay?: number } = {}) {
    super();
    this.answers = [...answers];
    this.delay = options.delay ?? 0.0;
  }

  override async setup(taskManager: BaseTaskManager | unknown): Promise<void> {
    await super.setup(taskManager);
    this.setUpWith = taskManager;
  }

  override async cleanup(): Promise<void> {
    await super.cleanup();
    this.cleanedUp = true;
  }

  protected async _ask(
    state: ClassifierValue,
    questions: Readonly<Record<string, ClassifierQuestion>>,
  ): Promise<[Record<string, ClassifierResult>, LLMTokenUsage | null]> {
    this.asked.push(state);
    if (this.delay) {
      await sleep(this.delay);
    }
    const answer = this.answers.shift() as Answer;
    if (answer instanceof Error) {
      throw answer;
    }
    const results: Record<string, ClassifierResult> = {};
    for (const [name, question] of Object.entries(questions)) {
      const probabilities: Record<string, number> = {};
      for (const o of Object.keys((question as ChoiceQuestion).options)) {
        probabilities[o] = o === answer ? 1.0 : 0.0;
      }
      results[name] = new ChoiceResult({ choice: answer, probabilities, confidence: 0.9 });
    }
    return [results, null];
  }
}

/** Decides the user is done as soon as VAD stops, like a quick smart turn. */
class _VADStopStrategy extends BaseUserTurnStopStrategy {
  override async processFrame(frame: Frame): Promise<void> {
    if (frame instanceof VADUserStoppedSpeakingFrame) {
      await this.reportUserTurnStopped();
    }
  }
}

function _said(text: string, finalized = false): TranscriptionFrame {
  return new TranscriptionFrame({ text, userId: "", timestamp: "", finalized });
}

function _heard(text: string): InterimTranscriptionFrame {
  return new InterimTranscriptionFrame({ text, userId: "", timestamp: "" });
}

describe("TestClassifierUserTurnStopStrategy", () => {
  let taskManager: TaskManager;
  let stopped: unknown[];
  let classifier: _FakeClassifier;
  let strategy: ClassifierUserTurnStopStrategy;

  beforeEach(() => {
    taskManager = new TaskManager();
    stopped = [];
  });

  afterEach(async () => {
    await strategy.cleanup();
  });

  async function _start(
    answers: Answer[],
    options: {
      context?: LLMContext | null;
      delay?: number;
      sttLatency?: number;
      shortTimeout?: number;
      longTimeout?: number;
      classificationTimeout?: number;
    } = {},
  ): Promise<void> {
    const { context = null, delay = 0.0, sttLatency = 0.0, ...kwargs } = options;
    classifier = new _FakeClassifier(answers, { delay });
    strategy = new ClassifierUserTurnStopStrategy({ classifier, context, ...kwargs });

    strategy.addEventHandler("on_user_turn_stopped", async (_strategy, params) => {
      stopped.push(params);
    });

    await strategy.setup(frameProcessorSetup(taskManager));
    await strategy.processFrame(
      new STTMetadataFrame({ serviceName: "stt", ttfsP99Latency: sttLatency }),
    );
    await strategy.handleUserTurnStarted();
  }

  async function _say(...texts: string[]): Promise<void> {
    await strategy.processFrame(new VADUserStartedSpeakingFrame());
    for (const text of texts) {
      await strategy.processFrame(_said(text));
    }
    await strategy.processFrame(new VADUserStoppedSpeakingFrame());
    await sleep(SETTLE);
  }

  test("test_complete_reports_that_the_user_is_done", async () => {
    await _start(["complete"]);
    await _say("I'd like to", "book a table.");

    expect(classifier.asked).toEqual([{ user: "I'd like to book a table." }]);
    expect(stopped.length).toEqual(1);
  });

  test("test_nothing_is_asked_while_the_user_speaks", async () => {
    await _start(["complete"]);
    await strategy.processFrame(new VADUserStartedSpeakingFrame());
    await strategy.processFrame(_said("I'd like to"));
    await sleep(SETTLE);
    expect(classifier.asked).toEqual([]);

    await strategy.processFrame(new VADUserStoppedSpeakingFrame());
    await sleep(SETTLE);
    expect(classifier.asked.length).toEqual(1);
  });

  test("test_a_transcription_after_the_pause_is_classified", async () => {
    await _start(["complete"]);
    await _say();
    expect(classifier.asked).toEqual([]);

    await strategy.processFrame(_said("book a table."));
    await sleep(SETTLE);
    expect(classifier.asked).toEqual([{ user: "book a table." }]);
    expect(stopped.length).toEqual(1);
  });

  test("test_a_pause_waits_for_the_stt_latency", async () => {
    await _start(["complete"], { sttLatency: 0.3 });
    await _say("book a table.");
    expect(classifier.asked).toEqual([]);

    await sleep(0.3);
    expect(stopped.length).toEqual(1);
  });

  test("test_the_stt_latency_counts_from_when_the_user_stopped", async () => {
    await _start(["complete"], { sttLatency: 0.3 });
    await strategy.processFrame(new VADUserStartedSpeakingFrame());
    await strategy.processFrame(_said("book a table."));
    await strategy.processFrame(new VADUserStoppedSpeakingFrame({ stopSecs: 0.3 }));
    await sleep(SETTLE);

    expect(stopped.length).toEqual(1);
  });

  test("test_a_finalized_transcription_does_not_wait_for_the_stt_latency", async () => {
    await _start(["complete"], { sttLatency: 1.0 });
    await _say();
    await strategy.processFrame(_said("book a table.", true));
    await sleep(SETTLE);

    expect(stopped.length).toEqual(1);
  });

  test("test_a_finalization_after_the_words_does_not_wait_for_the_stt_latency", async () => {
    // An STT can deliver the words first and confirm they were the last after.
    await _start(["complete"], { sttLatency: 1.0 });
    await strategy.processFrame(new VADUserStartedSpeakingFrame());
    await strategy.processFrame(_said("book a table."));
    await strategy.processFrame(new VADUserStoppedSpeakingFrame());
    await sleep(SETTLE);
    expect(stopped).toEqual([]);

    await strategy.processFrame(new TranscriptionFinalizedFrame());
    await sleep(SETTLE);

    expect(stopped.length).toEqual(1);
  });

  test("test_speaking_again_waits_for_the_new_words", async () => {
    // The new words' transcription usually lands after the next pause.
    await _start(["short", "complete"], { sttLatency: 1.0, shortTimeout: 5.0 });
    await _say();
    await strategy.processFrame(_said("I'd like to", true));
    await sleep(SETTLE);
    await _say();
    expect(classifier.asked.length).toEqual(1);

    await strategy.processFrame(_said("book a table.", true));
    await sleep(SETTLE);
    expect(classifier.asked[1]).toEqual({ user: "I'd like to book a table." });
    expect(stopped.length).toEqual(1);
  });

  test("test_a_transcription_finalized_before_the_stop_does_not_wait", async () => {
    // An STT can finalize the user's words before VAD reports the stop.
    await _start(["complete"], { sttLatency: 1.0 });
    await strategy.processFrame(new VADUserStartedSpeakingFrame());
    await strategy.processFrame(_said("book a table.", true));
    await strategy.processFrame(new VADUserStoppedSpeakingFrame());
    await sleep(SETTLE);

    expect(stopped.length).toEqual(1);
  });

  test("test_an_interim_transcription_holds_the_pause", async () => {
    // An interim transcription means more words are on their way.
    await _start(["short", "complete"], { sttLatency: 1.0, shortTimeout: 5.0 });
    await _say();
    await strategy.processFrame(_said("book a", true));
    await strategy.processFrame(_heard("table"));
    await strategy.processFrame(_said("table"));
    await sleep(SETTLE);

    expect(classifier.asked).toEqual([{ user: "book a" }]);
  });

  test("test_a_proposed_stop_does_not_wait_for_the_stt_latency", async () => {
    // A service proposes the stop after pushing the transcription.
    await _start(["complete"], { sttLatency: 1.0 });
    await strategy.processFrame(new ProposedUserStartedSpeakingFrame());
    await strategy.processFrame(_said("book a table."));
    await strategy.processFrame(new ProposedUserStoppedSpeakingFrame());
    await sleep(SETTLE);

    expect(stopped.length).toEqual(1);
  });

  test("test_the_same_words_are_asked_about_once", async () => {
    await _start(["complete"]);
    await _say("book a table.");
    await strategy.processFrame(new VADUserStoppedSpeakingFrame());
    await sleep(SETTLE);

    expect(classifier.asked.length).toEqual(1);
  });

  test("test_speech_without_new_words_asks_again", async () => {
    // The controller clears the stop decisions on any speech, such as a cough.
    await _start(["complete", "complete"]);
    await _say("book a table.");
    await _say();

    expect(classifier.asked.length).toEqual(2);
    expect(stopped.length).toEqual(2);
  });

  test("test_short_waits_before_reporting", async () => {
    await _start(["short"], { shortTimeout: 0.3 });
    await _say("I'd like to");
    expect(stopped).toEqual([]);
    expect(strategy.decisionScheduled).toBe(true);

    await sleep(0.3);
    expect(stopped.length).toEqual(1);
    expect(strategy.decisionScheduled).toBe(false);
  });

  test("test_long_waits_before_reporting", async () => {
    await _start(["long"], { longTimeout: 0.3 });
    await _say("let me think");
    expect(stopped).toEqual([]);

    await sleep(0.3);
    expect(stopped.length).toEqual(1);
  });

  test("test_speaking_again_ends_the_wait_and_classifies_the_whole_turn", async () => {
    await _start(["short", "complete"], { shortTimeout: 0.3 });
    await _say("I'd like to");
    await _say("book a table.");
    await sleep(0.3);

    expect(classifier.asked[1]).toEqual({ user: "I'd like to book a table." });
    expect(stopped.length).toEqual(1);
  });

  test("test_speaking_again_drops_a_verdict_on_its_way", async () => {
    await _start(["complete", "short"], { delay: 0.2, shortTimeout: 5.0 });
    await strategy.processFrame(_said("I'd like to"));
    await strategy.processFrame(new VADUserStartedSpeakingFrame());
    await sleep(0.3);

    expect(stopped).toEqual([]);
  });

  test("test_a_classifier_error_leaves_the_turn_to_the_others", async () => {
    await _start([new ClassifierError("down")]);
    await _say("hello");

    expect(stopped.length).toEqual(1);
  });

  test("test_a_slow_classifier_leaves_the_turn_to_the_others", async () => {
    await _start(["short"], { delay: 0.5, classificationTimeout: 0.1 });
    await _say("hello");
    await sleep(0.1);

    expect(stopped.length).toEqual(1);
  });

  test("test_nothing_is_asked_outside_a_turn", async () => {
    await _start(["complete"]);
    await strategy.handleUserTurnStopped();
    await _say("hello");

    expect(classifier.asked).toEqual([]);
  });

  test("test_context_adds_the_assistants_last_message", async () => {
    const context = new LLMContext({
      messages: [
        { role: "system", content: "Be brief." },
        { role: "assistant", content: "Where would you go?" },
        { role: "user", content: "hmm" },
      ],
    });
    await _start(["long"], { context, longTimeout: 5.0 });
    await _say("that's interesting");

    expect(classifier.asked).toEqual([
      { assistant: "Where would you go?", user: "that's interesting" },
    ]);
  });

  test("test_each_classification_pushes_its_metrics", async () => {
    await _start(["complete"]);
    const pushed: Frame[] = [];

    strategy.addEventHandler("on_push_frame", async (_strategy, frame, _direction) => {
      pushed.push(frame as Frame);
    });

    await _say("book a table.");

    const metrics = pushed.filter((f) => f instanceof MetricsFrame) as MetricsFrame[];
    expect(metrics.length).toEqual(1);
    expect(metrics[0]?.data.length).toEqual(1);
    const processing = metrics[0]?.data[0];
    expect(processing).toBeInstanceOf(ProcessingMetricsData);
    expect(processing?.processor).toEqual(classifier.name);
  });

  test("test_the_classifier_is_set_up_and_cleaned_up", async () => {
    await _start(["complete"]);

    expect(classifier.setUpWith).toBe(taskManager);
    await strategy.cleanup();
    expect(classifier.cleanedUp).toBe(true);
  });
});

describe("TestClassifierInTheTurnController", () => {
  let taskManager: TaskManager;
  let stops: unknown[];
  let controller: UserTurnController;

  beforeEach(() => {
    taskManager = new TaskManager();
    stops = [];
  });

  afterEach(async () => {
    await controller.cleanup();
  });

  async function _start(
    answers: Answer[],
    options: {
      vadStrategy?: boolean;
      shortTimeout?: number;
      longTimeout?: number;
      classificationTimeout?: number;
    } = {},
  ): Promise<void> {
    const { vadStrategy = true, ...kwargs } = options;
    const classifier = new _FakeClassifier(answers);
    const stop: BaseUserTurnStopStrategy[] = vadStrategy ? [new _VADStopStrategy()] : [];
    stop.push(new ClassifierUserTurnStopStrategy({ classifier, ...kwargs }));
    controller = new UserTurnController({
      userTurnStrategies: new UserTurnStrategies({
        start: [new VADUserTurnStartStrategy()],
        stop,
      }),
      userTurnStopTimeout: 0.2,
    });
    await controller.setup(frameProcessorSetup(taskManager));
    await controller.start();

    controller.addEventHandler("on_user_turn_stopped", async (_controller, strategy, _params) => {
      stops.push(strategy);
    });
  }

  async function _say(text: string): Promise<void> {
    await controller.processFrame(new VADUserStartedSpeakingFrame());
    await controller.processFrame(_said(text));
    await controller.processFrame(new VADUserStoppedSpeakingFrame());
    await sleep(SETTLE);
  }

  test("test_the_classifier_alone_ends_a_complete_turn", async () => {
    await _start(["complete"], { vadStrategy: false });
    await _say("I think I would like to see Kyoto.");

    expect(stops.length).toEqual(1);
  });

  test("test_the_classifier_alone_holds_an_unfinished_turn", async () => {
    await _start(["short"], { vadStrategy: false, shortTimeout: 0.5 });
    await _say("I'd like to");
    await sleep(0.3);
    expect(stops).toEqual([]);

    await sleep(0.3);
    expect(stops.length).toEqual(1);
  });

  test("test_the_turn_ends_once_the_vad_strategy_and_the_classifier_decide", async () => {
    await _start(["complete"]);
    await _say("book a table.");

    expect(stops.length).toEqual(1);
    expect(stops[0]).toBeInstanceOf(ClassifierUserTurnStopStrategy);
  });

  test("test_short_keeps_the_turn_open_past_the_vad_strategy_and_the_stop_timeout", async () => {
    await _start(["short"], { shortTimeout: 0.5 });
    await _say("I'd like to");
    await sleep(0.3);
    expect(stops).toEqual([]);

    await sleep(0.3);
    expect(stops.length).toEqual(1);
    expect(stops[0]).toBeInstanceOf(ClassifierUserTurnStopStrategy);
  });
});

describe("TestClassifierUserTurnStrategies", () => {
  test("test_adds_the_classifier_strategy_after_the_default_stop_strategies", () => {
    const classifier = new _FakeClassifier();
    const strategies = new ClassifierUserTurnStrategies({ classifier });

    expect((strategies.stop ?? []).map((s) => s.constructor)).toEqual([
      TurnAnalyzerUserTurnStopStrategy,
      ClassifierUserTurnStopStrategy,
    ]);
  });

  test("test_adds_the_classifier_strategy_to_the_stop_strategies_given", () => {
    const classifier = new _FakeClassifier();
    const vadStrategy = new _VADStopStrategy();
    const strategies = new ClassifierUserTurnStrategies({ classifier, stop: [vadStrategy] });

    const stop = strategies.stop ?? [];
    expect(stop[0]).toBe(vadStrategy);
    expect(stop[1]).toBeInstanceOf(ClassifierUserTurnStopStrategy);
    expect((stop[1] as ClassifierUserTurnStopStrategy).classifier).toBe(classifier);
  });

  test("test_extending_a_service_adds_only_the_classifier_and_given_strategies", () => {
    const classifier = new _FakeClassifier();
    const strategies = new ClassifierUserTurnStrategies({ classifier });
    const serviceStrategy = new _VADStopStrategy();
    const recommended = new UserTurnStrategies({ stop: [serviceStrategy] });

    const merged = strategies.mergeWith(
      recommended,
      new UserTurnStrategiesParams({ stopMergeMode: MergeMode.EXTEND }),
    );

    const stop = merged.stop ?? [];
    expect(stop.length).toEqual(2);
    expect(stop[0]).toBe(serviceStrategy);
    expect(stop[1]).toBeInstanceOf(ClassifierUserTurnStopStrategy);
  });

  test("test_needs_a_classifier", () => {
    // Python raises ValueError; the port throws Error.
    expect(() => new ClassifierUserTurnStrategies({ stop: [new _VADStopStrategy()] })).toThrow(
      Error,
    );
  });

  test("test_the_question_has_the_three_verdicts", () => {
    expect(new Set(Object.keys(TURN_COMPLETION_QUESTION.options))).toEqual(
      new Set(["complete", "short", "long"]),
    );
  });
});
