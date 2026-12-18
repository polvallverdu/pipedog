// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_function_call_cancel_pipeline.py

/** Function call cancellation across an LLM, an output transport and the aggregator. */

import { describe, expect, test } from "bun:test";

import { sleep } from "@pipedog/asyncio";

import {
  DataFrame,
  type Frame,
  FunctionCallCancelFrame,
  FunctionCallFromLLM,
  FunctionCallInProgressFrame,
  InterruptionFrame,
  OutputAudioRawFrame,
  type StartFrame,
} from "../src/frames/frames.ts";
import { Pipeline } from "../src/pipeline/pipeline.ts";
import { LLMContext } from "../src/processors/aggregators/llm_context.ts";
import { LLMAssistantAggregator } from "../src/processors/aggregators/llm_response_universal.ts";
import type { FrameDirection } from "../src/processors/frame_processor.ts";
import {
  type FunctionCallParams,
  LLMService,
  type LLMServiceOptions,
} from "../src/services/llm_service.ts";
import { LLMSettings } from "../src/services/settings.ts";
import { runTest, SleepFrame } from "../src/tests/utils.ts";
import { BaseOutputTransport } from "../src/transports/base_output.ts";
import { TransportParams } from "../src/transports/base_transport.ts";

const SAMPLE_RATE = 16000;

/** Makes the LLM below call its tool, as a response ending in a tool call would. */
class _CallToolFrame extends DataFrame {}

/** An LLM whose response, when asked, is one call to `slow_tool`. */
class _ToolCallingLLM extends LLMService {
  constructor(options: Omit<LLMServiceOptions, "settings"> = {}) {
    super({
      ...options,
      settings: new LLMSettings({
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
      }),
    });
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (frame instanceof _CallToolFrame) {
      await this.runFunctionCalls([
        new FunctionCallFromLLM({
          functionName: "slow_tool",
          toolCallId: "call_1",
          arguments: {},
          context: new LLMContext(),
        }),
      ]);
    } else {
      await this.pushFrame(frame, direction);
    }
  }
}

/** An output transport that plays audio in real time, as network transports do. */
class _PacedOutputTransport extends BaseOutputTransport {
  override async start(frame: StartFrame): Promise<void> {
    await super.start(frame);
    await this.setTransportReady(frame);
  }

  override async writeFrame(frame: Frame): Promise<boolean> {
    if (frame instanceof OutputAudioRawFrame) {
      await sleep(frame.audio.length / (frame.sampleRate * 2));
    }
    return true;
  }
}

/** Records the order in which a call's cancel and in-progress frames arrive. */
class _ArrivalRecorder extends LLMAssistantAggregator {
  arrivals: (typeof Frame)[] = [];

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    if (frame instanceof FunctionCallCancelFrame || frame instanceof FunctionCallInProgressFrame) {
      this.arrivals.push(frame.constructor as typeof Frame);
    }
    await super.processFrame(frame, direction);
  }
}

/** Bot speech, in 100 ms chunks, for the output transport to play. */
function _speech(seconds = 1.0): OutputAudioRawFrame[] {
  const chunk = new Uint8Array(Math.floor((SAMPLE_RATE * 2) / 10));
  return Array.from(
    { length: Math.round(seconds * 10) },
    () => new OutputAudioRawFrame({ audio: chunk, sampleRate: SAMPLE_RATE, numChannels: 1 }),
  );
}

function _transport(): _PacedOutputTransport {
  return new _PacedOutputTransport(
    new TransportParams({ audioOutEnabled: true, audioOutSampleRate: SAMPLE_RATE }),
  );
}

function _toolResults(context: LLMContext): Record<string, string> {
  const results: Record<string, string> = {};
  for (const m of context.messages as unknown as Record<string, unknown>[]) {
    if (m.role === "tool") {
      results[m.tool_call_id as string] = m.content as string;
    }
  }
  return results;
}

describe("TestFunctionCallCancelPipeline", () => {
  test("test_cancel_overtaking_in_progress_frame_does_not_leave_call_in_progress", async () => {
    // The user interrupts while the speech before a tool call still plays.
    //
    // The call's in-progress frame waits behind that speech in the output
    // transport, while its cancel, a system frame, goes straight through. The
    // in-progress frame is uninterruptible, so it reaches the aggregator after
    // the cancel, and must not leave the call in progress.
    const llm = new _ToolCallingLLM();

    const slowTool = async (params: FunctionCallParams) => {
      await sleep(10);
      await params.resultCallback({ ok: true });
    };

    llm.registerFunction("slow_tool", slowTool);

    const context = new LLMContext();
    const aggregator = new _ArrivalRecorder(context);

    // One second of speech, then the tool call, interrupted while it plays.
    const framesToSend = [
      ..._speech(),
      new _CallToolFrame(),
      new SleepFrame({ sleep: 0.3 }),
      new InterruptionFrame(),
      new SleepFrame({ sleep: 0.5 }),
    ];

    await runTest(new Pipeline([llm, _transport(), aggregator]), { framesToSend });

    expect(aggregator.arrivals).toEqual([FunctionCallCancelFrame, FunctionCallInProgressFrame]);
    expect(aggregator.hasFunctionCallsInProgress).toBe(false);
    expect(_toolResults(context)).toEqual({ call_1: "CANCELLED" });
  });

  test("test_timeout_during_the_speech_before_a_call_is_recorded", async () => {
    // A call that times out while the speech before it plays is recorded as cancelled.
    //
    // Its cancel overtakes its in-progress frame, so the call is settled once
    // that frame lands, and the LLM sees that it timed out.
    const llm = new _ToolCallingLLM({ functionCallTimeoutSecs: 0.2 });

    const slowTool = async (params: FunctionCallParams) => {
      await sleep(10);
      await params.resultCallback({ ok: true });
    };

    llm.registerFunction("slow_tool", slowTool);

    const context = new LLMContext();
    const aggregator = new _ArrivalRecorder(context);
    const framesToSend = [..._speech(), new _CallToolFrame(), new SleepFrame({ sleep: 1.5 })];

    await runTest(new Pipeline([llm, _transport(), aggregator]), { framesToSend });

    expect(aggregator.arrivals).toEqual([FunctionCallCancelFrame, FunctionCallInProgressFrame]);
    expect(aggregator.hasFunctionCallsInProgress).toBe(false);
    expect(_toolResults(context)).toEqual({ call_1: "CANCELLED" });
  });

  test("test_interruption_keeps_the_result_of_a_call_still_cleaning_up", async () => {
    // A call that already replied keeps its result when the user interrupts.
    //
    // The handler is still running after its result, and the result waits
    // behind the speech before the call when the user interrupts that speech.
    const llm = new _ToolCallingLLM();

    const slowTool = async (params: FunctionCallParams) => {
      await params.resultCallback({ answer: 42 });
      await sleep(10);
    };

    llm.registerFunction("slow_tool", slowTool);

    const context = new LLMContext();
    const aggregator = new _ArrivalRecorder(context);
    const framesToSend = [
      ..._speech(),
      new _CallToolFrame(),
      new SleepFrame({ sleep: 0.3 }),
      new InterruptionFrame(),
      new SleepFrame({ sleep: 1.0 }),
    ];

    await runTest(new Pipeline([llm, _transport(), aggregator]), { framesToSend });

    expect(aggregator.arrivals).toEqual([FunctionCallInProgressFrame]);
    expect(aggregator.hasFunctionCallsInProgress).toBe(false);
    expect(_toolResults(context)).toEqual({ call_1: '{"answer": 42}' });
  });

  test("test_interruption_keeps_the_result_queued_behind_the_call_s_speech", async () => {
    // A call that spoke, then replied, keeps its result when that speech is interrupted.
    const llm = new _ToolCallingLLM();

    const speakingTool = async (params: FunctionCallParams) => {
      for (const frame of _speech()) {
        await params.llm.pushFrame(frame);
      }
      await params.resultCallback({ answer: 42 });
      await sleep(10);
    };

    llm.registerFunction("slow_tool", speakingTool);

    const context = new LLMContext();
    const aggregator = new _ArrivalRecorder(context);
    const framesToSend = [
      new _CallToolFrame(),
      new SleepFrame({ sleep: 0.3 }),
      new InterruptionFrame(),
      new SleepFrame({ sleep: 1.0 }),
    ];

    await runTest(new Pipeline([llm, _transport(), aggregator]), { framesToSend });

    expect(aggregator.arrivals).toEqual([FunctionCallInProgressFrame]);
    expect(aggregator.hasFunctionCallsInProgress).toBe(false);
    expect(_toolResults(context)).toEqual({ call_1: '{"answer": 42}' });
  });
});
