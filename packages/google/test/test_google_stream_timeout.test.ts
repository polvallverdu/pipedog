// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_google_stream_timeout.py

/** Tests for the streamed-response timeouts and retry in GoogleLLMService. */

import { expect, test } from "bun:test";

import { ApiError, FinishReason, GenerateContentResponse, GoogleGenAI } from "@google/genai";
import { Event, sleep } from "@pipedog/asyncio";
import { ErrorFrame, LLMFullResponseEndFrame, LLMTextFrame } from "@pipedog/core/frames/frames";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { GoogleLLMService, type GoogleLLMServiceOptions } from "../src/llm.ts";
import { FakeGenaiModels, googleLlmService, runContext } from "./google_llm_helpers.ts";

// Short enough to keep tests quick, long enough to outlast scheduling jitter.
const IDLE_TIMEOUT = 0.2;
const RETRY_TIMEOUT = 0.05;

type Generator = () => AsyncGenerator<GenerateContentResponse, void, unknown>;

/** Build a single streamed chunk, optionally carrying text. */
function _chunk(
  text: string | null = null,
  finishReason: FinishReason | null = null,
): GenerateContentResponse {
  const parts = text !== null ? [{ text }] : [];
  const candidate: Record<string, unknown> = { content: { role: "model", parts } };
  if (finishReason !== null) candidate.finishReason = finishReason;
  return Object.assign(new GenerateContentResponse(), { candidates: [candidate] });
}

/**
 * Run a context through the service against canned streams, one per request.
 *
 * @returns The pushed frames, any errors pushed upstream, the names of any
 *   service events fired, and the number of requests made. The last generator
 *   is reused if the service makes more requests than there are generators.
 */
async function _stream(
  generators: Generator[],
  timeout: number | null = IDLE_TIMEOUT,
  serviceOptions: Partial<GoogleLLMServiceOptions> = {},
): Promise<[unknown[], string[], string[], number]> {
  const models = new FakeGenaiModels(generators);
  const service = googleLlmService(models, { streamIdleTimeoutSecs: timeout, ...serviceOptions });
  const events: string[] = [];

  service.eventHandler("on_completion_timeout", async (_) => {
    events.push("on_completion_timeout");
  });

  const [frames, up] = await runContext(service);

  const errors = up.filter((f) => f instanceof ErrorFrame).map((f) => (f as ErrorFrame).error);
  return [frames, errors, events, models.requests.length];
}

function texts(frames: unknown[]): string[] {
  return frames.filter((f) => f instanceof LLMTextFrame).map((f) => (f as LLMTextFrame).text);
}

test("test_completed_stream_does_not_time_out", async () => {
  // A stream that closes normally ends on its own terms.
  async function* generator() {
    yield _chunk("Hello there.");
    yield _chunk(null, FinishReason.STOP);
  }

  const [frames, errors, events] = await _stream([generator]);

  expect(texts(frames)).toEqual(["Hello there."]);
  expect(errors).toEqual([]);
  expect(events).toEqual([]);
});

test("test_stalled_stream_times_out_and_closes_the_response", async () => {
  // A stream that stops producing without closing is bounded, not waited on forever.
  async function* generator() {
    yield _chunk("Starting to answer");
    await new Event().wait();
  }

  const [frames, errors, events] = await _stream([generator]);

  expect(errors).toEqual(["LLM completion timeout"]);
  expect(events).toEqual(["on_completion_timeout"]);
  // The text that did arrive is kept, and the response is still closed so the
  // aggregator downstream isn't left waiting on a turn that will never end.
  expect(texts(frames)).toEqual(["Starting to answer"]);
  expect(frames[frames.length - 1]).toBeInstanceOf(LLMFullResponseEndFrame);
});

test("test_slow_stream_is_not_cut_short", async () => {
  // The timeout covers the gap between chunks, not the response as a whole.
  async function* generator() {
    for (let i = 0; i < 5; i++) {
      await sleep(IDLE_TIMEOUT / 2);
      yield _chunk(`chunk${i} `);
    }
    yield _chunk(null, FinishReason.STOP);
  }

  const [frames, errors, events] = await _stream([generator]);

  // Total run outlasts the idle timeout several times over without tripping it.
  expect(frames.filter((f) => f instanceof LLMTextFrame).length).toBe(5);
  expect(errors).toEqual([]);
  expect(events).toEqual([]);
});

test("test_timeout_can_be_disabled", async () => {
  // Passing null waits on the stream indefinitely.
  async function* generator() {
    await sleep(IDLE_TIMEOUT * 3);
    yield _chunk("Worth the wait.");
    yield _chunk(null, FinishReason.STOP);
  }

  const [frames, errors, events] = await _stream([generator], null);

  expect(texts(frames)).toEqual(["Worth the wait."]);
  expect(errors).toEqual([]);
  expect(events).toEqual([]);
});

test("test_stalled_first_chunk_is_not_retried_by_default", async () => {
  // Re-issuing a request is opt-in, since the wait covers the model's thinking.
  async function* stalled(): AsyncGenerator<GenerateContentResponse> {
    await new Event().wait();
    yield* []; // unreachable, keeps this an async generator
  }

  const [, errors, events, attempts] = await _stream([stalled]);

  expect(attempts).toBe(1);
  expect(errors).toEqual(["LLM completion timeout"]);
  expect(events).toEqual(["on_completion_timeout"]);
});

test("test_stalled_first_chunk_is_retried", async () => {
  // A request that is accepted and then produces nothing is issued again.
  async function* stalled(): AsyncGenerator<GenerateContentResponse> {
    await new Event().wait();
    yield* []; // unreachable, keeps this an async generator
  }

  async function* answered() {
    yield _chunk("Second time lucky.");
    yield _chunk(null, FinishReason.STOP);
  }

  const [frames, errors, events, attempts] = await _stream([stalled, answered], IDLE_TIMEOUT, {
    retryOnTimeout: true,
    retryTimeoutSecs: RETRY_TIMEOUT,
  });

  expect(attempts).toBe(2);
  expect(texts(frames)).toEqual(["Second time lucky."]);
  expect(errors).toEqual([]);
  expect(events).toEqual([]);
});

test("test_stream_that_stalls_after_its_first_chunk_is_not_retried", async () => {
  // Once a chunk is downstream, re-issuing would duplicate the response.
  async function* generator() {
    yield _chunk("Starting to answer");
    await new Event().wait();
  }

  const [frames, errors, events, attempts] = await _stream([generator], IDLE_TIMEOUT, {
    retryOnTimeout: true,
    retryTimeoutSecs: RETRY_TIMEOUT,
  });

  expect(attempts).toBe(1);
  expect(texts(frames)).toEqual(["Starting to answer"]);
  expect(errors).toEqual(["LLM completion timeout"]);
  expect(events).toEqual(["on_completion_timeout"]);
});

test("test_request_is_re_issued_only_once", async () => {
  // A second stall ends the turn rather than issuing a third request.
  async function* stalled(): AsyncGenerator<GenerateContentResponse> {
    await new Event().wait();
    yield* []; // unreachable, keeps this an async generator
  }

  const [, errors, events, attempts] = await _stream([stalled], IDLE_TIMEOUT, {
    retryOnTimeout: true,
    retryTimeoutSecs: RETRY_TIMEOUT,
  });

  expect(attempts).toBe(2);
  expect(errors).toEqual(["LLM completion timeout"]);
  expect(events).toEqual(["on_completion_timeout"]);
});

test("test_abandoned_stream_is_closed", async () => {
  // The stream left behind by a retry doesn't hold its HTTP resources open.
  const closed: string[] = [];

  async function* stalled(): AsyncGenerator<GenerateContentResponse> {
    try {
      await new Event().wait();
      yield* []; // unreachable, keeps this an async generator
    } finally {
      closed.push("stalled");
    }
  }

  async function* answered() {
    try {
      yield _chunk("Second time lucky.");
      yield _chunk(null, FinishReason.STOP);
    } finally {
      closed.push("answered");
    }
  }

  await _stream([stalled, answered], IDLE_TIMEOUT, {
    retryOnTimeout: true,
    retryTimeoutSecs: RETRY_TIMEOUT,
  });

  expect(closed).toEqual(["stalled", "answered"]);
});

test("test_client_stream_can_be_closed", async () => {
  // Closing an abandoned stream reaches the API client's own stream object.
  //
  // The tests above stand in canned async generators, which support `return()`
  // by construction. This one holds the real client to the same contract, since
  // a stream that can't be closed is one whose HTTP resources leak on a retry.
  //
  // Unlike the Python client, the JS client sends the request when the stream
  // is created, so it is pointed at a local server that accepts the request
  // and never sends a chunk.
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(
        new ReadableStream({
          // Flush the response headers, then hold the stream open.
          start(controller) {
            controller.enqueue(new TextEncoder().encode("\n"));
          },
        }),
        {
          headers: { "content-type": "text/event-stream" },
        },
      ),
  });
  try {
    const client = new GoogleGenAI({
      apiKey: "test-key",
      httpOptions: { baseUrl: `http://localhost:${server.port}` },
    });

    const stream = await client.models.generateContentStream({
      model: "gemini-2.5-flash",
      contents: "Hello",
    });

    expect(typeof (stream as any).return).toBe("function");
    await stream.return(undefined);
  } finally {
    server.stop(true);
  }
});

test("test_timeouts_are_enabled_by_default", () => {
  // The stream is bounded unless a caller opts out.
  const service = new GoogleLLMService({ apiKey: "test-key" });

  expect((service as any)._streamIdleTimeoutSecs).toBe(20.0);
  expect((service as any)._retryTimeoutSecs).toBe(5.0);
  expect((service as any)._retryOnTimeout).toBe(false);
});

/** The JS SDK's counterpart of the Python SDK's `ClientError` / `ServerError`. */
function apiError(status: number, body: Record<string, unknown>): ApiError {
  return new ApiError({ message: `got status: ${status}. ${JSON.stringify(body)}`, status });
}

const FILE = "data:application/pdf;base64,ZmFrZSBwZGY=";

test("test_google_llm_removes_file_message_on_client_error", async () => {
  // A 4xx ClientError from Gemini triggers file-message cleanup.
  //
  // This prevents the context from getting permanently stuck retrying a file
  // Gemini has already rejected (unsupported MIME type, corrupt bytes, etc.).
  const context = new LLMContext();
  context.addMessage({ role: "user", content: "hello" });
  await context.addFileFrameMessage({ type: "bytes", format: "application/pdf", file: FILE });

  await runContext(
    googleLlmService(
      new FakeGenaiModels([], {
        error: apiError(400, {
          error: { code: 400, message: "bad file", status: "INVALID_ARGUMENT" },
        }),
      }),
    ),
    context,
  );

  const messages = context.getMessages() as any[];
  expect(messages.length).toBe(1);
  expect(messages[0].content).toBe("hello");
});

test("test_google_llm_removes_file_message_on_context_conversion_error", async () => {
  // An LLMContextConversionError also triggers file-message cleanup.
  //
  // Corrupt file data (e.g. malformed base64) fails during local message
  // conversion, before any request reaches Gemini at all — so this never
  // surfaces as a ClientError, but it's just as much evidence the file was
  // the problem.
  const models = new FakeGenaiModels();
  const service = googleLlmService(models);

  const context = new LLMContext();
  context.addMessage({ role: "user", content: "hello" });
  await context.addFileFrameMessage({
    type: "bytes",
    format: "application/pdf",
    file: "data:application/pdf;base64,ZmFrZ",
  });

  await runContext(service, context);

  expect(models.requests).toEqual([]);
  const messages = context.getMessages() as any[];
  expect(messages.length).toBe(1);
  expect(messages[0].content).toBe("hello");
});

test("test_google_llm_removes_file_message_despite_newer_message", async () => {
  // Test that the right file message is found even if it's no longer the newest.
  //
  // A file arriving alongside a separately-aggregated user utterance (e.g. the
  // user was mid-turn when the file was sent) can end up with a plain-text
  // message added after it, before either has gone through a completion. The
  // file should still be identified as the removal candidate.
  const context = new LLMContext();
  await context.addFileFrameMessage({ type: "bytes", format: "application/pdf", file: FILE });
  context.addMessage({ role: "user", content: "what does it say?" });

  await runContext(
    googleLlmService(
      new FakeGenaiModels([], {
        error: apiError(400, {
          error: { code: 400, message: "bad file", status: "INVALID_ARGUMENT" },
        }),
      }),
    ),
    context,
  );

  const messages = context.getMessages() as any[];
  expect(messages.length).toBe(1);
  expect(messages[0].content).toBe("what does it say?");
});

test("test_google_llm_leaves_a_confirmed_file_message_alone", async () => {
  // Test that a file already confirmed accepted by a prior completion is untouched.
  //
  // Once an assistant reply has followed the file, it's no longer a removal
  // candidate — a later, unrelated turn erroring out shouldn't discard it.
  const context = new LLMContext();
  await context.addFileFrameMessage({ type: "bytes", format: "application/pdf", file: FILE });
  // Simulates an earlier, separate completion that succeeded with this file.
  context.addMessage({ role: "assistant", content: "Here's a summary." });
  context.addMessage({ role: "user", content: "what does it say?" });

  await runContext(
    googleLlmService(
      new FakeGenaiModels([], {
        error: apiError(400, {
          error: { code: 400, message: "bad file", status: "INVALID_ARGUMENT" },
        }),
      }),
    ),
    context,
  );

  const messages = context.getMessages() as any[];
  expect(messages.length).toBe(3);
  expect(messages[2].content).toBe("what does it say?");
});

test("test_google_llm_leaves_context_alone_on_server_error", async () => {
  // A 5xx ServerError from Gemini does not trigger file-message cleanup.
  //
  // A server-side failure isn't evidence that our request (or its file) was
  // bad, so the message should survive to be retried.
  const context = new LLMContext();
  context.addMessage({ role: "user", content: "hello" });
  await context.addFileFrameMessage({ type: "bytes", format: "application/pdf", file: FILE });

  await runContext(
    googleLlmService(
      new FakeGenaiModels([], {
        error: apiError(500, {
          error: { code: 500, message: "internal error", status: "INTERNAL" },
        }),
      }),
    ),
    context,
  );

  expect(context.getMessages().length).toBe(2);
});

test("test_google_llm_leaves_context_alone_on_resource_exhausted_error", async () => {
  // A RESOURCE_EXHAUSTED ClientError from Gemini does not trigger file-message cleanup.
  //
  // Rate limiting arrives as a 4xx ClientError like INVALID_ARGUMENT does,
  // but it says nothing about whether the request (or its file) was bad —
  // removing the file wouldn't help the next retry succeed, and would just
  // discard it for no reason.
  const context = new LLMContext();
  context.addMessage({ role: "user", content: "hello" });
  await context.addFileFrameMessage({ type: "bytes", format: "application/pdf", file: FILE });

  await runContext(
    googleLlmService(
      new FakeGenaiModels([], {
        error: apiError(429, {
          error: { code: 429, message: "rate exceeded", status: "RESOURCE_EXHAUSTED" },
        }),
      }),
    ),
    context,
  );

  expect(context.getMessages().length).toBe(2);
});
