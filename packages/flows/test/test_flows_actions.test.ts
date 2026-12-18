// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_flows_actions.py

/**
 * Test suite for ActionManager functionality.
 *
 * This module tests the ActionManager class which handles execution of actions
 * during conversation flows. Tests cover:
 * - Built-in actions (TTS, end conversation)
 * - Custom action registration and execution
 * - Error handling and validation
 * - Action sequencing
 * - Frame queueing
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createTask, Event, sleep, waitFor } from "@pipedog/asyncio";
import { type Frame, InterruptionFrame, TTSSpeakFrame } from "@pipedog/core/frames/frames";
import { Pipeline } from "@pipedog/core/pipeline/pipeline";
import { PipelineWorker } from "@pipedog/core/pipeline/worker";
import { type FrameDirection, FrameProcessor } from "@pipedog/core/processors/frame_processor";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { WorkerParams } from "@pipedog/core/workers/base_worker";
import { ActionManager } from "@pipedog/flows/actions";
import { ActionError, FlowError } from "@pipedog/flows/exceptions";
import { FlowManager } from "@pipedog/flows/manager";
import type { ActionConfig } from "@pipedog/flows/types";
import {
  assertEndFrameQueued,
  assertTtsSpeakFramesQueued,
  captureLogs,
  getQueuedTtsSpeakFrames,
  type MockWorker,
  makeMockWorker,
} from "./flows_test_helpers.ts";

describe("TestActionManager", () => {
  let mockWorker: MockWorker;
  let mockFlowManager: any;
  let actionManager: ActionManager;

  beforeEach(() => {
    mockWorker = makeMockWorker();
    mockFlowManager = { state: {} };
    actionManager = new ActionManager(mockWorker as any, mockFlowManager);
  });

  /**
   * Register handlers on a FlowManager and run actions as a node's pre-actions.
   *
   * Returns the FlowManager, which the handlers receive.
   */
  async function runCustomActions(
    handlers: Record<string, (...args: any[]) => unknown>,
    actions: ActionConfig[],
  ): Promise<FlowManager> {
    const flowManager = new FlowManager({
      worker: mockWorker as any,
      llm: {} as any,
      contextAggregator: {} as any,
    });
    for (const [actionType, handler] of Object.entries(handlers)) {
      flowManager.registerAction(actionType, handler as any);
    }
    await flowManager.initialize();
    await flowManager.setNodeFromConfig({ taskMessages: [], preActions: actions });
    return flowManager;
  }

  test("test_tts_action", async () => {
    await actionManager.executeActions([{ type: "tts_say", text: "Hello" }]);
    assertTtsSpeakFramesQueued(mockWorker, ["Hello"]);
  });

  test("test_end_conversation_action", async () => {
    await actionManager.executeActions([{ type: "end_conversation" }]);

    // Verify EndFrame was queued
    assertEndFrameQueued(mockWorker);
  });

  test("test_end_conversation_with_goodbye", async () => {
    await actionManager.executeActions([{ type: "end_conversation", text: "Goodbye!" }]);

    // Verify TTSSpeakFrame
    assertTtsSpeakFramesQueued(mockWorker, ["Goodbye!"]);

    // Verify EndFrame
    assertEndFrameQueued(mockWorker);
  });

  test("test_tts_action_append_text_to_context", async () => {
    // Explicitly true
    await actionManager.executeActions([
      { type: "tts_say", text: "Hello", appendTextToContext: true },
    ]);
    let frames = getQueuedTtsSpeakFrames(mockWorker);
    expect(frames.length).toBe(1);
    expect(frames[0]!.appendToContext).toBe(true);

    // Explicitly false
    mockWorker.queueFrame.mockClear();
    await actionManager.executeActions([
      { type: "tts_say", text: "Hello", appendTextToContext: false },
    ]);
    frames = getQueuedTtsSpeakFrames(mockWorker);
    expect(frames.length).toBe(1);
    expect(frames[0]!.appendToContext).toBe(false);

    // Omitted: Flows applies its own default of true.
    mockWorker.queueFrame.mockClear();
    const warnings = await captureLogs(() =>
      actionManager.executeActions([{ type: "tts_say", text: "Hello" }]),
    );
    frames = getQueuedTtsSpeakFrames(mockWorker);
    expect(frames.length).toBe(1);
    expect(frames[0]!.appendToContext).toBe(true);
    expect(warnings.filter((w) => w.message.includes("append_to_context"))).toEqual([]);
  });

  test("test_end_conversation_append_text_to_context", async () => {
    // Explicitly false
    await actionManager.executeActions([
      { type: "end_conversation", text: "Goodbye!", appendTextToContext: false },
    ]);
    let frames = getQueuedTtsSpeakFrames(mockWorker);
    expect(frames.length).toBe(1);
    expect(frames[0]!.appendToContext).toBe(false);
    assertEndFrameQueued(mockWorker);

    // Explicitly true
    mockWorker.queueFrame.mockClear();
    await actionManager.executeActions([
      { type: "end_conversation", text: "Goodbye!", appendTextToContext: true },
    ]);
    frames = getQueuedTtsSpeakFrames(mockWorker);
    expect(frames.length).toBe(1);
    expect(frames[0]!.appendToContext).toBe(true);

    // Omitted: Flows applies its own default of true.
    mockWorker.queueFrame.mockClear();
    const warnings = await captureLogs(() =>
      actionManager.executeActions([{ type: "end_conversation", text: "Goodbye!" }]),
    );
    frames = getQueuedTtsSpeakFrames(mockWorker);
    expect(frames.length).toBe(1);
    expect(frames[0]!.appendToContext).toBe(true);
    expect(warnings.filter((w) => w.message.includes("append_to_context"))).toEqual([]);
  });

  test("test_function_actions", async () => {
    const results: string[] = [];

    async function firstFunction(_action: ActionConfig, _flowManager: unknown) {
      results.push("first_start");
      await sleep(0.25);
      results.push("first_end");
    }

    async function secondFunction(_action: ActionConfig, _flowManager: unknown) {
      results.push("second_start");
      results.push("second_end");
    }

    await actionManager.executeActions([
      { type: "function", handler: firstFunction },
      { type: "function", handler: secondFunction },
    ]);

    // Validate the order
    expect(results).toEqual(["first_start", "first_end", "second_start", "second_end"]);
  });

  test("test_action_handler_signatures", async () => {
    const calls: [string, unknown, unknown][] = [];

    // A handler that only takes the action
    async function legacyHandler(action: ActionConfig) {
      calls.push(["legacy", action.data, null]);
    }

    // A handler that takes the action and the flow manager
    async function modernHandler(action: ActionConfig, flowManager: unknown) {
      calls.push(["modern", action.data, flowManager]);
    }

    const flowManager = await runCustomActions({ legacy: legacyHandler, modern: modernHandler }, [
      { type: "legacy", data: "legacy" },
      { type: "modern", data: "modern" },
    ]);

    expect(calls).toEqual([
      ["legacy", "legacy", null],
      ["modern", "modern", flowManager],
    ]);
  });

  test("test_builtin_actions_emit_no_deprecation_warning", async () => {
    async function handler(_action: ActionConfig, _flowManager: unknown) {}

    const warnings = await captureLogs(() =>
      actionManager.executeActions([
        { type: "tts_say", text: "Hello" },
        { type: "function", handler },
        { type: "end_conversation" },
      ]),
    );
    expect(warnings.filter((w) => w.message.toLowerCase().includes("deprecat"))).toEqual([]);
  });

  test("test_callable_instance_handler_is_awaited", async () => {
    // An object with an async call runs, instead of its promise being dropped.
    const calls: ActionConfig[] = [];

    class Handler {
      async call(action: ActionConfig, _flowManager: unknown): Promise<void> {
        calls.push(action);
      }
    }
    const instance = new Handler();

    await runCustomActions({ instance: (a: ActionConfig, fm: unknown) => instance.call(a, fm) }, [
      { type: "instance", data: "instance" },
    ]);

    expect(calls).toEqual([{ type: "instance", data: "instance" }]);
  });

  test("test_sync_wrapper_returning_coroutine_is_awaited", async () => {
    // A sync wrapper that returns a promise runs, instead of returning it unawaited.
    const calls: ActionConfig[] = [];

    async function handler(action: ActionConfig, _flowManager: unknown): Promise<void> {
      calls.push(action);
    }

    function wrapper(...args: [ActionConfig, unknown]) {
      return handler(...args);
    }

    await runCustomActions({ wrapped: wrapper }, [{ type: "wrapped", data: "wrapped" }]);

    expect(calls).toEqual([{ type: "wrapped", data: "wrapped" }]);
  });

  test("test_invalid_action", async () => {
    // Test missing type
    const missingType = actionManager.executeActions([{} as ActionConfig]);
    await expect(missingType).rejects.toThrow(ActionError);
    await expect(actionManager.executeActions([{} as ActionConfig])).rejects.toThrow(
      "missing required 'type' field",
    );

    // Test unknown action type
    await expect(actionManager.executeActions([{ type: "invalid" }])).rejects.toThrow(
      "No handler registered",
    );
  });

  test("test_multiple_actions", async () => {
    await actionManager.executeActions([
      { type: "tts_say", text: "First" },
      { type: "tts_say", text: "Second" },
    ]);

    // Verify TTS was called twice in correct order
    assertTtsSpeakFramesQueued(mockWorker, ["First", "Second"]);
  });

  test("test_register_invalid_handler", () => {
    const flowManager = new FlowManager({
      worker: mockWorker as any,
      llm: {} as any,
      contextAggregator: {} as any,
    });

    // Test non-callable handler
    expect(() => flowManager.registerAction("invalid", "not_callable" as any)).toThrow(
      "must be callable",
    );

    // Test null handler
    expect(() => flowManager.registerAction("invalid", null as any)).toThrow("must be callable");
  });

  test("test_none_or_empty_actions", async () => {
    // Test null actions
    await actionManager.executeActions(null);
    expect(mockWorker.queueFrame).not.toHaveBeenCalled();

    // Test empty list
    await actionManager.executeActions([]);
    expect(mockWorker.queueFrame).not.toHaveBeenCalled();
  });

  test("test_action_error_handling", async () => {
    // Configure worker mock to raise an error
    mockWorker.queueFrame.mockImplementation(async () => {
      throw new Error("Frame error");
    });

    const errors = await captureLogs(
      () => actionManager.executeActions([{ type: "tts_say", text: "Hello" }]),
      "ERROR",
    );

    // Verify error was logged
    expect(errors.at(-1)?.message).toBe("TTS error: Frame error");
  });

  test("test_action_execution_error_handling", async () => {
    const manager = new ActionManager(mockWorker as any, mockFlowManager);

    // Test action with missing handler
    await expect(manager.executeActions([{ type: "nonexistent_action" }])).rejects.toThrow(
      ActionError,
    );

    // Test action handler that raises an exception
    async function failingHandler(_action: ActionConfig) {
      throw new Error("Handler error");
    }

    const error = await runCustomActions({ failing_action: failingHandler }, [
      { type: "failing_action" },
    ]).catch((e) => e);
    expect(error).toBeInstanceOf(FlowError);
    expect(error.cause).toBeInstanceOf(ActionError);
  });
});

/** Holds each TTSSpeakFrame, as a TTS service does while synthesizing it. */
class HoldingSpeaker extends FrameProcessor {
  speaking = new Event();

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (frame instanceof TTSSpeakFrame) {
      this.speaking.set();
      await sleep(10);
    }
    await this.pushFrame(frame, direction);
  }
}

/** ActionManager on a running pipeline, where an interruption flushes queued frames. */
describe("TestActionManagerInterruptions", () => {
  let speaker: HoldingSpeaker;
  let worker: PipelineWorker;
  let actionManager: ActionManager;
  let workerTask: ReturnType<typeof createTask<unknown>>;

  beforeEach(() => {
    speaker = new HoldingSpeaker();
    worker = new PipelineWorker(new Pipeline([speaker]), { cancelOnIdleTimeout: false });
    actionManager = new ActionManager(worker, {} as any);
    workerTask = createTask(() => worker.run(new WorkerParams({ taskManager: new TaskManager() })));
  });

  afterEach(async () => {
    await worker.cancel();
    await waitFor(workerTask, 5.0);
  });

  async function interruptWhileSpeaking(): Promise<void> {
    await waitFor(() => speaker.speaking.wait(), 1.0);
    await worker.queueFrame(new InterruptionFrame());
  }

  test("test_tts_action_finishes_when_interrupted", async () => {
    // An interrupted tts_say still ends, so executeActions() returns.
    const actions = createTask(() =>
      actionManager.executeActions([{ type: "tts_say", text: "Hello" }]),
    );
    await interruptWhileSpeaking();

    await waitFor(actions, 1.0);
  });

  test("test_function_action_runs_when_interrupted", async () => {
    // A function action queued behind interrupted speech still runs and ends.
    const ran = new Event();

    async function handler(_action: ActionConfig, _flowManager: unknown) {
      ran.set();
    }

    const actions = createTask(() =>
      actionManager.executeActions([
        { type: "tts_say", text: "Hello" },
        { type: "function", handler },
      ]),
    );
    await interruptWhileSpeaking();

    await waitFor(actions, 1.0);
    expect(ran.isSet()).toBe(true);
  });

  test("test_function_action_finishes_when_handler_raises", async () => {
    // A function action whose handler raises still ends.
    async function handler(_action: ActionConfig, _flowManager: unknown) {
      throw new Error("handler failed");
    }

    await waitFor(() => actionManager.executeActions([{ type: "function", handler }]), 1.0);
  });
});
