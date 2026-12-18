// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_realtime_intermediate_results.py

/**
 * Realtime services deliver a tool's results as they are produced.
 *
 * A speech-to-speech provider takes one output per function call, so an
 * intermediate result — one reported with
 * `FunctionCallResultProperties({ isFinal: false })` while the call keeps
 * running — goes in beside the call rather than through it. Each service maps
 * that onto whatever second channel its provider offers, and onto what the
 * provider needs to be told about when to speak.
 *
 * This file lives in `@pipedog/aws` and runs the Nova Sonic cases. The other
 * providers' cases are `test.todo`: their services live in other packages
 * (`@pipedog/openai`, `@pipedog/google`) or are not ported yet (xAI Grok,
 * Inworld, Ultravox), and `@pipedog/aws` does not depend on any of them.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Event } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  FunctionCallResultFrame,
  FunctionCallResultProperties,
  LLMContextFrame,
  LLMMessagesAppendFrame,
} from "@pipedog/core/frames/frames";
import * as asyncToolMessages from "@pipedog/core/processors/aggregators/async_tool_messages";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { FrameDirection, FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import type { BidirectionalStream } from "../src/bidirectional_stream.ts";
import { AWSNovaSonicLLMService, type NovaSonicStreamClient } from "../src/nova_sonic/llm.ts";

const WEATHER = { temperature: 75 };

function _append(
  text = "Backend: On it.",
  options: { runLlm?: boolean; role?: string } = {},
): LLMMessagesAppendFrame {
  return new LLMMessagesAppendFrame({
    messages: [{ role: options.role ?? "developer", content: text } as never],
    runLlm: options.runLlm ?? true,
  });
}

function _result(
  callId = "call_1",
  options: { isFinal: boolean; runLlm?: boolean; result?: unknown },
): FunctionCallResultFrame {
  return new FunctionCallResultFrame({
    functionName: "delegate",
    toolCallId: callId,
    arguments: {},
    result: options.result !== undefined ? options.result : WEATHER,
    properties: new FunctionCallResultProperties({
      isFinal: options.isFinal,
      runLlm: options.runLlm ?? true,
    }),
  });
}

const OPENAI_PROTOCOL_CASES = [
  "test_an_intermediate_result_goes_in_beside_the_call",
  "test_a_final_result_answers_the_call",
  "test_a_result_for_a_call_the_api_lost_goes_in_as_a_message",
  "test_nothing_runs_the_model_until_the_aggregator_asks",
  "test_a_context_frame_from_downstream_records_rather_than_runs",
  "test_a_run_asked_for_during_a_response_waits_for_it_to_finish",
  "test_a_response_takes_in_what_was_delivered_before_it",
  "test_an_interruption_drops_a_run_that_was_waiting",
  "test_a_cancelled_call_is_settled",
  "test_an_appended_message_goes_in_as_an_item_and_runs_when_the_aggregator_asks",
  "test_an_appended_message_nobody_asks_about_runs_nothing",
  "test_nothing_is_appended_before_the_conversation_is_set_up",
  "test_the_context_scan_neither_errors_nor_resends",
];

describe("TestOpenAIRealtimeIntermediateResults", () => {
  for (const name of OPENAI_PROTOCOL_CASES) {
    test.todo(`${name} (pipecat.services.openai.realtime.llm lives in @pipedog/openai)`);
  }
});

describe("TestGrokRealtimeIntermediateResults", () => {
  for (const name of OPENAI_PROTOCOL_CASES) {
    test.todo(`${name} (pipecat.services.xai.realtime.llm is not ported)`);
  }
});

describe("TestInworldRealtimeIntermediateResults", () => {
  for (const name of [
    "test_it_declines_the_frontend_role",
    "test_it_says_it_takes_no_intermediate_results",
    "test_an_intermediate_result_is_dropped",
    "test_a_final_result_answers_the_call",
  ]) {
    test.todo(`${name} (ported in @pipedog/inworld's copy of this test)`);
  }
});

describe("TestGeminiLiveIntermediateResults", () => {
  for (const name of [
    "test_an_intermediate_result_keeps_the_call_open",
    "test_a_silent_result_asks_the_model_not_to_answer",
    "test_a_final_result_settles_the_call",
    "test_an_appended_message_goes_in_without_completing_the_turn",
    "test_the_aggregator_asking_to_run_completes_the_turn",
    "test_an_interruption_drops_a_reply_owed_for_appended_content",
    "test_without_a_context_an_append_starts_a_conversation",
    "test_a_model_without_non_blocking_tools_takes_no_intermediate_results",
  ]) {
    test.todo(`${name} (pipecat.services.google.gemini_live.llm lives in @pipedog/google)`);
  }
});

type Json = Record<string, any>;

/** A setup outside a pipeline, with the worker a function call reads its resources from. */
function _setup(): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    taskManager: new TaskManager(),
    pipelineWorker: { appResources: null, workerRunner: null } as never,
  });
}

/** Stands in for a Nova Sonic stream and records the events sent on it. */
class FakeBedrockStream implements BidirectionalStream {
  events: Json[] = [];
  readonly #closed = new Event<void>();

  async send(payload: Uint8Array): Promise<void> {
    this.events.push(JSON.parse(new TextDecoder().decode(payload)).event);
  }

  async receive(): Promise<Uint8Array | null> {
    await this.#closed.wait();
    return null;
  }

  async closeInput(): Promise<void> {}

  async close(): Promise<void> {
    this.#closed.set();
  }

  /** Each text sent, with whether it was interactive. */
  texts(): [string, boolean][] {
    const interactive = new Map<string, boolean>();
    const texts: [string, boolean][] = [];
    for (const event of this.events) {
      if ("contentStart" in event && event.contentStart.type === "TEXT") {
        interactive.set(event.contentStart.contentName, event.contentStart.interactive);
      } else if ("textInput" in event) {
        texts.push([event.textInput.content, interactive.get(event.textInput.contentName)!]);
      }
    }
    return texts;
  }

  toolResults(): Json[] {
    return this.events.filter((e) => "toolResult" in e).map((e) => e.toolResult);
  }
}

describe("TestNovaSonicIntermediateResults", () => {
  /** Nova Sonic takes them as text beside the call. */
  let stream: FakeBedrockStream;
  let service: AWSNovaSonicLLMService;
  let context: LLMContext;
  let setup: FrameProcessorSetup;

  beforeEach(async () => {
    stream = new FakeBedrockStream();
    const client: NovaSonicStreamClient = {
      invokeModelWithBidirectionalStream: async () => stream,
    };
    service = new AWSNovaSonicLLMService({
      secretAccessKey: "k",
      accessKeyId: "i",
      region: "r",
      clientFactory: () => client,
    });
    setup = _setup();
    await service.setup(setup);
  });

  afterEach(async () => {
    // Cancel the service's tasks rather than disconnect, which pauses for a
    // second to let the stream close.
    const taskManager = setup.taskManager;
    for (const task of taskManager.currentTasks()) {
      await taskManager.cancelTask(task);
    }
  });

  /** Hand the service its first context, which sets the session up. */
  async function setUpSession(): Promise<void> {
    context = new LLMContext();
    await service.processFrame(new LLMContextFrame({ context }), FrameDirection.DOWNSTREAM);
    stream.events.length = 0;
  }

  test("test_an_intermediate_result_goes_in_as_interactive_text", async () => {
    await setUpSession();
    await service.pushFrame(_result("call_1", { isFinal: false }));

    const texts = stream.texts();
    expect(texts.length).toBe(1);
    const [text, interactive] = texts[0] as [string, boolean];
    const payload = asyncToolMessages.parseMessage({ role: "developer", content: text });
    expect(payload).not.toBeNull();
    expect(payload?.kind).toBe("intermediate");
    expect(interactive).toBe(true);
    expect(stream.toolResults()).toEqual([]);
  });

  test("test_a_silent_result_goes_in_without_asking_for_a_reply", async () => {
    await setUpSession();
    await service.pushFrame(_result("call_1", { isFinal: false, runLlm: false }));

    const texts = stream.texts();
    expect(texts.length).toBe(1);
    expect((texts[0] as [string, boolean])[1]).toBe(false);
  });

  test("test_a_final_result_settles_the_call", async () => {
    await setUpSession();
    await service.pushFrame(_result("call_1", { isFinal: true }));

    expect(stream.texts()).toEqual([]);
    expect(stream.toolResults().length).toBe(1);
    expect(JSON.parse(stream.toolResults()[0]?.content)).toEqual(WEATHER);

    // Settled: the result, once the aggregator records it, isn't sent again.
    context.addMessage({ role: "tool", tool_call_id: "call_1", content: JSON.stringify(WEATHER) });
    await service.processFrame(new LLMContextFrame({ context }), FrameDirection.DOWNSTREAM);
    expect(stream.toolResults().length).toBe(1);
  });

  test("test_an_appended_message_goes_in_as_text_interactive_as_asked", async () => {
    await setUpSession();

    await service.processFrame(_append(), FrameDirection.DOWNSTREAM);
    await service.processFrame(
      _append("Backend (working): read_file()", { runLlm: false }),
      FrameDirection.DOWNSTREAM,
    );

    expect(stream.texts()).toEqual([
      ["Backend: On it.", true],
      ["Backend (working): read_file()", false],
    ]);
  });

  test("test_nothing_is_appended_before_the_session_is_set_up", async () => {
    await service.processFrame(_append(), FrameDirection.DOWNSTREAM);

    expect(stream.texts()).toEqual([]);
  });
});

describe("TestUltravoxIntermediateResults", () => {
  for (const name of [
    "test_it_declines_the_frontend_role",
    "test_an_intermediate_result_goes_in_as_text_to_speak_about",
    "test_a_silent_result_goes_in_as_context",
    "test_a_final_result_settles_the_call",
    "test_a_final_result_for_an_async_call_goes_in_as_text",
  ]) {
    test.todo(`${name} (ported in @pipedog/ultravox's copy of this test)`);
  }
});
