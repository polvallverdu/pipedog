// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/pipeline/llm_with_backend/predictive_delegation/predictive_delegation.py

/** The processor that runs predictive delegation in front of an `LLMWithBackend` frontend. */

import { rethrowIfCancelled, type Task } from "@pipedog/asyncio";
import type { BaseClassifier, ClassifierValue } from "../../../classifiers/base_classifier.ts";
import { YesNoQuestion } from "../../../classifiers/base_classifier.ts";
import {
  type Frame,
  FunctionCallFromLLM,
  InterruptionFrame,
  LLMContextFrame,
  MetricsFrame,
  UserStartedSpeakingFrame,
} from "../../../frames/frames.ts";
import type { MetricsData } from "../../../metrics/metrics.ts";
import type { LLMContextMessage } from "../../../processors/aggregators/llm_context.ts";
import {
  FrameDirection,
  FrameProcessor,
  type FrameProcessorOptions,
  type FrameProcessorSetup,
} from "../../../processors/frame_processor.ts";
import type { LLMService } from "../../../services/llm_service.ts";
import { LLMSettings } from "../../../services/settings.ts";
import { LLMTurnCompletionLLMExtension } from "../../../turns/user_stop/llm_turn_completion/llm_extension.ts";
import { logger } from "../../../utils/logger.ts";
import { type BackendConnector, DELEGATE_TOOL_NAME } from "../connector.ts";
import {
  _isBackendMessage,
  _isStandardMessage,
  BACKEND_MESSAGE_RELAY_INSTRUCTION,
} from "../prompts.ts";
import { _EarlyDelegationFrame, PredictiveDelegationRaceLLMExtension } from "./llm_extension.ts";

type AnyLLMService = LLMService<any>;

/** How likely a classifier "yes" must be for a turn to be delegated early. */
const _DELEGATION_PREDICTION_THRESHOLD = 0.6;

/** How many of the conversation's latest messages the classifier sees. */
const _DELEGATION_PREDICTION_HISTORY_LENGTH = 12;

/**
 * An optimization that can speed up responses that need backend involvement.
 *
 * **Alpha.** It uses a fast yes/no classifier to determine, after each user
 * request, whether it needs to wait for the frontend's inference or can go
 * ahead and trigger an early backend delegation. See
 * `pipeline/llm_with_backend/predictive_delegation` for how it works. Pass
 * one to `new LLMWithBackend({ predictiveDelegation })`, which puts it just
 * in front of the frontend; it needs a text frontend and a request strategy
 * whose `delegate` call needs no arguments, such as the default
 * `TranscriptBackendRequestStrategy`.
 *
 * It races every turn that ends with a new user message, spoken or typed, and
 * so also a user-role message the app appends and runs the frontend on. The
 * classifier is asked whether that message needs the backend, given the
 * frontend's system instruction (where the app says what the backend is for,
 * and the pairing instruction when to delegate), the `delegate` tool's
 * description, and the latest messages of the conversation, the backend's
 * included. A turn the frontend sees as speculative (eager end of turn), or
 * with incomplete-turn filtering on, is left to the frontend.
 *
 * @example
 * const llm = new LLMWithBackend({
 *   frontend: new OpenAILLMService({ ... }),
 *   backend: new BackendLLMWorker({ ... }),
 *   predictiveDelegation: new PredictiveDelegation(new JevClassifier({ apiKey })),
 * });
 */
export class PredictiveDelegation extends FrameProcessor {
  protected _classifier: BaseClassifier;
  protected _race = new PredictiveDelegationRaceLLMExtension();
  protected _frontend: AnyLLMService | null = null;
  protected _question: YesNoQuestion | null = null;
  protected _lastRaced: LLMContextMessage | null = null;
  protected _classifyTask: Task<unknown> | null = null;
  protected _warned = new Set<string>();

  /**
   * Initialize predictive delegation.
   *
   * @param classifier The yes/no classifier to ask. It answers within a bound
   *   of its own; an answer that comes after the frontend's first output is
   *   ignored.
   * @param options Additional options passed to the parent class.
   */
  constructor(classifier: BaseClassifier, options: FrameProcessorOptions = {}) {
    super(options);
    this._classifier = classifier;
  }

  /** Install the race on the frontend and build the classifier's question. */
  _bind(frontend: AnyLLMService, connector: BackendConnector): void {
    this._frontend = frontend;
    frontend.addExtension(this._race);
    this._question = new YesNoQuestion({
      instructions:
        "Does the user's latest message need to be handed to the assistant's backend " +
        `now? The handoff works like this: ${connector.requestStrategy.toolDescription}`,
      no: "The assistant's instructions say not to hand this message to the backend.",
    });
  }

  /** Set up the classifier, reporting its metrics in the pipeline. */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    await this._classifier.setup(this.taskManager);
    this._classifier.addEventHandler("on_metrics", (classifier: BaseClassifier, data) =>
      this._onClassifierMetrics(classifier, data as MetricsData[]),
    );
  }

  /** Stop any classification in progress and clean up the classifier. */
  override async cleanup(): Promise<void> {
    await this._cancelClassification();
    await this._classifier.cleanup();
    await super.cleanup();
  }

  /**
   * Race each new user turn; pass every frame on.
   *
   * @param frame The frame to process.
   * @param direction The direction of frame processing.
   */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (frame instanceof InterruptionFrame || frame instanceof UserStartedSpeakingFrame) {
      await this._cancelClassification();
    }
    if (
      direction === FrameDirection.DOWNSTREAM &&
      frame instanceof LLMContextFrame &&
      this._shouldStartRace(frame)
    ) {
      await this._cancelClassification();
      this._race.startRace(frame);
      const state = this._classifierState(frame);
      await this.pushFrame(frame, direction);
      this._classifyTask = this.createTask(() => this._classify(frame, state), `${this}::classify`);
      return;
    }
    await this.pushFrame(frame, direction);
  }

  /**
   * Whether a context frame should start a race.
   *
   * It should when it asks for a reply to a user message that hasn't been
   * raced yet, unless the turn is speculative (eager end of turn) or the
   * frontend filters incomplete user turns.
   */
  protected _shouldStartRace(frame: LLMContextFrame): boolean {
    if (this._frontend === null) throw new Error("predictive delegation not bound");
    if (frame.speculation) {
      this._warnOnce(
        "speculation",
        "Predictive delegation: speculative turns (eager end of turn) are left to the frontend",
      );
      return false;
    }
    if (this._frontend.getExtension(LLMTurnCompletionLLMExtension)) {
      this._warnOnce(
        "filtering",
        "Predictive delegation: turns are left to the frontend while it filters " +
          "incomplete user turns",
      );
      return false;
    }
    const messages = frame.context.getMessages();
    const last = messages.length > 0 ? messages[messages.length - 1] : null;
    if (!last || !_isStandardMessage(last) || last.role !== "user") {
      return false;
    }
    if (last === this._lastRaced) {
      return false;
    }
    this._lastRaced = last;
    return true;
  }

  /** What the classifier is told about the turn. */
  protected _classifierState(frame: LLMContextFrame): Record<string, unknown> {
    // The instruction the frontend's model reads, the pairing instruction
    // included, so the classifier follows the same rules for delegating.
    const systemInstruction = this._frontendSettings().systemInstruction;
    return {
      assistant: typeof systemInstruction === "string" ? systemInstruction : "",
      conversation: _renderForClassifier(frame.context.getMessages()),
    };
  }

  /** Ask the classifier about a turn; on a "yes", ask the frontend to delegate it early. */
  protected async _classify(frame: LLMContextFrame, state: Record<string, unknown>): Promise<void> {
    if (this._question === null) throw new Error("predictive delegation not bound");
    let answers: Awaited<ReturnType<BaseClassifier["yesNo"]>>;
    try {
      answers = await this._classifier.yesNo(state as ClassifierValue, {
        needs_backend: this._question,
      });
    } catch (e) {
      rethrowIfCancelled(e);
      logger.warning(
        `Predictive delegation: the classifier failed: ${e instanceof Error ? e.message : e}`,
      );
      return;
    }
    const probability = (answers.needs_backend as { probability: number }).probability;
    logger.debug(`Predictive delegation: classifier says ${probability.toFixed(2)}`);
    if (probability < _DELEGATION_PREDICTION_THRESHOLD) {
      return;
    }
    const call = new FunctionCallFromLLM({
      functionName: DELEGATE_TOOL_NAME,
      // uuid4().hex[:16]
      toolCallId: `early_delegation_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`,
      arguments: {},
      context: frame.context,
    });
    await this.pushFrame(new _EarlyDelegationFrame({ turn: frame, functionCalls: [call] }));
  }

  protected _frontendSettings(): LLMSettings {
    if (this._frontend === null) throw new Error("predictive delegation not bound");
    const settings = this._frontend.settings;
    if (!(settings instanceof LLMSettings)) {
      throw new Error("frontend settings are not LLMSettings");
    }
    return settings;
  }

  protected async _cancelClassification(): Promise<void> {
    if (this._classifyTask !== null) {
      await this.cancelTask(this._classifyTask);
      this._classifyTask = null;
    }
  }

  protected async _onClassifierMetrics(
    _classifier: BaseClassifier,
    data: MetricsData[],
  ): Promise<void> {
    await this.pushFrame(new MetricsFrame({ data }));
  }

  protected _warnOnce(key: string, message: string): void {
    if (!this._warned.has(key)) {
      this._warned.add(key);
      logger.warning(message);
    }
  }
}

/** The conversation's latest messages, as speaker and text, for the classifier. */
function _renderForClassifier(messages: readonly LLMContextMessage[]): Record<string, string>[] {
  const rendered: Record<string, string>[] = [];
  for (const message of messages) {
    if (!_isStandardMessage(message)) {
      continue;
    }
    const role = message.role;
    const content = message.content;
    if (role === "user" && typeof content === "string") {
      rendered.push({ speaker: "user", text: content });
    } else if (role === "assistant") {
      if (typeof content === "string" && content) {
        rendered.push({ speaker: "assistant", text: content });
      }
      for (const call of (message.tool_calls as Record<string, any>[] | undefined) || []) {
        if (call.function?.name === DELEGATE_TOOL_NAME) {
          rendered.push({ speaker: "assistant", action: "handed the request to the backend" });
        }
      }
    } else if (_isBackendMessage(message) && typeof content === "string") {
      // content.removesuffix(...)
      const suffix = `\n\n${BACKEND_MESSAGE_RELAY_INSTRUCTION}`;
      rendered.push({
        speaker: "backend",
        text: content.endsWith(suffix) ? content.slice(0, -suffix.length) : content,
      });
    }
  }
  return rendered.slice(-_DELEGATION_PREDICTION_HISTORY_LENGTH);
}
