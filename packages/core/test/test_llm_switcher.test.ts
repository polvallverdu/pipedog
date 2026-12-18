// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_llm_switcher.py

/** Unit tests for LLMSwitcher. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { sleep } from "@pipedog/asyncio";

import { toolOptions } from "../src/adapters/llm/schemas/direct_function.ts";
import { SystemClock } from "../src/clocks/system_clock.ts";
import {
  type Frame,
  FunctionCallFromLLM,
  InterruptionFrame,
  LLMContextFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
  LLMUpdateSettingsFrame,
  ManuallySwitchServiceFrame,
  TextFrame,
} from "../src/frames/frames.ts";
import { LLMSwitcher } from "../src/pipeline/llm_switcher.ts";
import { ServiceSwitcherStrategyFailover } from "../src/pipeline/service_switcher.ts";
import { LLMContext } from "../src/processors/aggregators/llm_context.ts";
import { type FrameDirection, FrameProcessorSetup } from "../src/processors/frame_processor.ts";
import {
  type FunctionCallParams,
  type FunctionCallRegistryItem,
  LLMService,
  type LLMServiceOptions,
} from "../src/services/llm_service.ts";
import { LLMSettings } from "../src/services/settings.ts";
import { runTest, SleepFrame } from "../src/tests/utils.ts";
import { LLMTurnCompletionLLMExtension } from "../src/turns/user_stop/llm_turn_completion/llm_extension.ts";
import { UserTurnCompletionConfig } from "../src/turns/user_turn_completion.ts";
import { type BaseTaskManager, TaskManager } from "../src/utils/asyncio/task_manager.ts";

/** Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`. */
function frameProcessorSetup(taskManager: BaseTaskManager): FrameProcessorSetup {
  return new FrameProcessorSetup({ clock: new SystemClock(), taskManager, pipelineWorker: null });
}

/** Minimal LLM service for testing tool registration. */
class _MockLLMService extends LLMService {
  constructor(options: LLMServiceOptions = {}) {
    const settings = new LLMSettings({
      model: "test-model",
      systemInstruction: null,
      temperature: null,
      maxTokens: null,
      topP: null,
      topK: null,
      frequencyPenalty: null,
      presencePenalty: null,
      seed: null,
      filterIncompleteUserTurns: null,
      userTurnCompletionConfig: null,
    });
    super({ ...options, settings });
  }

  /** Process a frame, pushing everything onward like a concrete service does. */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    await this.pushFrame(frame, direction);
  }

  /**
   * The registry item a call to `functionName` runs with.
   *
   * Starts the call, reads it from the calls in flight and cancels it
   * before its handler runs.
   */
  async registration(functionName: string): Promise<FunctionCallRegistryItem> {
    await this.runFunctionCalls([
      new FunctionCallFromLLM({
        functionName,
        toolCallId: "probe",
        arguments: {},
        context: new LLMContext(),
      }),
    ]);
    const calls = this.runningFunctionCalls();
    expect(calls).toHaveLength(1);
    const [call] = calls;
    await this.cancelFunctionCalls();
    return call!.registryItem;
  }
}

/** Get the current weather. */
async function get_current_weather(params: FunctionCallParams, location: string): Promise<void> {
  void location;
  await params.resultCallback({ conditions: "nice" });
}
Object.assign(get_current_weather, {
  description: "Get the current weather.",
  parameters: {
    location: { type: "string", description: 'The city and state, e.g. "San Francisco, CA".' },
  },
});

/** A classic handler carrying toolOptions() call options. */
const end_call_handler = toolOptions({ cancelOnInterruption: false, timeoutSecs: 60 })(
  async function end_call_handler(params: FunctionCallParams): Promise<void> {
    await params.resultCallback({ status: "ending" });
  },
);

// An LLMSwitcher must register context direct functions on every member LLM.
describe("TestLLMSwitcherDirectFunctions", () => {
  test("test_context_frame_registers_handler", async () => {
    // A context frame advertising a direct function registers its handler.
    const llm = new _MockLLMService();
    await runTest(llm, {
      framesToSend: [
        new LLMContextFrame({ context: new LLMContext({ tools: [get_current_weather] }) }),
      ],
    });
    expect(llm.hasFunction("get_current_weather")).toBe(true);
  });

  test("test_context_direct_functions_registered_on_all_member_llms", async () => {
    // A direct function advertised via the context registers on all members.
    //
    // Member LLMs sit behind per-branch filters, so at runtime only the active
    // LLM receives the LLMContextFrame. The switcher must still register the
    // direct-function handler on every member, active or not, so the tool
    // keeps working after a service switch.
    const llm1 = new _MockLLMService();
    const llm2 = new _MockLLMService();
    const switcher = new LLMSwitcher([llm1, llm2]);

    await runTest(switcher, {
      framesToSend: [
        new LLMContextFrame({ context: new LLMContext({ tools: [get_current_weather] }) }),
      ],
    });

    for (const llm of [llm1, llm2]) {
      expect(llm.hasFunction("get_current_weather")).toBe(true);
    }
  });

  // Deprecated upstream (LLMSwitcher.register_direct_function warns
  // DeprecationWarning) and not ported.
  test.skip("test_register_direct_function_is_deprecated_but_fans_out", () => {});
});

// An LLMSwitcher must apply settings updates on every member LLM.
describe("TestLLMSwitcherSettings", () => {
  test("test_turn_completion_setting_applied_to_all_member_llms", async () => {
    // Installing the turn-completion extension reaches inactive members too.
    //
    // LLMTurnCompletionUserTurnStopStrategy installs it with a single frame on
    // StartFrame, as a callable that builds one per member. A member LLM that
    // missed it would emit none of the completion markers the strategy waits
    // on, so user turns would stop being finalized as soon as it became the
    // active LLM.
    const llm1 = new _MockLLMService();
    const llm2 = new _MockLLMService();
    const switcher = new LLMSwitcher([llm1, llm2]);

    await runTest(switcher, {
      framesToSend: [
        new LLMUpdateSettingsFrame({
          // Python passes the class itself as the callable.
          delta: new LLMSettings({ extensions: [() => new LLMTurnCompletionLLMExtension()] }),
          reachInactiveServices: true,
        }),
      ],
    });

    for (const llm of [llm1, llm2]) {
      expect(llm.getExtension(LLMTurnCompletionLLMExtension)).not.toBeNull();
      expect((llm.settings as LLMSettings).systemInstruction).toEqual(
        new UserTurnCompletionConfig().completionInstructions,
      );
    }
  });
});

// Explicit arg > toolOptions() decorator > default, propagated to every member.
//
// The switcher forwards values to each member, which does the resolution; these
// check it forwards to all members, passing null when no explicit arg is given,
// so a member reads the decorator rather than a default that would clobber it.
// Covers both register_function and register_direct_function.
describe("TestLLMSwitcherRegisterFunctionOptionPrecedence", () => {
  let members: [_MockLLMService, _MockLLMService];
  let switcher: LLMSwitcher;

  beforeEach(async () => {
    members = [new _MockLLMService(), new _MockLLMService()];
    switcher = new LLMSwitcher([...members]);
    for (const llm of members) {
      await llm.setup(frameProcessorSetup(new TaskManager()));
    }
  });

  afterEach(async () => {
    for (const llm of members) {
      await llm.cleanup();
    }
  });

  test("test_register_function_decorator_values_used_when_no_explicit_args", async () => {
    switcher.registerFunction("end_call", end_call_handler); // decorated: false / 60
    for (const llm of members) {
      const item = await llm.registration("end_call");
      expect(item.cancelOnInterruption).toBe(false);
      expect(item.timeoutSecs).toEqual(60);
    }
  });

  test("test_register_function_explicit_arg_overrides_decorator", async () => {
    switcher.registerFunction("end_call", end_call_handler, { cancelOnInterruption: true });
    for (const llm of members) {
      const item = await llm.registration("end_call");
      expect(item.cancelOnInterruption).toBe(true); // explicit wins
      expect(item.timeoutSecs).toEqual(60); // decorator still applies
    }
  });

  // Deprecated upstream (LLMSwitcher.register_direct_function warns
  // DeprecationWarning) and not ported.
  test.skip("test_register_direct_function_decorator_values_used_when_no_explicit_args", () => {});

  // Deprecated upstream (LLMSwitcher.register_direct_function warns
  // DeprecationWarning) and not ported.
  test.skip("test_register_direct_function_explicit_arg_overrides_decorator", () => {});
});

type _FailMode = "before" | "after_text" | null;

/**
 * An LLM that answers each context with its name, or fails on it.
 *
 * `fail` is how it fails: `"before"` the response, `"after_text"` once
 * part of it is out, or `null` not at all. Like a real service, it ends its
 * response even when it fails, `endDelay` seconds after the error. It
 * passes other frames on `passDelay` seconds after they arrive.
 */
class _AnsweringLLM extends _MockLLMService {
  #fail: _FailMode;
  #endDelay: number;
  #passDelay: number;
  contexts: LLMContext[] = [];

  constructor(
    name: string,
    options: LLMServiceOptions & { fail?: _FailMode; endDelay?: number; passDelay?: number } = {},
  ) {
    const { fail, endDelay, passDelay, ...rest } = options;
    super({ ...rest, name });
    this.#fail = fail ?? null;
    this.#endDelay = endDelay ?? 0;
    this.#passDelay = passDelay ?? 0;
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    // Python calls LLMService.process_frame directly, skipping the mock's push.
    await LLMService.prototype.processFrame.call(this, frame, direction);
    if (!(frame instanceof LLMContextFrame)) {
      await sleep(this.#passDelay);
      await this.pushFrame(frame, direction);
      return;
    }
    this.contexts.push(frame.context);
    await this.pushFrame(new LLMFullResponseStartFrame());
    if (this.#fail === "after_text") {
      await this.pushFrame(new LLMTextFrame({ text: "Hel" }));
    }
    if (this.#fail) {
      await this.pushError("connection lost", { forceTreatAsPermanent: true });
      await sleep(this.#endDelay);
    } else {
      await this.pushFrame(new LLMTextFrame({ text: this.name }));
    }
    await this.pushFrame(new LLMFullResponseEndFrame());
  }
}

describe("TestLLMSwitcherRetryOnFailover", () => {
  async function _run(
    primary: _AnsweringLLM,
    backup: _AnsweringLLM,
    options: { retryOnFailover?: boolean; frames?: Frame[] } = {},
  ): Promise<[LLMSwitcher<ServiceSwitcherStrategyFailover>, LLMContext, Frame[]]> {
    const switcher = new LLMSwitcher([primary, backup], {
      strategyType: ServiceSwitcherStrategyFailover,
      retryOnFailover: options.retryOnFailover ?? true,
    });
    const context = new LLMContext({ messages: [{ role: "user", content: "Hi" }] });
    const [down] = await runTest(switcher, {
      framesToSend: options.frames ?? [
        new LLMContextFrame({ context }),
        new SleepFrame({ sleep: 0.1 }),
      ],
    });
    return [switcher, context, down];
  }

  test("test_the_backup_answers_the_request_that_failed", async () => {
    // The failed LLM ends its response a while after the error, so the
    // retry has to wait for it.
    const primary = new _AnsweringLLM("primary", { fail: "before", endDelay: 0.1 });
    const backup = new _AnsweringLLM("backup");
    const context = new LLMContext({ messages: [{ role: "user", content: "Hi" }] });
    const frames = [new LLMContextFrame({ context }), new SleepFrame({ sleep: 0.3 })];
    const [switcher, , down] = await _run(primary, backup, { frames });
    expect(switcher.activeLlm).toBe(backup);
    expect(backup.contexts).toHaveLength(1);
    expect(backup.contexts[0]).toBe(context);
    const texts = down.filter((f) => f instanceof LLMTextFrame).map((f) => f.text);
    expect(texts).toEqual(["backup"]);
    // The failed response ends before the backup's starts.
    const kinds = down
      .filter((f) => f instanceof LLMFullResponseStartFrame || f instanceof LLMFullResponseEndFrame)
      .map((f) => f.constructor);
    expect(kinds).toEqual([
      LLMFullResponseStartFrame,
      LLMFullResponseEndFrame,
      LLMFullResponseStartFrame,
      LLMFullResponseEndFrame,
    ]);
  });

  test("test_a_request_already_answered_is_not_sent_again", async () => {
    const primary = new _AnsweringLLM("primary", { fail: "after_text" });
    const backup = new _AnsweringLLM("backup");
    const [switcher] = await _run(primary, backup);
    expect(switcher.activeLlm).toBe(backup);
    expect(backup.contexts).toEqual([]);
  });

  test("test_off_by_default", async () => {
    const primary = new _AnsweringLLM("primary", { fail: "before" });
    const backup = new _AnsweringLLM("backup");
    const [switcher] = await _run(primary, backup, { retryOnFailover: false });
    expect(switcher.activeLlm).toBe(backup);
    expect(backup.contexts).toEqual([]);
  });

  test("test_an_interruption_drops_the_retry", async () => {
    // The interruption arrives after the failure, while the failed LLM is
    // still finishing its response.
    const primary = new _AnsweringLLM("primary", { fail: "before", endDelay: 0.1 });
    const backup = new _AnsweringLLM("backup");
    const context = new LLMContext({ messages: [{ role: "user", content: "Hi" }] });
    const frames = [
      new LLMContextFrame({ context }),
      new SleepFrame({ sleep: 0.05 }),
      new InterruptionFrame(),
      new SleepFrame({ sleep: 0.2 }),
    ];
    const [switcher] = await _run(primary, backup, { frames });
    expect(switcher.activeLlm).toBe(backup);
    expect(backup.contexts).toEqual([]);
  });

  test("test_a_switch_before_the_retry_drops_it", async () => {
    const primary = new _AnsweringLLM("primary", { fail: "before", endDelay: 0.1 });
    const backup = new _AnsweringLLM("backup");
    const third = new _AnsweringLLM("third");
    const switcher = new LLMSwitcher([primary, backup, third], {
      strategyType: ServiceSwitcherStrategyFailover,
      retryOnFailover: true,
    });
    const context = new LLMContext({ messages: [{ role: "user", content: "Hi" }] });
    await runTest(switcher, {
      framesToSend: [
        new LLMContextFrame({ context }),
        new SleepFrame({ sleep: 0.05 }),
        new ManuallySwitchServiceFrame({ service: third }),
        new SleepFrame({ sleep: 0.2 }),
      ],
    });
    expect(switcher.activeLlm).toBe(third);
    expect(backup.contexts).toEqual([]);
    expect(third.contexts).toEqual([]);
  });

  test("test_the_request_chains_on_when_the_backup_fails_too", async () => {
    const primary = new _AnsweringLLM("primary", { fail: "before" });
    const backup = new _AnsweringLLM("backup", { fail: "before" });
    const third = new _AnsweringLLM("third");
    const switcher = new LLMSwitcher([primary, backup, third], {
      strategyType: ServiceSwitcherStrategyFailover,
      retryOnFailover: true,
    });
    const context = new LLMContext({ messages: [{ role: "user", content: "Hi" }] });
    // Two failovers in a row, each waiting for the failed response to end,
    // so a busy machine needs more time than a single failover.
    const [down] = await runTest(switcher, {
      framesToSend: [new LLMContextFrame({ context }), new SleepFrame({ sleep: 0.5 })],
    });
    expect(switcher.activeLlm).toBe(third);
    expect(backup.contexts).toHaveLength(1);
    expect(backup.contexts[0]).toBe(context);
    expect(third.contexts).toHaveLength(1);
    expect(third.contexts[0]).toBe(context);
    expect(down.filter((f) => f instanceof LLMTextFrame).map((f) => f.text)).toEqual(["third"]);
  });

  test("test_text_the_llm_only_passed_along_does_not_stop_the_retry", async () => {
    // The text leaves the LLM after the switcher has started tracking the
    // request, and before the LLM fails it.
    const primary = new _AnsweringLLM("primary", { fail: "before", passDelay: 0.05 });
    const backup = new _AnsweringLLM("backup");
    const context = new LLMContext({ messages: [{ role: "user", content: "Hi" }] });
    const frames = [
      new TextFrame({ text: "hello" }),
      new LLMContextFrame({ context }),
      new SleepFrame({ sleep: 0.2 }),
    ];
    await _run(primary, backup, { frames });
    expect(backup.contexts).toHaveLength(1);
    expect(backup.contexts[0]).toBe(context);
  });
});
