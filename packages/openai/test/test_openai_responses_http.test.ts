// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_openai_responses_http.py

/**
 * Tests for the HTTP variant of OpenAIResponsesHttpLLMService.
 *
 * PORTING NOTES:
 * - Upstream patches `AsyncOpenAI` while the service is built; here `_createClient` is
 *   replaced by `fakeResponsesClient` (see `openai_responses_helpers.ts`).
 * - SDK event objects are plain objects, and upstream's `MagicMock` responses are
 *   plain objects too.
 * - `test_disabled_by_default` reads the service's retry fields; an options object has
 *   no signature to inspect.
 * - `ErrorFrame.fatal` (deprecated upstream) is not ported.
 */

import { describe, expect, spyOn, test } from "bun:test";

import { sleep } from "@pipedog/asyncio";
import {
  ErrorFrame,
  type Frame,
  type FunctionCallFromLLM,
  LLMContextFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMMessagesAppendFrame,
  LLMServiceMetadataFrame,
  LLMThoughtEndFrame,
  LLMThoughtStartFrame,
  LLMThoughtTextFrame,
} from "@pipedog/core/frames/frames";
import type { LLMTokenUsage } from "@pipedog/core/metrics/metrics";
import { LLMContext, LLMSpecificMessage } from "@pipedog/core/processors/aggregators/llm_context";
import { runTest } from "@pipedog/core/tests/utils";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { logger } from "@pipedog/core/utils/logger";
import { APIConnectionTimeoutError, BadRequestError } from "openai";

import { OpenAIResponsesHttpLLMService } from "../src/responses/llm.ts";
import {
  errors,
  FakeEventStream,
  type FakeReply,
  type FakeResponsesClient,
  fakeResponsesClient,
  functionCalls,
  texts,
  tokenUsage,
  usageMetricsParams,
} from "./openai_responses_helpers.ts";

type Dict = Record<string, any>;

function _service(options: Dict = {}): OpenAIResponsesHttpLLMService & Dict {
  return new OpenAIResponsesHttpLLMService({ apiKey: "test-key", ...options }) as any;
}

function _contextFrame(): LLMContextFrame {
  return new LLMContextFrame({
    context: new LLMContext({ messages: [{ role: "user", content: "hi" }] }),
  });
}

/** What one inference pushed, and the requests the fake client received. */
class _Run {
  constructor(
    readonly down: Frame[],
    readonly up: Frame[],
    readonly client: FakeResponsesClient,
  ) {}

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

/** Run one inference, answering its requests with the given replies. */
async function _run(replies: FakeReply[], options: Dict = {}): Promise<_Run> {
  const [client, service] = fakeResponsesClient(replies, (c) => [c, _service(options)] as const);
  const [down, up] = await runTest(service, {
    framesToSend: [_contextFrame()],
    pipelineParams: usageMetricsParams(),
  });
  return new _Run(down, up, client);
}

/** Build a response.completed event carrying the given usage and output. */
function _completedEvent(usage: Dict | null, output: Dict[] = []): Dict {
  return {
    type: "response.completed",
    response: { id: "resp_1", usage, model: "gpt-4.1", output: [...output] },
  };
}

/** A reply that streams the given events after stalling for a while. */
function _stalled(seconds: number, events: Dict[]): FakeReply {
  return async (_params: Dict) => {
    await sleep(seconds);
    return new FakeEventStream(events);
  };
}

/** Build a response.failed event whose response carries the given error object. */
function _failedEvent(error: Dict | null, usage: Dict | null = null): Dict {
  return { type: "response.failed", response: { error, usage } };
}

/** Build a response.incomplete event carrying the given incomplete_details. */
function _incompleteEvent(incompleteDetails: Dict | null, usage: Dict | null = null): Dict {
  return {
    type: "response.incomplete",
    response: { incomplete_details: incompleteDetails, usage },
  };
}

/** Build a top-level error event with the given message. */
function _errorEvent(message: string): Dict {
  return { type: "error", message };
}

/** Build a response.output_text.delta event carrying the given delta. */
function _textDeltaEvent(text: string): Dict {
  return { type: "response.output_text.delta", delta: text };
}

// ---------------------------------------------------------------------------
// Token usage parsing
// ---------------------------------------------------------------------------

describe("TestHttpTokenUsageMetrics", () => {
  test("test_token_usage_with_details", async () => {
    // Native OpenAI responses (detail objects present) pass through unchanged.
    const usage = {
      input_tokens: 100,
      output_tokens: 50,
      total_tokens: 150,
      input_tokens_details: { cached_tokens: 20, cache_write_tokens: 30 },
      output_tokens_details: { reasoning_tokens: 10 },
    };
    const run = await _run([[_completedEvent(usage)]]);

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

  test("test_token_usage_with_missing_details", async () => {
    // A third-party server may omit input/output token detail sub-objects.
    // The SDK leaves them as None. The handler must not raise and must
    // fall back to 0 for cache/reasoning tokens. Regression test for the
    // 'NoneType' object has no attribute 'cached_tokens' crash.

    // construct() mirrors the SDK's lenient parse of a usage object that
    // lacks the detail sub-objects: the fields end up as None.
    const usage = {
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      input_tokens_details: null,
      output_tokens_details: null,
    };
    const run = await _run([[_completedEvent(usage)]]);

    expect(run.usage.length).toBe(1);
    const tokens = run.usage[0]!;
    expect(tokens.promptTokens).toBe(10);
    expect(tokens.completionTokens).toBe(5);
    expect(tokens.totalTokens).toBe(15);
    expect(tokens.cacheReadInputTokens).toBe(0);
    expect(tokens.cacheCreationInputTokens).toBe(0);
    expect(tokens.reasoningTokens).toBe(0);
  });

  test("test_token_usage_with_empty_details", async () => {
    // A third-party server may send empty detail sub-objects.
    //
    // The detail object is present but its fields (cached_tokens/
    // cache_write_tokens/reasoning_tokens) come back as None under the SDK's
    // lenient parse. The handler must coalesce those to 0 rather than leak
    // None into metrics.
    const usage = {
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      input_tokens_details: {},
      output_tokens_details: {},
    };
    const run = await _run([[_completedEvent(usage)]]);

    expect(run.usage.length).toBe(1);
    const tokens = run.usage[0]!;
    expect(tokens.cacheReadInputTokens).toBe(0);
    expect(tokens.cacheCreationInputTokens).toBe(0);
    expect(tokens.reasoningTokens).toBe(0);
  });

  test("test_token_usage_with_missing_top_level_counts", async () => {
    // A third-party server may omit the top-level token counts.
    //
    // The SDK's lenient parse leaves omitted required counts as None. The
    // handler must coalesce them to 0 so metrics never receive None.
    const run = await _run([[_completedEvent({ input_tokens: 10 })]]);

    expect(run.usage.length).toBe(1);
    const tokens = run.usage[0]!;
    expect(tokens.promptTokens).toBe(10);
    expect(tokens.completionTokens).toBe(0);
    expect(tokens.totalTokens).toBe(0);
    expect(tokens.cacheReadInputTokens).toBe(0);
    expect(tokens.cacheCreationInputTokens).toBe(0);
    expect(tokens.reasoningTokens).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Reasoning capture
// ---------------------------------------------------------------------------

describe("TestHttpReasoningCapture", () => {
  test("test_summary_streamed_and_reasoning_item_persisted", async () => {
    const delta1 = { type: "response.reasoning_summary_text.delta", delta: "Think" };
    const delta2 = { type: "response.reasoning_summary_text.delta", delta: "ing..." };

    const item = {
      type: "reasoning",
      id: "rs_1",
      summary: [{ text: "Thinking..." }],
      encrypted_content: "ENCRYPTED",
    };
    const done = { type: "response.output_item.done", item };

    const run = await _run([[delta1, delta2, done]]);

    const pushed = run.down;
    expect(pushed.filter((f) => f instanceof LLMThoughtStartFrame).length).toBe(1);
    expect(
      pushed
        .filter((f) => f instanceof LLMThoughtTextFrame)
        .map((f) => (f as LLMThoughtTextFrame).text),
    ).toEqual(["Think", "ing..."]);
    expect(pushed.filter((f) => f instanceof LLMThoughtEndFrame).length).toBe(1);

    const appendFrames = pushed.filter((f) => f instanceof LLMMessagesAppendFrame);
    expect(appendFrames.length).toBe(1);
    const messages = (appendFrames[0] as LLMMessagesAppendFrame).messages;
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
});

// ---------------------------------------------------------------------------
// In-stream terminal error events
// ---------------------------------------------------------------------------

/**
 * In-stream terminal events must surface an error, not an empty turn.
 *
 * Errors raised before streaming starts are handled by the caller's except
 * blocks. These events arrive on an otherwise healthy 200 stream, so without
 * an explicit branch the loop ends and the turn looks successful.
 */
describe("TestHttpStreamErrorEvents", () => {
  test("test_response_failed_pushes_error", async () => {
    const error = { message: "Content filter triggered" };
    const run = await _run([[_failedEvent(error)]]);

    expect(run.errors.length).toBe(1);
    expect(run.errors[0]).toContain("Content filter triggered");
  });

  test("test_response_failed_without_error_details", async () => {
    // A third-party server may omit the error object on a failed response.
    //
    // The SDK's lenient parse leaves it as None; the handler must still push
    // an error rather than raise on attribute access.
    const run = await _run([[_failedEvent(null)]]);

    expect(run.errors.length).toBe(1);
    expect(run.errors[0]).toContain("Response failed");
  });

  test("test_response_failed_with_empty_error_message", async () => {
    // A server may send an error object whose message is empty.
    //
    // The generic fallback must still apply, so the pushed error is never
    // just the bare prefix.
    const run = await _run([[_failedEvent({ message: null })]]);

    expect(run.errors.length).toBe(1);
    expect(run.errors[0]).toContain("Response failed");
  });

  test("test_response_incomplete_pushes_error", async () => {
    const run = await _run([[_incompleteEvent({ reason: "max_output_tokens" })]]);

    expect(run.errors.length).toBe(1);
    expect(run.errors[0]).toContain("max_output_tokens");
  });

  test("test_response_incomplete_reports_token_usage", async () => {
    // A response cut short is billed for the tokens it used.
    const usage = {
      input_tokens: 12,
      output_tokens: 50,
      total_tokens: 62,
      input_tokens_details: null,
      output_tokens_details: null,
    };
    const run = await _run([[_incompleteEvent({ reason: "max_output_tokens" }, usage)]]);

    expect(run.usage.length).toBe(1);
    const tokens = run.usage[0]!;
    expect(tokens.promptTokens).toBe(12);
    expect(tokens.completionTokens).toBe(50);
    expect(tokens.totalTokens).toBe(62);
  });

  test("test_response_failed_reports_token_usage", async () => {
    const usage = {
      input_tokens: 12,
      output_tokens: 3,
      total_tokens: 15,
      input_tokens_details: null,
      output_tokens_details: null,
    };
    const run = await _run([[_failedEvent({ message: "server_error" }, usage)]]);

    expect(run.usage.length).toBe(1);
    const tokens = run.usage[0]!;
    expect(tokens.promptTokens).toBe(12);
    expect(tokens.completionTokens).toBe(3);
  });

  test("test_response_incomplete_without_details", async () => {
    const run = await _run([[_incompleteEvent(null)]]);

    expect(run.errors.length).toBe(1);
    expect(run.errors[0]).toContain("Response incomplete");
  });

  test("test_error_event_pushes_error", async () => {
    const run = await _run([[_errorEvent("Internal server error")]]);

    expect(run.errors.length).toBe(1);
    expect(run.errors[0]).toContain("Internal server error");
  });

  test("test_real_sdk_events_are_read_from_the_right_fields", async () => {
    // Drive events shaped the way the streaming decoder produces them.
    //
    // `failed` and `incomplete` carry their detail on different fields,
    // and a mock would satisfy any attribute path, so build the events the
    // way the streaming decoder does and assert the text arrives.
    const failed = {
      type: "response.failed",
      sequence_number: 1,
      response: { error: { code: "server_error", message: "Content filter triggered" } },
    };
    const incomplete = {
      type: "response.incomplete",
      sequence_number: 1,
      response: { incomplete_details: { reason: "max_output_tokens" } },
    };
    const error = {
      type: "error",
      sequence_number: 1,
      message: "Internal server error",
      code: null,
      param: null,
    };

    for (const [event, expected] of [
      [failed, "Content filter triggered"],
      [incomplete, "max_output_tokens"],
      [error, "Internal server error"],
    ] as [Dict, string][]) {
      const run = await _run([[event]]);

      expect(run.errors.length).toBe(1);
      expect(run.errors[0]).toContain(expected);
    }
  });

  test("test_terminal_error_stops_consuming_the_stream", async () => {
    // A terminal event ends the turn: later events must not be processed.
    const error = { message: "Content filter triggered" };
    const run = await _run([[_failedEvent(error), _textDeltaEvent("should not be spoken")]]);

    expect(run.errors.length).toBe(1);
    expect(run.texts).toEqual([]);
  });

  test("test_terminal_error_does_not_run_announced_function_call", async () => {
    // A function call whose arguments never finished streaming before a
    // terminal error must not be executed with fabricated empty arguments.
    const item = { type: "function_call", id: "item_1", name: "get_weather", call_id: "call_1" };
    const added = { type: "response.output_item.added", item };

    const delta = {
      type: "response.function_call_arguments.delta",
      item_id: "item_1",
      delta: '{"city": "SF"',
    };

    const error = { message: "upstream provider error" };

    const run = await _run([[added, delta, _failedEvent(error)]]);

    expect(run.errors.length).toBe(1);
    expect(run.functionCalls).toEqual([]);
  });

  test("test_terminal_error_still_runs_completed_function_calls", async () => {
    // Parallel tool calls: a call whose arguments finished streaming before
    // the terminal error (e.g. a later item truncated by max_output_tokens)
    // must still run — only the unfinished call is dropped.
    const _toolCallAdded = (itemId: string, name: string, callId: string): Dict => ({
      type: "response.output_item.added",
      item: { type: "function_call", id: itemId, name, call_id: callId },
    });

    const argsDone = {
      type: "response.function_call_arguments.done",
      item_id: "item_1",
      arguments: '{"city": "SF"}',
    };

    const itemDone = {
      type: "response.output_item.done",
      item: {
        type: "function_call",
        id: "item_1",
        name: "get_weather",
        call_id: "call_1",
        arguments: '{"city": "SF"}',
      },
    };

    const partialDelta = {
      type: "response.function_call_arguments.delta",
      item_id: "item_2",
      delta: '{"city": "NY',
    };

    const run = await _run([
      [
        _toolCallAdded("item_1", "get_weather", "call_1"),
        argsDone,
        itemDone,
        _toolCallAdded("item_2", "get_time", "call_2"),
        partialDelta,
        _incompleteEvent({ reason: "max_output_tokens" }),
      ],
    ]);

    expect(run.errors.length).toBe(1);
    expect(run.functionCalls.map((fc) => fc.functionName)).toEqual(["get_weather"]);
    expect(run.functionCalls[0]!.arguments).toEqual({ city: "SF" });
  });

  test("test_response_failed_reaches_pipeline_as_error_frame", async () => {
    // Pipeline-level check: an in-stream response.failed event must surface
    // as an ErrorFrame, which is what failover strategies react to.
    const error = { message: "upstream provider error" };
    const service = fakeResponsesClient([[_failedEvent(error)]], () => _service());

    const [downFrames, upFrames] = await runTest(service, {
      framesToSend: [new LLMContextFrame({ context: new LLMContext() })],
      expectedDownFrames: [
        LLMServiceMetadataFrame,
        LLMFullResponseStartFrame,
        LLMFullResponseEndFrame,
      ],
    });

    const errorFrames = [...downFrames, ...upFrames].filter((f) => f instanceof ErrorFrame);
    // Expected an ErrorFrame after an in-stream response.failed event.
    expect(errorFrames.length).toBeGreaterThan(0);
  });
});

/** A response that completes with no text and no function call is reported. */
describe("TestHttpEmptyResponse", () => {
  const _completed = (output: Dict[]): Dict => ({
    type: "response.completed",
    response: { id: "resp_1", model: "gpt-5.4-mini", usage: null, output },
  });

  const _message = (content: Dict[]): Dict => ({
    id: "msg_1",
    type: "message",
    role: "assistant",
    status: "completed",
    content,
  });

  /** Returns the run and the messages passed to `logger.warning`. */
  const _runEmpty = async (...events: Dict[]): Promise<[_Run, string[]]> => {
    const mockWarning = spyOn(logger, "warning");
    let warnings: string[];
    let run: _Run;
    try {
      run = await _run([events]);
    } finally {
      // mockRestore() clears the recorded calls, so copy them first.
      // Upstream patches the service module's own logger; here the shared logger also
      // carries the pipeline's warnings, so keep the service's.
      warnings = mockWarning.mock.calls
        .map((c) => c[0] as string)
        .filter((m) => m.startsWith("OpenAIResponsesHttpLLMService#"));
      mockWarning.mockRestore();
    }
    return [run, warnings];
  };

  test("test_reasoning_only_response_pushes_error", async () => {
    const reasoning = { id: "rs_1", type: "reasoning", summary: [] };
    const [run, mockWarning] = await _runEmpty(_completed([reasoning]));

    expect(run.errors.length).toBe(1);
    expect(run.errors[0]).toContain("resp_1");
    expect(mockWarning.at(-1)).toContain("['reasoning']");
  });

  test("test_refusal_is_named_in_the_warning", async () => {
    const refusal = { type: "refusal", refusal: "I can't help with that." };
    const [run, mockWarning] = await _runEmpty(_completed([_message([refusal])]));

    expect(run.errors.length).toBe(1);
    expect(mockWarning.at(-1)).toContain("['message[refusal]']");
  });

  test("test_text_response_pushes_no_error", async () => {
    const text = { type: "output_text", text: "Hello", annotations: [] };
    const [run, mockWarning] = await _runEmpty(
      _textDeltaEvent("Hello"),
      _completed([_message([text])]),
    );

    expect(run.errors).toEqual([]);
    expect(mockWarning).toEqual([]);
  });

  test("test_function_call_only_response_pushes_no_error", async () => {
    const call = {
      id: "fc_1",
      type: "function_call",
      name: "end_session",
      call_id: "call_1",
      arguments: "{}",
    };
    const added = { type: "response.output_item.added", item: call };
    const done = { type: "response.output_item.done", item: call };
    const [run] = await _runEmpty(added, done, _completed([call]));

    expect(run.errors).toEqual([]);
    expect(run.functionCalls.map((fc) => fc.functionName)).toEqual(["end_session"]);
  });

  test("test_empty_response_reaches_pipeline_as_error_frame", async () => {
    const reasoning = { id: "rs_1", type: "reasoning", summary: [] };
    const service = fakeResponsesClient([[_completed([reasoning])]], () => _service());

    const [downFrames, upFrames] = await runTest(service, {
      framesToSend: [new LLMContextFrame({ context: new LLMContext() })],
      expectedDownFrames: [
        LLMServiceMetadataFrame,
        LLMFullResponseStartFrame,
        LLMFullResponseEndFrame,
      ],
    });

    const errorFrames = [...downFrames, ...upFrames].filter((f) => f instanceof ErrorFrame);
    expect(errorFrames.length).toBe(1);
    // Upstream also asserts `not error_frames[0].fatal`; `ErrorFrame.fatal`
    // (and FatalErrorFrame) are deprecated upstream and not ported, so every
    // ErrorFrame here is non-fatal.
  });
});

// ---------------------------------------------------------------------------
// retry_on_timeout
// ---------------------------------------------------------------------------

describe("TestHttpRetryOnTimeout", () => {
  test("test_disabled_by_default", () => {
    // Upstream inspects the constructor signature's defaults; an options object has none.
    const service = fakeResponsesClient([], () => _service());
    expect(service._retryOnTimeout).toBe(false);
    expect(service._retryTimeoutSecs).toBe(5.0);
  });

  test("test_no_timeout_applied_when_disabled", async () => {
    const run = await _run([_stalled(0.1, [_textDeltaEvent("hi")])], { retryTimeoutSecs: 0.05 });

    expect(run.client.requests.length).toBe(1);
    expect(run.texts).toEqual(["hi"]);
  });

  test("test_reissues_request_on_timeout", async () => {
    const run = await _run([_stalled(10, [_textDeltaEvent("late")]), [_textDeltaEvent("hi")]], {
      retryOnTimeout: true,
      retryTimeoutSecs: 0.05,
    });

    expect(run.client.requests.length).toBe(2);
    expect(run.client.requests[1]).toEqual(run.client.requests[0]!);
    expect(run.texts).toEqual(["hi"]);
  });

  test("test_retry_is_unbounded", async () => {
    // The retry must outlive retry_timeout_secs, or it would be pointless.
    const run = await _run(
      [
        _stalled(10, [_textDeltaEvent("late")]),
        // Longer than retry_timeout_secs.
        _stalled(0.15, [_textDeltaEvent("hi")]),
      ],
      { retryOnTimeout: true, retryTimeoutSecs: 0.05 },
    );

    expect(run.client.requests.length).toBe(2);
    expect(run.texts).toEqual(["hi"]);
  });

  test("test_api_timeout_error_also_retries", async () => {
    const run = await _run([new APIConnectionTimeoutError(), [_textDeltaEvent("hi")]], {
      retryOnTimeout: true,
      retryTimeoutSecs: 0.05,
    });

    expect(run.client.requests.length).toBe(2);
    expect(run.texts).toEqual(["hi"]);
  });
});

// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------

/** Build a real OpenAI `BadRequestError` carrying the given error `code`. */
function _badRequestWithCode(code: string | null): BadRequestError {
  return new BadRequestError(
    400,
    { code, message: "simulated api error" },
    "simulated api error",
    new Headers(),
  );
}

describe("TestHttpErrorClassification", () => {
  test.each([
    ["content_filter", ErrorCategory.CONTENT_FILTERED, true],
    [null, ErrorCategory.INVALID_REQUEST, false],
  ] as [string | null, ErrorCategory, boolean][])(
    "test_bad_request_usability[%s]",
    async (code, category, usable) => {
      // Only a content-filter 400 leaves the service usable.
      const service = fakeResponsesClient([_badRequestWithCode(code)], () => _service());

      const categories: (ErrorCategory | null)[] = [];

      service.eventHandler("on_error", async (_processor: unknown, error: any) => {
        categories.push(error.category);
      });

      await runTest(service, { framesToSend: [_contextFrame()] });

      expect(categories).toEqual([category]);
      expect(service.isUsable).toBe(usable);
    },
  );
});

// ---------------------------------------------------------------------------
// Default reasoning effort
// ---------------------------------------------------------------------------

describe("TestHttpReasoningParams", () => {
  const _params = async (model: string): Promise<Dict> => {
    const [client, service] = fakeResponsesClient(
      [{ output_text: "ok" }],
      (c) =>
        [c, _service({ settings: new OpenAIResponsesHttpLLMService.Settings({ model }) })] as const,
    );
    await service.runInference(new LLMContext({ messages: [{ role: "user", content: "hi" }] }));
    expect(client.requests.length).toBe(1);
    return client.requests[0]!;
  };

  test("test_listed_models_get_their_effort", async () => {
    // Models listed in the reasoning defaults get their lowest effort.
    expect((await _params("gpt-5-mini")).reasoning).toEqual({ effort: "minimal" });
    expect((await _params("gpt-5.5")).reasoning).toEqual({ effort: "none" });
    expect((await _params("o3")).reasoning).toEqual({ effort: "low" });
  });

  test("test_unlisted_models_run_at_openais_default", async () => {
    // Every other model is left at the provider default.
    for (const model of ["gpt-6.2", "gpt-4.1"]) {
      expect("reasoning" in (await _params(model))).toBe(false);
    }
  });
});
