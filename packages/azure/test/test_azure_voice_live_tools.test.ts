// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_azure_voice_live_tools.py

/**
 * Tests for function calls in AzureVoiceLiveLLMService.
 *
 * Voice Live announces a call as a `function_call` item and sends its
 * arguments in `response.function_call_arguments.done`; the service runs the
 * call then. Results come back through the context, either as regular tool
 * messages or, for tools registered with `cancelOnInterruption: false`, as
 * async-tool messages.
 */

import { expect, test } from "bun:test";

import { FunctionCallsStartedFrame, LLMContextFrame } from "@pipedog/core/frames/frames";
import * as asyncToolMessages from "@pipedog/core/processors/aggregators/async_tool_messages";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import type { FunctionCallParams } from "@pipedog/core/services/llm_service";
import { pyJsonDumps } from "@pipedog/core/utils/py_json";

import { connected, type VoiceLive, voiceLiveService } from "./azure_voice_live_helpers.ts";

type Dict = Record<string, unknown>;

const CALL_ID = "call_1";

function _functionCallItem(name = "get_current_weather"): Dict {
  return {
    id: "item_call",
    object: "realtime.item",
    type: "function_call",
    status: "in_progress",
    call_id: CALL_ID,
    name,
    arguments: "",
  };
}

function _argumentsDone(name: string | null, callId: string = CALL_ID): Dict {
  return {
    type: "response.function_call_arguments.done",
    event_id: "event_args",
    response_id: "resp_1",
    item_id: "item_call",
    output_index: 0,
    call_id: callId,
    name,
    arguments: pyJsonDumps({ location: "Hyderabad", format: "celsius" }),
  };
}

/** Register `get_current_weather` and return the calls it gets. */
function _recordCalls(live: VoiceLive): FunctionCallParams[] {
  const calls: FunctionCallParams[] = [];

  async function getCurrentWeather(params: FunctionCallParams): Promise<void> {
    calls.push(params);
  }

  live.service.registerFunction("get_current_weather", getCurrentWeather);
  return calls;
}

async function _push(live: VoiceLive, context: LLMContext): Promise<void> {
  await live.send(new LLMContextFrame({ context }));
}

test.each([
  ["named", "get_current_weather"],
  ["name-from-item", null],
])(
  "test_a_function_call_runs_once_its_arguments_are_done[%s]",
  async (_id, nameInArgumentsEvent) => {
    // The call item is announced twice, by conversation.item.created and
    // response.output_item.added, and runs once.
    await connected(voiceLiveService(), {}, async (live) => {
      const calls = _recordCalls(live);
      await live.startConversation(new LLMContext());

      await live.socket.feed(
        { type: "conversation.item.created", event_id: "e1", item: _functionCallItem() },
        {
          type: "response.output_item.added",
          event_id: "e2",
          response_id: "resp_1",
          output_index: 0,
          item: _functionCallItem(),
        },
        _argumentsDone(nameInArgumentsEvent),
      );
      await live.waitFor(() => calls.length > 0);

      // The call is settled once it runs: repeated arguments run nothing more.
      await live.socket.feed(_argumentsDone(nameInArgumentsEvent));

      // One run, broadcast upstream and downstream.
      expect(live.ofTypes(FunctionCallsStartedFrame).length).toBe(2);
      expect(calls.length).toBe(1);
      expect(calls[0]!.functionName).toBe("get_current_weather");
      expect(calls[0]!.toolCallId).toBe(CALL_ID);
      expect(calls[0]!.arguments).toEqual({ location: "Hyderabad", format: "celsius" });
    });
  },
);

test("test_arguments_for_an_unannounced_call_run_nothing", async () => {
  await connected(voiceLiveService(), {}, async (live) => {
    const calls = _recordCalls(live);
    await live.startConversation(new LLMContext());

    await live.socket.feed(_argumentsDone("get_current_weather", "call_unknown"));

    expect(live.ofTypes(FunctionCallsStartedFrame)).toEqual([]);
    expect(calls).toEqual([]);
  });
});

test("test_a_tool_result_is_sent_and_answered", async () => {
  await connected(voiceLiveService(), {}, async (live) => {
    const context = new LLMContext();
    await live.startConversation(context);

    context.addMessage({ role: "tool", tool_call_id: CALL_ID, content: '{"temp": 24}' });
    await _push(live, context);

    expect(live.socket.toolOutputs()).toEqual([[CALL_ID, '{"temp": 24}']]);
    expect(live.socket.ofType("response.create").length).toBe(1);
  });
});

test("test_an_async_tool_final_result_is_sent_like_a_regular_one", async () => {
  // The started marker needs nothing sent: Voice Live is already waiting on the call.
  await connected(voiceLiveService(), {}, async (live) => {
    const context = new LLMContext({
      messages: [asyncToolMessages.buildStartedMessage(CALL_ID)],
    });
    await live.startConversation(context);

    await _push(live, context);
    expect(live.socket.toolOutputs()).toEqual([]);

    context.addMessage(asyncToolMessages.buildFinalResultMessage(CALL_ID, '{"temp": 24}'));
    await _push(live, context);
    await _push(live, context);

    expect(live.socket.toolOutputs()).toEqual([[CALL_ID, '{"temp": 24}']]);
    expect(live.socket.ofType("response.create").length).toBe(1);
    expect(live.errors).toEqual([]);
  });
});

test("test_an_async_tool_intermediate_result_is_dropped_with_an_error", async () => {
  // Voice Live has no channel for streamed results.
  await connected(voiceLiveService(), {}, async (live) => {
    const context = new LLMContext({
      messages: [asyncToolMessages.buildStartedMessage(CALL_ID)],
    });
    await live.startConversation(context);

    context.addMessage(
      asyncToolMessages.buildIntermediateResultMessage(CALL_ID, '{"progress": 50}'),
    );
    await _push(live, context);

    expect(live.socket.toolOutputs()).toEqual([]);
    expect(live.socket.ofType("response.create")).toEqual([]);
    expect(live.errors.length).toBe(1);
    expect(live.errors[0]!.error).toContain("streamed");
  });
});
