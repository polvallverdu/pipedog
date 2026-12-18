// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_openai_responses_websocket.py

/**
 * Tests for the WebSocket variant of OpenAIResponsesLLMService.
 *
 * PORTING NOTES:
 * - Upstream patches `websocket_connect` and `AsyncOpenAI`; here the fakes of
 *   `openai_responses_helpers.ts` replace `_websocketConnect` and `_createClient`.
 * - Upstream patches the `logger` of `pipecat.services.llm_service` and of the responses
 *   module. Here the shared logger is spied on, and the calls are filtered to the messages
 *   under test, since the pipeline logs through the same logger.
 * - `ConnectionClosedError(None, None)` is core's `ConnectionClosedError(null, "")`;
 *   `ConnectionRefusedError` is a plain `Error`.
 * - `pytest.mark.parametrize` becomes a loop over the cases, one test each, named with the
 *   case's id in brackets.
 */

import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  type Frame,
  type FunctionCallFromLLM,
  InterruptionFrame,
  LLMContextFrame,
  LLMMessagesAppendFrame,
  LLMThoughtEndFrame,
  LLMThoughtStartFrame,
  LLMThoughtTextFrame,
  LLMUpdateSettingsFrame,
} from "@pipedog/core/frames/frames";
import type { LLMTokenUsage } from "@pipedog/core/metrics/metrics";
import { LLMContext, LLMSpecificMessage } from "@pipedog/core/processors/aggregators/llm_context";
import { ConnectionClosedError } from "@pipedog/core/services/websocket_service";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { logger } from "@pipedog/core/utils/logger";
import { OpenAIResponsesLLMAdapter } from "../src/open_ai_responses_adapter.ts";
import { OpenAIResponsesLLMService } from "../src/responses/llm.ts";
import {
  errors,
  FakeResponsesWebsocket,
  fakeResponsesClient,
  fakeResponsesWebsocket,
  functionCalls,
  texts,
  tokenUsage,
  usageMetricsParams,
} from "./openai_responses_helpers.ts";

type Dict = Record<string, any>;

afterEach(() => {
  mock.restore();
});

/** `patch("...logger")`: silence the logger's level methods and record their calls. */
function patchLogger() {
  return {
    debug: spyOn(logger, "debug").mockImplementation(() => {}),
    info: spyOn(logger, "info").mockImplementation(() => {}),
    warning: spyOn(logger, "warning").mockImplementation(() => {}),
    error: spyOn(logger, "error").mockImplementation(() => {}),
  };
}

type Spy = ReturnType<typeof patchLogger>["info"];

/** The messages logged so far. */
function messagesOf(spy: Spy): string[] {
  return spy.mock.calls.map((call: any[]) => String(call[0]));
}

/** The messages about thinking defaults, which `llm_service` logs. */
function thinkingMessagesOf(spy: Spy): string[] {
  return messagesOf(spy).filter((m) => /thinking[ _]default/.test(m));
}

function _service(options: Dict = {}): OpenAIResponsesLLMService & Dict {
  return new OpenAIResponsesLLMService({ apiKey: "test-key", ...options }) as any;
}

function _user(text: string): Dict {
  return { role: "user", content: text };
}

function _assistant(text: string): Dict {
  return { role: "assistant", content: text };
}

function _toolCall(callId: string): Dict {
  return {
    role: "assistant",
    tool_calls: [
      {
        id: callId,
        type: "function",
        function: { name: "get_weather", arguments: "{}" },
      },
    ],
  };
}

function _toolResult(callId: string): Dict {
  return { role: "tool", tool_call_id: callId, content: "sunny" };
}

/** A reasoning item kept in the context, as the service appends it. */
function _reasoning(itemId: string): LLMSpecificMessage {
  return new OpenAIResponsesLLMAdapter().createLlmSpecificMessage({
    type: "reasoning",
    id: itemId,
    summary: [],
    encrypted_content: "ENC",
  });
}

function _turn(...messages: unknown[]): LLMContextFrame {
  return new LLMContextFrame({ context: new LLMContext({ messages: [...messages] as any }) });
}

/** An inference interrupted while it waits for its response. */
function _interrupted(...messages: unknown[]): Frame[] {
  return [_turn(...messages), new SleepFrame({ sleep: 0.1 }), new InterruptionFrame()];
}

// Server events. Those without a lane (stream_id) go on the lane of the request they answer.

function _onLane(event: Dict, lane: string | null): Dict {
  return lane ? { ...event, stream_id: lane } : event;
}

function _created(responseId: string): Dict {
  return { type: "response.created", response: { id: responseId } };
}

function _delta(text: string, lane: string | null = null): Dict {
  return _onLane({ type: "response.output_text.delta", delta: text }, lane);
}

function _completed(
  responseId: string,
  output: Dict[] = [],
  lane: string | null = null,
  usage: Dict | null = null,
): Dict {
  const response: Dict = { id: responseId, model: "gpt-4.1", output: [...output] };
  if (usage !== null) {
    response["usage"] = usage;
  }
  return _onLane({ type: "response.completed", response }, lane);
}

function _error(code: string, message: string, lane: string | null = null): Dict {
  return _onLane({ type: "error", error: { code, message } }, lane);
}

function _outputMessage(text: string): Dict {
  return {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text }],
  };
}

function _outputCall(callId: string): Dict {
  return {
    type: "function_call",
    id: "fc_1",
    call_id: callId,
    name: "get_weather",
    arguments: '{"location": "SF"}',
  };
}

/** The events of a response that answers with the given text. */
function _answer(responseId: string, text: string): Dict[] {
  return [_delta(text), _completed(responseId, [_outputMessage(text)])];
}

function _usage(
  counts: {
    input?: number;
    output?: number;
    total?: number;
    inputDetails?: Dict;
    reasoning?: number;
  } = {},
): Dict {
  return {
    input_tokens: counts.input ?? 0,
    output_tokens: counts.output ?? 0,
    total_tokens: counts.total ?? 0,
    input_tokens_details: counts.inputDetails ?? { cached_tokens: 0 },
    output_tokens_details: { reasoning_tokens: counts.reasoning ?? 0 },
  };
}

/** What a run pushed, and the connections it opened. */
class _Run {
  constructor(
    readonly down: Frame[],
    readonly up: Frame[],
    readonly connections: FakeResponsesWebsocket[],
  ) {}

  get requests(): Dict[] {
    return this.connections.flatMap((connection) => connection.requests);
  }

  get errors(): string[] {
    return errors(this.up);
  }

  get texts(): string[] {
    return texts(this.down);
  }

  get usage(): LLMTokenUsage[] {
    return tokenUsage(this.down);
  }

  get functionCalls(): FunctionCallFromLLM[] {
    return functionCalls(this.down);
  }
}

/** Run the service through the given frames over fake connections. */
async function _run(
  service: Dict,
  frames: Frame[],
  ...connections: (FakeResponsesWebsocket | Error)[]
): Promise<_Run> {
  return await fakeResponsesWebsocket(connections, async (opened) => {
    const [down, up] = await runTest(service as any, {
      framesToSend: frames,
      pipelineParams: usageMetricsParams(),
    });
    return new _Run(down, up, opened);
  });
}

/**
 * Run one inference per reply, each continuing the previous one's conversation.
 *
 * The context holds `answer <i>` as the reply to the inference numbered i.
 */
async function _respond(...replies: unknown[][]): Promise<_Run> {
  let messages: unknown[] = [_user("hi")];
  const frames: Frame[] = [];
  for (let i = 0; i < replies.length; i++) {
    frames.push(_turn(...messages));
    messages = [...messages, _assistant(`answer ${i}`), _user(`more ${i}`)];
  }
  return await _run(_service(), frames, new FakeResponsesWebsocket(...replies));
}

// ---------------------------------------------------------------------------
// previous_response_id optimization
// ---------------------------------------------------------------------------

describe("TestIncrementalContext", () => {
  test("test_first_request_sends_full_context", async () => {
    const run = await _run(
      _service(),
      [_turn(_user("hi"))],
      new FakeResponsesWebsocket(_answer("resp_1", "hello")),
    );

    expect(run.requests.length).toBe(1);
    const request = run.requests[0]!;
    expect(request["type"]).toBe("response.create");
    expect(request["input"]).toEqual([_user("hi")]);
    expect("previous_response_id" in request).toBe(false);
  });

  const cases: [string, Dict[], unknown[], Dict[] | null][] = [
    [
      "text message matched by its text",
      [_outputMessage("Hello!")],
      [_assistant("Hello!"), _user("how are you?")],
      [_user("how are you?")],
    ],
    [
      "function call matched by its call id",
      [_outputCall("call_1")],
      [_toolCall("call_1"), _toolResult("call_1")],
      [{ type: "function_call_output", call_id: "call_1", output: "sunny" }],
    ],
    [
      "text and function call",
      [_outputMessage("Let me check."), _outputCall("call_1")],
      [_assistant("Let me check."), _toolCall("call_1"), _toolResult("call_1")],
      [{ type: "function_call_output", call_id: "call_1", output: "sunny" }],
    ],
    [
      "reasoning matched by its id",
      [{ type: "reasoning", id: "rs_1", encrypted_content: "ENC" }],
      [_reasoning("rs_1"), _user("next")],
      [_user("next")],
    ],
    ["no output", [], [_user("more")], [_user("more")]],
    ["role mismatch", [{ type: "message", role: "assistant", content: [] }], [_user("hi")], null],
    [
      "text mismatch",
      [_outputMessage("Hello!")],
      [_assistant("Something completely different")],
      null,
    ],
    [
      "output stored differently",
      [_outputMessage("hello")],
      [{ role: "developer", content: "something unexpected" }, _user("how are you?")],
      null,
    ],
    [
      "call id mismatch",
      [_outputCall("call_1")],
      [_toolCall("call_999"), _toolResult("call_999")],
      null,
    ],
    [
      "fewer items than the output",
      [_outputMessage("hi"), _outputCall("call_1")],
      [_assistant("hi")],
      null,
    ],
    [
      "unknown output type",
      [{ type: "unknown_thing", data: "something" }],
      [_assistant("hi")],
      null,
    ],
    ["reasoning id mismatch", [{ type: "reasoning", id: "rs_1" }], [_reasoning("rs_2")], null],
  ];

  for (const [id, firstOutput, laterMessages, newInput] of cases) {
    // The next request sends only the items after the previous response's
    // output, when the context starts with what was sent and that output.
    // Otherwise it sends the full context. `newInput` null means the full
    // context.
    test(`test_next_request_continues_from_the_previous_response[${id}]`, async () => {
      const first = [_user("hi")];
      const run = await _run(
        _service(),
        [_turn(...first), _turn(...first, ...laterMessages)],
        new FakeResponsesWebsocket([_completed("resp_1", firstOutput)], _answer("resp_2", "ok")),
      );

      const request = run.requests[1]!;
      if (newInput === null) {
        expect("previous_response_id" in request).toBe(false);
        expect(request["input"].length).toBe(first.length + laterMessages.length);
      } else {
        expect(request["previous_response_id"]).toBe("resp_1");
        expect(request["input"]).toEqual(newInput);
      }
    });
  }

  test("test_changed_history_sends_full_context", async () => {
    const later = [_user("different"), _assistant("hello")];
    const run = await _run(
      _service(),
      [_turn(_user("hi")), _turn(...later)],
      new FakeResponsesWebsocket(_answer("resp_1", "hello"), _answer("resp_2", "ok")),
    );

    const request = run.requests[1]!;
    expect("previous_response_id" in request).toBe(false);
    expect(request["input"]).toEqual(later);
  });

  test("test_key_order_does_not_change_what_was_sent", async () => {
    // A provider item kept in the context matches whatever order its keys are in.
    const adapter = new OpenAIResponsesLLMAdapter();
    const sent = adapter.createLlmSpecificMessage({ type: "message", role: "user", content: "hi" });
    const reordered = adapter.createLlmSpecificMessage({
      content: "hi",
      role: "user",
      type: "message",
    });
    const run = await _run(
      _service(),
      [_turn(sent), _turn(reordered, _user("more"))],
      new FakeResponsesWebsocket([_completed("resp_1", [])], _answer("resp_2", "ok")),
    );

    const request = run.requests[1]!;
    expect(request["previous_response_id"]).toBe("resp_1");
    expect(request["input"]).toEqual([_user("more")]);
  });

  test("test_unchanged_context_sends_full_context", async () => {
    // A context no longer than the previous request's has nothing new to send.
    const run = await _run(
      _service(),
      [_turn(_user("hi")), _turn(_user("hi"))],
      new FakeResponsesWebsocket(_answer("resp_1", "hello"), _answer("resp_2", "ok")),
    );

    expect("previous_response_id" in run.requests[1]!).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Response events: text and usage
// ---------------------------------------------------------------------------

describe("TestResponseEventsText", () => {
  test("test_text_deltas_pushed", async () => {
    const run = await _respond([
      _delta("Hello"),
      _delta(" world"),
      _completed("resp_1", [], null, _usage({ input: 10, output: 5, total: 15 })),
    ]);

    expect(run.texts).toEqual(["Hello", " world"]);
  });

  test("test_token_usage_metrics", async () => {
    const run = await _respond([
      _completed(
        "resp_1",
        [],
        null,
        _usage({
          input: 100,
          output: 50,
          total: 150,
          inputDetails: { cached_tokens: 20, cache_write_tokens: 30 },
          reasoning: 10,
        }),
      ),
    ]);

    expect(run.usage.length).toBe(1);
    const tokens = run.usage[0]!;
    expect(tokens.promptTokens).toBe(100);
    expect(tokens.completionTokens).toBe(50);
    expect(tokens.totalTokens).toBe(150);
    expect(tokens.cacheReadInputTokens).toBe(20);
    // Both cache buckets sit inside input_tokens, so the totals stay as sent.
    expect(tokens.cacheCreationInputTokens).toBe(30);
    expect(tokens.reasoningTokens).toBe(10);
  });

  test("test_token_usage_metrics_without_a_cache_write_count", async () => {
    // A server without prompt caching omits the field entirely.
    const run = await _respond([
      _completed("resp_1", [], null, _usage({ input: 100, output: 50, total: 150 })),
    ]);

    expect(run.usage.length).toBe(1);
    expect(run.usage[0]!.cacheCreationInputTokens).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Response events: function calls
// ---------------------------------------------------------------------------

describe("TestResponseEventsFunctionCalls", () => {
  test("test_function_call_sequence", async () => {
    const run = await _respond([
      {
        type: "response.output_item.added",
        item: { type: "function_call", id: "fc_1", name: "get_weather", call_id: "call_1" },
      },
      { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: '{"loc' },
      { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: 'ation": "SF"}' },
      {
        type: "response.function_call_arguments.done",
        item_id: "fc_1",
        arguments: '{"location": "SF"}',
      },
      {
        type: "response.output_item.done",
        item: {
          type: "function_call",
          id: "fc_1",
          name: "get_weather",
          call_id: "call_1",
          arguments: '{"location": "SF"}',
        },
      },
      _completed("resp_1"),
    ]);

    expect(run.functionCalls.length).toBe(1);
    const call = run.functionCalls[0]!;
    expect(call.functionName).toBe("get_weather");
    expect(call.toolCallId).toBe("call_1");
    expect(call.arguments).toEqual({ location: "SF" });
  });
});

// ---------------------------------------------------------------------------
// Response events: errors
// ---------------------------------------------------------------------------

describe("TestResponseEventsErrors", () => {
  test("test_response_incomplete_reports_reason_and_usage", async () => {
    const run = await _respond([
      {
        type: "response.incomplete",
        response: {
          id: "resp_1",
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          usage: _usage({ input: 12, output: 50, total: 62 }),
        },
      },
    ]);

    expect(run.errors.length).toBe(1);
    expect(run.errors[0]).toContain("max_output_tokens");
    expect(run.usage.length).toBe(1);
    const tokens = run.usage[0]!;
    expect(tokens.promptTokens).toBe(12);
    expect(tokens.completionTokens).toBe(50);
  });

  test("test_response_failed_pushes_error", async () => {
    const run = await _respond([
      {
        type: "response.failed",
        response: {
          id: "resp_1",
          status: "failed",
          error: { code: "server_error", message: "The model failed to respond" },
        },
      },
    ]);

    expect(run.errors.length).toBe(1);
    expect(run.errors[0]).toContain("The model failed to respond");
  });

  test("test_response_incomplete_pushes_error", async () => {
    const run = await _respond([
      {
        type: "response.incomplete",
        response: { id: "resp_1", incomplete_details: null },
      },
    ]);

    expect(run.errors.length).toBe(1);
  });

  test("test_previous_response_not_found_retries_with_full_context", async () => {
    const run = await _run(
      _service(),
      [_turn(_user("hi")), _turn(_user("hi"), _assistant("Hello"), _user("go"))],
      new FakeResponsesWebsocket(
        _answer("resp_1", "Hello"),
        [_error("previous_response_not_found", "Previous response with id 'resp_1' not found.")],
        _answer("resp_2", "fine"),
      ),
    );

    expect(run.connections.length).toBe(1);
    const [incremental, retry] = run.requests.slice(1) as [Dict, Dict];
    expect(incremental["previous_response_id"]).toBe("resp_1");
    expect("previous_response_id" in retry).toBe(false);
    expect(retry["input"].length).toBe(3);
    expect(run.texts).toEqual(["Hello", "fine"]);
    expect(run.errors).toEqual([]);
  });

  test("test_connection_limit_reached_reconnects_and_retries_with_full_context", async () => {
    const first = new FakeResponsesWebsocket(
      _answer("resp_1", "Hello"),
      [_error("websocket_connection_limit_reached", "Connection limit reached.")],
      // Would answer a retry sent on this connection.
      _answer("resp_2", "same connection"),
    );
    const second = new FakeResponsesWebsocket(_answer("resp_2", "fine"));
    const run = await _run(
      _service(),
      [_turn(_user("hi")), _turn(_user("hi"), _assistant("Hello"), _user("go"))],
      first,
      second,
    );

    expect(run.connections).toEqual([first, second]);
    expect(first.closed).toBe(true);
    expect(first.requests[1]!["previous_response_id"]).toBe("resp_1");
    expect(second.requests.length).toBe(1);
    const retry = second.requests[0]!;
    expect("previous_response_id" in retry).toBe(false);
    expect(retry["input"].length).toBe(3);
    expect(run.texts).toEqual(["Hello", "fine"]);
  });

  test("test_generic_error_pushes_error", async () => {
    const run = await _respond([_error("server_error", "Internal server error")]);

    expect(run.errors.length).toBe(1);
    expect(run.errors[0]).toContain("Internal server error");
  });
});

describe("TestResponseEventsEmpty", () => {
  // A response that completes with no text and no function call is reported.

  async function _respondEmpty(...replies: unknown[][]): Promise<[_Run, string[]]> {
    const logs = patchLogger();
    let run: _Run;
    let warnings: string[];
    try {
      run = await _respond(...replies);
    } finally {
      // mockRestore() clears the recorded calls, so copy them first.
      warnings = messagesOf(logs.warning).filter(
        (m) => m.startsWith("OpenAIResponsesLLMService#") && m.includes("no text or function call"),
      );
      mock.restore();
    }
    return [run, warnings];
  }

  function _completedWith(output: Dict[]): Dict {
    return {
      type: "response.completed",
      response: { id: "resp_1", model: "gpt-5.4-mini", output },
    };
  }

  test("test_reasoning_only_response_pushes_error", async () => {
    const [run, warnings] = await _respondEmpty(_answer("resp_0", "answer 0"), [
      _completedWith([{ type: "reasoning", id: "rs_1", summary: [] }]),
    ]);

    expect(run.errors.length).toBe(1);
    expect(run.errors[0]).toContain("resp_1");
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("['reasoning']");
    expect(warnings[0]).toContain("incremental: True");
  });

  test("test_refusal_is_named_in_the_warning", async () => {
    const [run, warnings] = await _respondEmpty([
      _completedWith([
        {
          type: "message",
          role: "assistant",
          content: [{ type: "refusal", refusal: "I can't help with that." }],
        },
      ]),
    ]);

    expect(run.errors.length).toBe(1);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("['message[refusal]']");
    expect(warnings[0]).toContain("incremental: False");
  });

  test("test_whitespace_only_text_pushes_error", async () => {
    const [run] = await _respondEmpty([_delta(" \n"), _completedWith([])]);

    expect(run.errors.length).toBe(1);
  });

  test("test_text_response_pushes_no_error", async () => {
    const [run, warnings] = await _respondEmpty([_delta("Hello"), _completedWith([])]);

    expect(run.errors).toEqual([]);
    expect(warnings).toEqual([]);
  });

  test("test_function_call_only_response_pushes_no_error", async () => {
    const call = {
      type: "function_call",
      id: "fc_1",
      name: "end_session",
      call_id: "call_1",
      arguments: "{}",
    };
    const [run] = await _respondEmpty([
      { type: "response.output_item.added", item: { ...call, arguments: "" } },
      { type: "response.output_item.done", item: call },
      _completedWith([call]),
    ]);

    expect(run.errors).toEqual([]);
    expect(run.functionCalls.map((fc) => fc.functionName)).toEqual(["end_session"]);
  });
});

// ---------------------------------------------------------------------------
// Response lanes
// ---------------------------------------------------------------------------

describe("TestResponseLanes", () => {
  test("test_next_response_does_not_wait_for_an_abandoned_one", async () => {
    // A cancelled response is abandoned on its lane; the next goes out at
    // once on another, continuing from the last completed response, and the
    // abandoned response's events are discarded.
    const first = [_user("hi")];
    const later = [...first, _assistant("Hello"), _user("go")];
    const last = [...later, _assistant("fresh"), _user("more")];
    const connection = new FakeResponsesWebsocket(
      [_created("resp_1"), ..._answer("resp_1", "Hello")],
      [_created("resp_2")],
      [
        _delta("stale", "lane-1"),
        _created("resp_3"),
        _completed("resp_2", [_outputMessage("stale")], "lane-1"),
        ..._answer("resp_3", "fresh"),
      ],
      _answer("resp_4", "done"),
    );

    const run = await _run(
      _service(),
      [_turn(...first), ..._interrupted(...later), _turn(...later), _turn(...last)],
      connection,
    );

    const requests = run.requests;
    expect(requests.map((r) => r["type"])).toEqual(Array(4).fill("response.create"));
    expect(requests.map((r) => r["stream_id"])).toEqual(["lane-0", "lane-1", "lane-2", "lane-0"]);
    expect(requests[2]!["previous_response_id"]).toBe("resp_1");
    expect(requests[3]!["previous_response_id"]).toBe("resp_3");
    expect(run.texts).toEqual(["Hello", "fresh", "done"]);
  });

  test("test_responses_alternate_lanes", async () => {
    // Each response goes on a lane other than the previous response's.
    const run = await _respond(
      _answer("resp_1", "answer 0"),
      _answer("resp_2", "answer 1"),
      _answer("resp_3", "answer 2"),
    );

    const requests = run.requests;
    expect(requests.map((r) => r["stream_id"])).toEqual(["lane-0", "lane-1", "lane-0"]);
    expect(requests.map((r) => r["previous_response_id"] ?? null)).toEqual([
      null,
      "resp_1",
      "resp_2",
    ]);
  });

  test("test_cancellation_keeps_the_connection", async () => {
    // A cancelled response is abandoned on its lane, with no request to
    // the server, and the connection is kept.
    const connection = new FakeResponsesWebsocket([], _answer("resp_2", "Hello"));

    const run = await _run(
      _service(),
      [..._interrupted(_user("hi")), _turn(_user("hi"))],
      connection,
    );

    expect(run.connections).toEqual([connection]);
    expect(connection.sent.map((m) => m["type"])).toEqual(Array(2).fill("response.create"));
    expect(connection.requests.map((r) => r["stream_id"])).toEqual(["lane-0", "lane-1"]);
    expect(run.texts).toEqual(["Hello"]);
  });

  test("test_an_abandoned_responses_error_is_not_reported", async () => {
    // An abandoned response's events are discarded, and its last one frees its lane.
    const connection = new FakeResponsesWebsocket(
      [],
      [_error("server_error", "stale", "lane-0"), ..._answer("resp_1", "Hello")],
      _answer("resp_2", "again"),
    );
    const later = [_user("hi"), _assistant("Hello"), _user("go")];

    const run = await _run(
      _service(),
      [..._interrupted(_user("hi")), _turn(_user("hi")), _turn(...later)],
      connection,
    );

    expect(run.errors).toEqual([]);
    expect(connection.requests.map((r) => r["stream_id"])).toEqual(["lane-0", "lane-1", "lane-0"]);
  });

  test("test_every_lane_taken_reconnects", async () => {
    // With every lane holding an abandoned response or the previous
    // response, the connection is closed, which ends the abandoned ones.
    const later = [_user("hi"), _assistant("Hello"), _user("go")];
    // The last reply would answer a request sent on the first connection.
    const first = new FakeResponsesWebsocket(
      _answer("resp_1", "Hello"),
      ...Array.from({ length: 15 }, () => [] as unknown[]),
      _answer("resp_2", "same connection"),
    );
    const second = new FakeResponsesWebsocket(_answer("resp_2", "fine"));
    const abandoned = Array.from({ length: 15 }, () => _interrupted(...later)).flat();

    const run = await _run(
      _service(),
      [_turn(_user("hi")), ...abandoned, _turn(...later)],
      first,
      second,
    );

    expect(first.requests.map((r) => r["stream_id"])).toEqual(
      Array.from({ length: 16 }, (_, i) => `lane-${i}`),
    );
    expect(run.connections).toEqual([first, second]);
    expect(first.closed).toBe(true);
    expect(second.requests.length).toBe(1);
    const request = second.requests[0]!;
    expect(request["stream_id"]).toBe("lane-0");
    expect("previous_response_id" in request).toBe(false);
  }, 30000);
});

// ---------------------------------------------------------------------------
// Connection lifecycle
// ---------------------------------------------------------------------------

describe("TestConnectionLifecycle", () => {
  test("test_connects_with_the_api_key", async () => {
    const run = await _run(_service(), [], new FakeResponsesWebsocket());

    expect(run.connections.length).toBe(1);
    const connection = run.connections[0]!;
    expect(connection.uri).toBe("wss://api.openai.com/v1/responses");
    expect(connection.headers).toEqual({ Authorization: "Bearer test-key" });
  });

  test("test_dropped_connection_reconnects_and_retries_with_full_context", async () => {
    const first = new FakeResponsesWebsocket(_answer("resp_1", "Hello"), [
      new ConnectionClosedError(null, ""),
    ]);
    const second = new FakeResponsesWebsocket(_answer("resp_2", "fine"));
    const run = await _run(
      _service(),
      [_turn(_user("hi")), _turn(_user("hi"), _assistant("Hello"), _user("go"))],
      first,
      second,
    );

    expect(run.connections).toEqual([first, second]);
    expect(first.closed).toBe(true);
    expect(second.requests.length).toBe(1);
    const retry = second.requests[0]!;
    expect("previous_response_id" in retry).toBe(false);
    expect(retry["input"].length).toBe(3);
    expect(run.texts).toEqual(["Hello", "fine"]);
  });

  test("test_inference_fails_when_no_connection_can_be_established", async () => {
    const service = _service({ reconnectBackoffMinWait: 0.01, reconnectBackoffMaxWait: 0.01 });
    const refused = Array.from({ length: 10 }, () => new Error("refused"));

    const run = await _run(service, [_turn(_user("hi"))], ...refused);

    expect(run.connections).toEqual([]);
    expect(run.errors.some((e) => e.includes("failed to establish WebSocket connection"))).toBe(
      true,
    );
  });
});

describe("TestReasoningConfig", () => {
  test("test_config_accepts_object", () => {
    const c = new OpenAIResponsesLLMService.ReasoningConfig({
      effort: "high",
      summary: "detailed",
    });
    expect(c.effort).toBe("high");
    expect(c.summary).toBe("detailed");
  });

  test("test_config_forward_compat_effort", () => {
    // Forward compat: an unknown effort string passes through (`| str`).
    const c = new OpenAIResponsesLLMService.ReasoningConfig({ effort: "ultra" });
    expect(c.effort).toBe("ultra");
  });
});

/** The requests of `count` out-of-band inferences run with the given settings. */
async function _requests(settings: Dict | null = null, count = 1): Promise<Dict[]> {
  const [client, service] = fakeResponsesClient(
    Array.from({ length: count }, () => ({ output_text: "ok" })),
    (c) => [c, _service(settings === null ? {} : { settings })] as const,
  );
  for (let i = 0; i < count; i++) {
    await (service as Dict).runInference(new LLMContext({ messages: [_user("hi")] as any }));
  }
  return client.requests as Dict[];
}

/** The request of one out-of-band inference run with the given settings. */
async function _params(settings: Dict | null = null): Promise<Dict> {
  const requests = await _requests(settings);
  expect(requests.length).toBe(1);
  return requests[0]!;
}

describe("TestReasoningParams", () => {
  const Settings = OpenAIResponsesLLMService.Settings;
  const ReasoningConfig = OpenAIResponsesLLMService.ReasoningConfig;

  test("test_default_model_gets_no_reasoning", async () => {
    // The default model (gpt-4.1) does not reason, so no reasoning param is set.
    const params = await _params();
    expect("reasoning" in params).toBe(false);
    expect("include" in params).toBe(false);
  });

  test("test_original_gpt_5_gets_minimal", async () => {
    // The original gpt-5 models reason before most replies and reject "none".
    for (const model of ["gpt-5", "gpt-5-mini", "gpt-5-nano", "gpt-5-2025-08-07"]) {
      const params = await _params(new Settings({ model }));
      expect(params["reasoning"], model).toEqual({ effort: "minimal" });
      expect("include" in params).toBe(false);
    }
  });

  test("test_later_models_get_none", async () => {
    // From gpt-5.1 on, most models can skip reasoning entirely.
    for (const model of ["gpt-5.1", "gpt-5.4-mini", "gpt-5.5", "gpt-5.6-sol", "gpt-6-luna"]) {
      const params = await _params(new Settings({ model }));
      expect(params["reasoning"], model).toEqual({ effort: "none" });
      expect("include" in params).toBe(false);
    }
  });

  test("test_models_that_must_reason_get_their_lowest_effort", async () => {
    // Models that reject "none" get the lowest effort they accept.
    for (const [model, effort] of [
      ["gpt-6-astra", "low"],
      ["gpt-6.1-sol", "low"],
      ["gpt-6.2-sol-healthcare", "low"],
      ["o3", "low"],
      ["gpt-5.5-pro", "medium"],
      ["gpt-5-pro", "high"],
    ] as const) {
      const params = await _params(new Settings({ model }));
      expect(params["reasoning"], model).toEqual({ effort });
    }
  });

  test("test_unlisted_models_run_at_openais_default", async () => {
    // Only listed models get an effort, so a model is never sent one it rejects.
    for (const model of ["gpt-6.2", "gpt-5-codex", "gpt-4.1", "gpt-5-chat-latest"]) {
      const params = await _params(new Settings({ model }));
      expect("reasoning" in params, model).toBe(false);
    }
  });

  test("test_reasoning_in_extra_replaces_the_default", async () => {
    // Reasoning passed through extra wins over the lowest-effort default.
    const params = await _params(
      new Settings({ model: "gpt-5-mini", extra: { reasoning: { effort: "low" } } }),
    );
    expect(params["reasoning"]).toEqual({ effort: "low" });
  });

  test("test_the_applied_default_is_logged_once_per_model", async () => {
    // The developer learns what Pipecat sent, and when to change it, once per model.
    const service = _service({ settings: new Settings({ model: "gpt-5-mini" }) });
    const frames = [
      _turn(_user("hi")),
      _turn(_user("hi")),
      new LLMUpdateSettingsFrame({ delta: new Settings({ model: "gpt-5-nano" }) }),
      _turn(_user("hi")),
    ];
    const connection = new FakeResponsesWebsocket(
      ...Array.from({ length: 3 }, (_, i) => _answer(`resp_${i}`, "ok")),
    );
    const logs = patchLogger();
    await _run(service, frames, connection);
    const messages = [...messagesOf(logs.info), ...messagesOf(logs.warning)].filter((m) =>
      m.includes("thinking default"),
    );
    expect(messages.length).toBe(2);
    expect(messages[0]).toContain("to gpt-5-mini,");
    expect(messages[0]).toContain("multistep reasoning");
    expect(messages[0]).toContain("set `reasoning` in OpenAIResponsesLLMService.Settings");
    expect(messages[1]).toContain("to gpt-5-nano,");
    expect(connection.requests.map((r) => r["reasoning"])).toEqual(
      Array(3).fill({ effort: "minimal" }),
    );
  });

  test("test_an_unlisted_reasoning_model_is_warned_about_once", async () => {
    // A reasoning model without a default may reason before replying, so the developer hears.
    const settings = new Settings({ model: "gpt-6.2" });
    const logs = patchLogger();
    await _requests(settings, 2);
    expect(thinkingMessagesOf(logs.info)).toEqual([]);
    const warnings = thinkingMessagesOf(logs.warning);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("no thinking default for gpt-6.2");
  });

  test("test_nothing_is_logged_for_a_model_that_doesnt_reason", async () => {
    // Models without reasoning have no latency to recover.
    for (const model of ["gpt-4.1", "gpt-5-chat-latest", "my-azure-deployment"]) {
      const logs = patchLogger();
      await _params(new Settings({ model }));
      expect(thinkingMessagesOf(logs.info)).toEqual([]);
      expect(thinkingMessagesOf(logs.warning)).toEqual([]);
      mock.restore();
    }
  });

  test("test_nothing_is_logged_when_reasoning_is_configured", async () => {
    // An explicit setting is the developer's choice, and needs no comment.
    const settings = new Settings({
      model: "gpt-6.2",
      reasoning: new ReasoningConfig({ effort: "low" }),
    });
    const logs = patchLogger();
    await _params(settings);
    expect(thinkingMessagesOf(logs.info)).toEqual([]);
    expect(thinkingMessagesOf(logs.warning)).toEqual([]);
  });

  test("test_use_provider_thinking_default_runs_at_openais_default", async () => {
    // The setting sends no default and logs the reason at DEBUG.
    const settings = new Settings({ model: "gpt-5.5", useProviderThinkingDefault: true });
    const logs = patchLogger();
    const requests = await _requests(settings, 2);
    expect("reasoning" in requests[0]!).toBe(false);
    const debug = thinkingMessagesOf(logs.debug);
    expect(debug.length).toBe(1);
    expect(debug[0]).toContain("use_provider_thinking_default is set, so gpt-5.5 runs");
    expect(thinkingMessagesOf(logs.info)).toEqual([]);
    expect(thinkingMessagesOf(logs.warning)).toEqual([]);
  });

  test("test_use_provider_thinking_default_on_a_model_that_doesnt_reason_logs_nothing", async () => {
    // A model without reasoning has no default to skip.
    const settings = new Settings({ model: "gpt-4.1", useProviderThinkingDefault: true });
    const logs = patchLogger();
    await _params(settings);
    expect(thinkingMessagesOf(logs.debug)).toEqual([]);
    expect(thinkingMessagesOf(logs.info)).toEqual([]);
    expect(thinkingMessagesOf(logs.warning)).toEqual([]);
  });

  test("test_gpt_6_1_sol_explicit_effort_honored", async () => {
    // An explicit effort on gpt-6.1-sol reaches the request unchanged.
    const params = await _params(
      new Settings({
        model: "gpt-6.1-sol",
        reasoning: new ReasoningConfig({ effort: "low" }),
      }),
    );
    expect(params["reasoning"]).toEqual({ effort: "low" });
    expect(params["include"]).toEqual(["reasoning.encrypted_content"]);
  });

  test("test_gpt5_chat_variant_left_untouched", async () => {
    // The non-reasoning gpt-5-chat variant is excluded from the default-off logic.
    const params = await _params(new Settings({ model: "gpt-5-chat-latest" }));
    expect("reasoning" in params).toBe(false);
  });

  test("test_explicit_reasoning_overrides_default", async () => {
    // An explicit config is honored as-is (not replaced by the none default).
    const params = await _params(
      new Settings({
        model: "gpt-5.5",
        reasoning: new ReasoningConfig({ effort: "high", summary: "auto" }),
      }),
    );
    expect(params["reasoning"]).toEqual({ effort: "high", summary: "auto" });
    expect(params["include"]).toEqual(["reasoning.encrypted_content"]);
  });

  test("test_reasoning_mode_is_passed_through", async () => {
    // `mode` reaches the request alongside `effort`.
    const params = await _params(
      new Settings({
        model: "gpt-5.6-sol",
        reasoning: new ReasoningConfig({ effort: "low", mode: "pro" }),
      }),
    );
    expect(params["reasoning"]).toEqual({ effort: "low", mode: "pro" });
  });

  test("test_empty_reasoning_config_falls_back_to_default", async () => {
    // An all-unset config is treated as unconfigured.
    const params = await _params(
      new Settings({ model: "gpt-5-mini", reasoning: new ReasoningConfig() }),
    );
    expect(params["reasoning"]).toEqual({ effort: "minimal" });
    expect("include" in params).toBe(false);
  });
});

describe("TestModelSupportsReasoning", () => {
  // Whether a model reasons decides what the service says about its reasoning.
  //
  // A model that can reason gets a note when it runs at OpenAI's default, and
  // one known not to reason gets an error when reasoning is configured for it.
  // An unrecognized model gets neither.

  /** Whether the model is said to reason, and whether it is said not to. */
  async function _logs(model: string): Promise<[boolean, boolean]> {
    const logs = patchLogger();
    await _params(
      new OpenAIResponsesLLMService.Settings({ model, useProviderThinkingDefault: true }),
    );
    await _params(
      new OpenAIResponsesLLMService.Settings({
        model,
        reasoning: new OpenAIResponsesLLMService.ReasoningConfig({ effort: "high" }),
      }),
    );
    const reasons = messagesOf(logs.debug).some((m) =>
      m.includes("use_provider_thinking_default is set"),
    );
    const doesNotReason = messagesOf(logs.error).some((m) =>
      m.includes("does not support reasoning"),
    );
    mock.restore();
    return [reasons, doesNotReason];
  }

  test("test_reasoning_capable_models", async () => {
    // The o-series and the mainline gpt series from gpt-5 onward reason.
    for (const model of [
      "gpt-5",
      "gpt-5.4",
      "gpt-5.5",
      "gpt-6",
      "gpt-7.1",
      "o1",
      "o3",
      "o4-mini",
    ]) {
      expect(await _logs(model), model).toEqual([true, false]);
    }
  });

  test("test_known_non_reasoning_models", async () => {
    // gpt-4.x and earlier, plus the gpt-5-chat variant, don't reason.
    for (const model of [
      "gpt-4.1",
      "gpt-4o",
      "gpt-4-turbo",
      "gpt-3.5-turbo",
      "gpt-5-chat-latest",
    ]) {
      expect(await _logs(model), model).toEqual([false, true]);
    }
  });

  test("test_unrecognized_models_are_unknown", async () => {
    // An unrecognized model is left alone either way.
    for (const model of ["some-custom-model", "llama-3", "mistral-large"]) {
      expect(await _logs(model), model).toEqual([false, false]);
    }
  });
});

describe("TestReasoningUnsupportedWarning", () => {
  // Reasoning configured on a model that can't use it should log a clear error.

  async function _errors(model: string, count = 1): Promise<string[]> {
    const settings = new OpenAIResponsesLLMService.Settings({
      model,
      reasoning: new OpenAIResponsesLLMService.ReasoningConfig({ effort: "high" }),
    });
    const logs = patchLogger();
    await _requests(settings, count);
    return messagesOf(logs.error).filter((m) => m.startsWith("OpenAIResponsesLLMService#"));
  }

  test("test_warns_on_known_non_reasoning_model", async () => {
    const messages = await _errors("gpt-4.1");
    expect(messages.length).toBe(1);
    expect(messages[0]).toContain("does not support reasoning");
  });

  test("test_warns_once_per_model", async () => {
    expect((await _errors("gpt-4.1", 2)).length).toBe(1);
  });

  test("test_no_warning_on_reasoning_capable_model", async () => {
    expect(await _errors("gpt-5.5")).toEqual([]);
  });

  test("test_no_warning_on_unrecognized_model", async () => {
    // We can't be sure an unrecognized model lacks reasoning, so stay quiet.
    expect(await _errors("some-custom-model")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Response events: reasoning
// ---------------------------------------------------------------------------

describe("TestResponseEventsReasoning", () => {
  test("test_summary_streamed_and_reasoning_item_persisted", async () => {
    const run = await _respond([
      { type: "response.output_item.added", item: { type: "reasoning", id: "rs_1" } },
      { type: "response.reasoning_summary_text.delta", delta: "Think" },
      { type: "response.reasoning_summary_text.delta", delta: "ing..." },
      {
        type: "response.output_item.done",
        item: {
          type: "reasoning",
          id: "rs_1",
          summary: [{ type: "summary_text", text: "Thinking..." }],
          encrypted_content: "ENCRYPTED",
        },
      },
      _completed("resp_1"),
    ]);

    const pushed = run.down;
    // Thought frames bracket the streamed summary: start, text, text, end.
    expect(pushed.filter((f) => f instanceof LLMThoughtStartFrame).length).toBe(1);
    expect(
      pushed
        .filter((f): f is LLMThoughtTextFrame => f instanceof LLMThoughtTextFrame)
        .map((f) => f.text),
    ).toEqual(["Think", "ing..."]);
    expect(pushed.filter((f) => f instanceof LLMThoughtEndFrame).length).toBe(1);

    // The reasoning item is persisted for round-tripping, with its encrypted
    // content, via an LLMMessagesAppendFrame.
    const appendFrames = pushed.filter(
      (f): f is LLMMessagesAppendFrame => f instanceof LLMMessagesAppendFrame,
    );
    expect(appendFrames.length).toBe(1);
    const messages = appendFrames[0]!.messages;
    expect(messages.length).toBe(1);
    const stored = messages[0]!;
    expect(stored).toBeInstanceOf(LLMSpecificMessage);
    expect((stored as LLMSpecificMessage).message).toEqual({
      type: "reasoning",
      id: "rs_1",
      summary: [{ type: "summary_text", text: "Thinking..." }],
      encrypted_content: "ENCRYPTED",
    });
  });

  test("test_reasoning_without_encrypted_content_not_persisted", async () => {
    // No encrypted content (e.g. effort='none') -> nothing to round-trip.
    const run = await _respond([
      {
        type: "response.output_item.done",
        item: { type: "reasoning", id: "rs_1", summary: [] },
      },
      _completed("resp_1"),
    ]);

    expect(run.down.filter((f) => f instanceof LLMMessagesAppendFrame)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// retry_on_timeout
// ---------------------------------------------------------------------------

describe("TestRetryOnTimeout", () => {
  test("test_silent_response_is_retried_on_a_new_connection", async () => {
    // The first connection answers too late, and would answer a retry sent on it.
    const first = new FakeResponsesWebsocket(
      [0.5, ..._answer("resp_0", "late")],
      _answer("resp_0", "same connection"),
    );
    const second = new FakeResponsesWebsocket(_answer("resp_1", "hi"));
    const service = _service({ retryOnTimeout: true, retryTimeoutSecs: 0.05 });

    const run = await _run(service, [_turn(_user("hi"))], first, second);

    expect(run.connections).toEqual([first, second]);
    expect(first.closed).toBe(true);
    expect(first.requests.length).toBe(1);
    expect(second.requests.length).toBe(1);
    expect(run.texts).toEqual(["hi"]);
  });

  test("test_response_created_alone_does_not_close_the_window", async () => {
    // An acknowledged-but-silent response is exactly what retrying is for.
    const first = new FakeResponsesWebsocket([
      _created("resp_1"),
      0.5,
      ..._answer("resp_1", "late"),
    ]);
    const second = new FakeResponsesWebsocket(_answer("resp_2", "hi"));
    const service = _service({ retryOnTimeout: true, retryTimeoutSecs: 0.05 });

    const run = await _run(service, [_turn(_user("hi"))], first, second);

    expect(run.connections).toEqual([first, second]);
    expect(run.texts).toEqual(["hi"]);
  });

  test("test_no_timeout_when_not_requested", async () => {
    const service = _service({ retryTimeoutSecs: 0.05 });

    const run = await _run(
      service,
      [_turn(_user("hi"))],
      new FakeResponsesWebsocket([0.1, ..._answer("resp_1", "hi")]),
    );

    expect(run.requests.length).toBe(1);
    expect(run.texts).toEqual(["hi"]);
  });

  test("test_first_output_makes_the_wait_unbounded", async () => {
    // Once content is downstream, a stall must not abandon the response.
    const service = _service({ retryOnTimeout: true, retryTimeoutSecs: 0.05 });

    const run = await _run(
      service,
      [_turn(_user("hi"))],
      // The stall is longer than the timeout.
      new FakeResponsesWebsocket([_delta("hi"), 0.15, _completed("resp_1")]),
      new FakeResponsesWebsocket(_answer("resp_2", "retried")),
    );

    expect(run.requests.length).toBe(1);
    expect(run.texts).toEqual(["hi"]);
  });

  test("test_timeout_reconnects_and_retries_with_full_context", async () => {
    const later = [_user("hi"), _assistant("Hello"), _user("go")];
    // The last reply would answer a retry sent on the first connection.
    const first = new FakeResponsesWebsocket(
      _answer("resp_1", "Hello"),
      [],
      _answer("resp_2", "same connection"),
    );
    // The retry outlives the timeout: only the first attempt is bounded.
    const second = new FakeResponsesWebsocket([0.1, ..._answer("resp_2", "fine")]);
    const service = _service({ retryOnTimeout: true, retryTimeoutSecs: 0.05 });

    const run = await _run(service, [_turn(_user("hi")), _turn(...later)], first, second);

    expect(first.requests[1]!["previous_response_id"]).toBe("resp_1");
    expect(second.requests.length).toBe(1);
    const retry = second.requests[0]!;
    expect("previous_response_id" in retry).toBe(false);
    expect(retry["input"]).toEqual(later);
    expect(run.texts).toEqual(["Hello", "fine"]);
  });
});
