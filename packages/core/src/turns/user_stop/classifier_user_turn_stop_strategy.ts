// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/turns/user_stop/classifier_user_turn_stop_strategy.py

/** User turn stop strategy that asks a classifier whether the turn is complete. */

import { sleep, type Task, TimeoutError, time, waitFor } from "@pipedog/asyncio";
import {
  type BaseClassifier,
  ChoiceQuestion,
  ClassifierError,
} from "../../classifiers/base_classifier.ts";
import {
  type Frame,
  InterimTranscriptionFrame,
  MetricsFrame,
  ProposedUserStartedSpeakingFrame,
  ProposedUserStoppedSpeakingFrame,
  STTMetadataFrame,
  TranscriptionFinalizedFrame,
  TranscriptionFrame,
  UserStartedSpeakingFrame,
  UserStoppedSpeakingFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "../../frames/frames.ts";
import type { MetricsData } from "../../metrics/metrics.ts";
import { type LLMContext, LLMSpecificMessage } from "../../processors/aggregators/llm_context.ts";
import type { FrameProcessorSetup } from "../../processors/frame_processor.ts";
import { logger } from "../../utils/logger.ts";
import {
  BaseUserTurnStopStrategy,
  type BaseUserTurnStopStrategyOptions,
} from "./base_user_turn_stop_strategy.ts";

/**
 * The question put to the classifier. The state is the user's turn so far
 * and, when the strategy has the context, the assistant's last message.
 */
export const TURN_COMPLETION_QUESTION = new ChoiceQuestion({
  instructions:
    "The user is talking to a voice assistant. Their words come from speech " +
    "recognition, without punctuation, and may have been cut off. Decide whether " +
    "the user's turn is complete. Complete means conversationally complete, not " +
    "long: one word can be a complete answer, a question is complete, a " +
    "correction is complete.",
  options: {
    complete: "the user has taken their turn and the assistant should answer",
    short:
      "the user stopped mid-sentence and will continue in a few seconds: the last " +
      "words leave a phrase open, such as ending on a conjunction, a preposition, " +
      "an article, or an unfinished list or number",
    long:
      "the user needs time to think or asked the assistant to wait, or has only " +
      "acknowledged the question without answering it",
  },
});

function isSpeechStarted(frame: Frame): boolean {
  return (
    frame instanceof VADUserStartedSpeakingFrame ||
    frame instanceof UserStartedSpeakingFrame ||
    frame instanceof ProposedUserStartedSpeakingFrame
  );
}

// These stops come after the transcript of the user's words. VAD's comes before it.
function isSpeechStopped(frame: Frame): boolean {
  return (
    frame instanceof UserStoppedSpeakingFrame || frame instanceof ProposedUserStoppedSpeakingFrame
  );
}

function isDict(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof LLMSpecificMessage)
  );
}

export interface ClassifierUserTurnStopStrategyOptions extends BaseUserTurnStopStrategyOptions {
  /** What decides whether the turn is complete. */
  classifier: BaseClassifier;
  /**
   * The conversation, so the classifier sees the assistant's last message
   * along with the user's turn.
   */
  context?: LLMContext | null;
  /** Seconds to wait after a `short` verdict before reporting that the user is done. */
  shortTimeout?: number;
  /** Seconds to wait after a `long` verdict before reporting that the user is done. */
  longTimeout?: number;
  /** Seconds to wait for the classifier before reporting without it. */
  classificationTimeout?: number;
}

/**
 * Decides the user is done when a classifier says their turn is complete.
 *
 * Each time the user pauses with new words transcribed, the strategy asks its
 * classifier whether the turn so far is conversationally complete:
 *
 * - `complete`: it reports that the user is done.
 * - `short`: the user was cut off mid-sentence. It reports after
 *   `shortTimeout` seconds unless they continue.
 * - `long`: the user asked for time or only acknowledged the question. It
 *   reports after `longTimeout` seconds unless they continue.
 *
 * It asks once the pause's words are in: when the STT finalizes their
 * transcript, or when the STT's p99 latency has passed since the user
 * stopped. Asking sooner could judge the turn without its last words.
 *
 * If the classifier fails or takes longer than `classificationTimeout`, it
 * reports right away, so a turn never waits on a classifier that can't
 * answer. A pause with no words transcribed isn't classified, and the turn
 * controller's stop timeout ends such a turn.
 *
 * Next to a turn analyzer such as `TurnAnalyzerUserTurnStopStrategy`, in a
 * `StrategyMode.ALL` list, the default, the turn ends once both have decided:
 * the analyzer hears that more is coming after words that read complete, but
 * holds a complete turn until it decides too. As the only stop strategy, it
 * ends a turn as soon as the classifier finds it complete. In a
 * `StrategyMode.FIRST` list the classifier can only end a turn sooner.
 *
 * Give it the conversation's `LLMContext` so the classifier also sees the
 * assistant's last message: whether "that's interesting" is an answer or an
 * acknowledgement depends on what was asked.
 *
 * `ClassifierUserTurnStrategies` adds it after the default stop strategies.
 *
 * @example
 * stop: [
 *   new ClassifierUserTurnStopStrategy({
 *     classifier: new JevClassifier({ apiKey: ... }),
 *     context,
 *   }),
 * ]
 */
export class ClassifierUserTurnStopStrategy extends BaseUserTurnStopStrategy {
  protected _classifier: BaseClassifier;
  protected _context: LLMContext | null;
  protected _shortTimeout: number;
  protected _longTimeout: number;
  protected _classificationTimeout: number;

  protected _turnOpen = false;
  protected _userSpeaking = false;
  protected _text = "";
  // The turn text last given to the classifier, so a pause without new words
  // doesn't ask again.
  protected _classifiedText: string | null = null;
  protected _sttTimeout = 0.0;
  protected _transcriptFinalized = false;
  protected _classifyTask: Task<unknown> | null = null;
  protected _waitTask: Task<unknown> | null = null;
  protected _sttWaitTask: Task<unknown> | null = null;

  constructor(options: ClassifierUserTurnStopStrategyOptions) {
    super(options);
    this._classifier = options.classifier;
    this._context = options.context ?? null;
    this._shortTimeout = options.shortTimeout ?? 5.0;
    this._longTimeout = options.longTimeout ?? 10.0;
    this._classificationTimeout = options.classificationTimeout ?? 1.0;

    this._classifier.addEventHandler("on_metrics", (classifier, data) =>
      this._onClassifierMetrics(classifier, data as MetricsData[]),
    );
  }

  /** The classifier that decides whether a turn is complete. */
  get classifier(): BaseClassifier {
    return this._classifier;
  }

  /** Whether a `short` or `long` wait is running, which decides when it ends. */
  override get decisionScheduled(): boolean {
    return this._waitTask !== null;
  }

  /** Set up the strategy and its classifier. */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    await this._classifier.setup(setup.taskManager);
  }

  /** Clean up the strategy and its classifier. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this._cancelPending();
    await this._cancelSttWait();
    await this._classifier.cleanup();
  }

  /** Start a fresh turn with no text. */
  override async handleUserTurnStarted(): Promise<void> {
    await this._cancelPending();
    await this._cancelSttWait();
    this._turnOpen = true;
    this._text = "";
    this._classifiedText = null;
    this._transcriptFinalized = false;
  }

  /** Forget the turn and any pending decision. */
  override async handleUserTurnStopped(): Promise<void> {
    await this._cancelPending();
    await this._cancelSttWait();
    this._turnOpen = false;
    this._text = "";
    this._classifiedText = null;
    this._transcriptFinalized = false;
  }

  /** Collect the turn's text and classify it once the user pauses and the words are in. */
  override async processFrame(frame: Frame): Promise<void> {
    if (frame instanceof STTMetadataFrame) {
      this._sttTimeout = frame.ttfsP99Latency;
    } else if (isSpeechStarted(frame)) {
      await this._handleSpeechStarted();
    } else if (frame instanceof VADUserStoppedSpeakingFrame) {
      await this._handleVadSpeechStopped(frame);
    } else if (isSpeechStopped(frame)) {
      await this._handleSpeechStopped();
    } else if (frame instanceof InterimTranscriptionFrame) {
      // More of the user's words are on their way.
      this._transcriptFinalized = false;
    } else if (frame instanceof TranscriptionFrame) {
      await this._handleTranscription(frame);
    } else if (frame instanceof TranscriptionFinalizedFrame) {
      // The words already collected are all of them; the confirmation came
      // without text of its own.
      this._transcriptFinalized = true;
      await this._maybeClassify();
    }
  }

  protected async _handleSpeechStarted(): Promise<void> {
    // The controller clears the stop decisions on speech, so the turn is
    // classified again at the next pause, even without new words. A verdict
    // still on its way is about words the user has gone past.
    this._userSpeaking = true;
    this._classifiedText = null;
    this._transcriptFinalized = false;
    await this._cancelPending();
    await this._cancelSttWait();
  }

  protected async _handleVadSpeechStopped(frame: VADUserStoppedSpeakingFrame): Promise<void> {
    // The STT's p99 latency counts from when the user stopped speaking,
    // which VAD reports stopSecs later.
    const deadline = frame.timestamp - frame.stopSecs + this._sttTimeout;
    await this._handleSpeechStopped(deadline - time());
  }

  protected async _handleSpeechStopped(sttWait = 0.0): Promise<void> {
    this._userSpeaking = false;
    await this._cancelSttWait();
    if (sttWait > 0) {
      this._sttWaitTask = this.createTask(
        () => this._waitForStt(sttWait),
        `${this}::_wait_for_stt`,
      );
    }
    await this._maybeClassify();
  }

  protected async _handleTranscription(frame: TranscriptionFrame): Promise<void> {
    if (frame.finalized) {
      this._transcriptFinalized = true;
    }
    if (frame.text.trim()) {
      this._text = `${this._text} ${frame.text.trim()}`.trim();
    }
    await this._maybeClassify();
  }

  protected async _maybeClassify(): Promise<void> {
    if (!this._turnOpen || this._userSpeaking || !this._text) {
      return;
    }
    // Until the STT finalizes the pause's words or its p99 latency passes,
    // more of them may be on their way.
    if (this._sttWaitTask && !this._transcriptFinalized) {
      return;
    }
    if (this._text === this._classifiedText) {
      return;
    }

    await this._cancelPending();
    this._classifiedText = this._text;
    const text = this._text;
    this._classifyTask = this.createTask(() => this._classify(text), `${this}::_classify`);
  }

  protected async _classify(text: string): Promise<void> {
    let state: Record<string, string> = { user: text };
    const assistant = this._lastAssistantMessage();
    if (assistant) {
      state = { assistant, user: text };
    }
    let result: { choice: string; confidence: number };
    try {
      const results = await waitFor(
        () => this._classifier.choice(state, { turn: TURN_COMPLETION_QUESTION }),
        this._classificationTimeout,
      );
      const turn = results.turn;
      if (turn === undefined) {
        // Python's results["turn"] raises KeyError here, which is not caught.
        throw new Error("KeyError: 'turn'");
      }
      result = turn;
    } catch (e) {
      if (!(e instanceof ClassifierError || e instanceof TimeoutError)) {
        throw e;
      }
      logger.warning(`${this}: no classification, leaving the turn to the others: ${e.message}`);
      this._classifyTask = null;
      await this.reportUserTurnStopped();
      return;
    }

    logger.debug(`${this}: ${result.choice} (${result.confidence.toFixed(2)}) for [${text}]`);
    this._classifyTask = null;
    if (result.choice === "short") {
      const seconds = this._shortTimeout;
      this._waitTask = this.createTask(() => this._wait(seconds), `${this}::_wait`);
    } else if (result.choice === "long") {
      const seconds = this._longTimeout;
      this._waitTask = this.createTask(() => this._wait(seconds), `${this}::_wait`);
    } else {
      await this.reportUserTurnStopped();
    }
  }

  protected async _wait(seconds: number): Promise<void> {
    await sleep(seconds);
    logger.debug(`${this}: the user did not continue after ${seconds}s`);
    this._waitTask = null;
    await this.reportUserTurnStopped();
  }

  protected async _waitForStt(seconds: number): Promise<void> {
    await sleep(seconds);
    this._sttWaitTask = null;
    await this._maybeClassify();
  }

  protected async _cancelPending(): Promise<void> {
    if (this._classifyTask) {
      await this.cancelTask(this._classifyTask);
      this._classifyTask = null;
    }
    if (this._waitTask) {
      await this.cancelTask(this._waitTask);
      this._waitTask = null;
    }
  }

  protected async _cancelSttWait(): Promise<void> {
    if (this._sttWaitTask) {
      await this.cancelTask(this._sttWaitTask);
      this._sttWaitTask = null;
    }
  }

  protected async _onClassifierMetrics(
    _classifier: BaseClassifier,
    data: MetricsData[],
  ): Promise<void> {
    await this.pushFrame(new MetricsFrame({ data }));
  }

  protected _lastAssistantMessage(): string | null {
    if (this._context === null) {
      return null;
    }
    const messages = this._context.messages;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (!isDict(message) || message.role !== "assistant") {
        continue;
      }
      const content = message.content;
      if (typeof content === "string") {
        return content;
      }
      if (Array.isArray(content)) {
        const texts = content
          .filter((p) => isDict(p))
          .map((p) => (p as Record<string, unknown>).text ?? "");
        return texts.filter((t) => t).join(" ") || null;
      }
      return null;
    }
    return null;
  }
}
