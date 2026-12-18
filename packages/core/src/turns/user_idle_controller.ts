// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/turns/user_idle_controller.py

/** This module defines a controller for detecting a conversation that has gone quiet. */

import { monotonic, sleep, type Task } from "@pipedog/asyncio";
import {
  BackgroundWorkFinishedFrame,
  BackgroundWorkStartedFrame,
  BotStartedSpeakingFrame,
  BotStoppedSpeakingFrame,
  ClientConnectedFrame,
  type Frame,
  FunctionCallCancelFrame,
  FunctionCallResultFrame,
  FunctionCallsStartedFrame,
  LLMMarkerResponseFrame,
  UserIdleTimeoutUpdateFrame,
  UserStartedSpeakingFrame,
  UserStoppedSpeakingFrame,
  UserWaitingTimeoutUpdateFrame,
} from "../frames/frames.ts";
import type { FrameProcessorSetup } from "../processors/frame_processor.ts";
import { BaseObject } from "../utils/base_object.ts";

export interface UserIdleControllerOptions {
  /**
   * Timeout in seconds before considering the user idle. 0 disables idle
   * detection.
   */
  userIdleTimeout?: number;
  /**
   * Timeout in seconds of quiet, with background work in progress, before the
   * user counts as waiting. 0 disables waiting detection.
   */
  userWaitingTimeout?: number;
  /**
   * Whether the wait for the user also starts when a client connects, for a
   * conversation that opens on the user's turn, such as a call with no
   * greeting. A bot that speaks first cancels it, as any bot speech does.
   */
  userIdleOnClientConnected?: boolean;
}

/**
 * Controller for detecting a conversation that has gone quiet: the user idle, or waiting.
 *
 * The controller times the silence after the bot finishes speaking and reports
 * it as one of two events, told apart by whether background work is in
 * progress. Background work is what a `BackgroundWorkStartedFrame` announced
 * and no `BackgroundWorkFinishedFrame` has ended yet, e.g. an asynchronous
 * function call or a task delegated to an `LLMWithBackend` backend.
 *
 * - With no background work, the user is idle: it is their turn, and they
 *   have said nothing. After `userIdleTimeout` seconds, `on_user_turn_idle`.
 * - With background work in progress, the user is waiting on it. After
 *   `userWaitingTimeout` seconds, `on_user_waiting`.
 *
 * A synchronous function call is not background work: it is part of the bot's
 * turn, whose result the LLM waits for before it can say anything, so the idle
 * timer does not run while one is pending.
 *
 * Either timer starts when BotStoppedSpeakingFrame is received and is
 * cancelled when someone starts speaking again (UserStartedSpeakingFrame or
 * BotStartedSpeakingFrame). Each fires once per start; the bot speaking again,
 * the usual answer to either event, starts it over, and so does a reply the
 * LLM chose to leave unspoken, reported as an `LLMMarkerResponseFrame` of kind
 * `"silent"`. A handler that answers with nothing starts it over by hand, with
 * `waitForUser()`. With `userIdleOnClientConnected`, a `ClientConnectedFrame`
 * starts it too, for a conversation that opens on the user's turn. Background
 * work starting while the conversation is already quiet starts the waiting
 * timer, and the last of it finishing hands over to the idle one.
 *
 * The timers are suppressed while a user turn is in progress to avoid false
 * triggers during interruptions (where BotStoppedSpeakingFrame arrives while
 * the user is still speaking).
 *
 * A UserIdleTimeoutUpdateFrame applies immediately: it restarts a running idle
 * timer with the new duration and, while waiting for the user, arms the timer
 * even if idle detection was previously disabled. A
 * UserWaitingTimeoutUpdateFrame does the same for the waiting timer.
 *
 * Event handlers available:
 *
 * - on_user_turn_idle: Emitted when the user has been idle, with no background
 *   work in progress, for the timeout period.
 * - on_user_waiting: Emitted when the user has waited quietly on background
 *   work for the timeout period.
 *
 * @example
 * controller.eventHandler("on_user_turn_idle", async (controller) => {
 *   // Handle user idle - send reminder, prompt, etc.
 * });
 *
 * controller.eventHandler("on_user_waiting", async (controller) => {
 *   // Reassure the user: a phrase, music, a prompt for the LLM.
 * });
 */
export class UserIdleController extends BaseObject {
  protected _userIdleTimeout: number;
  protected _userWaitingTimeout: number;
  protected _userIdleOnClientConnected: boolean;

  protected _waitingForUser = false;
  protected _botSpeaking = false;
  protected _userTurnInProgress = false;
  // The function calls seen starting and not yet finished, by tool call id.
  protected _functionCallsInProgress = new Set<string>();
  protected _backgroundWork = new Set<string>();
  protected _timerTask: Task<unknown> | null = null;
  // When the conversation last went quiet, while it is.
  protected _quietSince: number | null = null;

  /**
   * Initialize the user idle controller.
   *
   * @param options See UserIdleControllerOptions.
   */
  constructor(options: UserIdleControllerOptions = {}) {
    super();

    this._userIdleTimeout = options.userIdleTimeout ?? 0;
    this._userWaitingTimeout = options.userWaitingTimeout ?? 0;
    this._userIdleOnClientConnected = options.userIdleOnClientConnected ?? false;

    this._registerEventHandler("on_user_turn_idle", true);
    this._registerEventHandler("on_user_waiting", true);
  }

  /** How long nothing has been said, in seconds; 0 while someone is speaking. */
  get quietSecs(): number {
    return this._quietSince === null ? 0.0 : monotonic() - this._quietSince;
  }

  /**
   * Whether the bot has finished responding and is waiting for the user.
   *
   * False while the bot is thinking, speaking or running a function call,
   * and during a user turn.
   */
  get waitingForUser(): boolean {
    return this._waitingForUser;
  }

  /** Whether function calls have started and not finished. */
  get functionCallsInProgress(): boolean {
    return this._functionCallsInProgress.size > 0;
  }

  /**
   * Set up the controller.
   *
   * @param setup Configuration object containing setup parameters.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup.taskManager);
  }

  /**
   * Stop the timer.
   *
   * Called at session end so it can't report a silence that only means the
   * session is over.
   */
  async stop(): Promise<void> {
    await this._cancelTimer();
  }

  /** Cleanup the controller. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this.stop();
  }

  /**
   * Process an incoming frame to track user activity state.
   *
   * @param frame The frame to be processed.
   */
  async processFrame(frame: Frame): Promise<void> {
    if (frame instanceof UserIdleTimeoutUpdateFrame) {
      this._userIdleTimeout = frame.timeout;
      if (this._userIdleTimeout <= 0) {
        if (this._backgroundWork.size === 0) {
          await this._cancelTimer();
        }
      } else if (this._waitingForUser && this._backgroundWork.size === 0) {
        // Apply the new timeout now: restart a running timer with the new
        // duration, or arm one if idle detection was previously disabled.
        await this._startIdleTimer();
      }
      return;
    }

    if (frame instanceof UserWaitingTimeoutUpdateFrame) {
      this._userWaitingTimeout = frame.timeout;
      if (this._userWaitingTimeout <= 0) {
        if (this._backgroundWork.size > 0) {
          await this._cancelTimer();
        }
      } else if (this._quiet && this._backgroundWork.size > 0) {
        await this._startWaitingTimer();
      }
      return;
    }

    if (frame instanceof ClientConnectedFrame) {
      if (this._userIdleOnClientConnected && this._quiet) {
        this._quietSince = monotonic();
        await this._startAfterBotTurn();
      }
      return;
    }

    if (frame instanceof BotStoppedSpeakingFrame) {
      this._botSpeaking = false;
      // Interruption case: the frame order is UserStartedSpeaking →
      // BotStoppedSpeaking → (user keeps talking) → UserStoppedSpeaking.
      // Without the user-turn guard the timer would start while the user is
      // still speaking.
      if (this._userTurnInProgress) return;
      this._quietSince = monotonic();
      await this._startAfterBotTurn();
    } else if (frame instanceof BotStartedSpeakingFrame) {
      this._botSpeaking = true;
      this._waitingForUser = false;
      this._quietSince = null;
      await this._cancelTimer();
    } else if (frame instanceof UserStartedSpeakingFrame) {
      this._waitingForUser = false;
      this._userTurnInProgress = true;
      this._quietSince = null;
      await this._cancelTimer();
    } else if (frame instanceof UserStoppedSpeakingFrame) {
      this._userTurnInProgress = false;
      if (!this._botSpeaking) {
        this._quietSince = monotonic();
      }
    } else if (frame instanceof LLMMarkerResponseFrame && frame.kind === "silent") {
      // A reply the LLM chose to leave unspoken ends its turn like speech
      // would, with the silence going on: the next interval gets a fresh
      // decision.
      if (this._quiet) {
        await this._startAfterBotTurn();
      }
    } else if (frame instanceof FunctionCallsStartedFrame) {
      this._waitingForUser = false;
      for (const functionCall of frame.functionCalls) {
        this._functionCallsInProgress.add(functionCall.toolCallId);
      }
      await this._cancelTimer();
    } else if (frame instanceof FunctionCallResultFrame) {
      // An async tool can report progress with intermediate results while it
      // keeps running; only its final result settles the call.
      const isFinal = frame.properties ? frame.properties.isFinal : true;
      if (isFinal) {
        await this._settleFunctionCall(frame.toolCallId);
      }
    } else if (frame instanceof FunctionCallCancelFrame) {
      await this._settleFunctionCall(frame.toolCallId);
    } else if (frame instanceof BackgroundWorkStartedFrame) {
      const first = this._backgroundWork.size === 0;
      this._backgroundWork.add(frame.workId);
      // Background work starting in a quiet conversation: the user is waiting
      // from now on, so an idle timer running at this point is replaced.
      if (first && this._quiet) {
        await this._cancelTimer();
        await this._startWaitingTimer();
      }
    } else if (frame instanceof BackgroundWorkFinishedFrame) {
      this._backgroundWork.delete(frame.workId);
      if (this._backgroundWork.size === 0 && this._quiet) {
        // Nothing left to wait on: the user is idle from here.
        if (this._functionCallsInProgress.size === 0) {
          this._waitingForUser = true;
        }
        await this._startTimer();
      }
    }
  }

  /**
   * Start waiting for the user after a turn the bot will not answer.
   *
   * The timer normally starts when the bot stops speaking. A user turn that
   * ends with nothing for the bot to answer (e.g. no transcript) cancels the
   * timer without the bot speaking again afterwards, so the caller re-arms it
   * here: the waiting timer with background work in progress, the idle timer
   * otherwise. Does nothing while the bot is speaking or a user turn is in
   * progress, and starts no idle timer while function calls are pending.
   */
  async waitForUser(): Promise<void> {
    if (this._quiet) {
      await this._startAfterBotTurn();
    }
  }

  /**
   * Start the timer for the silence after the bot's turn.
   *
   * Function call case: normally FunctionCallsStarted arrives after
   * BotStoppedSpeaking and cancels the timer directly. But a race condition
   * can cause FunctionCallsStarted to arrive before BotStoppedSpeaking when
   * pushing a TTSSpeakFrame in the on_function_calls_started event handler, so
   * the counter guard prevents the idle timer from starting while a function
   * call is in progress.
   */
  protected async _startAfterBotTurn(): Promise<void> {
    if (this._functionCallsInProgress.size === 0) {
      // Track the waiting-for-user window even when the timeout is currently
      // <= 0 (no timer), so a later timeout update can arm the timer without
      // waiting for the next bot turn.
      this._waitingForUser = true;
    }
    await this._startTimer();
  }

  /**
   * Count a function call as finished.
   *
   * The call's start cancelled the timer. A reply that speaks first and calls
   * the function after, and then says nothing on its result, leaves the
   * conversation quiet with the background work still in flight, so the last
   * call settling starts the waiting timer over; the bot speaking on the
   * result restarts it as usual.
   *
   * A call the controller did not see start settles nothing: a built-in tool
   * whose calls are not announced still reports a result, and a bus bridge can
   * deliver a result a second time.
   */
  protected async _settleFunctionCall(toolCallId: string): Promise<void> {
    if (!this._functionCallsInProgress.has(toolCallId)) return;
    this._functionCallsInProgress.delete(toolCallId);
    if (this._functionCallsInProgress.size === 0 && this._backgroundWork.size > 0 && this._quiet) {
      await this._startWaitingTimer();
    }
  }

  /** Whether nobody is speaking: no bot speech and no open user turn. */
  protected get _quiet(): boolean {
    return !this._botSpeaking && !this._userTurnInProgress;
  }

  /**
   * Start the timer for the kind of silence this is.
   *
   * The waiting timer when background work is in progress; the idle timer
   * otherwise, unless a function call is pending, whose result will run the
   * bot. A timer of the other kind that is still running is cancelled either
   * way, since it was timing a silence that is over.
   */
  protected async _startTimer(): Promise<void> {
    await this._cancelTimer();
    if (this._backgroundWork.size > 0) {
      await this._startWaitingTimer();
    } else if (this._functionCallsInProgress.size === 0) {
      await this._startIdleTimer();
    }
  }

  /** Start (or restart) the idle timer. */
  protected async _startIdleTimer(): Promise<void> {
    if (this._userIdleTimeout <= 0) return;
    await this._cancelTimer();
    const timeout = this._userIdleTimeout;
    this._timerTask = this.createTask(
      () => this._timerExpired(timeout, "on_user_turn_idle"),
      "_timer_expired",
    );
  }

  /** Start (or restart) the waiting timer. */
  protected async _startWaitingTimer(): Promise<void> {
    if (this._userWaitingTimeout <= 0) return;
    await this._cancelTimer();
    const timeout = this._userWaitingTimeout;
    this._timerTask = this.createTask(
      () => this._timerExpired(timeout, "on_user_waiting"),
      "_timer_expired",
    );
  }

  /** Cancel whichever timer is running. */
  protected async _cancelTimer(): Promise<void> {
    if (this._timerTask) {
      await this.cancelTask(this._timerTask);
      this._timerTask = null;
    }
  }

  /** Sleep for the timeout duration then fire the event. */
  protected async _timerExpired(timeout: number, event: string): Promise<void> {
    await sleep(timeout);
    this._timerTask = null;
    await this._callEventHandler(event);
  }
}
