// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_openai_llm_timeout.py

/**
 * Unit tests for OpenAI LLM error handling.
 *
 * Porting notes:
 * - `patch.object(OpenAILLMService, "create_client", return_value=client)` →
 *   `spyOn` on the prototype's `createClient`, restored after each test.
 * - `tests.openai_http_helpers.http` (the httpx family) has no JS counterpart:
 *   `http.TimeoutException` is the asyncio `TimeoutError` (what
 *   `TIMEOUT_EXCEPTIONS` lists), and SDK errors are built with `Headers`.
 * - The JS SDK's stream is closed through `stream.controller.abort()`, and its
 *   async iterator through `iterator.return()` (Python: `stream.close()` /
 *   `iterator.aclose()`).
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Event, TimeoutError } from "@pipedog/asyncio";
import {
  ErrorFrame,
  type Frame,
  InterruptionFrame,
  LLMContextFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  MetricsFrame,
} from "@pipedog/core/frames/frames";
import { ProcessingMetricsData } from "@pipedog/core/metrics/metrics";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { TIMEOUT_EXCEPTIONS } from "@pipedog/core/utils/http";
import {
  APIError,
  AuthenticationError,
  BadRequestError,
  InternalServerError,
  RateLimitError,
  UnprocessableEntityError,
} from "openai";
import { OpenAILLMService } from "../src/llm.ts";

const PDF_DATA_URL = "data:application/pdf;base64,ZmFrZSBwZGY=";

/** Build a real OpenAI API status error of the given HTTP status. */
function _openaiStatusError(statusCode: number): APIError {
  const classes: Record<number, new (...args: any[]) => APIError> = {
    400: BadRequestError,
    422: UnprocessableEntityError,
    429: RateLimitError,
  };
  const cls = classes[statusCode] ?? APIError;
  return new cls(statusCode, { error: {} }, "simulated api error", new Headers());
}

/** Build a real OpenAI `BadRequestError` carrying the given error `code`. */
function _badRequestWithCode(code: string | null): BadRequestError {
  return new BadRequestError(
    400,
    { code, message: "simulated api error" },
    "simulated api error",
    new Headers(),
  );
}

let createClientSpy: ReturnType<typeof spyOn> | null = null;

afterEach(() => {
  createClientSpy?.mockRestore();
  createClientSpy = null;
});

/** An OpenAI service whose client raises `error` or returns `stream`. */
function _makeService(options: { error?: unknown; stream?: unknown } = {}): OpenAILLMService {
  const client = {
    chat: {
      completions: {
        create: async (..._args: any[]) => {
          if (options.error !== undefined && options.error !== null) {
            throw options.error;
          }
          return options.stream;
        },
      },
    },
  };
  createClientSpy?.mockRestore();
  createClientSpy = spyOn(OpenAILLMService.prototype, "createClient").mockImplementation(
    () => client as any,
  );
  try {
    return new OpenAILLMService({
      apiKey: "test-key",
      settings: new OpenAILLMService.Settings({ model: "gpt-4" }),
    });
  } finally {
    createClientSpy.mockRestore();
    createClientSpy = null;
  }
}

/** A streamed chunk carrying no choices. */
function _emptyChunk() {
  return { usage: null, model: null, choices: [] };
}

/** A context holding a user message followed by a file not yet answered. */
async function _contextWithPendingFile(text = "hello", format = "application/pdf") {
  const context = new LLMContext();
  context.addMessage({ role: "user", content: text });
  await context.addFileFrameMessage({
    type: "bytes",
    format,
    file: `data:${format};base64,ZmFrZSBwZGY=`,
  });
  return context;
}

/**
 * Run one completion for the context.
 *
 * @returns The response frames pushed downstream and the errors pushed upstream.
 */
async function _runContext(
  service: OpenAILLMService,
  context: LLMContext,
  options: { pipelineParams?: PipelineParams } = {},
): Promise<[Frame[], ErrorFrame[]]> {
  const [down, up] = await runTest(service, {
    framesToSend: [new LLMContextFrame({ context })],
    ...options,
  });
  const responseTypes = [LLMFullResponseStartFrame, MetricsFrame, LLMFullResponseEndFrame];
  return [
    down.filter((f) => responseTypes.some((t) => f instanceof t)),
    up.filter((f): f is ErrorFrame => f instanceof ErrorFrame),
  ];
}

describe.each(TIMEOUT_EXCEPTIONS.map((e) => [e.name, e] as const))(
  "test_openai_llm_emits_error_frame_on_timeout[%s]",
  (_id, timeoutException) => {
    test("test_openai_llm_emits_error_frame_on_timeout", async () => {
      // Test that OpenAI LLM service emits ErrorFrame when a timeout occurs.
      //
      // This enables LLMSwitcher to trigger failover to backup LLMs when the
      // primary LLM times out. Runs against every installed HTTP client family,
      // since a timeout mid-stream surfaces as that family's own exception.
      const TimeoutCls = timeoutException as unknown as new (msg: string) => Error;
      const service = _makeService({ error: new TimeoutCls("Connection timed out") });

      const timeouts: unknown[] = [];

      service.eventHandler("on_completion_timeout", async (service: unknown) => {
        timeouts.push(service);
      });

      const context = new LLMContext({ messages: [{ role: "user", content: "Hello" }] });
      const [down, errors] = await _runContext(service, context);

      expect(down.map((f) => f.constructor)).toEqual([
        LLMFullResponseStartFrame,
        LLMFullResponseEndFrame,
      ]);
      expect(timeouts).toEqual([service]);
      expect(errors.length).toBe(1);
      expect(errors[0]!.error).toBe("LLM completion timeout");
      expect(errors[0]!.exception).toBeInstanceOf(TimeoutCls);
    });
  },
);

test("test_openai_llm_timeout_still_pushes_end_frame", async () => {
  // Test that LLMFullResponseEndFrame is pushed even when timeout occurs.
  //
  // The finally block should ensure proper cleanup regardless of timeout.
  const service = _makeService({ error: new TimeoutError("Timeout") });

  const context = new LLMContext({ messages: [{ role: "user", content: "Hello" }] });
  const [down] = await _runContext(service, context, {
    pipelineParams: new PipelineParams({ enableMetrics: true }),
  });

  const start = down.findIndex((f) => f instanceof LLMFullResponseStartFrame);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(down[down.length - 1]).toBeInstanceOf(LLMFullResponseEndFrame);
  // Processing metrics were stopped during the response.
  const metrics = down
    .slice(start)
    .filter((f): f is MetricsFrame => f instanceof MetricsFrame)
    .flatMap((f) => f.data);
  expect(metrics.some((d) => d instanceof ProcessingMetricsData)).toBe(true);
});

test("test_openai_llm_stream_closed_on_cancellation", async () => {
  // Test that the stream is closed when the completion is cancelled mid-stream.
  //
  // This prevents socket leaks when the pipeline is interrupted (e.g., user
  // interruption). See issue #3589.
  let streamClosed = false;

  // Stream that yields one chunk and then waits until cancelled.
  class MockAsyncStream {
    iterationCount = 0;
    controller = {
      abort: () => {
        streamClosed = true;
      },
    };

    [Symbol.asyncIterator]() {
      return this;
    }

    async next(): Promise<IteratorResult<unknown>> {
      this.iterationCount += 1;
      if (this.iterationCount > 1) {
        await new Event().wait();
      }
      return { done: false, value: _emptyChunk() };
    }
  }

  const service = _makeService({ stream: new MockAsyncStream() });

  const context = new LLMContext({ messages: [{ role: "user", content: "Hello" }] });
  await runTest(service, {
    framesToSend: [
      new LLMContextFrame({ context }),
      new SleepFrame({ sleep: 0.1 }),
      new InterruptionFrame(),
    ],
  });

  expect(streamClosed).toBe(true);
});

test("test_openai_llm_emits_error_frame_on_exception", async () => {
  // Test that OpenAI LLM service emits ErrorFrame when a general exception occurs.
  //
  // This enables proper error handling for API errors, rate limits, and other failures.
  const service = _makeService({ error: new Error("API Error") });

  const context = new LLMContext({ messages: [{ role: "user", content: "Hello" }] });
  const [, errors] = await _runContext(service, context);

  expect(errors.length).toBe(1);
  expect(errors[0]!.error).toContain("Error during completion");
  expect(errors[0]!.error).toContain("API Error");
  expect(errors[0]!.exception).toBeInstanceOf(Error);
});

test("test_openai_llm_removes_file_message_on_context_conversion_error", async () => {
  // Test that an LLMContextConversionError also triggers file-message cleanup.
  //
  // An unsupported file MIME type (or corrupt base64) fails during local
  // message conversion, before any request reaches OpenAI at all — so it
  // never surfaces as an invalid_request_error, but it's just as much
  // evidence the file was the problem.
  const service = _makeService({ stream: null });

  const context = await _contextWithPendingFile("hello", "application/zip");
  const [, errors] = await _runContext(service, context);

  expect(errors.length).toBe(1);
  expect(errors[0]!.error).toContain("Unsupported 'file' MIME type");
  const messages = context.getMessages() as any[];
  expect(messages.length).toBe(1);
  expect(messages[0].content).toBe("hello");
});

test("test_openai_llm_removes_file_message_on_bad_request_error", async () => {
  // Test that a payload-shaped API error (400) triggers file-message cleanup.
  //
  // OpenAI receives files inline (file_data), so a rejected file surfaces as a
  // BadRequestError rather than anything file-specific. Cleanup prevents the
  // context from getting permanently stuck retrying a file OpenAI has already
  // rejected.
  const service = _makeService({ error: _openaiStatusError(400) });

  const context = await _contextWithPendingFile();
  await _runContext(service, context);

  const messages = context.getMessages() as any[];
  expect(messages.length).toBe(1);
  expect(messages[0].content).toBe("hello");
});

test("test_openai_llm_removes_file_message_despite_newer_message", async () => {
  // Test that the right file message is found even if it's no longer the newest.
  //
  // A file arriving alongside a separately-aggregated user utterance (e.g. the
  // user was mid-turn when the file was sent) can end up with a plain-text
  // message added after it, before either has gone through a completion. The
  // file should still be identified as the removal candidate.
  const service = _makeService({ error: _openaiStatusError(400) });

  const context = new LLMContext();
  await context.addFileFrameMessage({
    type: "bytes",
    format: "application/pdf",
    file: PDF_DATA_URL,
  });
  context.addMessage({ role: "user", content: "what does it say?" });
  await _runContext(service, context);

  const messages = context.getMessages() as any[];
  expect(messages.length).toBe(1);
  expect(messages[0].content).toBe("what does it say?");
});

test("test_openai_llm_leaves_a_confirmed_file_message_alone", async () => {
  // Test that a file already confirmed accepted by a prior completion is untouched.
  //
  // Once an assistant reply has followed the file, it's no longer a removal
  // candidate — a later, unrelated turn erroring out shouldn't discard it.
  const service = _makeService({ error: _openaiStatusError(400) });

  const context = new LLMContext();
  await context.addFileFrameMessage({
    type: "bytes",
    format: "application/pdf",
    file: PDF_DATA_URL,
  });
  // Simulates an earlier, separate completion that succeeded with this file.
  context.addMessage({ role: "assistant", content: "Here's a summary." });
  context.addMessage({ role: "user", content: "what does it say?" });
  await _runContext(service, context);

  const messages = context.getMessages() as any[];
  expect(messages.length).toBe(3);
  expect(messages[2].content).toBe("what does it say?");
});

test("test_openai_llm_leaves_context_alone_on_unrelated_error", async () => {
  // Test that an unrelated error does not trigger file-message cleanup.
  const service = _makeService({ error: new Error("rate limited") });

  const context = await _contextWithPendingFile();
  await _runContext(service, context);

  expect(context.getMessages().length).toBe(2);
});

test.each([
  [400, true],
  [422, true],
  [413, true],
  [429, false],
])(
  "test_openai_llm_file_cleanup_only_for_payload_shaped_errors[%p-%p]",
  async (statusCode, removed) => {
    // Bad request (400), unprocessable content (422), and payload too large
    // (413) indicate the request itself was bad, so the pending file is removed;
    // rate limiting (429) says nothing about the file, so it's kept for retry.
    const service = _makeService({ error: _openaiStatusError(statusCode) });

    const context = await _contextWithPendingFile();
    await _runContext(service, context);

    expect(context.getMessages().length).toBe(removed ? 1 : 2);
  },
);

test("test_openai_llm_async_iterator_closed_on_stream_end", async () => {
  // Test that the async iterator is explicitly closed after stream consumption.
  //
  // This prevents uvloop's broken asyncgen finalizer from firing on Python 3.12+
  // when async generators are garbage-collected without explicit cleanup.
  // See MagicStack/uvloop#699.
  let iteratorAclosed = false;
  let streamClosed = false;

  // Mock async iterator that tracks return() (aclose) calls.
  class MockAsyncIterator {
    iterationCount = 0;

    [Symbol.asyncIterator]() {
      return this;
    }

    async next(): Promise<IteratorResult<unknown>> {
      this.iterationCount += 1;
      if (this.iterationCount > 2) {
        return { done: true, value: undefined };
      }
      return { done: false, value: _emptyChunk() };
    }

    async return(): Promise<IteratorResult<unknown>> {
      iteratorAclosed = true;
      return { done: true, value: undefined };
    }
  }

  // Mock stream whose [Symbol.asyncIterator] returns a separate iterator object.
  class MockAsyncStream {
    controller = {
      abort: () => {
        streamClosed = true;
      },
    };

    constructor(private _iterator: MockAsyncIterator) {}

    [Symbol.asyncIterator]() {
      return this._iterator;
    }
  }

  const service = _makeService({ stream: new MockAsyncStream(new MockAsyncIterator()) });

  const context = new LLMContext({ messages: [{ role: "user", content: "Hello" }] });
  const [down, errors] = await _runContext(service, context);

  expect(down.map((f) => f.constructor)).toEqual([
    LLMFullResponseStartFrame,
    LLMFullResponseEndFrame,
  ]);
  expect(errors.length).toBe(0);
  // Verify the iterator was explicitly closed (prevents uvloop crash)
  expect(iteratorAclosed).toBe(true);
  // Verify the stream was also closed (releases HTTP resources)
  expect(streamClosed).toBe(true);
});

test("test_openai_llm_rejected_api_key_misconfigures_the_service", async () => {
  // Test that a rejected API key marks the service as misconfigured.
  const service = _makeService({
    error: new AuthenticationError(401, undefined, "Incorrect API key provided", new Headers()),
  });

  await _runContext(service, new LLMContext());

  expect(service.isUsable).toBe(false);
});

test("test_openai_llm_server_error_leaves_the_service_usable", async () => {
  // Test that a provider-side failure leaves the service retryable.
  const service = _makeService({
    error: new InternalServerError(500, undefined, "server had an error", new Headers()),
  });

  await _runContext(service, new LLMContext());

  expect(service.isUsable).toBe(true);
});

test("test_openai_llm_starts_usable", async () => {
  // Test that a service is usable until something proves otherwise.
  //
  // The client is constructed without contacting the provider, so an invalid
  // API key builds just as happily as a valid one; only a rejected request
  // tells us anything.
  const service = new OpenAILLMService({
    apiKey: "test-key",
    settings: new OpenAILLMService.Settings({ model: "gpt-4" }),
  });
  try {
    expect(service.isUsable).toBe(true);
  } finally {
    await service.cleanup();
  }
});

test("test_openai_llm_unexpected_failure_leaves_the_service_usable", async () => {
  // Test that a failure of unattributable cause is not held against the service.
  const service = _makeService({ error: new Error("boom") });

  await _runContext(service, new LLMContext());

  expect(service.isUsable).toBe(true);
});

test.each([
  ["content_filter", true],
  ["context_length_exceeded", false],
  [null, false],
])("test_openai_llm_usability_after_bad_request[%p-%p]", async (code, expectUsable) => {
  // Test that only a content-filter rejection leaves the service usable.
  //
  // A content filter rejects one request's content with an HTTP 400, and the next
  // request can succeed, so it must not cost the service its usability. Any other
  // 400 still classifies as permanent. Goes through the real `pushErrorFrame`
  // path, which classifies the error and flips `isUsable`.
  const service = _makeService({ error: _badRequestWithCode(code) });

  const errors: [ErrorCategory, boolean][] = [];

  service.eventHandler("on_error", async (processor: any, error: any) => {
    // pipecat marks the service unusable before on_error handlers run.
    errors.push([error.category, processor.isUsable]);
  });

  const context = new LLMContext({ messages: [{ role: "user", content: "Hello" }] });
  await _runContext(service, context);

  expect(errors.length).toBe(1);
  const [category, usableAtHandlerTime] = errors[0]!;
  expect(usableAtHandlerTime).toBe(expectUsable);
  expect(service.isUsable).toBe(expectUsable);
  expect(category.isPermanent).toBe(!expectUsable);
  expect(category === ErrorCategory.CONTENT_FILTERED).toBe(code === "content_filter");
});

test("test_openai_llm_content_filter_on_file_keeps_its_category", async () => {
  // Test that a content-filter rejection reports CONTENT_FILTERED despite file cleanup.
  //
  // The pending file is still removed, since it may be what the filter rejected.
  const service = _makeService({ error: _badRequestWithCode("content_filter") });

  const errors: (ErrorCategory | null)[] = [];

  service.eventHandler("on_error", async (_processor: unknown, error: any) => {
    errors.push(error.category);
  });

  const context = await _contextWithPendingFile();
  await _runContext(service, context);

  expect(errors).toEqual([ErrorCategory.CONTENT_FILTERED]);
  expect(service.isUsable).toBe(true);
  const messages = context.getMessages() as any[];
  expect(messages.length).toBe(1);
  expect(messages[0].content).toBe("hello");
});
