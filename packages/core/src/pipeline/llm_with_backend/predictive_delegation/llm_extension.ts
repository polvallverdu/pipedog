// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/pipeline/llm_with_backend/predictive_delegation/llm_extension.py

/** The LLM extension that decides predictive delegation's race for each user turn. */

import { currentTask, type Task } from "@pipedog/asyncio";
import {
  type Frame,
  type FunctionCallFromLLM,
  InterruptionFrame,
  LLMContextFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  SystemFrame,
} from "../../../frames/frames.ts";
import type { FrameDirection } from "../../../processors/frame_processor.ts";
import { BaseLLMExtension } from "../../../services/base_llm_extension.ts";
import { logger } from "../../../utils/logger.ts";

/**
 * Where the predictive delegation race for a user's turn stands.
 *
 * The race is between a classifier's "yes" ("this turn needs the backend")
 * and the frontend's first output for the turn.
 *
 * - `PENDING`: the frontend has been asked to reply to the user's turn, but
 *   hasn't started its inference yet: normally for only a moment, longer if
 *   it's still busy with an earlier response. A classifier "yes" now is held
 *   until the inference starts.
 * - `RACING`: the frontend's inference is running and hasn't produced any
 *   output yet. A classifier "yes" now, or one held from `PENDING`, delegates
 *   the turn early.
 * - `FRONTEND_WON`: the frontend's inference produced output before any
 *   classifier "yes", or the turn was interrupted. The frontend handles the
 *   turn as usual.
 * - `CLASSIFIER_WON`: a classifier "yes" came first. The turn is delegated
 *   early, and the frontend's inference is cancelled.
 */
export const _PredictiveDelegationRaceState = {
  PENDING: "pending",
  RACING: "racing",
  FRONTEND_WON: "frontend won",
  CLASSIFIER_WON: "classifier won",
} as const;
export type _PredictiveDelegationRaceState =
  (typeof _PredictiveDelegationRaceState)[keyof typeof _PredictiveDelegationRaceState];

export interface _EarlyDelegationFrameOptions {
  /** The context frame of the user's turn. */
  turn?: LLMContextFrame | null;
  /** The calls made in place of the inference (the `delegate` call). */
  functionCalls?: FunctionCallFromLLM[];
}

/**
 * Asks the frontend to delegate a user's turn now, in place of its own
 * inference.
 *
 * Sent by PredictiveDelegation when its classifier says "yes" ("this turn
 * needs the backend"). If the frontend's inference for the turn hasn't
 * produced anything yet, the frontend makes the given calls and cancels the
 * inference; otherwise the frame does nothing. A system frame, so the
 * frontend handles it at once, while the inference runs on another task.
 *
 * - `turn`: the context frame of the user's turn.
 * - `functionCalls`: the calls made in place of the inference (the `delegate`
 *   call).
 */
export class _EarlyDelegationFrame extends SystemFrame {
  turn: LLMContextFrame | null;
  functionCalls: FunctionCallFromLLM[];

  constructor(options: _EarlyDelegationFrameOptions = {}) {
    super(options);
    this.turn = options.turn ?? null;
    this.functionCalls = options.functionCalls ?? [];
  }
}

/**
 * Decides predictive delegation's race for a user's turn.
 *
 * The race is between a classifier's "yes" ("this turn needs the backend")
 * and the frontend's first output for the turn (see
 * `pipeline/llm_with_backend/predictive_delegation`). It is decided inside
 * the frontend, where the inference's start and its first output can be
 * seen. The work has two sides:
 *
 * - A `PredictiveDelegation` builds the extension and installs it on the
 *   frontend, starts a race for each turn (`startRace`), and sends its
 *   classifier's "yes" as an early delegation frame. A classifier "no" plays
 *   no part in the race.
 * - The extension decides the race. A "yes" that arrives before the
 *   frontend's first output delegates the turn early; otherwise the frontend
 *   handles the turn as usual. The frontend is normally idle when a turn ends
 *   (the user's speech interrupts it), so its inference starts at once; a
 *   "yes" that comes while it is still busy is held until it starts.
 *
 * Early delegation makes the frame's calls (`runFunctionCalls`), then
 * cancels the frontend's inference (`cancelInferenceInProgress`), which keeps
 * the frontend's queue, including the acknowledgement run the call starts.
 * Downstream sees an ordinary response holding the call; any other output
 * the inference pushes before it's cancelled is dropped.
 *
 * The frontend's inference is recognized by the task its frames and calls
 * come from, the frontend's process task; everything else the frontend
 * pushes is left alone. All checks are synchronous, so the frontend's first
 * output and early delegation can't interleave.
 *
 * NOT for an application to attach: on its own, the extension is half the
 * feature. A `PredictiveDelegation` starts each race and sends its
 * classifier's "yes", and `new LLMWithBackend({ predictiveDelegation })` is
 * how an application turns predictive delegation on.
 */
export class PredictiveDelegationRaceLLMExtension extends BaseLLMExtension {
  // The race reads what the frontend's inference pushes before any other
  // extension filters it, and what it drops no other extension sees. Its
  // order is far below any an application's extension uses, which puts it
  // "closest" to the frontend.
  // (Upstream: `-sys.maxsize`.)
  override order = -Number.MAX_SAFE_INTEGER;

  protected _turn: LLMContextFrame | null = null;
  // The frontend's process task, which runs its inference for the turn and
  // goes on to process the frames after it.
  protected _frontendInferenceTask: Task<unknown> | null = null;
  // null until the first user turn starts a race; after that, the latest
  // race's state, which stays put once decided until the next turn.
  protected _state: _PredictiveDelegationRaceState | null = null;
  // A "yes" that arrived while PENDING, held until the inference starts its
  // response.
  protected _heldEarlyDelegation: _EarlyDelegationFrame | null = null;

  /**
   * Start a race for a user's turn.
   *
   * Called just before the turn is passed to the frontend: the race starts
   * before the frontend reaches the turn, which may wait in its queue behind
   * an earlier response.
   *
   * @param frame The context frame of the user's turn.
   */
  startRace(frame: LLMContextFrame): void {
    this._turn = frame;
    this._frontendInferenceTask = null;
    this._state = _PredictiveDelegationRaceState.PENDING;
    this._heldEarlyDelegation = null;
  }

  /**
   * Follow the race through the frames the frontend processes.
   *
   * Racing starts when the frontend's inference for the turn starts, an
   * interruption leaves the turn to the frontend, and an early delegation
   * frame is carried out while racing.
   *
   * @param frame The frame the frontend is processing.
   * @param direction The direction of frame processing.
   */
  override async processFrame(frame: Frame, _direction: FrameDirection): Promise<void> {
    if (frame instanceof LLMContextFrame) {
      if (frame === this._turn && this._state === _PredictiveDelegationRaceState.PENDING) {
        this._frontendInferenceTask = currentTask() ?? null;
        this._state = _PredictiveDelegationRaceState.RACING;
      }
    } else if (frame instanceof InterruptionFrame) {
      // The interruption cancels the inference: there is nothing left for
      // early delegation to replace.
      if (
        this._state === _PredictiveDelegationRaceState.PENDING ||
        this._state === _PredictiveDelegationRaceState.RACING
      ) {
        this._state = _PredictiveDelegationRaceState.FRONTEND_WON;
      }
    } else if (frame instanceof _EarlyDelegationFrame) {
      await this._delegateEarly(frame);
    }
  }

  /**
   * Pass on what the frontend pushes, noting its inference's first output.
   *
   * @param frame The frame the frontend is pushing.
   * @param direction The direction of frame pushing.
   * @returns The frame, or nothing for what the inference pushes after the
   *   turn was delegated early and before its cancellation lands, other than
   *   the end of its response.
   */
  override async filterPushFrame(frame: Frame, _direction: FrameDirection): Promise<Frame[]> {
    if (!this._calledFromFrontendInference()) {
      return [frame];
    }
    this._noteFrontendInferencePush(frame);
    if (
      this._state === _PredictiveDelegationRaceState.CLASSIFIER_WON &&
      !(frame instanceof SystemFrame || frame instanceof LLMFullResponseEndFrame)
    ) {
      return [];
    }
    return [frame];
  }

  /**
   * Pass on the function calls the frontend is about to run, noting its
   * inference's first.
   *
   * @param functionCalls The function calls about to run.
   * @returns The calls, or none for calls the inference reaches after the
   *   turn was delegated early and before its cancellation lands.
   */
  override async filterFunctionCalls(
    functionCalls: readonly FunctionCallFromLLM[],
  ): Promise<readonly FunctionCallFromLLM[]> {
    if (!this._calledFromFrontendInference()) {
      return functionCalls;
    }
    this._noteFrontendInferenceFunctionCalls();
    if (this._state === _PredictiveDelegationRaceState.CLASSIFIER_WON) {
      return [];
    }
    return functionCalls;
  }

  /** Whether the caller is the frontend's process task, running its inference for the turn. */
  protected _calledFromFrontendInference(): boolean {
    return this._frontendInferenceTask !== null && currentTask() === this._frontendInferenceTask;
  }

  /**
   * Note a frame the frontend's inference pushes while racing.
   *
   * The start of its response carries out an early delegation held from
   * `PENDING`. Any other output but a system frame is the inference's first,
   * and leaves the turn to the frontend.
   */
  protected _noteFrontendInferencePush(frame: Frame): void {
    if (this._state !== _PredictiveDelegationRaceState.RACING) {
      return;
    }
    if (frame instanceof LLMFullResponseStartFrame) {
      if (this._heldEarlyDelegation) {
        // Carried out on the frontend's input task, like any early delegation
        // frame, once this start frame is downstream.
        const held = this._heldEarlyDelegation;
        this._heldEarlyDelegation = null;
        this.createTask(() => this.queueFrame(held), "queueFrame");
      }
    } else if (!(frame instanceof SystemFrame)) {
      this._state = _PredictiveDelegationRaceState.FRONTEND_WON;
    }
  }

  /**
   * Note the frontend's inference reaching function calls.
   *
   * While racing, its first call leaves the turn to the frontend.
   */
  protected _noteFrontendInferenceFunctionCalls(): void {
    if (this._state === _PredictiveDelegationRaceState.RACING) {
      this._state = _PredictiveDelegationRaceState.FRONTEND_WON;
    }
  }

  /**
   * If the turn is racing, make the frame's calls and cancel the inference.
   *
   * A frame that arrives while the turn is pending is held until the
   * inference starts.
   */
  protected async _delegateEarly(frame: _EarlyDelegationFrame): Promise<void> {
    const turn = frame.turn;
    if (turn === null || turn !== this._turn) {
      return;
    }
    if (this._state === _PredictiveDelegationRaceState.PENDING) {
      logger.debug("Predictive delegation: turn pending; holding the early delegation");
      this._heldEarlyDelegation = frame;
      return;
    }
    if (this._state !== _PredictiveDelegationRaceState.RACING) {
      logger.debug("Predictive delegation: not delegating early (the race is decided)");
      return;
    }
    logger.debug("Predictive delegation: delegating early, cancelling the frontend's inference");
    this._state = _PredictiveDelegationRaceState.CLASSIFIER_WON;
    await this.runFunctionCalls(frame.functionCalls);
    await this.cancelInferenceInProgress(turn);
  }
}
