// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/openai_responses_helpers.py

/**
 * Fakes and frame readers for testing the OpenAI Responses API services.
 *
 * PORTING NOTES:
 * - `fakeResponsesClient` and `fakeResponsesWebsocket` are callback-scoped functions
 *   instead of context managers. The first replaces `_createClient` on the service
 *   classes for the duration of `fn`; the second replaces `_websocketConnect` on the
 *   WebSocket service class (upstream patches the module's `websocket_connect`), and
 *   `fn` may be async.
 * - `FakeResponsesWebsocket` takes the place of a `WebsocketClientConnection`; a reply
 *   item that is an `Error` is thrown by `recv()`.
 */

import { spyOn } from "bun:test";
import { sleep, suspend } from "@pipedog/asyncio";
import {
  ErrorFrame,
  type Frame,
  type FunctionCallFromLLM,
  FunctionCallsStartedFrame,
  LLMTextFrame,
  MetricsFrame,
} from "@pipedog/core/frames/frames";
import { type LLMTokenUsage, LLMUsageMetricsData } from "@pipedog/core/metrics/metrics";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { State } from "@pipedog/core/services/websocket_service";
import { OpenAIResponsesHttpLLMService, OpenAIResponsesLLMService } from "../src/responses/llm.ts";

/** A streamed Responses API reply that yields the given events. */
export class FakeEventStream {
  events: unknown[];
  closed = false;

  constructor(events: Iterable<unknown>) {
    this.events = [...events];
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<unknown> {
    for (const event of this.events) {
      yield event;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

/** A reply that is an async function awaited with the request. */
export type FakeReplyFunction = (params: Record<string, unknown>) => Promise<unknown>;

/** What a fake client answers a request with. */
export type FakeReply = unknown[] | Error | FakeReplyFunction | unknown;

/**
 * Stands in for the `OpenAI` client a Responses service creates.
 *
 * Each `responses.create()` call is recorded and answered with the next
 * reply: a list of events is streamed back, an exception is raised, an async
 * function is awaited with the request, and anything else is returned as is.
 */
export class FakeResponsesClient {
  readonly requests: Record<string, unknown>[] = [];
  readonly replies: FakeReply[];
  closed = false;
  readonly responses: { create: (params: Record<string, unknown>) => Promise<unknown> };

  constructor(...replies: FakeReply[]) {
    this.replies = [...replies];
    this.responses = { create: (params) => this.createResponse(params) };
  }

  async createResponse(params: Record<string, unknown>): Promise<unknown> {
    this.requests.push(params);
    const reply = this.replies.shift();
    if (reply instanceof Error) {
      throw reply;
    }
    if (Array.isArray(reply)) {
      return new FakeEventStream(reply);
    }
    if (typeof reply === "function") {
      return await (reply as FakeReplyFunction)(params);
    }
    return reply;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

/**
 * Have the Responses services created inside `fn` use a fake client.
 *
 * @param replies The replies the fake client answers its requests with.
 * @param fn Builds the service(s); receives the fake client.
 * @returns What `fn` returns.
 */
export function fakeResponsesClient<T>(
  replies: FakeReply[],
  fn: (client: FakeResponsesClient) => T,
): T {
  const client = new FakeResponsesClient(...replies);
  const spies = [OpenAIResponsesHttpLLMService, OpenAIResponsesLLMService].map((cls) =>
    spyOn(cls.prototype as any, "_createClient").mockImplementation(() => client),
  );
  try {
    return fn(client);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

/**
 * A Responses API WebSocket connection that answers with scripted events.
 *
 * Each `response.create` sent is answered with the next reply, a list whose
 * items are delivered by `recv()` in order: an object is sent as a server
 * event, a number stalls for that many seconds and an `Error` is thrown.
 * An event goes on the lane (`stream_id`) the request named unless it
 * names a lane of its own. With no reply left, `recv()` waits forever.
 */
export class FakeResponsesWebsocket {
  state: State = State.OPEN;
  uri: string | null = null;
  headers: Record<string, string> | null = null;
  readonly sent: Record<string, any>[] = [];
  readonly replies: unknown[][];
  readonly incoming: unknown[] = [];
  readonly #waiters = new Set<() => void>();

  constructor(...replies: unknown[][]) {
    this.replies = [...replies];
  }

  /** Whether the service closed this connection. */
  get closed(): boolean {
    return this.state === State.CLOSED;
  }

  /** The `response.create` requests sent over this connection. */
  get requests(): Record<string, any>[] {
    return this.sent.filter((message) => message["type"] === "response.create");
  }

  async send(message: string): Promise<void> {
    const request = JSON.parse(message);
    this.sent.push(request);
    if (request["type"] === "response.create" && this.replies.length > 0) {
      const lane = request["stream_id"];
      for (let item of this.replies.shift()!) {
        if (item !== null && typeof item === "object" && !(item instanceof Error)) {
          if (lane && !("stream_id" in (item as object))) {
            item = { ...(item as object), stream_id: lane };
          }
        }
        this.incoming.push(item);
      }
      for (const wake of [...this.#waiters]) wake();
    }
  }

  async recv(): Promise<string> {
    for (;;) {
      while (this.incoming.length === 0) {
        await suspend<void>((resolve) => {
          const wake = () => resolve();
          this.#waiters.add(wake);
          return () => {
            this.#waiters.delete(wake);
          };
        });
      }
      const item = this.incoming.shift();
      if (item instanceof Error) {
        throw item;
      }
      if (typeof item === "number") {
        await sleep(item);
        continue;
      }
      return JSON.stringify(item);
    }
  }

  async ping(): Promise<void> {}

  async close(): Promise<void> {
    this.state = State.CLOSED;
  }
}

/**
 * Answer the WebSocket connections opened inside `fn` with fakes.
 *
 * Each connection opened is the next one given, then a new one with no
 * replies. An `Error` given in their place fails that attempt to connect.
 *
 * @returns What `fn` returns, given the list of connections opened, in order.
 */
export async function fakeResponsesWebsocket<T>(
  connections: (FakeResponsesWebsocket | Error)[],
  fn: (opened: FakeResponsesWebsocket[]) => Promise<T> | T,
): Promise<T> {
  const pending = [...connections];
  const opened: FakeResponsesWebsocket[] = [];
  const spy = spyOn(
    OpenAIResponsesLLMService.prototype as any,
    "_websocketConnect",
  ).mockImplementation(
    async (uri: string, options: { additionalHeaders?: Record<string, string> } = {}) => {
      const connection = pending.shift() ?? new FakeResponsesWebsocket();
      if (connection instanceof Error) {
        throw connection;
      }
      connection.uri = uri;
      connection.headers = options.additionalHeaders ?? null;
      opened.push(connection);
      return connection;
    },
  );
  try {
    return await fn(opened);
  } finally {
    spy.mockRestore();
  }
}

/** Pipeline params that report the token usage of each response. */
export function usageMetricsParams(): PipelineParams {
  return new PipelineParams({ enableMetrics: true, enableUsageMetrics: true });
}

/** The token usage reported in the given frames' metrics. */
export function tokenUsage(frames: Iterable<Frame>): LLMTokenUsage[] {
  const usage: LLMTokenUsage[] = [];
  for (const frame of frames) {
    if (frame instanceof MetricsFrame) {
      for (const data of frame.data) {
        if (data instanceof LLMUsageMetricsData) {
          usage.push(data.value);
        }
      }
    }
  }
  return usage;
}

/** The errors among the given frames. */
export function errors(frames: Iterable<Frame>): string[] {
  return [...frames].filter((f): f is ErrorFrame => f instanceof ErrorFrame).map((f) => f.error);
}

/** The text the LLM produced among the given frames. */
export function texts(frames: Iterable<Frame>): string[] {
  return [...frames].filter((f): f is LLMTextFrame => f instanceof LLMTextFrame).map((f) => f.text);
}

/** The function calls the LLM started among the given frames. */
export function functionCalls(frames: Iterable<Frame>): FunctionCallFromLLM[] {
  const calls: FunctionCallFromLLM[] = [];
  for (const frame of frames) {
    if (frame instanceof FunctionCallsStartedFrame) {
      calls.push(...frame.functionCalls);
    }
  }
  return calls;
}
