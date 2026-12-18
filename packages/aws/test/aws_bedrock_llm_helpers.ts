// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/aws_bedrock_llm_helpers.py

/**
 * A fake Bedrock runtime for AWSBedrockLLMService tests.
 *
 * `bedrockService()` builds a service whose `bedrock-runtime` client is a
 * `FakeBedrockClient`, so its `converseStream` calls reach a fake that records
 * each request and answers with the given stream events or error.
 *
 * DIVERGENCE: upstream patches `aiobotocore.session.get_session` to hand out
 * the fake client; here the service's `_createClient` (upstream's
 * `create_client("bedrock-runtime")`) is replaced on the instance.
 */

import { AWSBedrockLLMService, type AWSBedrockLLMServiceOptions } from "../src/llm.ts";

type Dict = Record<string, any>;

/** Answers `converseStream` with canned events, or fails as told. */
export class FakeBedrockClient {
  /** The stream events to answer with. */
  readonly events: Dict[];
  /** Thrown by `converseStream` itself, before any stream. */
  readonly error: unknown;
  /** Thrown by the stream after its events. */
  readonly streamError: unknown;
  readonly requests: Dict[] = [];

  constructor(
    events: Dict[] | null = null,
    options: { error?: unknown; streamError?: unknown } = {},
  ) {
    this.events = events ?? [];
    this.error = options.error ?? null;
    this.streamError = options.streamError ?? null;
  }

  async converseStream(request: Dict, _options?: { signal: AbortSignal }): Promise<Dict> {
    this.requests.push(request);
    if (this.error) throw this.error;
    return { stream: this.stream() };
  }

  async *stream(): AsyncGenerator<Dict> {
    for (const event of this.events) {
      yield event;
    }
    if (this.streamError) throw this.streamError;
  }
}

/** An AWSBedrockLLMService with test credentials that talks to the fake client. */
export function bedrockService(
  client: FakeBedrockClient,
  options: AWSBedrockLLMServiceOptions = {},
): AWSBedrockLLMService {
  const service = new AWSBedrockLLMService({
    awsAccessKey: "test",
    awsSecretKey: "test",
    awsRegion: "us-east-1",
    ...options,
  });
  (service as any)._createClient = () => client;
  return service;
}
