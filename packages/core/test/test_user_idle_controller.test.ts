// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_user_idle_controller.py

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { sleep } from "@pipedog/asyncio";

import { SystemClock } from "../src/clocks/system_clock.ts";
import {
  BackgroundWorkFinishedFrame,
  BackgroundWorkStartedFrame,
  BotStartedSpeakingFrame,
  BotStoppedSpeakingFrame,
  ClientConnectedFrame,
  type Frame,
  type FunctionCallFromLLM,
  FunctionCallResultFrame,
  FunctionCallResultProperties,
  FunctionCallsStartedFrame,
  LLMMarkerResponseFrame,
  UserIdleTimeoutUpdateFrame,
  UserStartedSpeakingFrame,
  UserStoppedSpeakingFrame,
  UserTurnIdleFrame,
  UserWaitingFrame,
  UserWaitingTimeoutUpdateFrame,
} from "../src/frames/frames.ts";
import { Pipeline } from "../src/pipeline/pipeline.ts";
import { LLMContext } from "../src/processors/aggregators/llm_context.ts";
import {
  LLMContextAggregatorPair,
  LLMUserAggregatorParams,
} from "../src/processors/aggregators/llm_response_universal.ts";
import {
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "../src/processors/frame_processor.ts";
import { runTest, SleepFrame } from "../src/tests/utils.ts";
import { UserIdleController } from "../src/turns/user_idle_controller.ts";
import { UserTurnProcessor } from "../src/turns/user_turn_processor.ts";
import { type BaseTaskManager, TaskManager } from "../src/utils/asyncio/task_manager.ts";

/**
 * Build a setup configuration for a processor used outside a pipeline.
 *
 * Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`.
 */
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

/** Stand-in for upstream's `unittest.mock.Mock(tool_call_id=...)` function call. */
function mockFunctionCall(toolCallId: string): FunctionCallFromLLM {
  return { toolCallId } as FunctionCallFromLLM;
}

const USER_IDLE_TIMEOUT = 0.2;
const USER_WAITING_TIMEOUT = 0.2;

describe("TestUserIdleController", () => {
  let taskManager: TaskManager;

  beforeEach(() => {
    taskManager = new TaskManager();
  });

  test("test_idle_after_bot_stops_speaking", async () => {
    // Test that idle event fires after BotStoppedSpeakingFrame + timeout.
    const controller = new UserIdleController({ userIdleTimeout: USER_IDLE_TIMEOUT });
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    await controller.processFrame(new BotStoppedSpeakingFrame());

    await sleep(USER_IDLE_TIMEOUT + 0.1);

    expect(idleTriggered).toBe(true);

    await controller.cleanup();
  });

  test("test_user_speaking_cancels_timer", async () => {
    // Test that UserStartedSpeakingFrame cancels the idle timer.
    const controller = new UserIdleController({ userIdleTimeout: USER_IDLE_TIMEOUT });
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    await controller.processFrame(new BotStoppedSpeakingFrame());
    await sleep(USER_IDLE_TIMEOUT * 0.3);
    await controller.processFrame(new UserStartedSpeakingFrame());

    await sleep(USER_IDLE_TIMEOUT + 0.1);

    expect(idleTriggered).toBe(false);

    await controller.cleanup();
  });

  test("test_bot_speaking_cancels_timer", async () => {
    // Test that BotStartedSpeakingFrame cancels the idle timer.
    const controller = new UserIdleController({ userIdleTimeout: USER_IDLE_TIMEOUT });
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    await controller.processFrame(new BotStoppedSpeakingFrame());
    await sleep(USER_IDLE_TIMEOUT * 0.3);
    await controller.processFrame(new BotStartedSpeakingFrame());

    await sleep(USER_IDLE_TIMEOUT + 0.1);

    expect(idleTriggered).toBe(false);

    await controller.cleanup();
  });

  test("test_no_idle_before_bot_speaks", async () => {
    // Test that idle does not fire if no BotStoppedSpeakingFrame is received.
    const controller = new UserIdleController({ userIdleTimeout: USER_IDLE_TIMEOUT });
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    // Wait without any frames
    await sleep(USER_IDLE_TIMEOUT + 0.1);

    expect(idleTriggered).toBe(false);

    await controller.cleanup();
  });

  async function idleAfterClientConnected(controller: UserIdleController): Promise<boolean> {
    await controller.setup(frameProcessorSetup(taskManager));
    let idleTriggered = false;

    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    await controller.processFrame(new ClientConnectedFrame());
    await sleep(USER_IDLE_TIMEOUT + 0.1);
    await controller.cleanup();
    return idleTriggered;
  }

  test("test_client_connected_starts_the_idle_timer_when_enabled", async () => {
    // A conversation that opens on the user's turn starts the wait without a bot turn.
    const controller = new UserIdleController({
      userIdleTimeout: USER_IDLE_TIMEOUT,
      userIdleOnClientConnected: true,
    });
    expect(await idleAfterClientConnected(controller)).toBe(true);
  });

  test("test_client_connected_does_not_start_the_idle_timer_by_default", async () => {
    const controller = new UserIdleController({ userIdleTimeout: USER_IDLE_TIMEOUT });
    expect(await idleAfterClientConnected(controller)).toBe(false);
  });

  test("test_the_bot_speaking_first_cancels_the_wait_from_client_connected", async () => {
    const controller = new UserIdleController({
      userIdleTimeout: USER_IDLE_TIMEOUT,
      userIdleOnClientConnected: true,
    });
    await controller.setup(frameProcessorSetup(taskManager));
    let idleTriggered = false;

    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    await controller.processFrame(new ClientConnectedFrame());
    await controller.processFrame(new BotStartedSpeakingFrame());
    await sleep(USER_IDLE_TIMEOUT + 0.1);
    expect(idleTriggered).toBe(false);
    await controller.cleanup();
  });

  test("test_interruption_no_false_trigger", async () => {
    // Test that BotStoppedSpeakingFrame during a user turn does not start the timer.
    const controller = new UserIdleController({ userIdleTimeout: USER_IDLE_TIMEOUT });
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    // User starts speaking (interruption)
    await controller.processFrame(new UserStartedSpeakingFrame());
    // Bot stops speaking due to interruption
    await controller.processFrame(new BotStoppedSpeakingFrame());

    // Wait - timer should NOT have started because user turn is in progress
    await sleep(USER_IDLE_TIMEOUT + 0.1);

    expect(idleTriggered).toBe(false);

    await controller.cleanup();
  });

  test("test_idle_cycle", async () => {
    // Test that idle fires, then can fire again after another bot speaking cycle.
    const controller = new UserIdleController({ userIdleTimeout: USER_IDLE_TIMEOUT });
    await controller.setup(frameProcessorSetup(taskManager));

    let idleCount = 0;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleCount += 1;
    });

    // First cycle: bot stops → idle fires
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await sleep(USER_IDLE_TIMEOUT + 0.1);
    expect(idleCount).toEqual(1);

    // Second cycle: bot starts → bot stops → idle fires again
    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await sleep(USER_IDLE_TIMEOUT + 0.1);
    expect(idleCount).toEqual(2);

    await controller.cleanup();
  });

  test("test_cleanup_cancels_timer", async () => {
    // Test that cleanup cancels a pending idle timer.
    const controller = new UserIdleController({ userIdleTimeout: USER_IDLE_TIMEOUT });
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    await controller.processFrame(new BotStoppedSpeakingFrame());
    await sleep(USER_IDLE_TIMEOUT * 0.3);
    await controller.cleanup();

    await sleep(USER_IDLE_TIMEOUT + 0.1);

    expect(idleTriggered).toBe(false);
  });

  test("test_function_call_cancels_timer", async () => {
    // Test normal ordering: BotStopped starts timer, FunctionCallsStarted cancels it.
    const controller = new UserIdleController({ userIdleTimeout: USER_IDLE_TIMEOUT });
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    // Bot finishes speaking, timer starts
    await controller.processFrame(new BotStoppedSpeakingFrame());
    // Function call starts shortly after, cancels the timer
    await sleep(USER_IDLE_TIMEOUT * 0.3);
    await controller.processFrame(
      new FunctionCallsStartedFrame({ functionCalls: [mockFunctionCall("123")] }),
    );

    // Wait longer than timeout — should not fire
    await sleep(USER_IDLE_TIMEOUT + 0.1);
    expect(idleTriggered).toBe(false);

    await controller.cleanup();
  });

  test("test_function_call_suppresses_timer", async () => {
    // Test race condition: FunctionCallsStarted arrives before BotStopped.
    //
    // A race condition can cause FunctionCallsStarted to arrive before
    // BotStoppedSpeaking. The counter guard prevents the timer from starting
    // while a function call is in progress.
    const controller = new UserIdleController({ userIdleTimeout: USER_IDLE_TIMEOUT });
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    // LLM emits function call and "let me check" concurrently
    await controller.processFrame(
      new FunctionCallsStartedFrame({ functionCalls: [mockFunctionCall("123")] }),
    );
    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.processFrame(new BotStoppedSpeakingFrame());

    // Wait longer than timeout — should not fire (function call in progress)
    await sleep(USER_IDLE_TIMEOUT + 0.1);
    expect(idleTriggered).toBe(false);

    // Function call completes, bot speaks result
    await controller.processFrame(
      new FunctionCallResultFrame({
        functionName: "test",
        toolCallId: "123",
        arguments: {},
        result: "ok",
      }),
    );
    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.processFrame(new BotStoppedSpeakingFrame());

    // Now the timer should start and fire
    await sleep(USER_IDLE_TIMEOUT + 0.1);
    expect(idleTriggered).toBe(true);

    await controller.cleanup();
  });

  test("test_intermediate_result_keeps_function_call_in_progress", async () => {
    // An async tool's intermediate result does not settle the call.
    //
    // An async function call (`cancelOnInterruption: false`) can report
    // progress with `isFinal: false` results while it keeps running. The
    // bot may speak each update and stop again, but the user is still
    // waiting on the tool, so the idle timer must stay off until the final
    // result arrives.
    const controller = new UserIdleController({ userIdleTimeout: USER_IDLE_TIMEOUT });
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    // Async tool starts; bot acknowledges it and stops speaking
    await controller.processFrame(
      new FunctionCallsStartedFrame({ functionCalls: [mockFunctionCall("123")] }),
    );
    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.processFrame(new BotStoppedSpeakingFrame());

    // Tool reports progress while still running; bot speaks the update
    await controller.processFrame(
      new FunctionCallResultFrame({
        functionName: "test",
        toolCallId: "123",
        arguments: {},
        result: "halfway",
        properties: new FunctionCallResultProperties({ isFinal: false }),
      }),
    );
    expect(controller.functionCallsInProgress).toBe(true);
    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.processFrame(new BotStoppedSpeakingFrame());

    // Wait longer than timeout — should not fire (tool still running)
    await sleep(USER_IDLE_TIMEOUT + 0.1);
    expect(idleTriggered).toBe(false);

    // Final result settles the call; bot speaks it
    await controller.processFrame(
      new FunctionCallResultFrame({
        functionName: "test",
        toolCallId: "123",
        arguments: {},
        result: "done",
      }),
    );
    expect(controller.functionCallsInProgress).toBe(false);
    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.processFrame(new BotStoppedSpeakingFrame());

    // Now the timer should start and fire
    await sleep(USER_IDLE_TIMEOUT + 0.1);
    expect(idleTriggered).toBe(true);

    await controller.cleanup();
  });

  test("test_disabled_by_default", async () => {
    // Test that timeout=0 means idle detection is disabled.
    const controller = new UserIdleController();
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    await controller.processFrame(new BotStoppedSpeakingFrame());
    await sleep(USER_IDLE_TIMEOUT + 0.1);

    expect(idleTriggered).toBe(false);

    await controller.cleanup();
  });

  test("test_enable_via_frame", async () => {
    // Test enabling idle detection at runtime via UserIdleTimeoutUpdateFrame.
    const controller = new UserIdleController();
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    // Initially disabled — no idle fires
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await sleep(USER_IDLE_TIMEOUT + 0.1);
    expect(idleTriggered).toBe(false);

    // Enable idle detection
    await controller.processFrame(new UserIdleTimeoutUpdateFrame({ timeout: USER_IDLE_TIMEOUT }));
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await sleep(USER_IDLE_TIMEOUT + 0.1);

    expect(idleTriggered).toBe(true);

    await controller.cleanup();
  });

  test("test_disable_via_frame", async () => {
    // Test disabling idle detection at runtime via UserIdleTimeoutUpdateFrame.
    const controller = new UserIdleController({ userIdleTimeout: USER_IDLE_TIMEOUT });
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    // Start the timer
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await sleep(USER_IDLE_TIMEOUT * 0.3);

    // Disable — should cancel running timer
    await controller.processFrame(new UserIdleTimeoutUpdateFrame({ timeout: 0 }));

    await sleep(USER_IDLE_TIMEOUT + 0.1);

    expect(idleTriggered).toBe(false);

    await controller.cleanup();
  });

  test("test_update_applies_to_running_timer", async () => {
    // Test that a timeout update restarts a running timer with the new duration.
    const controller = new UserIdleController({ userIdleTimeout: 10 });
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    // Timer starts with the long timeout
    await controller.processFrame(new BotStoppedSpeakingFrame());
    // Retune to a short timeout while the timer is running
    await controller.processFrame(new UserIdleTimeoutUpdateFrame({ timeout: USER_IDLE_TIMEOUT }));

    await sleep(USER_IDLE_TIMEOUT + 0.1);

    expect(idleTriggered).toBe(true);

    await controller.cleanup();
  });

  test("test_enable_via_frame_arms_while_idle", async () => {
    // Test that enabling via frame arms the timer when everything is already idle.
    const controller = new UserIdleController();
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    // Bot finished speaking while idle detection was disabled
    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.processFrame(new BotStoppedSpeakingFrame());

    // Enable idle detection — no further speaking events will re-arm
    await controller.processFrame(new UserIdleTimeoutUpdateFrame({ timeout: USER_IDLE_TIMEOUT }));

    await sleep(USER_IDLE_TIMEOUT + 0.1);

    expect(idleTriggered).toBe(true);

    await controller.cleanup();
  });

  test("test_update_while_bot_speaking_does_not_arm", async () => {
    // Test that a timeout update while the bot is speaking does not arm the timer.
    const controller = new UserIdleController();
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.processFrame(new UserIdleTimeoutUpdateFrame({ timeout: USER_IDLE_TIMEOUT }));

    await sleep(USER_IDLE_TIMEOUT + 0.1);

    expect(idleTriggered).toBe(false);

    await controller.cleanup();
  });

  test("test_update_before_first_bot_turn_does_not_arm", async () => {
    // Test that a timeout update before the bot has spoken does not arm the timer.
    const controller = new UserIdleController();
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    await controller.processFrame(new UserIdleTimeoutUpdateFrame({ timeout: USER_IDLE_TIMEOUT }));

    await sleep(USER_IDLE_TIMEOUT + 0.1);

    expect(idleTriggered).toBe(false);

    await controller.cleanup();
  });

  test("test_update_while_user_turn_in_progress_does_not_arm", async () => {
    // Test that a timeout update during a user turn does not arm the timer.
    const controller = new UserIdleController();
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.processFrame(new UserStartedSpeakingFrame());
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await controller.processFrame(new UserIdleTimeoutUpdateFrame({ timeout: USER_IDLE_TIMEOUT }));

    await sleep(USER_IDLE_TIMEOUT + 0.1);

    expect(idleTriggered).toBe(false);

    await controller.cleanup();
  });

  test("test_update_while_awaiting_bot_response_does_not_arm", async () => {
    // Test that a timeout update between a user turn and the bot's response does not arm.
    const controller = new UserIdleController();
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    // User finished a turn; the bot's response is still in flight.
    await controller.processFrame(new UserStartedSpeakingFrame());
    await controller.processFrame(new UserStoppedSpeakingFrame());
    await controller.processFrame(new UserIdleTimeoutUpdateFrame({ timeout: USER_IDLE_TIMEOUT }));

    await sleep(USER_IDLE_TIMEOUT + 0.1);

    expect(idleTriggered).toBe(false);

    await controller.cleanup();
  });

  test("test_update_while_function_call_in_progress_does_not_arm", async () => {
    // Test that a timeout update during a function call does not arm the timer.
    const controller = new UserIdleController();
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await controller.processFrame(
      new FunctionCallsStartedFrame({ functionCalls: [mockFunctionCall("123")] }),
    );
    await controller.processFrame(new UserIdleTimeoutUpdateFrame({ timeout: USER_IDLE_TIMEOUT }));

    await sleep(USER_IDLE_TIMEOUT + 0.1);

    expect(idleTriggered).toBe(false);

    await controller.cleanup();
  });

  test("test_wait_for_user_arms_timer", async () => {
    // Test that wait_for_user arms the timer after a user turn.
    const controller = new UserIdleController({ userIdleTimeout: USER_IDLE_TIMEOUT });
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    // The user speaks while the bot is idle: the timer is cancelled and
    // nothing else would restart it.
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await controller.processFrame(new UserStartedSpeakingFrame());
    await controller.processFrame(new UserStoppedSpeakingFrame());
    await controller.waitForUser();

    await sleep(USER_IDLE_TIMEOUT + 0.1);

    expect(idleTriggered).toBe(true);

    await controller.cleanup();
  });

  test("test_wait_for_user_while_bot_speaking_does_not_arm", async () => {
    // Test that wait_for_user does nothing while the bot is speaking.
    const controller = new UserIdleController({ userIdleTimeout: USER_IDLE_TIMEOUT });
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.waitForUser();

    await sleep(USER_IDLE_TIMEOUT + 0.1);

    expect(idleTriggered).toBe(false);

    await controller.cleanup();
  });

  test("test_a_result_for_a_call_not_seen_starting_settles_nothing", async () => {
    // A built-in tool whose calls are not announced still reports a result.
    const controller = new UserIdleController({ userIdleTimeout: USER_IDLE_TIMEOUT });
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    await controller.processFrame(
      new FunctionCallsStartedFrame({ functionCalls: [mockFunctionCall("123")] }),
    );
    await controller.processFrame(
      new FunctionCallResultFrame({
        functionName: "unannounced",
        toolCallId: "456",
        arguments: {},
        result: "ok",
      }),
    );
    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.processFrame(new BotStoppedSpeakingFrame());

    await sleep(USER_IDLE_TIMEOUT + 0.1);

    expect(controller.functionCallsInProgress).toBe(true);
    expect(idleTriggered).toBe(false);

    await controller.cleanup();
  });

  test("test_wait_for_user_during_function_call_does_not_arm", async () => {
    // Test that wait_for_user does nothing while a function call is pending.
    const controller = new UserIdleController({ userIdleTimeout: USER_IDLE_TIMEOUT });
    await controller.setup(frameProcessorSetup(taskManager));

    let idleTriggered = false;
    controller.eventHandler("on_user_turn_idle", async () => {
      idleTriggered = true;
    });

    await controller.processFrame(
      new FunctionCallsStartedFrame({ functionCalls: [mockFunctionCall("123")] }),
    );
    await controller.waitForUser();

    await sleep(USER_IDLE_TIMEOUT + 0.1);

    expect(idleTriggered).toBe(false);

    await controller.cleanup();
  });

  test("test_waiting_for_user", async () => {
    // Test that waiting_for_user follows the bot finishing and the user speaking.
    const controller = new UserIdleController({ userIdleTimeout: USER_IDLE_TIMEOUT });
    await controller.setup(frameProcessorSetup(taskManager));

    expect(controller.waitingForUser).toBe(false);
    await controller.processFrame(new BotStoppedSpeakingFrame());
    expect(controller.waitingForUser).toBe(true);
    await controller.processFrame(new UserStartedSpeakingFrame());
    expect(controller.waitingForUser).toBe(false);
    await controller.processFrame(new UserStoppedSpeakingFrame());
    expect(controller.waitingForUser).toBe(false);

    await controller.cleanup();
  });
});

describe("TestUserWaiting", () => {
  // The waiting timer: the same silence as idle, with background work in progress.

  let taskManager: TaskManager;
  let controller: UserIdleController;
  let events: string[];

  beforeEach(async () => {
    taskManager = new TaskManager();
    controller = new UserIdleController({
      userIdleTimeout: USER_IDLE_TIMEOUT,
      userWaitingTimeout: USER_WAITING_TIMEOUT,
    });
    await controller.setup(frameProcessorSetup(taskManager));
    events = [];

    controller.eventHandler("on_user_turn_idle", async () => {
      events.push("idle");
    });

    controller.eventHandler("on_user_waiting", async () => {
      events.push("waiting");
    });
  });

  afterEach(async () => {
    await controller.cleanup();
  });

  async function letTimersRun(): Promise<void> {
    await sleep(USER_WAITING_TIMEOUT + 0.1);
  }

  test("test_bot_stopping_with_work_in_flight_starts_the_waiting_timer", async () => {
    await controller.processFrame(new BackgroundWorkStartedFrame({ workId: "w1" }));
    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await letTimersRun();

    expect(events).toEqual(["waiting"]);
  });

  test("test_bot_stopping_with_nothing_in_flight_starts_the_idle_timer", async () => {
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await letTimersRun();

    expect(events).toEqual(["idle"]);
  });

  test("test_an_open_async_call_counts_as_work_in_flight", async () => {
    // The call's work frames bracket it; its pending result alone suppresses idle.
    await controller.processFrame(
      new FunctionCallsStartedFrame({ functionCalls: [mockFunctionCall("123")] }),
    );
    await controller.processFrame(new BackgroundWorkStartedFrame({ workId: "call_1" }));
    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await letTimersRun();

    expect(events).toEqual(["waiting"]);
    expect(controller.waitingForUser).toBe(false);
  });

  test("test_a_pending_synchronous_call_starts_no_timer", async () => {
    await controller.processFrame(
      new FunctionCallsStartedFrame({ functionCalls: [mockFunctionCall("123")] }),
    );
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await letTimersRun();

    expect(events).toEqual([]);
  });

  test("test_work_starting_in_a_quiet_conversation_starts_the_waiting_timer", async () => {
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await sleep(USER_IDLE_TIMEOUT * 0.3);
    await controller.processFrame(new BackgroundWorkStartedFrame({ workId: "w1" }));
    await letTimersRun();

    expect(events).toEqual(["waiting"]);
  });

  test("test_work_starting_while_the_bot_speaks_waits_for_it_to_stop", async () => {
    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.processFrame(new BackgroundWorkStartedFrame({ workId: "w1" }));
    await letTimersRun();
    expect(events).toEqual([]);

    await controller.processFrame(new BotStoppedSpeakingFrame());
    await letTimersRun();
    expect(events).toEqual(["waiting"]);
  });

  test("test_the_last_work_finishing_hands_over_to_the_idle_timer", async () => {
    await controller.processFrame(new BackgroundWorkStartedFrame({ workId: "w1" }));
    await controller.processFrame(new BackgroundWorkStartedFrame({ workId: "w2" }));
    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await sleep(USER_WAITING_TIMEOUT * 0.3);
    await controller.processFrame(new BackgroundWorkFinishedFrame({ workId: "w2" }));
    await sleep(USER_WAITING_TIMEOUT * 0.3);
    expect(events).toEqual([]);

    await controller.processFrame(new BackgroundWorkFinishedFrame({ workId: "w1" }));
    await letTimersRun();

    expect(events).toEqual(["idle"]);
    expect(controller.waitingForUser).toBe(true);
  });

  test("test_a_finish_for_unknown_work_is_ignored", async () => {
    await controller.processFrame(new BackgroundWorkStartedFrame({ workId: "w1" }));
    await controller.processFrame(new BackgroundWorkFinishedFrame({ workId: "other" }));
    await controller.processFrame(new BackgroundWorkFinishedFrame({ workId: "w1" }));
    await controller.processFrame(new BackgroundWorkFinishedFrame({ workId: "w1" }));
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await letTimersRun();

    expect(events).toEqual(["idle"]);
  });

  test("test_the_waiting_event_fires_once_per_start", async () => {
    await controller.processFrame(new BackgroundWorkStartedFrame({ workId: "w1" }));
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await letTimersRun();
    await letTimersRun();
    expect(events).toEqual(["waiting"]);

    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await letTimersRun();
    expect(events).toEqual(["waiting", "waiting"]);
  });

  test("test_a_silent_reply_starts_the_waiting_timer_over", async () => {
    // A reply the LLM left unspoken ends its turn like speech would.
    await controller.processFrame(new BackgroundWorkStartedFrame({ workId: "w1" }));
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await letTimersRun();
    expect(events).toEqual(["waiting"]);

    await controller.processFrame(new LLMMarkerResponseFrame({ raw: "∅", kind: "silent" }));
    await letTimersRun();
    expect(events).toEqual(["waiting", "waiting"]);
  });

  test("test_a_silent_reply_starts_the_idle_timer_over", async () => {
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await letTimersRun();
    expect(events).toEqual(["idle"]);

    await controller.processFrame(new LLMMarkerResponseFrame({ raw: "∅", kind: "silent" }));
    await letTimersRun();
    expect(events).toEqual(["idle", "idle"]);
    expect(controller.waitingForUser).toBe(true);
  });

  test("test_a_silent_reply_starts_no_timer_while_someone_speaks", async () => {
    await controller.processFrame(new BackgroundWorkStartedFrame({ workId: "w1" }));
    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.processFrame(new LLMMarkerResponseFrame({ raw: "∅", kind: "silent" }));
    await letTimersRun();
    expect(events).toEqual([]);

    await controller.processFrame(new BotStoppedSpeakingFrame());
    await controller.processFrame(new UserStartedSpeakingFrame());
    await controller.processFrame(new LLMMarkerResponseFrame({ raw: "∅", kind: "silent" }));
    await letTimersRun();
    expect(events).toEqual([]);
  });

  test("test_other_marker_reports_start_no_timer", async () => {
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await letTimersRun();
    await controller.processFrame(new LLMMarkerResponseFrame({ raw: "● Hi", kind: "complete" }));
    await letTimersRun();
    expect(events).toEqual(["idle"]);
  });

  test("test_a_waiting_timeout_update_applies_at_once", async () => {
    const controller = new UserIdleController({ userIdleTimeout: USER_IDLE_TIMEOUT });
    await controller.setup(frameProcessorSetup(taskManager));
    const events: string[] = [];

    controller.eventHandler("on_user_waiting", async () => {
      events.push("waiting");
    });

    await controller.processFrame(new BackgroundWorkStartedFrame({ workId: "w1" }));
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await controller.processFrame(
      new UserWaitingTimeoutUpdateFrame({ timeout: USER_WAITING_TIMEOUT }),
    );
    await letTimersRun();
    expect(events).toEqual(["waiting"]);

    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await controller.processFrame(new UserWaitingTimeoutUpdateFrame({ timeout: 0 }));
    await letTimersRun();
    expect(events).toEqual(["waiting"]);
    await controller.cleanup();
  });

  test("test_quiet_secs_counts_from_when_the_conversation_went_quiet", async () => {
    expect(controller.quietSecs).toEqual(0.0);
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await sleep(0.1);
    expect(controller.quietSecs).toBeGreaterThanOrEqual(0.1);

    await controller.processFrame(new UserStartedSpeakingFrame());
    expect(controller.quietSecs).toEqual(0.0);
    await controller.processFrame(new UserStoppedSpeakingFrame());
    await sleep(0.05);
    expect(controller.quietSecs).toBeGreaterThanOrEqual(0.05);
    expect(controller.quietSecs).toBeLessThan(0.1);
  });

  test("test_quiet_goes_on_through_a_silent_reply", async () => {
    await controller.processFrame(new BackgroundWorkStartedFrame({ workId: "w1" }));
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await letTimersRun();
    await controller.processFrame(new LLMMarkerResponseFrame({ raw: "∅", kind: "silent" }));
    expect(controller.quietSecs).toBeGreaterThanOrEqual(USER_WAITING_TIMEOUT);
  });

  test("test_a_call_settling_with_work_in_flight_starts_the_waiting_timer_over", async () => {
    // The bot speaks, then calls a function, and says nothing on its result.
    await controller.processFrame(new BackgroundWorkStartedFrame({ workId: "w1" }));
    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await controller.processFrame(
      new FunctionCallsStartedFrame({ functionCalls: [mockFunctionCall("123")] }),
    );
    await controller.processFrame(
      new FunctionCallResultFrame({
        functionName: "test",
        toolCallId: "123",
        arguments: {},
        result: "ok",
      }),
    );
    await letTimersRun();

    expect(events).toEqual(["waiting"]);
  });

  test("test_a_call_settling_while_the_bot_speaks_starts_no_timer", async () => {
    await controller.processFrame(new BackgroundWorkStartedFrame({ workId: "w1" }));
    await controller.processFrame(
      new FunctionCallsStartedFrame({ functionCalls: [mockFunctionCall("123")] }),
    );
    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.processFrame(
      new FunctionCallResultFrame({
        functionName: "test",
        toolCallId: "123",
        arguments: {},
        result: "ok",
      }),
    );
    await letTimersRun();

    expect(events).toEqual([]);
  });

  test("test_speech_cancels_the_waiting_timer", async () => {
    await controller.processFrame(new BackgroundWorkStartedFrame({ workId: "w1" }));
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await sleep(USER_WAITING_TIMEOUT * 0.3);
    await controller.processFrame(new UserStartedSpeakingFrame());
    await letTimersRun();

    expect(events).toEqual([]);
  });

  test("test_wait_for_user_with_work_in_flight_starts_the_waiting_timer", async () => {
    await controller.processFrame(new BackgroundWorkStartedFrame({ workId: "w1" }));
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await controller.processFrame(new UserStartedSpeakingFrame());
    await controller.processFrame(new UserStoppedSpeakingFrame());
    await controller.waitForUser();
    await letTimersRun();

    expect(events).toEqual(["waiting"]);
  });

  test("test_wait_for_user_during_an_async_function_call_starts_the_waiting_timer", async () => {
    // An async call stays pending while it runs as background work.
    await controller.processFrame(
      new FunctionCallsStartedFrame({ functionCalls: [mockFunctionCall("123")] }),
    );
    await controller.processFrame(new BackgroundWorkStartedFrame({ workId: "w1" }));
    await controller.processFrame(new BotStartedSpeakingFrame());
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await controller.processFrame(new UserStartedSpeakingFrame());
    await controller.processFrame(new UserStoppedSpeakingFrame());
    await controller.waitForUser();
    await letTimersRun();

    expect(events).toEqual(["waiting"]);
  });

  test("test_an_idle_timeout_update_does_not_arm_during_work", async () => {
    await controller.processFrame(new BackgroundWorkStartedFrame({ workId: "w1" }));
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await controller.processFrame(new UserIdleTimeoutUpdateFrame({ timeout: USER_IDLE_TIMEOUT }));
    await letTimersRun();

    expect(events).toEqual(["waiting"]);
  });

  test("test_work_starting_cancels_an_idle_timer_even_with_no_waiting_timeout", async () => {
    const controller = new UserIdleController({ userIdleTimeout: USER_IDLE_TIMEOUT });
    await controller.setup(frameProcessorSetup(taskManager));
    const events: string[] = [];

    controller.eventHandler("on_user_turn_idle", async () => {
      events.push("idle");
    });

    await controller.processFrame(new BotStoppedSpeakingFrame());
    await sleep(USER_IDLE_TIMEOUT * 0.3);
    await controller.processFrame(new BackgroundWorkStartedFrame({ workId: "w1" }));
    await letTimersRun();

    expect(events).toEqual([]);
    await controller.cleanup();
  });

  test("test_work_finishing_cancels_a_waiting_timer_even_with_no_idle_timeout", async () => {
    const controller = new UserIdleController({ userWaitingTimeout: USER_WAITING_TIMEOUT });
    await controller.setup(frameProcessorSetup(taskManager));
    const events: string[] = [];

    controller.eventHandler("on_user_waiting", async () => {
      events.push("waiting");
    });

    await controller.processFrame(new BackgroundWorkStartedFrame({ workId: "w1" }));
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await sleep(USER_WAITING_TIMEOUT * 0.3);
    await controller.processFrame(new BackgroundWorkFinishedFrame({ workId: "w1" }));
    await letTimersRun();

    expect(events).toEqual([]);
    await controller.cleanup();
  });

  test("test_waiting_detection_is_off_by_default", async () => {
    const controller = new UserIdleController({ userIdleTimeout: USER_IDLE_TIMEOUT });
    await controller.setup(frameProcessorSetup(taskManager));
    const events: string[] = [];

    controller.eventHandler("on_user_waiting", async () => {
      events.push("waiting");
    });

    controller.eventHandler("on_user_turn_idle", async () => {
      events.push("idle");
    });

    await controller.processFrame(new BackgroundWorkStartedFrame({ workId: "w1" }));
    await controller.processFrame(new BotStoppedSpeakingFrame());
    await letTimersRun();

    expect(events).toEqual([]);
    await controller.cleanup();
  });
});

describe("TestUserWaitingHosts", () => {
  // The hosts expose the waiting timeout and event beside the idle pair, and broadcast both silences.

  function waitingFrames(frames: readonly Frame[]): UserWaitingFrame[] {
    return frames.filter((f): f is UserWaitingFrame => f instanceof UserWaitingFrame);
  }

  function idleFrames(frames: readonly Frame[]): UserTurnIdleFrame[] {
    return frames.filter((f): f is UserTurnIdleFrame => f instanceof UserTurnIdleFrame);
  }

  test("test_the_user_aggregator_emits_on_user_waiting", async () => {
    const [user, assistant] = new LLMContextAggregatorPair(new LLMContext(), {
      userParams: new LLMUserAggregatorParams({ userWaitingTimeout: USER_WAITING_TIMEOUT }),
    });
    const events: string[] = [];

    user.eventHandler("on_user_waiting", async () => {
      events.push("waiting");
    });

    const [receivedDown, receivedUp] = await runTest(new Pipeline([user, assistant]), {
      framesToSend: [
        new BackgroundWorkStartedFrame({ workId: "w1" }),
        new BotStoppedSpeakingFrame(),
        new SleepFrame({ sleep: USER_WAITING_TIMEOUT + 0.2 }),
      ],
    });

    expect(events).toEqual(["waiting"]);
    // The frame goes both ways, saying how long it has been quiet.
    const downs = waitingFrames(receivedDown);
    const ups = waitingFrames(receivedUp);
    expect(downs.length).toEqual(1);
    expect(ups.length).toEqual(1);
    const [down] = downs as [UserWaitingFrame];
    const [up] = ups as [UserWaitingFrame];
    expect(down.quietSecs).toBeGreaterThanOrEqual(USER_WAITING_TIMEOUT);
    expect(up.quietSecs).toEqual(down.quietSecs);
  });

  test("test_the_user_aggregator_waits_for_the_user_from_client_connected", async () => {
    const [user, assistant] = new LLMContextAggregatorPair(new LLMContext(), {
      userParams: new LLMUserAggregatorParams({
        userIdleTimeout: USER_IDLE_TIMEOUT,
        userIdleOnClientConnected: true,
      }),
    });
    const events: string[] = [];

    user.eventHandler("on_user_turn_idle", async () => {
      events.push("idle");
    });

    const [receivedDown] = await runTest(new Pipeline([user, assistant]), {
      framesToSend: [
        new ClientConnectedFrame(),
        new SleepFrame({ sleep: USER_IDLE_TIMEOUT + 0.2 }),
      ],
    });

    expect(events).toEqual(["idle"]);
    expect(idleFrames(receivedDown).length).toEqual(1);
  });

  test("test_the_user_aggregator_broadcasts_the_idle_frame", async () => {
    const [user, assistant] = new LLMContextAggregatorPair(new LLMContext(), {
      userParams: new LLMUserAggregatorParams({ userIdleTimeout: USER_IDLE_TIMEOUT }),
    });

    const [receivedDown, receivedUp] = await runTest(new Pipeline([user, assistant]), {
      framesToSend: [
        new BotStoppedSpeakingFrame(),
        new SleepFrame({ sleep: USER_IDLE_TIMEOUT + 0.2 }),
      ],
    });

    const downs = idleFrames(receivedDown);
    const ups = idleFrames(receivedUp);
    expect(downs.length).toEqual(1);
    expect(ups.length).toEqual(1);
    const [down] = downs as [UserTurnIdleFrame];
    const [up] = ups as [UserTurnIdleFrame];
    expect(down.quietSecs).toBeGreaterThanOrEqual(USER_IDLE_TIMEOUT);
    expect(up.quietSecs).toEqual(down.quietSecs);
  });

  test("test_the_user_turn_processor_emits_on_user_waiting", async () => {
    const processor = new UserTurnProcessor({ userWaitingTimeout: USER_WAITING_TIMEOUT });
    const events: string[] = [];

    processor.eventHandler("on_user_waiting", async () => {
      events.push("waiting");
    });

    const [receivedDown, receivedUp] = await runTest(processor, {
      framesToSend: [
        new BackgroundWorkStartedFrame({ workId: "w1" }),
        new BotStoppedSpeakingFrame(),
        new SleepFrame({ sleep: USER_WAITING_TIMEOUT + 0.2 }),
      ],
    });

    expect(events).toEqual(["waiting"]);
    expect(waitingFrames(receivedDown).length).toEqual(1);
    expect(waitingFrames(receivedUp).length).toEqual(1);
  });

  test("test_the_user_turn_processor_broadcasts_the_idle_frame", async () => {
    const processor = new UserTurnProcessor({ userIdleTimeout: USER_IDLE_TIMEOUT });

    const [receivedDown, receivedUp] = await runTest(processor, {
      framesToSend: [
        new BotStoppedSpeakingFrame(),
        new SleepFrame({ sleep: USER_IDLE_TIMEOUT + 0.2 }),
      ],
    });

    expect(idleFrames(receivedDown).length).toEqual(1);
    expect(idleFrames(receivedUp).length).toEqual(1);
  });
});
