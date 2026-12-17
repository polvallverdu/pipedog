// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_llm_worker.py

import { describe, expect, test } from "bun:test";

import { Event, gather, sleep, timeout, waitFor } from "@pipedog/asyncio";
import { type Frame, FunctionCallFromLLM, LLMMessagesAppendFrame } from "../src/frames/frames.ts";
import {
  PipelineParams,
  PipelineWorker,
  type PipelineWorkerOptions,
} from "../src/pipeline/worker.ts";
import { LLMContext } from "../src/processors/aggregators/llm_context.ts";
import type { FrameDirection } from "../src/processors/frame_processor.ts";
import { type FunctionCallParams, LLMService } from "../src/services/llm_service.ts";
import { LLMSettings } from "../src/services/settings.ts";
import { LLMContextWorker } from "../src/workers/llm/llm_context_worker.ts";
import { LLMWorker } from "../src/workers/llm/llm_worker.ts";
import { tool } from "../src/workers/llm/tool_decorator.ts";
import { WorkerRunner } from "../src/workers/runner.ts";

/** Stands in for Python's ValueError. */
class ValueError extends Error {}

/** Records the messages frames that reach it, and forwards every frame. */
class _RecordingLLM extends LLMService {
  appended: LLMMessagesAppendFrame[] = [];

  constructor() {
    super({
      settings: new LLMSettings({
        model: "test",
        systemInstruction: null,
        temperature: null,
        maxTokens: null,
        topP: null,
        topK: null,
        frequencyPenalty: null,
        presencePenalty: null,
        seed: null,
        filterIncompleteUserTurns: false,
        userTurnCompletionConfig: null,
      }),
    });
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (frame instanceof LLMMessagesAppendFrame) {
      this.appended.push(frame);
    }
    await this.pushFrame(frame, direction);
  }
}

type ToolHandler = (params: FunctionCallParams) => Promise<void>;

/** A worker whose two tools run the handlers the test gives them. */
class _ToolWorker extends LLMWorker {
  handlers: Record<string, ToolHandler> = {};

  constructor(name: string) {
    super({ name, llm: new _RecordingLLM() });
  }

  get appended(): LLMMessagesAppendFrame[] {
    return (this.llm as _RecordingLLM).appended;
  }

  /** Run the first handler. */
  async first(params: FunctionCallParams): Promise<void> {
    await (this.handlers.first as ToolHandler)(params);
  }

  /** Run the second handler. */
  async second(params: FunctionCallParams): Promise<void> {
    await (this.handlers.second as ToolHandler)(params);
  }

  static {
    // biome-ignore lint/complexity/noThisInStatic: decorates this class's own methods.
    tool(this.prototype.first);
    // biome-ignore lint/complexity/noThisInStatic: decorates this class's own methods.
    tool(this.prototype.second);
  }
}

function _makeFrame(content: string, runLlm = true): LLMMessagesAppendFrame {
  return new LLMMessagesAppendFrame({ messages: [{ role: "user", content }], runLlm });
}

/** Have the worker's LLM call one of its tools, as a model response would. */
async function _call(worker: _ToolWorker, name: string, toolCallId = "call_1"): Promise<void> {
  await worker.llm.runFunctionCalls([
    new FunctionCallFromLLM({
      context: new LLMContext(),
      toolCallId,
      functionName: name,
      arguments: {},
    }),
  ]);
}

/** Wait for a condition to hold. */
async function _until(condition: () => boolean, timeoutSecs = 5.0): Promise<void> {
  await timeout(timeoutSecs, async () => {
    while (!condition()) {
      await sleep(0.01);
    }
  });
}

/** Run the workers under a runner and `body` once their pipelines have started. */
async function _run(workers: _ToolWorker[], body: () => Promise<void>): Promise<void> {
  const runner = new WorkerRunner({ handleSigint: false });
  await runner.addWorkers(...workers);
  const started = workers.map(() => new Event());
  workers.forEach((worker, i) => {
    const event = started[i] as Event;
    worker.addEventHandler("on_pipeline_started", async () => event.set());
  });

  const runBody = async (): Promise<void> => {
    try {
      for (const event of started) {
        await event.wait();
      }
      await body();
    } finally {
      // A failed assertion can leave a tool blocked on its gate.
      for (const worker of workers) {
        await worker.llm.cancelFunctionCalls({ reason: "test over" });
      }
      await runner.cancel();
    }
  };

  await waitFor(
    () =>
      gather(
        () => runner.run(),
        () => runBody(),
      ),
    15,
  );
}

describe("TestToolCallTracking", () => {
  test("test_tool_call_active_initially_false", async () => {
    const worker = new _ToolWorker("worker");
    expect(worker.toolCallActive).toBe(false);
  });

  test("test_tool_call_active_during_execution", async () => {
    // tool_call_active is True while a tool is running.
    const worker = new _ToolWorker("worker");
    const observed: boolean[] = [];
    const done = new Event();

    worker.handlers.first = async (_params) => {
      observed.push(worker.toolCallActive);
      done.set();
    };

    await _run([worker], async () => {
      await _call(worker, "first");
      await done.wait();
      await _until(() => !worker.toolCallActive);
    });

    expect(observed).toEqual([true]);
    expect(worker.toolCallActive).toBe(false);
  });

  test("test_queue_frame_delivers_immediately_when_idle", async () => {
    // queue_frame delivers immediately when no tools are in-flight.
    const worker = new _ToolWorker("worker");
    const frame = _makeFrame("hello");

    await _run([worker], async () => {
      await worker.queueFrame(frame);
      await worker.flushPipeline();
    });

    expect(worker.appended).toEqual([frame]);
  });

  test("test_queue_frame_defers_a_frame_the_tool_queued", async () => {
    // A frame queued from inside a tool handler is held until the tool finishes.
    const worker = new _ToolWorker("worker");
    const frame = _makeFrame("deferred");
    const queued = new Event();
    const gate = new Event();

    worker.handlers.first = async (_params) => {
      await worker.queueFrame(frame);
      queued.set();
      await gate.wait();
    };

    await _run([worker], async () => {
      await _call(worker, "first");
      await queued.wait();
      await worker.flushPipeline();
      expect(worker.appended).toEqual([]);

      gate.set();
      await _until(() => worker.appended.length === 1 && worker.appended[0] === frame);
    });
  });

  test("test_a_tool_does_not_defer_on_another_worker", async () => {
    // Only the worker running the tool holds what its handler queues.
    //
    // A handler can reach another worker, and that worker would never
    // release a frame it held, since it has no tool of its own to finish.
    const worker = new _ToolWorker("worker");
    const other = new _ToolWorker("other");
    const frame = _makeFrame("for the other worker");
    const queued = new Event();
    const gate = new Event();

    worker.handlers.first = async (_params) => {
      await other.queueFrame(frame);
      queued.set();
      await gate.wait();
    };

    await _run([worker, other], async () => {
      await _call(worker, "first");
      await queued.wait();
      await other.flushPipeline();
      expect(other.appended).toEqual([frame]);
      gate.set();
    });
  });

  test("test_queue_frame_does_not_defer_traffic_from_elsewhere", async () => {
    // A tool running does not hold back frames from other sources.
    //
    // Bus traffic and the worker's own lifecycle frames arrive on other
    // tasks, outside the handler's context, and must not be caught by a
    // tool that happens to be running.
    const worker = new _ToolWorker("worker");
    const running = new Event();
    const gate = new Event();

    worker.handlers.first = async (_params) => {
      running.set();
      await gate.wait();
    };
    const frame = _makeFrame("from elsewhere");

    await _run([worker], async () => {
      await _call(worker, "first");
      await running.wait();
      expect(worker.toolCallActive).toBe(true);

      await worker.queueFrame(frame);
      await worker.flushPipeline();
      expect(worker.appended).toEqual([frame]);
      gate.set();
    });
  });

  test("test_concurrent_tools_flush_only_when_all_done", async () => {
    // With two parallel tools, flush happens only when the last one completes.
    const worker = new _ToolWorker("worker");
    const frame = _makeFrame("queued");
    const runningA = new Event();
    const runningB = new Event();
    const gateA = new Event();
    const gateB = new Event();

    worker.handlers.first = async (_params) => {
      await worker.queueFrame(frame);
      runningA.set();
      await gateA.wait();
    };
    worker.handlers.second = async (_params) => {
      runningB.set();
      await gateB.wait();
    };

    await _run([worker], async () => {
      await _call(worker, "first", "call_a");
      await _call(worker, "second", "call_b");
      await runningA.wait();
      await runningB.wait();

      // The first tool finishes, and the frame stays held for the second.
      gateA.set();
      await _until(() => worker.llm.runningFunctionCalls().length === 1);
      await worker.flushPipeline();
      expect(worker.toolCallActive).toBe(true);
      expect(worker.appended).toEqual([]);

      gateB.set();
      await _until(() => worker.appended.length === 1 && worker.appended[0] === frame);
      expect(worker.toolCallActive).toBe(false);
    });
  });

  test("test_queue_frame_preserves_frame_attributes", async () => {
    // Frame attributes like run_llm are preserved through defer and flush.
    const worker = new _ToolWorker("worker");
    const frame = _makeFrame("no inference", false);

    worker.handlers.first = async (_params) => {
      await worker.queueFrame(frame);
    };

    await _run([worker], async () => {
      await _call(worker, "first");
      await _until(() => worker.appended.length === 1);
    });

    expect(worker.appended[0]).toBe(frame);
    expect(worker.appended[0]?.runLlm).toBe(false);
  });

  test("test_multiple_deferred_frames_flush_in_order", async () => {
    // Multiple deferred frames are delivered in FIFO order.
    const worker = new _ToolWorker("worker");
    const frameA = _makeFrame("first", false);
    const frameB = _makeFrame("second", true);
    const gate = new Event();

    worker.handlers.first = async (_params) => {
      await worker.queueFrame(frameA);
      await worker.queueFrame(frameB);
      await gate.wait();
    };

    await _run([worker], async () => {
      await _call(worker, "first");
      gate.set();
      await _until(() => worker.appended.length === 2);
    });

    expect(worker.appended).toEqual([frameA, frameB]);
    expect(worker.appended[0]).toBe(frameA);
    expect(worker.appended[1]).toBe(frameB);
  });

  test("test_tool_error_still_decrements_and_flushes", async () => {
    // If a tool raises, the tool is no longer active and its held frames flush.
    const worker = new _ToolWorker("worker");
    const frame = _makeFrame("recover");

    worker.handlers.first = async (_params) => {
      await worker.queueFrame(frame);
      throw new ValueError("boom");
    };

    await _run([worker], async () => {
      await _call(worker, "first");
      await _until(() => worker.appended.length === 1 && worker.appended[0] === frame);
    });

    expect(worker.toolCallActive).toBe(false);
  });
});

/**
 * The options a worker passes to the PipelineWorker constructor.
 *
 * Python patches `PipelineWorker.__init__`; here the class a worker's
 * `super()` call reaches is swapped for a recording subclass for the duration
 * of `build`.
 */
function _pipelineWorkerArguments(build: () => PipelineWorker): PipelineWorkerOptions {
  const calls: PipelineWorkerOptions[] = [];
  class RecordingPipelineWorker extends PipelineWorker {
    constructor(...args: ConstructorParameters<typeof PipelineWorker>) {
      calls.push((args[1] ?? {}) as PipelineWorkerOptions);
      super(...args);
    }
  }
  const original = Object.getPrototypeOf(LLMWorker);
  Object.setPrototypeOf(LLMWorker, RecordingPipelineWorker);
  try {
    build();
  } finally {
    Object.setPrototypeOf(LLMWorker, original);
  }
  const last = calls[calls.length - 1];
  if (!last) throw new Error("PipelineWorker constructor was not called");
  return last;
}

describe("TestPipelineWorkerArguments", () => {
  test("test_defaults", () => {
    const args = _pipelineWorkerArguments(
      () => new LLMWorker({ name: "worker", llm: new _RecordingLLM() }),
    );
    expect(args.idleTimeoutSecs).toBeNull();
    const params = args.params as PipelineParams;
    expect(params.enableMetrics).toBe(true);
    expect(params.enableUsageMetrics).toBe(true);
  });

  test("test_forwards_pipeline_worker_arguments", () => {
    const args = _pipelineWorkerArguments(
      () =>
        new LLMWorker({
          name: "worker",
          llm: new _RecordingLLM(),
          conversationId: "conversation-1",
          additionalSpanAttributes: { tenant: "acme" },
        }),
    );
    expect(args.conversationId).toBe("conversation-1");
    expect(args.additionalSpanAttributes).toEqual({ tenant: "acme" });
  });

  test("test_caller_params_and_idle_timeout_replace_defaults", () => {
    const params = new PipelineParams({ enableMetrics: false });
    const worker = new LLMWorker({
      name: "worker",
      llm: new _RecordingLLM(),
      params,
      idleTimeoutSecs: 30,
    });
    expect(worker.params).toBe(params);
    const args = _pipelineWorkerArguments(
      () =>
        new LLMWorker({
          name: "worker",
          llm: new _RecordingLLM(),
          params,
          idleTimeoutSecs: 30,
        }),
    );
    expect(args.idleTimeoutSecs).toBe(30);
  });

  test("test_context_worker_forwards_pipeline_worker_arguments", () => {
    const args = _pipelineWorkerArguments(
      () =>
        new LLMContextWorker({
          name: "worker",
          llm: new _RecordingLLM(),
          conversationId: "conversation-1",
          idleTimeoutSecs: 30,
        }),
    );
    expect(args.conversationId).toBe("conversation-1");
    expect(args.idleTimeoutSecs).toBe(30);
    expect((args.params as PipelineParams).enableMetrics).toBe(true);
  });
});
