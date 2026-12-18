// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/anthropic_llm_helpers.py

/** A fake Anthropic client for AnthropicLLMService tests. */

export interface FakeAnthropicClientOptions {
  /** The events a streaming request yields. */
  events?: Iterable<unknown>;
  /** The message a one-shot request returns. Defaults to one with no content. */
  message?: unknown;
  /** An exception every request raises, if set. */
  error?: Error | null;
}

/**
 * Stands in for `AsyncAnthropic`, passed to the service as `client`.
 *
 * Records the params of every `beta.messages.create` call. A streaming
 * request gets `events` as its stream and a one-shot request gets
 * `message`; with `error` set, every request raises it instead.
 */
export class FakeAnthropicClient {
  readonly requests: Record<string, unknown>[] = [];
  events: unknown[];
  message: unknown;
  error: Error | null;
  readonly beta: { messages: { create: (params: Record<string, unknown>) => Promise<unknown> } };

  constructor(options: FakeAnthropicClientOptions = {}) {
    this.events = [...(options.events ?? [])];
    this.message = options.message ?? { content: [], stop_reason: "end_turn" };
    this.error = options.error ?? null;
    this.beta = { messages: { create: (params) => this.create(params) } };
  }

  /** Record a request and answer it. */
  async create(params: Record<string, unknown>): Promise<unknown> {
    this.requests.push(params);
    if (this.error) {
      throw this.error;
    }
    if (params.stream) {
      return this.stream();
    }
    return this.message;
  }

  /** Yield the canned stream events. */
  async *stream(): AsyncGenerator<unknown> {
    for (const event of this.events) {
      yield event;
    }
  }
}
