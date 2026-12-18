// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_llm_extensions.py

/** Tests for how an LLM service runs its LLM extensions. */

import { describe, expect, test } from "bun:test";

import { sleep } from "@pipedog/asyncio";

import { FunctionSchema } from "../src/adapters/llm/schemas/function_schema.ts";
import { SystemClock } from "../src/clocks/system_clock.ts";
import {
  DataFrame,
  EndFrame,
  type Frame,
  FunctionCallFromLLM,
  FunctionCallInProgressFrame,
  FunctionCallsStartedFrame,
  LLMContextFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMServiceMetadataFrame,
  LLMTextFrame,
  LLMUpdateSettingsFrame,
  StartFrame,
  SystemFrame,
  TextFrame,
  UserTurnInferenceCompletedFrame,
} from "../src/frames/frames.ts";
import { LLMContext } from "../src/processors/aggregators/llm_context.ts";
import {
  FrameDirection,
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "../src/processors/frame_processor.ts";
import { BaseLLMExtension, LLMExtensionTool } from "../src/services/base_llm_extension.ts";
import {
  type FunctionCallParams,
  type FunctionCallRegistryItem,
  LLMService,
  type LLMServiceOptions,
} from "../src/services/llm_service.ts";
import { LLMSettings } from "../src/services/settings.ts";
import { runTest, SleepFrame } from "../src/tests/utils.ts";
import { type BaseTaskManager, TaskManager } from "../src/utils/asyncio/task_manager.ts";
import { LOG_LEVELS, logger } from "../src/utils/logger.ts";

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

type ExtensionEntry = BaseLLMExtension | (() => BaseLLMExtension);

interface _MockLLMServiceOptions extends LLMServiceOptions {
  systemInstruction?: string | null;
  extensions?: ExtensionEntry[];
}

/** Minimal LLM service that pushes every frame onward, as a concrete service does. */
class _MockLLMService extends LLMService {
  constructor(options: _MockLLMServiceOptions = {}) {
    const { systemInstruction, extensions, ...rest } = options;
    const settings = new LLMSettings({
      model: "test-model",
      systemInstruction: systemInstruction ?? null,
      temperature: null,
      maxTokens: null,
      topP: null,
      topK: null,
      frequencyPenalty: null,
      presencePenalty: null,
      seed: null,
      filterIncompleteUserTurns: null,
      userTurnCompletionConfig: null,
      extensions: extensions ?? [],
    });
    super({ ...rest, settings });
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (frame instanceof _FunctionCallsFrame) {
      await this.runFunctionCalls(_functionCalls(frame.names));
    } else {
      await this.pushFrame(frame, direction);
    }
  }
}

/** Asks the service to run a call of each named function, as an inference would. */
class _FunctionCallsFrame extends DataFrame {
  names: string[];

  constructor(options: { names?: string[] } = {}) {
    super(options);
    this.names = options.names ?? [];
  }
}

interface _RecorderOptions {
  order?: number;
  instruction?: string | null;
  filter?: ((frame: Frame) => Frame[]) | null;
}

/** An extension that records what it sees and does what it is told. */
class _Recorder extends BaseLLMExtension {
  _instruction: string | null;
  _filter: ((frame: Frame) => Frame[]) | null;
  processed: [Frame, FrameDirection][] = [];
  filtered: Frame[] = [];
  setUp = false;
  cleanedUp = false;

  constructor(options: _RecorderOptions = {}) {
    super();
    this.order = options.order ?? 0;
    this._instruction = options.instruction ?? null;
    this._filter = options.filter ?? null;
  }

  override async setup(setup: FrameProcessorSetup | unknown): Promise<void> {
    await super.setup(setup);
    this.setUp = true;
  }

  override async cleanup(): Promise<void> {
    await super.cleanup();
    this.cleanedUp = true;
  }

  override get systemInstruction(): string | null {
    return this._instruction;
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    this.processed.push([frame, direction]);
  }

  override async filterPushFrame(frame: Frame, _direction: FrameDirection): Promise<Frame[]> {
    this.filtered.push(frame);
    return this._filter ? this._filter(frame) : [frame];
  }
}

/** A recorder of a class of its own, for a service that holds several: one of each class. */
class _Alpha extends _Recorder {}

/** A recorder of a class of its own, for a service that holds several: one of each class. */
class _Beta extends _Recorder {}

/** A recorder of a class of its own, for a service that holds several: one of each class. */
class _Gamma extends _Recorder {}

/** A filter that appends `suffix` to the text of every LLMTextFrame. */
function _append(suffix: string): (frame: Frame) => Frame[] {
  return (frame: Frame): Frame[] => {
    if (frame instanceof LLMTextFrame) {
      return [new LLMTextFrame({ text: frame.text + suffix })];
    }
    return [frame];
  };
}

function _texts(frames: readonly Frame[]): string[] {
  return frames.filter((frame) => frame instanceof LLMTextFrame).map((frame) => frame.text);
}

/** A call of each named function. */
function _functionCalls(names: readonly string[]): FunctionCallFromLLM[] {
  return names.map(
    (name) =>
      new FunctionCallFromLLM({
        functionName: name,
        toolCallId: name,
        arguments: {},
        context: new LLMContext(),
      }),
  );
}

/** Register the named functions; the list each one adds its name to when it runs. */
function _recordFunctionRuns(service: LLMService, names: readonly string[]): string[] {
  const run: string[] = [];

  const handler = async (params: FunctionCallParams): Promise<void> => {
    run.push(params.functionName);
    await params.resultCallback("ok");
  };

  for (const name of names) {
    if (!service.hasFunction(name)) {
      service.registerFunction(name, handler);
    }
  }
  return run;
}

/** Have the service run each list of function calls in turn; the names of the ones it ran. */
async function _runFunctionCalls(service: LLMService, ...calls: string[][]): Promise<string[]> {
  const run = _recordFunctionRuns(service, calls.flat());
  await runTest(service, {
    framesToSend: calls.map((names) => new _FunctionCallsFrame({ names })),
  });
  return run;
}

/** Have the service sync its tools, as it does on every inference. */
async function _syncTools(service: LLMService): Promise<void> {
  await service.processFrame(
    new LLMContextFrame({ context: new LLMContext() }),
    FrameDirection.DOWNSTREAM,
  );
}

async function _updateSettings(service: LLMService, delta: LLMSettings): Promise<void> {
  await service.processFrame(new LLMUpdateSettingsFrame({ delta }), FrameDirection.DOWNSTREAM);
}

/** A service whose inference takes 0.3s, then answers with one text frame. */
class _SlowInferenceService extends _MockLLMService {
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    if (!(frame instanceof LLMContextFrame)) {
      await super.processFrame(frame, direction);
      return;
    }
    await LLMService.prototype.processFrame.call(this, frame, direction);
    try {
      await this.pushFrame(new LLMFullResponseStartFrame());
      await sleep(0.3);
      await this.pushFrame(new LLMTextFrame({ text: "answer" }));
    } finally {
      await this.pushFrame(new LLMFullResponseEndFrame());
    }
  }
}

/** Asks the canceller to cancel the inference for `contextFrame`. */
class _CancelInferenceFrame extends SystemFrame {
  contextFrame: LLMContextFrame | null;

  constructor(options: { contextFrame?: LLMContextFrame | null } = {}) {
    super(options);
    this.contextFrame = options.contextFrame ?? null;
  }
}

/** Cancels the inference a `_CancelInferenceFrame` names. */
class _Canceller extends BaseLLMExtension {
  override async processFrame(frame: Frame, _direction: FrameDirection): Promise<void> {
    if (frame instanceof _CancelInferenceFrame) {
      if (frame.contextFrame === null) {
        throw new Error("AssertionError");
      }
      await this.cancelInferenceInProgress(frame.contextFrame);
    }
  }
}

const isTextFrame = (frame: Frame): frame is TextFrame => frame.constructor === TextFrame;

describe("TestLLMExtensions", () => {
  test("test_extensions_see_every_frame_the_service_processes", async () => {
    const extension = new _Recorder();
    const service = new _MockLLMService({ extensions: [extension] });
    const text = new TextFrame({ text: "hi" });

    await runTest(service, { framesToSend: [text], ignoreStart: false });

    expect(extension.processed.map(([frame, direction]) => [frame.constructor, direction])).toEqual(
      [
        [StartFrame, FrameDirection.DOWNSTREAM],
        [TextFrame, FrameDirection.DOWNSTREAM],
        [EndFrame, FrameDirection.DOWNSTREAM],
      ],
    );
  });

  test("test_extensions_filter_what_the_service_pushes_in_order", async () => {
    const later = new _Beta({ order: 1, filter: _append("-later") });
    const earlier = new _Alpha({ order: 0, filter: _append("-earlier") });
    // Attached in the other order: the order decides.
    const service = new _MockLLMService({ extensions: [later, earlier] });

    const [receivedDown] = await runTest(service, {
      framesToSend: [new LLMTextFrame({ text: "x" })],
      expectedDownFrames: [LLMServiceMetadataFrame, LLMTextFrame],
    });

    expect(_texts(receivedDown)).toEqual(["x-earlier-later"]);
  });

  test("test_frames_an_extension_adds_continue_through_the_ones_after_it", async () => {
    const addOne = (frame: Frame): Frame[] => {
      if (frame instanceof LLMTextFrame) {
        return [frame, new LLMTextFrame({ text: "added" })];
      }
      return [frame];
    };

    const adder = new _Alpha({ order: 0, filter: addOne });
    const after = new _Beta({ order: 1 });
    const service = new _MockLLMService({ extensions: [adder, after] });

    const [receivedDown] = await runTest(service, {
      framesToSend: [new LLMTextFrame({ text: "x" })],
      expectedDownFrames: [LLMServiceMetadataFrame, LLMTextFrame, LLMTextFrame],
    });

    expect(_texts(after.filtered)).toEqual(["x", "added"]);
    expect(_texts(receivedDown)).toEqual(["x", "added"]);
  });

  test("test_frames_go_out_in_the_order_the_extensions_produce_them", async () => {
    // A frame one extension adds goes through the rest and out before the next one.

    const split = (frame: Frame): Frame[] => {
      if (frame instanceof LLMTextFrame) {
        return [new LLMTextFrame({ text: "first" }), new LLMTextFrame({ text: "second" })];
      }
      return [frame];
    };

    class Announcer extends BaseLLMExtension {
      override async filterPushFrame(frame: Frame, _direction: FrameDirection): Promise<Frame[]> {
        if (frame instanceof LLMTextFrame && frame.text === "first") {
          await this.pushFrame(new LLMTextFrame({ text: "announced" }));
        }
        return [frame];
      }
    }

    const service = new _MockLLMService({
      extensions: [new _Recorder({ filter: split }), new Announcer()],
    });

    const [receivedDown] = await runTest(service, {
      framesToSend: [new LLMTextFrame({ text: "x" })],
      expectedDownFrames: [LLMServiceMetadataFrame, LLMTextFrame, LLMTextFrame, LLMTextFrame],
    });

    expect(_texts(receivedDown)).toEqual(["announced", "first", "second"]);
  });

  test("test_an_extension_can_hold_a_frame_back", async () => {
    const dropper = new _Recorder({
      filter: (frame) => (frame instanceof LLMTextFrame ? [] : [frame]),
    });
    const service = new _MockLLMService({ extensions: [dropper] });

    const [receivedDown] = await runTest(service, {
      framesToSend: [new LLMTextFrame({ text: "x" })],
      expectedDownFrames: [LLMServiceMetadataFrame],
    });

    expect(_texts(receivedDown)).toEqual([]);
  });

  test("test_what_an_extension_pushes_passes_the_extensions_outside_it", async () => {
    class Speaker extends BaseLLMExtension {
      override order = 1;

      override async processFrame(frame: Frame, _direction: FrameDirection): Promise<void> {
        if (frame instanceof TextFrame) {
          await this.pushFrame(new LLMTextFrame({ text: "spoken" }));
          await this.pushFrame(new LLMTextFrame({ text: "up" }), FrameDirection.UPSTREAM);
          await this.broadcastFrame(UserTurnInferenceCompletedFrame);
        }
      }
    }

    // A filter that would drop the text, were it handed it.
    const inside = new _Alpha({
      order: 0,
      filter: (frame) => (frame instanceof LLMTextFrame ? [] : [frame]),
    });
    const outside = new _Beta({ order: 2, filter: _append("-outside") });
    const service = new _MockLLMService({ extensions: [inside, new Speaker(), outside] });

    const [receivedDown, receivedUp] = await runTest(service, {
      framesToSend: [new TextFrame({ text: "hi" })],
      expectedDownFrames: [
        LLMServiceMetadataFrame,
        LLMTextFrame,
        UserTurnInferenceCompletedFrame,
        TextFrame,
      ],
      expectedUpFrames: [LLMServiceMetadataFrame, LLMTextFrame, UserTurnInferenceCompletedFrame],
    });

    expect(_texts(receivedDown)).toEqual(["spoken-outside"]);
    expect(_texts(receivedUp)).toEqual(["up-outside"]);
    expect(_texts(inside.filtered)).toEqual([]);
    expect(_texts(outside.filtered)).toEqual(["spoken", "up"]);
    expect(
      outside.filtered.filter((f) => f instanceof UserTurnInferenceCompletedFrame).length,
    ).toEqual(2);
    expect(inside.filtered.filter((f) => f instanceof UserTurnInferenceCompletedFrame)).toEqual([]);
  });

  test("test_extensions_process_a_frame_from_the_outside_in", async () => {
    // Each extension processes a frame before it filters any frame pushed in response.
    const log: string[] = [];

    /** Answers a TextFrame with a frame of its own, and logs what it is handed. */
    class Responder extends BaseLLMExtension {
      _name: string;

      constructor(name: string, order: number) {
        super();
        this._name = name;
        this.order = order;
      }

      override async processFrame(frame: Frame, _direction: FrameDirection): Promise<void> {
        if (frame instanceof TextFrame) {
          log.push(`${this._name} processes`);
          await this.pushFrame(new LLMTextFrame({ text: `from ${this._name}` }));
        }
      }

      override async filterPushFrame(frame: Frame, _direction: FrameDirection): Promise<Frame[]> {
        if (frame instanceof LLMTextFrame) {
          log.push(`${this._name} filters ${frame.text}`);
        }
        return [frame];
      }
    }

    class A extends Responder {}

    class B extends Responder {}

    class C extends Responder {}

    const service = new _MockLLMService({
      extensions: [new A("A", 0), new B("B", 1), new C("C", 2)],
    });

    const [receivedDown] = await runTest(service, {
      framesToSend: [new TextFrame({ text: "hi" })],
    });

    expect(log).toEqual([
      "C processes",
      "B processes",
      "C filters from B",
      "A processes",
      "B filters from A",
      "C filters from A",
    ]);
    expect(_texts(receivedDown)).toEqual(["from C", "from B", "from A"]);
  });

  test("test_extensions_are_set_up_and_cleaned_up_with_the_service", async () => {
    const extension = new _Recorder();
    const service = new _MockLLMService({ extensions: [extension] });

    await runTest(service, { framesToSend: [] });

    expect(extension.setUp).toBe(true);
    expect(extension.cleanedUp).toBe(true);
    // The service lets the extension go with it.
    expect(extension.attachedService).toBeNull();
  });

  test("test_an_extension_added_in_hand_is_set_up_with_the_service", async () => {
    const service = new _MockLLMService({ systemInstruction: "APP" });
    const extension = new _Recorder({ instruction: "ADDED" });

    service.addExtension(extension);
    await service.setup(frameProcessorSetup(new TaskManager()));

    expect(extension.setUp).toBe(true);
    expect((service.settings as LLMSettings).systemInstruction).toEqual("APP\n\nADDED");
    await service.cleanup();
    expect(extension.cleanedUp).toBe(true);
  });

  test("test_adding_an_extension_to_a_running_service_is_refused", async () => {
    const service = new _MockLLMService();
    await service.setup(frameProcessorSetup(new TaskManager()));

    // Python's RuntimeError.
    expect(() => service.addExtension(new _Recorder())).toThrow(Error);
    await service.cleanup();
  });

  test("test_instructions_compose_after_the_base_in_order", async () => {
    const service = new _MockLLMService({
      systemInstruction: "APP",
      extensions: [
        new _Alpha({ order: 1, instruction: "LATER" }),
        new _Beta({ order: 0, instruction: "EARLIER" }),
        new _Gamma({ order: 0 }),
      ],
    });

    expect((service.settings as LLMSettings).systemInstruction).toEqual("APP\n\nEARLIER\n\nLATER");
  });

  test("test_an_extensions_tools_are_advertised_and_withdrawn_with_the_registry", async () => {
    // A tool an extension returns is built in; one it stops returning goes.
    const calls: string[] = [];

    const handler = async (params: FunctionCallParams): Promise<void> => {
      calls.push(params.functionName);
      await params.resultCallback("ok");
    };

    /** Adds a tool for every registered tool whose name starts with "go". */
    class Companion extends BaseLLMExtension {
      override builtinTools(
        registered: ReadonlyMap<string | null, FunctionCallRegistryItem>,
      ): LLMExtensionTool[] {
        return [...registered.keys()]
          .filter((name): name is string => !!name && name.startsWith("go"))
          .map(
            (name) =>
              new LLMExtensionTool({
                schema: new FunctionSchema({
                  name: `stop_${name}`,
                  description: "",
                  properties: {},
                  required: [],
                  handler,
                }),
                cancelOnInterruption: false,
              }),
          );
      }
    }

    let service = new _MockLLMService({ extensions: [new Companion()] });
    service.registerFunction("go_fetch", handler);
    await _syncTools(service);

    expect(new Set(Object.keys(service.getLlmAdapter().builtinTools))).toEqual(
      new Set(["stop_go_fetch"]),
    );
    expect(service.hasFunction("stop_go_fetch")).toBe(true);
    // The name is reserved while the tool is built in.
    // Python's ValueError.
    expect(() => service.registerFunction("stop_go_fetch", handler)).toThrow(Error);

    service.unregisterFunction("go_fetch");
    await _syncTools(service);

    expect(new Set(Object.keys(service.getLlmAdapter().builtinTools))).toEqual(new Set());
    expect(service.hasFunction("stop_go_fetch")).toBe(false);

    // The tool runs with the options it was built with.
    service = new _MockLLMService({ extensions: [new Companion()] });
    service.registerFunction("go_fetch", handler);
    const [down] = await runTest(service, {
      framesToSend: [new _FunctionCallsFrame({ names: ["stop_go_fetch"] })],
    });

    const inProgressFrames = down.filter((f) => f instanceof FunctionCallInProgressFrame);
    expect(inProgressFrames.length).toEqual(1);
    const inProgress = inProgressFrames[0]!;
    expect(inProgress.cancelOnInterruption).toBe(false);
    expect(calls).toEqual(["stop_go_fetch"]);
  });

  test("test_a_users_tool_keeps_its_name_over_an_extensions", async () => {
    const calls: string[] = [];

    const handler = async (params: FunctionCallParams): Promise<void> => {
      calls.push("user");
      await params.resultCallback("ok");
    };

    const builtinHandler = async (params: FunctionCallParams): Promise<void> => {
      calls.push("builtin");
      await params.resultCallback("ok");
    };

    class Companion extends BaseLLMExtension {
      override builtinTools(): LLMExtensionTool[] {
        return [
          new LLMExtensionTool({
            schema: new FunctionSchema({
              name: "helper",
              description: "",
              properties: {},
              required: [],
              handler: builtinHandler,
            }),
          }),
        ];
      }
    }

    const service = new _MockLLMService({ extensions: [new Companion()] });
    service.registerFunction("helper", handler);
    await runTest(service, { framesToSend: [new _FunctionCallsFrame({ names: ["helper"] })] });

    expect(new Set(Object.keys(service.getLlmAdapter().builtinTools))).toEqual(new Set());
    expect(calls).toEqual(["user"]);
  });

  test("test_an_extension_tools_call_start_is_announced_only_if_the_tool_asks", async () => {
    // Either way the call is run, and the tool's name is reserved.
    const run: string[] = [];

    const handler = async (params: FunctionCallParams): Promise<void> => {
      run.push(params.functionName);
      await params.resultCallback("ok");
    };

    const tool = (
      name: string,
      options: { announceCallStart?: boolean } = {},
    ): LLMExtensionTool => {
      const schema = new FunctionSchema({
        name,
        description: "",
        properties: {},
        required: [],
        handler,
      });
      return new LLMExtensionTool({ schema, ...options });
    };

    class Companion extends BaseLLMExtension {
      override builtinTools(): LLMExtensionTool[] {
        return [tool("quiet"), tool("announced", { announceCallStart: true })];
      }
    }

    const service = new _MockLLMService({ extensions: [new Companion()] });
    const startedEvents: string[][] = [];

    service.addEventHandler(
      "on_function_calls_started",
      async (_service: unknown, functionCalls: FunctionCallFromLLM[]) => {
        startedEvents.push(functionCalls.map((c) => c.functionName));
      },
    );

    const [down] = await runTest(service, {
      framesToSend: [new _FunctionCallsFrame({ names: ["quiet", "announced"] })],
    });

    const startedFrames = down.filter((f) => f instanceof FunctionCallsStartedFrame);
    expect(startedFrames.length).toEqual(1);
    const started = startedFrames[0]!;
    expect(started.functionCalls.map((c) => c.functionName)).toEqual(["announced"]);
    expect(startedEvents).toEqual([["announced"]]);
    expect(run).toEqual(["quiet", "announced"]);
    for (const name of ["quiet", "announced"]) {
      // Python's ValueError.
      expect(() => service.registerFunction(name, handler)).toThrow(Error);
    }
  });

  test("test_function_calls_run_as_given_when_no_extension_filters_them", async () => {
    const service = new _MockLLMService({ extensions: [new _Recorder()] });

    expect(await _runFunctionCalls(service, ["first", "second"])).toEqual(["first", "second"]);
  });

  test("test_an_extension_can_drop_a_function_call", async () => {
    class Dropper extends BaseLLMExtension {
      override async filterFunctionCalls(
        functionCalls: readonly FunctionCallFromLLM[],
      ): Promise<readonly FunctionCallFromLLM[]> {
        return functionCalls.filter((call) => call.functionName !== "dropped");
      }
    }

    const service = new _MockLLMService({ extensions: [new Dropper()] });

    expect(await _runFunctionCalls(service, ["kept", "dropped"], ["dropped"])).toEqual(["kept"]);
  });

  test("test_function_calls_go_through_the_extensions_closest_first", async () => {
    const seen: [string, string[]][] = [];

    class Closer extends BaseLLMExtension {
      override order = 0;

      override async filterFunctionCalls(
        functionCalls: readonly FunctionCallFromLLM[],
      ): Promise<readonly FunctionCallFromLLM[]> {
        seen.push(["closer", functionCalls.map((call) => call.functionName)]);
        return functionCalls.slice(0, 1);
      }
    }

    class Farther extends BaseLLMExtension {
      override order = 1;

      override async filterFunctionCalls(
        functionCalls: readonly FunctionCallFromLLM[],
      ): Promise<readonly FunctionCallFromLLM[]> {
        seen.push(["farther", functionCalls.map((call) => call.functionName)]);
        return functionCalls;
      }
    }

    // Attached in the other order: the order decides.
    const service = new _MockLLMService({ extensions: [new Farther(), new Closer()] });

    expect(await _runFunctionCalls(service, ["first", "second"])).toEqual(["first"]);
    expect(seen).toEqual([
      ["closer", ["first", "second"]],
      ["farther", ["first"]],
    ]);
  });

  test("test_an_extension_can_run_function_calls", async () => {
    class Caller extends BaseLLMExtension {
      override async processFrame(frame: Frame, _direction: FrameDirection): Promise<void> {
        if (frame instanceof TextFrame) {
          await this.runFunctionCalls(_functionCalls(["from the extension"]));
        }
      }
    }

    const service = new _MockLLMService({ extensions: [new Caller()] });
    const run = _recordFunctionRuns(service, ["from the extension"]);

    await runTest(service, { framesToSend: [new TextFrame({ text: "hi" })] });

    expect(run).toEqual(["from the extension"]);
  });

  test("test_function_calls_an_extension_runs_pass_the_extensions_outside_it", async () => {
    const seen: [string, string[]][] = [];

    class Inside extends BaseLLMExtension {
      override order = 0;

      // A filter that would drop the calls, were it handed them.
      override async filterFunctionCalls(
        functionCalls: readonly FunctionCallFromLLM[],
      ): Promise<readonly FunctionCallFromLLM[]> {
        seen.push(["inside", functionCalls.map((call) => call.functionName)]);
        return [];
      }
    }

    class Caller extends BaseLLMExtension {
      override order = 1;

      override async processFrame(frame: Frame, _direction: FrameDirection): Promise<void> {
        if (frame instanceof TextFrame) {
          await this.runFunctionCalls(_functionCalls(["first", "second"]));
        }
      }

      override async filterFunctionCalls(
        functionCalls: readonly FunctionCallFromLLM[],
      ): Promise<readonly FunctionCallFromLLM[]> {
        seen.push(["caller", functionCalls.map((call) => call.functionName)]);
        return [];
      }
    }

    class Outside extends BaseLLMExtension {
      override order = 2;

      override async filterFunctionCalls(
        functionCalls: readonly FunctionCallFromLLM[],
      ): Promise<readonly FunctionCallFromLLM[]> {
        seen.push(["outside", functionCalls.map((call) => call.functionName)]);
        return functionCalls.slice(0, 1);
      }
    }

    const service = new _MockLLMService({
      extensions: [new Inside(), new Caller(), new Outside()],
    });
    const run = _recordFunctionRuns(service, ["first", "second"]);

    await runTest(service, { framesToSend: [new TextFrame({ text: "hi" })] });

    expect(seen).toEqual([["outside", ["first", "second"]]]);
    expect(run).toEqual(["first"]);
  });

  test("test_a_frame_an_extension_queues_is_processed_as_one_from_the_pipeline", async () => {
    class Queuer extends _Recorder {
      override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
        await super.processFrame(frame, direction);
        if (frame instanceof TextFrame && frame.text === "trigger") {
          await this.queueFrame(new TextFrame({ text: "queued" }));
        }
      }
    }

    const inside = new _Alpha({ order: 0 });
    const queuer = new Queuer({ order: 1 });
    const outside = new _Beta({ order: 2 });
    const service = new _MockLLMService({ extensions: [inside, queuer, outside] });

    const [receivedDown] = await runTest(service, {
      framesToSend: [new TextFrame({ text: "trigger" })],
    });

    const processedTexts = (extension: _Recorder): string[] =>
      extension.processed
        .map(([frame]) => frame)
        .filter(isTextFrame)
        .map((frame) => frame.text);

    // Every extension processes the queued frame, the one that queued it
    // included, and the service handles it: here, by pushing it on.
    for (const extension of [outside, queuer, inside]) {
      expect(processedTexts(extension)).toEqual(["trigger", "queued"]);
    }
    expect(receivedDown.filter(isTextFrame).map((frame) => frame.text)).toEqual([
      "trigger",
      "queued",
    ]);
  });

  test("test_an_extension_can_cancel_the_inference_in_progress", async () => {
    const service = new _SlowInferenceService({ extensions: [new _Canceller()] });
    const inProgress = new LLMContextFrame({ context: new LLMContext() });

    const [receivedDown] = await runTest(service, {
      framesToSend: [
        inProgress,
        new SleepFrame({ sleep: 0.1 }),
        new TextFrame({ text: "queued behind the inference" }),
        new _CancelInferenceFrame({ contextFrame: inProgress }),
        new SleepFrame({ sleep: 0.4 }),
      ],
    });

    // The response ends without its answer, and the frame queued behind
    // the inference is processed.
    expect(_texts(receivedDown)).toEqual([]);
    expect(receivedDown.filter((f) => f instanceof LLMFullResponseEndFrame).length).toEqual(1);
    expect(receivedDown.filter(isTextFrame).map((f) => f.text)).toEqual([
      "queued behind the inference",
    ]);
  });

  test("test_cancelling_leaves_an_inference_that_is_not_in_progress_alone", async () => {
    const service = new _SlowInferenceService({ extensions: [new _Canceller()] });
    const queued = new LLMContextFrame({ context: new LLMContext() });

    const [receivedDown] = await runTest(service, {
      framesToSend: [
        new LLMContextFrame({ context: new LLMContext() }),
        new SleepFrame({ sleep: 0.1 }),
        queued,
        new _CancelInferenceFrame({ contextFrame: queued }),
        new SleepFrame({ sleep: 0.8 }),
      ],
    });

    expect(_texts(receivedDown)).toEqual(["answer", "answer"]);
  });

  test("test_an_inference_cancelling_itself_is_refused", async () => {
    /** Asks to cancel the inference from the inference's own output. */
    class SelfCanceller extends BaseLLMExtension {
      _contextFrame!: LLMContextFrame;

      override async processFrame(frame: Frame, _direction: FrameDirection): Promise<void> {
        if (frame instanceof LLMContextFrame) {
          this._contextFrame = frame;
        }
      }

      override async filterPushFrame(frame: Frame, _direction: FrameDirection): Promise<Frame[]> {
        if (frame instanceof LLMFullResponseStartFrame) {
          await this.cancelInferenceInProgress(this._contextFrame);
        }
        return [frame];
      }
    }

    const service = new _SlowInferenceService({ extensions: [new SelfCanceller()] });
    const errors: string[] = [];
    const removeSink = logger.addSink((record) => {
      if (LOG_LEVELS[record.level] >= LOG_LEVELS.ERROR) errors.push(record.message);
    });
    let receivedDown: Frame[];
    try {
      [receivedDown] = await runTest(service, {
        framesToSend: [
          new LLMContextFrame({ context: new LLMContext() }),
          new TextFrame({ text: "queued behind the inference" }),
          new SleepFrame({ sleep: 0.5 }),
        ],
      });
    } finally {
      removeSink();
    }

    // The inference runs on, and what is queued behind it is processed once.
    expect(_texts(receivedDown)).toEqual(["answer"]);
    expect(receivedDown.filter(isTextFrame).map((f) => f.text)).toEqual([
      "queued behind the inference",
    ]);
    expect(errors.some((e) => e.includes("can't be cancelled from its own processing"))).toBe(true);
  });

  test("test_a_settings_update_builds_and_adds_extensions", async () => {
    const first = new _Alpha({ instruction: "FIRST" });
    const service = new _MockLLMService({ extensions: [first] });

    await runTest(service, {
      framesToSend: [
        new LLMUpdateSettingsFrame({
          delta: new LLMSettings({
            extensions: [() => new _Beta({ instruction: "SECOND" })],
          }),
        }),
      ],
    });

    const extensions = (service.settings as LLMSettings).extensions as BaseLLMExtension[];
    const recorders = extensions.filter((e): e is _Recorder => e instanceof _Recorder);
    expect(recorders.length).toEqual(2);
    expect(recorders[0]).toBe(first);
    const second = recorders[1]!;
    expect(second).toBeInstanceOf(_Beta);
    expect(second.setUp).toBe(true);
    expect((service.settings as LLMSettings).systemInstruction).toEqual("FIRST\n\nSECOND");
  });

  test("test_get_extension_finds_the_attached_extension_of_a_class", async () => {
    const alpha = new _Alpha();
    const service = new _MockLLMService({ extensions: [alpha] });

    expect(service.getExtension(_Alpha)).toBe(alpha);
    expect(service.getExtension(_Recorder)).toBeNull();
    expect(service.getExtension(_Beta)).toBeNull();
  });

  test("test_a_second_extension_of_a_class_is_refused", async () => {
    // Python's ValueError.
    expect(() => new _MockLLMService({ extensions: [new _Recorder(), new _Recorder()] })).toThrow(
      /subclass/,
    );

    const service = new _MockLLMService({ extensions: [new _Recorder()] });
    expect(() => service.addExtension(new _Recorder())).toThrow(Error);
    // Upstream passes the class `_Recorder`, a callable; a TS class needs `new`.
    await expect(
      _updateSettings(service, new LLMSettings({ extensions: [() => new _Recorder()] })),
    ).rejects.toThrow(Error);
    const extensions = (service.settings as LLMSettings).extensions as BaseLLMExtension[];
    expect(extensions.filter((e) => e instanceof _Recorder).length).toEqual(1);
  });

  test("test_constructor_settings_build_a_callable_entry", async () => {
    // Upstream passes the class `_Recorder`, a callable; a TS class needs `new`.
    const service = new _MockLLMService({ extensions: [() => new _Recorder()] });

    expect(service.getExtension(_Recorder)).toBeInstanceOf(_Recorder);
  });

  test("test_a_settings_update_takes_an_extension_in_hand", async () => {
    const service = new _MockLLMService();
    const extension = new _Recorder();

    await _updateSettings(service, new LLMSettings({ extensions: [extension] }));

    expect(service.getExtension(_Recorder)).toBe(extension);
  });

  test("test_an_extension_belongs_to_one_service", async () => {
    // A second service that an update with an extension in hand reaches refuses it.
    const extension = new _Recorder();
    const one = new _MockLLMService();
    const another = new _MockLLMService();
    await one.setup(frameProcessorSetup(new TaskManager()));
    await another.setup(frameProcessorSetup(new TaskManager()));

    await _updateSettings(one, new LLMSettings({ extensions: [extension] }));
    expect(extension.attachedService).toBe(one);
    // Python's ValueError.
    await expect(
      _updateSettings(another, new LLMSettings({ extensions: [extension] })),
    ).rejects.toThrow(Error);

    await one.cleanup();
    await another.cleanup();
  });

  test("test_a_settings_update_builds_an_extension_per_service", async () => {
    // Upstream passes the class `_Recorder`, a callable; a TS class needs `new`.
    const delta = new LLMSettings({ extensions: [() => new _Recorder()] });
    const one = new _MockLLMService();
    const another = new _MockLLMService();

    await _updateSettings(one, delta);
    await _updateSettings(another, delta);

    const builtForOne = one.getExtension(_Recorder);
    const builtForAnother = another.getExtension(_Recorder);
    expect(builtForOne).not.toBeNull();
    expect(builtForOne).not.toBe(builtForAnother);
  });
});
