// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_flows_manager.py

/**
 * Test suite for FlowManager functionality.
 *
 * This module contains tests for the FlowManager class, which handles
 * conversation flow management across different LLM providers. Tests cover:
 * - Flow initialization
 * - State transitions and validation
 * - Function registration and execution
 * - Action handling
 * - Error cases
 */

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  BotStoppedSpeakingFrame,
  type Frame,
  FunctionCallFromLLM,
  LLMContextFrame,
  LLMMessagesAppendFrame,
  LLMMessagesUpdateFrame,
  LLMRunFrame,
  LLMSetToolsFrame,
  LLMUpdateSettingsFrame,
} from "@pipedog/core/frames/frames";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { LLMContextAggregatorPair } from "@pipedog/core/processors/aggregators/llm_response_universal";
import { FrameDirection, FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";

import { RTVIFlowNodeEnteredFrame } from "@pipedog/core/processors/frameworks/rtvi/frames";
import {
  FunctionCallParams,
  type FunctionCallParamsOptions,
  type FunctionCallRegistryItem,
  type FunctionCallRunnerItem,
  LLMService,
} from "@pipedog/core/services/llm_service";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { FlowError, FlowTransitionError } from "@pipedog/flows/exceptions";
import { FlowManager } from "@pipedog/flows/manager";
import {
  ContextStrategy,
  ContextStrategyConfig,
  type FlowArgs,
  FlowsFunctionSchema,
  flowsToolOptions,
  NO_RESPONSE,
  type NodeConfig,
  NodeEntered,
  TRANSITION_IN_YAML,
} from "@pipedog/flows/types";
import { OpenAILLMService } from "@pipedog/openai/llm";
import {
  assertTtsSpeakFramesQueued,
  captureLogs,
  getAdvertisedToolHandlers,
  getAdvertisedTools,
  getQueuedFramesBatches,
  type MockWorker,
  makeMockWorker,
} from "./flows_test_helpers.ts";

/** Build FunctionCallParams the way the LLM service would, for a hand-driven call. */
function makeParams(
  options: Pick<FunctionCallParamsOptions, "functionName" | "toolCallId" | "resultCallback"> & {
    arguments?: Record<string, unknown>;
    worker: unknown;
  },
): FunctionCallParams {
  return new FunctionCallParams({
    functionName: options.functionName,
    toolCallId: options.toolCallId,
    arguments: options.arguments ?? {},
    llm: null as any,
    pipelineWorker: options.worker as any,
    context: null as any,
    resultCallback: options.resultCallback,
  });
}

/** Build a setup configuration for a processor used outside a pipeline. */
function frameProcessorSetup(taskManager: TaskManager): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    taskManager,
  });
}

/** An LLM service that is handed tool sets and shows how it would run a call. */
class ToolsLLMService extends LLMService {
  /** Advertise `tools` in a context frame, as every inference does. */
  async advertise(tools: unknown): Promise<void> {
    await this.processFrame(
      new LLMContextFrame({ context: new LLMContext({ tools: tools as never }) }),
      FrameDirection.DOWNSTREAM,
    );
  }

  /**
   * The registry item a call to `functionName` runs with.
   *
   * Starts the call, reads it from the calls in flight and cancels it before
   * its handler runs.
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
    const [call] = calls as [FunctionCallRunnerItem];
    await this.cancelFunctionCalls();
    return call.registryItem;
  }
}

describe("TestFlowManager", () => {
  let mockWorker: MockWorker;
  let mockLlm: OpenAILLMService;
  let mockAssistantAggregator: { hasFunctionCallsInProgress: boolean };
  let mockContextAggregator: any;
  let sampleNode: NodeConfig;

  const newManager = (extra: Record<string, unknown> = {}) =>
    new FlowManager({
      worker: mockWorker as any,
      llm: mockLlm,
      contextAggregator: mockContextAggregator,
      ...extra,
    });

  /** The frames of the first `queueFrames` call since the last reset. */
  const firstBatch = (): Frame[] => getQueuedFramesBatches(mockWorker)[0]!;

  /**
   * Call an advertised tool the way the LLM service would.
   *
   * Returns the result and the result properties the tool reported.
   */
  const invoke = async (
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<[unknown, any]> => {
    const handler = getAdvertisedToolHandlers(mockWorker)[name]!;
    const results: [unknown, any][] = [];
    await handler(
      makeParams({
        functionName: name,
        toolCallId: "id",
        arguments: args,
        worker: mockWorker,
        resultCallback: async (result, options) => {
          results.push([result, options?.properties ?? null]);
        },
      }),
    );
    return results[0]!;
  };

  /**
   * Set a node whose one function runs `handler`, then call it.
   *
   * Returns the result the function reported.
   */
  const callFunction = async (
    flowManager: FlowManager,
    handler: any,
    args: Record<string, unknown> = {},
  ): Promise<any> => {
    await flowManager.setNodeFromConfig({
      taskMessages: [],
      functions: [
        new FlowsFunctionSchema({
          name: "probe",
          description: "Probe",
          properties: {},
          required: [],
          handler,
        }),
      ],
    });
    const [result] = await invoke("probe", args);
    return result;
  };

  beforeEach(() => {
    mockWorker = makeMockWorker();
    mockLlm = new OpenAILLMService({ apiKey: "test-key" });

    // Create mock assistant aggregator with public property only
    mockAssistantAggregator = { hasFunctionCallsInProgress: false };

    // Create mock context aggregator
    mockContextAggregator = {
      user: () => ({ context: { getMessages: () => [] } }),
      assistant: () => mockAssistantAggregator,
    };

    // Sample node configurations
    sampleNode = {
      roleMessage: "You are a helpful test assistant.",
      taskMessages: [{ role: "developer", content: "Complete the test task." }],
      functions: [
        new FlowsFunctionSchema({
          name: "test_function",
          description: "Test function",
          properties: {},
          required: [],
          handler: mock(async () => ({ status: "success" })),
        }),
      ],
    };
  });

  test("test_worker_and_task_arguments", () => {
    // worker is the canonical argument
    const flowManager = newManager();
    expect(flowManager.worker).toBe(mockWorker as any);

    // The deprecated `task` argument and property are not ported.

    // Passing no worker is an error
    expect(
      () => new FlowManager({ llm: mockLlm, contextAggregator: mockContextAggregator } as any),
    ).toThrow(Error);
  });

  test("test_flow_initialization", async () => {
    // Create mock transition callback
    const mockFunction = mock(async () => ({}));

    // Initialize flow manager
    const flowManager = newManager();

    // Create test node
    const testNode: NodeConfig = {
      name: "test",
      taskMessages: [{ role: "developer", content: "Test message" }],
      functions: [
        new FlowsFunctionSchema({
          name: "test_function",
          description: "Test function",
          properties: {},
          required: [],
          handler: mockFunction,
        }),
      ],
    };

    // Initialize and set node
    await flowManager.initialize();
    await flowManager.setNodeFromConfig(testNode);

    expect(mockFunction).not.toHaveBeenCalled(); // Shouldn't be called until function is used
    expect(flowManager.currentNode).toBe("test");
  });

  test("test_function_schema_metadata", () => {
    // Metadata is the schema's last field and stays out of the LLM's schema.
    const handler = mock(async () => ({ status: "success" }));

    // DIVERGENCE: upstream also builds the schema positionally; a TS schema
    // takes an options object.
    const plain = new FlowsFunctionSchema({
      name: "n",
      description: "d",
      properties: {},
      required: [],
      handler,
    });
    expect(plain.handler).toBe(handler);
    expect(plain.metadata).toBeNull();

    const withOptions = new FlowsFunctionSchema({
      name: "n",
      description: "d",
      properties: {},
      required: [],
      handler,
      cancelOnInterruption: true,
      timeoutSecs: 5.0,
    });
    expect(withOptions.cancelOnInterruption).toBe(true);
    expect(withOptions.timeoutSecs).toBe(5.0);
    expect(withOptions.metadata).toBeNull();

    const schema = new FlowsFunctionSchema({
      name: "n",
      description: "d",
      properties: { size: { type: "string" } },
      required: ["size"],
      handler,
      metadata: { x: 1 },
    });
    expect(schema.metadata).toEqual({ x: 1 });
    const functionSchema = schema.toFunctionSchema();
    expect("metadata" in functionSchema).toBe(false);
    expect(functionSchema.toDefaultDict()).toEqual({
      name: "n",
      description: "d",
      parameters: {
        type: "object",
        properties: { size: { type: "string" } },
        required: ["size"],
      },
    });
  });

  test("test_node_metadata_passes_through", async () => {
    // A node with metadata is set as any other, and its tools are advertised without it.
    const flowManager = newManager();
    const node: NodeConfig = {
      name: "tagged",
      metadata: { graph_node: "n1" },
      taskMessages: [{ role: "developer", content: "Test message" }],
      functions: [
        new FlowsFunctionSchema({
          name: "test_function",
          description: "Test function",
          properties: {},
          required: [],
          handler: mock(async () => ({ status: "success" })),
          metadata: { exit: "done" },
        }),
      ],
    };

    await flowManager.initialize(node);

    expect(flowManager.currentNode).toBe("tagged");
    const tools = getAdvertisedTools(mockWorker) as any;
    expect(tools.standardTools).toHaveLength(1);
    const tool = tools.standardTools[0];
    expect(tool.name).toBe("test_function");
    expect("metadata" in tool).toBe(false);
  });

  test("test_node_validation", async () => {
    const flowManager = newManager();
    await flowManager.initialize();

    // Test missing taskMessages
    const invalidConfig = { functions: [] } as unknown as NodeConfig;
    await expect(flowManager.setNodeFromConfig(invalidConfig)).rejects.toThrow(FlowError);
    await expect(flowManager.setNodeFromConfig(invalidConfig)).rejects.toThrow(
      "missing required 'taskMessages' field",
    );

    // Test valid config
    await flowManager.setNodeFromConfig({ name: "test", taskMessages: [] });

    expect(flowManager.currentNode).toBe("test");
    expect(getAdvertisedToolHandlers(mockWorker)).toEqual({});
  });

  test("test_function_registration", async () => {
    const flowManager = newManager();
    await flowManager.initialize();

    // Reset mock to clear initialization calls
    mockWorker.queueFrames.mockClear();

    // Set node with function
    await flowManager.setNodeFromConfig(sampleNode);

    // The tool is advertised carrying its handler, which the LLM service
    // registers when it sees the advertised tools.
    const handlers = getAdvertisedToolHandlers(mockWorker);
    expect(Object.keys(handlers)).toEqual(["test_function"]);
    expect(typeof handlers.test_function).toBe("function");
  });

  test("test_action_execution", async () => {
    const flowManager = newManager();
    await flowManager.initialize();

    // Create node config with actions
    const nodeWithActions: NodeConfig = {
      roleMessage: sampleNode.roleMessage!,
      taskMessages: sampleNode.taskMessages,
      functions: sampleNode.functions!,
      preActions: [{ type: "tts_say", text: "Pre action" }],
      postActions: [{ type: "tts_say", text: "Post action" }],
    };

    // Reset mock to clear initialization calls
    mockWorker.queueFrame.mockClear();

    // Set node with actions
    await flowManager.setNodeFromConfig(nodeWithActions);

    assertTtsSpeakFramesQueued(mockWorker, ["Pre action", "Post action"]);
  });

  test("test_error_handling", async () => {
    const flowManager = newManager();

    // Test setting node before initialization
    await expect(flowManager.setNodeFromConfig(sampleNode)).rejects.toThrow(FlowTransitionError);

    // Initialize normally
    await flowManager.initialize();

    // Test node setting error
    mockWorker.queueFrames.mockImplementation(async () => {
      throw new Error("Queue error");
    });
    await expect(flowManager.setNodeFromConfig(sampleNode)).rejects.toThrow(FlowError);

    // Verify flow manager remains initialized despite error
    mockWorker.queueFrames.mockImplementation(async () => {});
    await flowManager.setNodeFromConfig({ name: "after_error", taskMessages: [] });
    expect(flowManager.currentNode).toBe("after_error");
  });

  test("test_state_management", async () => {
    const flowManager = newManager();
    await flowManager.initialize();

    // Set state data
    const testValue = "test_value";
    flowManager.state.test_key = testValue;

    // Reset mock to clear initialization calls
    mockWorker.queueFrames.mockClear();

    // Verify state persists across node transitions
    await flowManager.setNodeFromConfig(sampleNode);
    expect(flowManager.state.test_key).toBe(testValue);
  });

  test("test_multiple_function_registration", async () => {
    const flowManager = newManager();
    await flowManager.initialize();

    // Create node config with multiple functions
    const nodeConfig: NodeConfig = {
      taskMessages: [{ role: "developer", content: "Test" }],
      functions: [0, 1, 2].map(
        (i) =>
          new FlowsFunctionSchema({
            name: `func_${i}`,
            description: `Function ${i}`,
            properties: {},
            required: [],
            handler: mock(async () => ({ status: "success" })),
          }),
      ),
    };

    await flowManager.setNodeFromConfig(nodeConfig);

    // Verify all functions were advertised, each carrying a handler
    const handlers = getAdvertisedToolHandlers(mockWorker);
    expect(new Set(Object.keys(handlers))).toEqual(new Set(["func_0", "func_1", "func_2"]));
  });

  test("test_advertised_handlers_register_with_node_call_options", async () => {
    // Advertised handlers register with each tool's resolved call options.
    //
    // The wrapped handler carries the tool's call options (via toolOptions), so
    // the LLM service resolves cancelOnInterruption to Flows' default of false
    // — not the service's own default of true — and honors explicit overrides
    // on both FlowsFunctionSchemas and direct functions.
    const flowManager = newManager();
    await flowManager.initialize();

    const handler = async (_args: FlowArgs, _flowManager: FlowManager) =>
      [{ ok: true }, null] as const;

    const directTool = flowsToolOptions({ cancelOnInterruption: true, timeoutSecs: 7 })(
      Object.assign(
        async function direct_tool(flowManager: FlowManager, city: string) {
          void [flowManager, city];
          return [{ ok: true }, null] as const;
        },
        {
          description: "Do a thing.",
          parameters: { city: { type: "string", description: "A city." } },
        },
      ),
    );

    await flowManager.setNodeFromConfig({
      taskMessages: [{ role: "developer", content: "Test" }],
      functions: [
        new FlowsFunctionSchema({
          name: "defaults",
          description: "Uses default call options",
          properties: {},
          required: [],
          handler,
        }),
        new FlowsFunctionSchema({
          name: "overrides",
          description: "Overrides call options",
          properties: {},
          required: [],
          handler,
          cancelOnInterruption: true,
          timeoutSecs: 12.5,
        }),
        directTool,
      ],
    });

    // Advertise the tools to an LLM service, which registers their handlers.
    const llm = new ToolsLLMService();
    await llm.setup(frameProcessorSetup(new TaskManager()));
    try {
      await llm.advertise(getAdvertisedTools(mockWorker));

      // FlowsFunctionSchema default: Flows' false default survives (not the service's true).
      const defaults = await llm.registration("defaults");
      expect(defaults.cancelOnInterruption).toBe(false);
      expect(defaults.timeoutSecs).toBeNull();

      // FlowsFunctionSchema explicit overrides are honored.
      const overrides = await llm.registration("overrides");
      expect(overrides.cancelOnInterruption).toBe(true);
      expect(overrides.timeoutSecs).toBe(12.5);

      // A direct function's flowsToolOptions values are honored.
      const direct = await llm.registration("direct_tool");
      expect(direct.cancelOnInterruption).toBe(true);
      expect(direct.timeoutSecs).toBe(7);
    } finally {
      await llm.cleanup();
    }
  });

  test("test_redeclared_function_rebinds_new_handler", async () => {
    // Regression: redeclaring a function in a new node must bind the new handler.
    //
    // Two adjacent nodes declare `go` with different handlers returning
    // different next nodes. The handler advertised for `go` must reflect the
    // latest node's handler, not the first one's.
    const flowManager = newManager();
    await flowManager.initialize();

    const handlerACalls: FlowArgs[] = [];
    const handlerBCalls: FlowArgs[] = [];

    const handlerA = async (args: FlowArgs) => {
      handlerACalls.push(args);
      return [
        { from: "A" },
        { taskMessages: [{ role: "developer", content: "menu" }], functions: [] },
      ] as const;
    };

    const handlerB = async (args: FlowArgs) => {
      handlerBCalls.push(args);
      return [
        { from: "B" },
        { taskMessages: [{ role: "developer", content: "home" }], functions: [] },
      ] as const;
    };

    await flowManager.setNodeFromConfig({
      taskMessages: [{ role: "developer", content: "A" }],
      functions: [
        new FlowsFunctionSchema({
          name: "go",
          description: "A's go",
          properties: {},
          required: [],
          handler: handlerA,
        }),
      ],
    });
    await flowManager.setNodeFromConfig({
      taskMessages: [{ role: "developer", content: "B" }],
      functions: [
        new FlowsFunctionSchema({
          name: "go",
          description: "B's go",
          properties: {},
          required: [],
          handler: handlerB,
        }),
      ],
    });

    // After node B, the advertised `go` handler must be node B's, not node A's.
    const latestGo = getAdvertisedToolHandlers(mockWorker).go!;

    await latestGo(
      makeParams({
        functionName: "go",
        toolCallId: "t1",
        worker: mockWorker,
        resultCallback: async () => {},
      }),
    );

    expect(handlerBCalls.length).toBe(1);
    expect(handlerACalls.length).toBe(0);
  });

  test("test_initialize_already_initialized", async () => {
    const flowManager = newManager();
    await flowManager.initialize();

    // Try to initialize again
    const warnings = await captureLogs(() => flowManager.initialize());
    expect(warnings.length).toBe(1);
  });

  test("test_register_action", async () => {
    const flowManager = newManager();

    const calls: unknown[] = [];
    const customAction = async (action: any, _flowManager: FlowManager) => {
      calls.push(action.type);
    };

    flowManager.registerAction("custom", customAction);
    await flowManager.initialize();
    await flowManager.setNodeFromConfig({
      taskMessages: [],
      preActions: [{ type: "custom" }],
    });
    expect(calls).toEqual(["custom"]);
  });

  test("test_call_handler_variations", async () => {
    // DIVERGENCE: upstream inspects each handler's signature (and warns for the
    // deprecated forms). Here every handler is called as (args, flowManager);
    // one that declares fewer parameters ignores the rest.
    const flowManager = newManager();
    await flowManager.initialize();

    // Test handler with args
    const handlerWithArgs = async (args: FlowArgs) => ({ status: "success", args });
    let result: any = await callFunction(flowManager, handlerWithArgs, { test: "value" });
    expect(result.args.test).toBe("value");

    // Test handler without args
    const handlerNoArgs = async () => ({ status: "success" });
    result = await callFunction(flowManager, handlerNoArgs, {});
    expect(result.status).toBe("success");

    // Test handler with FlowManager parameter (2+ parameters)
    const handlerWithFlowManager = async (args: FlowArgs, flowManagerParam: FlowManager) => ({
      status: "success",
      has_flow_manager: true,
      flow_manager: flowManagerParam, // Return for verification
      args,
    });
    result = await callFunction(flowManager, handlerWithFlowManager, { test: "value" });
    expect(result.status).toBe("success");
    expect(result.has_flow_manager).toBe(true);
    expect(result.flow_manager).toBe(flowManager); // Verify it's the same instance
    expect(result.flow_manager).toBeInstanceOf(FlowManager);
    expect(result.args.test).toBe("value");

    // Test instance method handler
    class TestHandlerClass {
      instanceData = "test_instance";

      async instanceMethodHandler(args: FlowArgs) {
        return { status: "success", instance_data: this.instanceData, args };
      }

      async instanceMethodWithFlowManager(args: FlowArgs, flowManagerParam: FlowManager) {
        return {
          status: "success",
          has_flow_manager: true,
          flow_manager: flowManagerParam, // Return for verification
          instance_data: this.instanceData,
          args,
        };
      }

      static async classMethodHandler(args: FlowArgs) {
        return { status: "success", class_data: "test_class", args };
      }

      static async classMethodWithFlowManager(args: FlowArgs, flowManagerParam: FlowManager) {
        return {
          status: "success",
          has_flow_manager: true,
          flow_manager: flowManagerParam, // Return for verification
          class_data: "test_class",
          args,
        };
      }
    }

    const testInstance = new TestHandlerClass();

    // Test instance method (1 parameter)
    result = await callFunction(
      flowManager,
      testInstance.instanceMethodHandler.bind(testInstance),
      { test: "value" },
    );
    expect(result.status).toBe("success");
    expect(result.instance_data).toBe("test_instance");
    expect(result.args.test).toBe("value");

    // Test instance method with FlowManager (2+ parameters)
    result = await callFunction(
      flowManager,
      testInstance.instanceMethodWithFlowManager.bind(testInstance),
      { test: "value" },
    );
    expect(result.status).toBe("success");
    expect(result.has_flow_manager).toBe(true);
    expect(result.flow_manager).toBe(flowManager); // Verify it's the same instance
    expect(result.instance_data).toBe("test_instance");
    expect(result.args.test).toBe("value");

    // Test static method (1 parameter)
    result = await callFunction(flowManager, TestHandlerClass.classMethodHandler, {
      test: "value",
    });
    expect(result.status).toBe("success");
    expect(result.class_data).toBe("test_class");
    expect(result.args.test).toBe("value");

    // Test static method with FlowManager (2+ parameters)
    result = await callFunction(flowManager, TestHandlerClass.classMethodWithFlowManager, {
      test: "value",
    });
    expect(result.status).toBe("success");
    expect(result.has_flow_manager).toBe(true);
    expect(result.flow_manager).toBe(flowManager); // Verify it's the same instance
    expect(result.class_data).toBe("test_class");
    expect(result.args.test).toBe("value");
  });

  test("test_transition_func_error_handling", async () => {
    const flowManager = newManager();
    await flowManager.initialize();

    const errorHandler = async (_args: FlowArgs, _flowManager: FlowManager) => {
      throw new Error("Test error");
    };

    // The function catches the error and reports it as its result
    const result = await callFunction(flowManager, errorHandler);
    expect(result.status).toBe("error");
    expect(result.error).toContain("Test error");
  });

  test("test_transition_in_yaml_rejected_outside_a_configured_flow", async () => {
    // A node built in code has nothing to decide a deferred transition.
    const flowManager = newManager();
    await flowManager.initialize();

    const defers = async (_args: FlowArgs, _fm: FlowManager) =>
      [{ ok: true }, TRANSITION_IN_YAML] as const;

    const result = await callFunction(flowManager, defers);
    expect(result.status).toBe("error");
    expect(result.error).toContain("TRANSITION_IN_YAML");
    expect(result.error).toContain("not built from a flow config");
  });

  test("test_node_validation_edge_cases", async () => {
    const flowManager = newManager();
    await flowManager.initialize();

    // Test invalid function format (plain object instead of FlowsFunctionSchema)
    const invalidConfig = {
      taskMessages: [{ role: "developer", content: "Test" }],
      functions: [{ type: "function" }],
    } as unknown as NodeConfig;
    await expect(flowManager.setNodeFromConfig(invalidConfig)).rejects.toThrow(
      "Invalid function format",
    );

    // A FlowsFunctionSchema requires a handler: omitting it is a construction-time error.
    expect(
      () =>
        new FlowsFunctionSchema({
          name: "test_func",
          description: "Test",
          properties: {},
          required: [],
        } as any),
    ).toThrow(TypeError);
  });

  test("test_action_execution_error_handling", async () => {
    const flowManager = newManager();
    await flowManager.initialize();

    // Create node config with actions that will fail
    const nodeConfig: NodeConfig = {
      taskMessages: [{ role: "developer", content: "Test" }],
      functions: [],
      preActions: [{ type: "invalid_action" }],
      postActions: [{ type: "another_invalid_action" }],
    };

    // Should raise FlowError due to invalid actions
    await expect(flowManager.setNodeFromConfig(nodeConfig)).rejects.toThrow(FlowError);

    // Verify error handling for pre and post actions separately
    for (const key of ["preActions", "postActions"]) {
      await expect(
        flowManager.setNodeFromConfig({
          taskMessages: [],
          [key]: [{ type: "invalid_action" }],
        }),
      ).rejects.toThrow(FlowError);
    }
  });

  test("test_update_llm_context_error_handling", async () => {
    const flowManager = newManager();
    await flowManager.initialize();

    // Mock worker to raise error on queueFrames
    mockWorker.queueFrames.mockImplementation(async () => {
      throw new Error("Queue error");
    });

    await expect(
      flowManager.setNodeFromConfig({
        taskMessages: [{ role: "developer", content: "Test" }],
      }),
    ).rejects.toThrow("Context update failed: Queue error");
  });

  test("test_function_declarations_processing", async () => {
    const flowManager = newManager();
    await flowManager.initialize();

    const testHandler = async (_args: FlowArgs) => ({ status: "success" });

    // Create node config with multiple FlowsFunctionSchema functions
    const nodeConfig: NodeConfig = {
      taskMessages: [{ role: "developer", content: "Test" }],
      functions: [
        new FlowsFunctionSchema({
          name: "test1",
          description: "Test function 1",
          properties: {},
          required: [],
          handler: testHandler,
        }),
        new FlowsFunctionSchema({
          name: "test2",
          description: "Test function 2",
          properties: {},
          required: [],
          handler: testHandler,
        }),
      ],
    };

    // Set node and verify function registration
    await flowManager.setNodeFromConfig(nodeConfig);

    // Verify both functions were advertised
    expect(new Set(Object.keys(getAdvertisedToolHandlers(mockWorker)))).toEqual(
      new Set(["test1", "test2"]),
    );
  });

  test("test_role_message_inheritance", async () => {
    // Test that roleMessage is sent as LLMUpdateSettingsFrame.
    const flowManager = newManager();
    await flowManager.initialize();

    // First node with roleMessage
    const firstNode: NodeConfig = {
      roleMessage: "You are a helpful assistant.",
      taskMessages: [{ role: "developer", content: "First task." }],
      functions: [],
    };

    // Second node without role messages
    const secondNode: NodeConfig = {
      taskMessages: [{ role: "developer", content: "Second task." }],
      functions: [],
    };

    // Set first node
    await flowManager.setNodeFromConfig(firstNode);
    const firstFrames = firstBatch();

    // Verify LLMUpdateSettingsFrame with systemInstruction
    let settingsFrames = firstFrames.filter(
      (f): f is LLMUpdateSettingsFrame => f instanceof LLMUpdateSettingsFrame,
    );
    expect(settingsFrames.length).toBe(1);
    expect(settingsFrames[0]!.delta!.systemInstruction).toBe("You are a helpful assistant.");

    // Verify AppendFrame contains only taskMessages
    let appendFrames = firstFrames.filter(
      (f): f is LLMMessagesAppendFrame => f instanceof LLMMessagesAppendFrame,
    );
    expect(appendFrames.length).toBe(1);
    expect(appendFrames[0]!.messages).toEqual(firstNode.taskMessages);

    // Verify frame ordering: LLMUpdateSettingsFrame before LLMMessagesAppendFrame
    expect(firstFrames.indexOf(settingsFrames[0]!)).toBeLessThan(
      firstFrames.indexOf(appendFrames[0]!),
    );

    // Reset mock and set second node
    mockWorker.queueFrames.mockClear();
    await flowManager.setNodeFromConfig(secondNode);

    // Verify no LLMUpdateSettingsFrame for second node
    const secondFrames = firstBatch();
    settingsFrames = secondFrames.filter(
      (f): f is LLMUpdateSettingsFrame => f instanceof LLMUpdateSettingsFrame,
    );
    expect(settingsFrames.length).toBe(0);

    // Verify AppendFrame with only task messages
    appendFrames = secondFrames.filter(
      (f): f is LLMMessagesAppendFrame => f instanceof LLMMessagesAppendFrame,
    );
    expect(appendFrames.length).toBe(1);
    expect(appendFrames[0]!.messages).toEqual(secondNode.taskMessages);
  });

  test("test_frame_type_selection", async () => {
    // Under the default (APPEND) strategy, the context update appends for
    // every node.
    const flowManager = newManager();
    await flowManager.initialize();

    const testNode: NodeConfig = {
      taskMessages: [{ role: "developer", content: "Test task." }],
      functions: [],
    };

    // Under the default strategy the first node appends.
    await flowManager.setNodeFromConfig(testNode);
    let frames = firstBatch();
    expect(frames.some((f) => f instanceof LLMMessagesAppendFrame)).toBe(true);
    expect(frames.some((f) => f instanceof LLMMessagesUpdateFrame)).toBe(false);

    // Reset mock
    mockWorker.queueFrames.mockClear();

    // Subsequent node should also use AppendFrame
    await flowManager.setNodeFromConfig(testNode);
    frames = firstBatch();
    expect(frames.some((f) => f instanceof LLMMessagesAppendFrame)).toBe(true);
    expect(frames.some((f) => f instanceof LLMMessagesUpdateFrame)).toBe(false);
  });

  test("test_edge_vs_node_function_behavior", async () => {
    const flowManager = newManager();
    await flowManager.initialize();

    // Create test functions
    const testHandler = async (_args: FlowArgs) => ({ status: "success" });

    const consolidatedTestHandler = async (_args: FlowArgs) => {
      const nextNode: NodeConfig = {
        taskMessages: [{ role: "developer", content: "Next" }],
        functions: [],
      };
      return [{ status: "success" }, nextNode] as const;
    };

    // Create node with both types of functions
    const nodeConfig: NodeConfig = {
      name: "test",
      taskMessages: [{ role: "developer", content: "Test" }],
      functions: [
        new FlowsFunctionSchema({
          name: "node_function",
          description: "Node function",
          properties: {},
          required: [],
          handler: testHandler,
        }),
        new FlowsFunctionSchema({
          name: "edge_function_1",
          description: "Edge function",
          properties: {},
          required: [],
          handler: consolidatedTestHandler,
        }),
        new FlowsFunctionSchema({
          name: "edge_function_2",
          description: "Edge function",
          properties: {},
          required: [],
          handler: consolidatedTestHandler,
        }),
      ],
    };

    await flowManager.setNodeFromConfig(nodeConfig);

    // Get the advertised handlers (which the LLM service auto-registers)
    const handlers = getAdvertisedToolHandlers(mockWorker);

    const call = async (name: string) => {
      mockWorker.queueFrames.mockClear();
      let properties: any = null;
      await handlers[name]!(
        makeParams({
          functionName: name,
          toolCallId: name,
          worker: mockWorker,
          resultCallback: async (_result, options) => {
            properties = options?.properties ?? null;
          },
        }),
      );
      return properties;
    };

    // Node function should not set runLlm=false
    const nodeProperties = await call("node_function");
    expect(nodeProperties === null || nodeProperties.runLlm !== false).toBe(true);

    // Edge functions should set runLlm=false
    const edgeProperties1 = await call("edge_function_1");
    expect(edgeProperties1 !== null && edgeProperties1.runLlm === false).toBe(true);

    const edgeProperties2 = await call("edge_function_2");
    expect(edgeProperties2 !== null && edgeProperties2.runLlm === false).toBe(true);
  });

  test("test_no_response_function_behavior", async () => {
    // A function returning NO_RESPONSE finishes without responding or transitioning.
    const flowManager = newManager();
    await flowManager.initialize();

    const handoffHandler = async (_args: FlowArgs) =>
      [{ status: "transferred" }, NO_RESPONSE] as const;

    await flowManager.setNodeFromConfig({
      name: "test",
      taskMessages: [{ role: "developer", content: "Test" }],
      functions: [
        new FlowsFunctionSchema({
          name: "handoff_function",
          description: "Hands off without responding",
          properties: {},
          required: [],
          handler: handoffHandler,
        }),
      ],
    });
    const handoffFunc = getAdvertisedToolHandlers(mockWorker).handoff_function!;

    // Nothing should be queued (no context update, no completion) after the
    // node is set up.
    mockWorker.queueFrames.mockClear();
    let result: unknown = null;
    let properties: any = null;

    await handoffFunc(
      makeParams({
        functionName: "handoff_function",
        toolCallId: "id1",
        worker: mockWorker,
        resultCallback: async (res, options) => {
          result = res;
          properties = options?.properties ?? null;
        },
      }),
    );

    // The result is delivered, but with no completion and no transition.
    expect(result).toEqual({ status: "transferred" });
    expect(properties).not.toBeNull();
    expect(properties.runLlm).toBe(false);
    expect(properties.onContextUpdated).toBeNull();
    // Unlike an edge function, NO_RESPONSE writes nothing to the (possibly
    // shared) context.
    expect(mockWorker.queueFrames).not.toHaveBeenCalled();
  });

  test("test_completion_timing", async () => {
    // Test that completions occur at the right time.
    const flowManager = newManager();
    await flowManager.initialize();

    const runFrames = () =>
      getQueuedFramesBatches(mockWorker)
        .flat()
        .filter((f) => f instanceof LLMRunFrame);

    // Test initial node setup
    mockWorker.queueFrames.mockClear();

    await flowManager.setNodeFromConfig({
      taskMessages: [{ role: "developer", content: "Test" }],
      functions: [],
    });

    // Should see context update and completion trigger
    expect(mockWorker.queueFrames).toHaveBeenCalled();

    // Verify that LLM completion was triggered once
    expect(runFrames().length).toBe(1);

    // Test node transition by directly setting next node
    mockWorker.queueFrames.mockClear();

    await flowManager.setNodeFromConfig({
      taskMessages: [{ role: "developer", content: "Next test" }],
      functions: [],
    });

    // Should see context update and completion trigger again
    expect(mockWorker.queueFrames).toHaveBeenCalled();
    expect(runFrames().length).toBe(1);
  });

  test("test_get_current_context", async () => {
    const messages = [{ role: "developer", content: "Test message" }];
    let flowManager = new FlowManager({
      worker: mockWorker as any,
      llm: mockLlm,
      contextAggregator: new LLMContextAggregatorPair(
        new LLMContext({ messages: messages as any }),
      ),
    });
    await flowManager.initialize();

    // Test getting context
    expect(flowManager.getCurrentContext()).toEqual(messages as any);

    // Test error when context aggregator is not available
    flowManager = new FlowManager({
      worker: mockWorker as any,
      llm: mockLlm,
      contextAggregator: null,
    });
    expect(() => flowManager.getCurrentContext()).toThrow(FlowError);
    expect(() => flowManager.getCurrentContext()).toThrow("No context aggregator available");
  });

  test("test_handler_with_flow_manager", async () => {
    // Test function handler that receives both args and flowManager.
    const flowManager = newManager();
    await flowManager.initialize();

    let handlerCalled = false;
    let correctFlowManager = false;

    const modernHandler = async (args: FlowArgs, flowMgr: FlowManager) => {
      handlerCalled = true;
      correctFlowManager = flowMgr === flowManager;
      return { status: "success", args_received: args, has_flow_manager: true };
    };

    const result: any = await callFunction(flowManager, modernHandler, { test: "value" });

    expect(handlerCalled).toBe(true);
    expect(correctFlowManager).toBe(true);
    expect(result.args_received.test).toBe("value");
    expect(result.has_flow_manager).toBe(true);
  });

  test("test_node_without_functions", async () => {
    const flowManager = newManager();
    await flowManager.initialize();

    // Set node and verify it works without a functions field
    await flowManager.setNodeFromConfig({
      taskMessages: [{ role: "developer", content: "Test task without functions." }],
    });

    // Verify no functions are advertised
    expect(getAdvertisedToolHandlers(mockWorker)).toEqual({});

    // Verify LLM tools were still set (with empty or placeholder functions)
    const toolsBatches = getQueuedFramesBatches(mockWorker).filter((batch) =>
      batch.some((f) => f instanceof LLMSetToolsFrame),
    );
    expect(toolsBatches.length).toBeGreaterThan(0);
  });

  test("test_node_with_empty_functions", async () => {
    const flowManager = newManager();
    await flowManager.initialize();

    // Set node and verify it works with an empty functions list
    await flowManager.setNodeFromConfig({
      taskMessages: [{ role: "developer", content: "Test task with empty functions." }],
      functions: [],
    });

    // Verify no functions are advertised
    expect(getAdvertisedToolHandlers(mockWorker)).toEqual({});

    // Verify LLM tools were still set (with empty or placeholder functions)
    const toolsBatches = getQueuedFramesBatches(mockWorker).filter((batch) =>
      batch.some((f) => f instanceof LLMSetToolsFrame),
    );
    expect(toolsBatches.length).toBeGreaterThan(0);
  });

  test("test_role_message_singular", async () => {
    // Test that a plain string roleMessage works correctly.
    const flowManager = newManager();
    await flowManager.initialize();

    const node: NodeConfig = {
      roleMessage: "You are a helpful assistant.",
      taskMessages: [{ role: "developer", content: "Do the task." }],
      functions: [],
    };

    await flowManager.setNodeFromConfig(node);
    const firstFrames = firstBatch();

    // Verify LLMUpdateSettingsFrame with correct systemInstruction
    const settingsFrames = firstFrames.filter(
      (f): f is LLMUpdateSettingsFrame => f instanceof LLMUpdateSettingsFrame,
    );
    expect(settingsFrames.length).toBe(1);
    expect(settingsFrames[0]!.delta!.systemInstruction).toBe("You are a helpful assistant.");

    // Verify messages frame contains only taskMessages
    const appendFrames = firstFrames.filter(
      (f): f is LLMMessagesAppendFrame => f instanceof LLMMessagesAppendFrame,
    );
    expect(appendFrames.length).toBe(1);
    expect(appendFrames[0]!.messages).toEqual(node.taskMessages);
  });

  test("test_role_messages_persist_across_reset", async () => {
    // Test that system instruction persists when a RESET node omits roleMessage.
    const flowManager = newManager({
      contextStrategy: new ContextStrategyConfig({ strategy: ContextStrategy.RESET }),
    });
    await flowManager.initialize();

    // First node sets roleMessage
    await flowManager.setNodeFromConfig({
      roleMessage: "You are a helpful assistant.",
      taskMessages: [{ role: "developer", content: "First task." }],
      functions: [],
    });
    const firstFrames = firstBatch();

    // Verify first node sends LLMUpdateSettingsFrame
    let settingsFrames = firstFrames.filter(
      (f): f is LLMUpdateSettingsFrame => f instanceof LLMUpdateSettingsFrame,
    );
    expect(settingsFrames.length).toBe(1);
    expect(settingsFrames[0]!.delta!.systemInstruction).toBe("You are a helpful assistant.");

    // Second node with RESET strategy but no roleMessage
    mockWorker.queueFrames.mockClear();
    const secondNode: NodeConfig = {
      taskMessages: [{ role: "developer", content: "Second task." }],
      functions: [],
    };

    await flowManager.setNodeFromConfig(secondNode);
    const secondFrames = firstBatch();

    // No LLMUpdateSettingsFrame since no roleMessage — system instruction
    // persists in LLM settings from the first node
    settingsFrames = secondFrames.filter(
      (f): f is LLMUpdateSettingsFrame => f instanceof LLMUpdateSettingsFrame,
    );
    expect(settingsFrames.length).toBe(0);

    // Verify RESET still uses UpdateFrame for context messages
    const updateFrames = secondFrames.filter(
      (f): f is LLMMessagesUpdateFrame => f instanceof LLMMessagesUpdateFrame,
    );
    expect(updateFrames.length).toBe(1);
    expect(updateFrames[0]!.messages).toEqual(secondNode.taskMessages);
  });

  // `role_messages` (plural) is deprecated upstream (since 1.5.0) and not ported.
  test.skip("test_role_messages_deprecated_warning", () => {});
  test.skip("test_role_message_and_role_messages_both_specified", () => {});
  test.skip("test_role_messages_list_format_still_works", () => {});
});

describe("TestNodeEnteredEvent", () => {
  // The `on_node_entered` event.
  let mockWorker: MockWorker;
  let llm: OpenAILLMService;
  let contextAggregator: any;

  beforeEach(() => {
    mockWorker = makeMockWorker();
    llm = new OpenAILLMService({ apiKey: "test-key" });
    contextAggregator = {
      user: () => ({}),
      assistant: () => ({ hasFunctionCallsInProgress: false }),
    };
  });

  /** A manager, and the list its `on_node_entered` handler appends to. */
  function makeManager(
    worker: MockWorker = mockWorker,
    extra: Record<string, unknown> = {},
  ): [FlowManager, NodeEntered[]] {
    const flowManager = new FlowManager({
      worker: worker as any,
      llm,
      contextAggregator,
      ...extra,
    });
    const entered: NodeEntered[] = [];
    flowManager.eventHandler("on_node_entered", async (_flowManager: unknown, event: any) => {
      entered.push(event);
    });
    return [flowManager, entered];
  }

  function plainManager(worker: MockWorker = mockWorker): FlowManager {
    return new FlowManager({ worker: worker as any, llm, contextAggregator });
  }

  function node(
    name: string,
    functions: FlowsFunctionSchema[] = [],
    extras: Record<string, unknown> = {},
  ): NodeConfig {
    return {
      name,
      taskMessages: [{ role: "developer", content: name }],
      functions,
      ...extras,
    };
  }

  /** A function that moves the flow to `nextNode`. */
  function edge(
    name: string,
    nextNode: NodeConfig,
    extra: { metadata?: Record<string, unknown> } = {},
  ): FlowsFunctionSchema {
    const handler = async (_args: FlowArgs, _flowManager: FlowManager) => [null, nextNode] as const;
    return new FlowsFunctionSchema({
      name,
      description: name,
      properties: {},
      required: [],
      handler,
      ...extra,
    });
  }

  /**
   * Call an advertised tool the way the LLM service would, then let the
   * context-updated callback fire so a pending transition executes.
   */
  async function invoke(name: string, worker: MockWorker = mockWorker): Promise<void> {
    const handler = getAdvertisedToolHandlers(worker)[name]!;
    await handler(
      makeParams({
        functionName: name,
        toolCallId: "t1",
        worker,
        resultCallback: async (_result, options) => {
          const properties = options?.properties;
          if (properties?.onContextUpdated) {
            await properties.onContextUpdated();
          }
        },
      }),
    );
  }

  const queuedFrameTypes = (worker: MockWorker): string[] =>
    worker.queueFrames.mock.calls.flatMap((call) =>
      [...(call[0] as Iterable<Frame>)].map((frame) => frame.constructor.name),
    );

  /** The data of every flow-node-entered message queued on the worker, as sent. */
  const rtviMessages = (worker: MockWorker): Record<string, unknown>[] =>
    worker.queueFrame.mock.calls
      .map((call) => call[0])
      .filter(
        (frame): frame is RTVIFlowNodeEnteredFrame => frame instanceof RTVIFlowNodeEnteredFrame,
      )
      .map((frame) => frame.data.modelDump({ excludeNone: true }));

  test("test_rtvi_client_is_told_about_each_node", async () => {
    const booking = node("booking", [], { metadata: { step: 2 } });
    const start = node("start", [edge("begin", booking, { metadata: { exit: "begun" } })]);
    const flowManager = plainManager();

    await flowManager.initialize(start);
    expect(rtviMessages(mockWorker)).toEqual([{ node: "start" }]);

    await invoke("begin");
    expect(rtviMessages(mockWorker)[1]).toEqual({
      node: "booking",
      previous_node: "start",
      function: "begin",
      metadata: { step: 2 },
      function_metadata: { exit: "begun" },
    });
  });

  test("test_parent_of_a_subflow_node", async () => {
    const [flowManager, entered] = makeManager();
    await flowManager.initialize(node("start"));
    await flowManager.setNodeFromConfig(node("verify.ask", [], { parent: "verify" }));

    expect(entered[0]!.parent).toBeNull();
    expect(entered[1]!.parent).toBe("verify");
    expect(rtviMessages(mockWorker)).toEqual([
      { node: "start" },
      { node: "verify.ask", previous_node: "start", parent: "verify" },
    ]);
  });

  test("test_metadata_that_is_not_json_is_left_out_of_the_rtvi_message", async () => {
    // DIVERGENCE: upstream uses a threading.Lock and `object()`; here a class
    // instance and a function, which JSON can't carry either.
    class Lock {}
    const lock = new Lock();
    const booking = node("booking", [], { metadata: { lock } });
    const start = node("start", [edge("begin", booking, { metadata: { handle: () => 1 } })]);
    const [flowManager, entered] = makeManager();

    const warnings = await captureLogs(async () => {
      await flowManager.initialize(start);
      await invoke("begin");
    });

    // The node is entered, and handlers get the metadata as the application wrote it.
    expect(flowManager.currentNode).toBe("booking");
    const types = queuedFrameTypes(mockWorker);
    expect(types[types.length - 1]).toBe("LLMRunFrame");
    expect(entered[1]!.metadata!.lock).toBe(lock);
    expect(rtviMessages(mockWorker)[1]).toEqual({
      node: "booking",
      previous_node: "start",
      function: "begin",
    });
    expect(warnings.length).toBe(2);
  });

  test("test_metadata_keys_reach_the_client_as_json_strings", async () => {
    // DIVERGENCE: a JS object's integer key is already the string "1".
    const [flowManager, entered] = makeManager();
    await flowManager.initialize(node("start", [], { metadata: { 1: "one" } }));

    expect(entered[0]!.metadata).toEqual({ 1: "one" });
    expect(rtviMessages(mockWorker)).toEqual([{ node: "start", metadata: { "1": "one" } }]);
  });

  test("test_rtvi_message_follows_the_handlers_and_precedes_the_llm_run", async () => {
    const order: string[] = [];
    mockWorker.queueFrame.mockImplementation(async (frame: Frame) => {
      order.push(frame.constructor.name);
    });
    mockWorker.queueFrames.mockImplementation(async (frames: Iterable<Frame>) => {
      for (const frame of frames) {
        order.push(frame.constructor.name);
      }
    });
    const flowManager = plainManager();

    flowManager.eventHandler("on_node_entered", async () => {
      order.push("handler");
    });

    await flowManager.initialize(node("start"));

    expect(order.slice(-3)).toEqual(["handler", "RTVIFlowNodeEnteredFrame", "LLMRunFrame"]);
  });

  test("test_initialize_enters_the_first_node", async () => {
    const [flowManager, entered] = makeManager();
    await flowManager.initialize(node("start"));

    expect(entered).toEqual([new NodeEntered({ node: "start" })]);
    expect(entered[0]!.previousNode).toBeNull();
    expect(entered[0]!.function).toBeNull();
  });

  test("test_initialize_without_a_node_enters_nothing", async () => {
    const [flowManager, entered] = makeManager();
    await flowManager.initialize();
    expect(entered).toEqual([]);
  });

  test("test_edge_function_transition", async () => {
    const booking = node("booking", [], { metadata: { step: 2 } });
    const start = node("start", [
      edge("begin", booking, { metadata: { exit: "begun" } }),
      edge("skip", booking),
    ]);
    const [flowManager, entered] = makeManager();
    await flowManager.initialize(start);

    await invoke("begin");

    expect(entered[1]).toEqual(
      new NodeEntered({
        node: "booking",
        previousNode: "start",
        function: "begin",
        metadata: { step: 2 },
        functionMetadata: { exit: "begun" },
      }),
    );
  });

  test("test_function_without_metadata", async () => {
    const start = node("start", [edge("skip", node("booking"))]);
    const [flowManager, entered] = makeManager();
    await flowManager.initialize(start);

    await invoke("skip");

    expect(entered[1]).toEqual(
      new NodeEntered({ node: "booking", previousNode: "start", function: "skip" }),
    );
  });

  test("test_global_function_transition", async () => {
    const helpDesk = node("help_desk");
    const [flowManager, entered] = makeManager(mockWorker, {
      globalFunctions: [edge("get_help", helpDesk, { metadata: { exit: "help" } })],
    });
    await flowManager.initialize(node("start"));

    await invoke("get_help");

    expect(entered[1]!.function).toBe("get_help");
    expect(entered[1]!.functionMetadata).toEqual({ exit: "help" });
  });

  test("test_function_metadata_comes_from_the_node_being_left", async () => {
    const end = node("end");
    const middle = node("middle", [edge("go", end, { metadata: { from: "middle" } })]);
    const start = node("start", [edge("go", middle, { metadata: { from: "start" } })]);
    const [flowManager, entered] = makeManager();
    await flowManager.initialize(start);

    await invoke("go");
    await invoke("go");

    expect(entered.map((e) => e.node)).toEqual(["start", "middle", "end"]);
    expect(entered[1]!.functionMetadata).toEqual({ from: "start" });
    expect(entered[2]!.functionMetadata).toEqual({ from: "middle" });
  });

  test("test_set_node_from_config", async () => {
    const [flowManager, entered] = makeManager();
    await flowManager.initialize(node("start", [], { metadata: { step: 1 } }));
    await flowManager.setNodeFromConfig(node("other"));

    expect(entered[0]!.metadata).toEqual({ step: 1 });
    expect(entered[1]).toEqual(new NodeEntered({ node: "other", previousNode: "start" }));
  });

  test("test_reentering_a_node_fires_again", async () => {
    const [flowManager, entered] = makeManager();
    await flowManager.initialize(node("start"));
    await flowManager.setNodeFromConfig(node("start"));

    expect(entered).toEqual([
      new NodeEntered({ node: "start" }),
      new NodeEntered({ node: "start", previousNode: "start" }),
    ]);
  });

  test("test_handler_runs_after_the_node_is_set_and_before_the_llm_runs", async () => {
    const flowManager = plainManager();
    const seen: [string | null, string[]][] = [];

    flowManager.eventHandler("on_node_entered", async (fm: FlowManager) => {
      seen.push([fm.currentNode, queuedFrameTypes(mockWorker)]);
    });

    await flowManager.initialize(node("start"));

    expect(seen).toHaveLength(1);
    const [currentNode, framesBefore] = seen[0]!;
    expect(currentNode).toBe("start");
    expect(framesBefore).toContain("LLMSetToolsFrame");
    expect(framesBefore).not.toContain("LLMRunFrame");
    const types = queuedFrameTypes(mockWorker);
    expect(types[types.length - 1]).toBe("LLMRunFrame");
  });

  test("test_sync_handler", async () => {
    const flowManager = plainManager();
    const entered: unknown[] = [];
    flowManager.addEventHandler("on_node_entered", (_fm: unknown, event: unknown) => {
      entered.push(event);
    });

    await flowManager.initialize(node("start"));

    expect(entered).toEqual([new NodeEntered({ node: "start" })]);
  });

  test("test_failing_handler_does_not_stop_the_transition", async () => {
    const flowManager = plainManager();
    const later: string[] = [];

    flowManager.eventHandler("on_node_entered", async () => {
      throw new Error("handler failed");
    });

    flowManager.eventHandler("on_node_entered", async (_fm: unknown, event: any) => {
      later.push(event.node);
    });

    await flowManager.initialize(node("start", [edge("go", node("next"))]));
    await invoke("go");

    expect(flowManager.currentNode).toBe("next");
    expect(later).toEqual(["start", "next"]);
    expect(queuedFrameTypes(mockWorker).filter((t) => t === "LLMRunFrame")).toHaveLength(2);
  });

  test("test_frames_are_the_same_with_and_without_a_handler", async () => {
    const flow = (): NodeConfig =>
      node("start", [edge("go", node("next", [], { metadata: { step: 2 } }))]);

    const withHandler = makeMockWorker();
    const [managerWith, entered] = makeManager(withHandler);
    await managerWith.initialize(flow());
    await invoke("go", withHandler);

    const withoutHandler = makeMockWorker();
    const flowManager = plainManager(withoutHandler);
    await flowManager.initialize(flow());
    await invoke("go", withoutHandler);

    expect(entered).toHaveLength(2);
    expect(flowManager.currentNode).toBe("next");
    expect(queuedFrameTypes(withHandler)).toEqual(queuedFrameTypes(withoutHandler));
    expect(withHandler.queueFrame.mock.calls.length).toBe(
      withoutHandler.queueFrame.mock.calls.length,
    );
  });
});

describe("TestDeferredPostActions", () => {
  // Post-actions a node defers until the bot finishes its first reply.
  let mockWorker: MockWorker;
  let flowManager: FlowManager;
  let ran: string[];

  beforeEach(async () => {
    mockWorker = makeMockWorker();
    const contextAggregator = {
      assistant: () => ({ hasFunctionCallsInProgress: false }),
    } as any;
    flowManager = new FlowManager({
      worker: mockWorker as any,
      llm: new OpenAILLMService({ apiKey: "test-key" }),
      contextAggregator,
    });
    ran = [];

    const record = async (action: any, _flowManager: FlowManager) => {
      ran.push(action.name);
    };

    await flowManager.initialize({
      name: "a",
      taskMessages: [{ role: "developer", content: "a" }],
      postActions: [{ type: "function", handler: record, name: "a_post" } as any],
      respondImmediately: false,
    });
  });

  const botStopsSpeaking = async () => {
    await mockWorker.on_frame_reached_downstream!(mockWorker, new BotStoppedSpeakingFrame());
  };

  test("test_failed_transition_keeps_the_previous_nodes_post_actions", async () => {
    const fail = async (_action: any, _flowManager: FlowManager) => {
      throw new Error("pre-action failed");
    };

    const broken: NodeConfig = {
      name: "b",
      taskMessages: [{ role: "developer", content: "b" }],
      preActions: [{ type: "fail", handler: fail } as any],
    };
    await expect(flowManager.setNodeFromConfig(broken)).rejects.toThrow(FlowError);

    expect(flowManager.currentNode).toBe("a");
    await botStopsSpeaking();
    expect(ran).toEqual(["a_post"]);
  });

  test("test_entered_node_drops_the_previous_nodes_post_actions", async () => {
    await flowManager.setNodeFromConfig({
      name: "b",
      taskMessages: [{ role: "developer", content: "b" }],
    });

    await botStopsSpeaking();
    expect(ran).toEqual([]);
  });
});
