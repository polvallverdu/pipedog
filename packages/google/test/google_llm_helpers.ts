// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/google_llm_helpers.py

/** A stand-in for the google-genai client the Google LLM services send requests to. */

import { type Mock, mock, spyOn } from "bun:test";

import { GenerateContentResponse } from "@google/genai";
import { type Frame, LLMContextFrame } from "@pipedog/core/frames/frames";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { runTest } from "@pipedog/core/tests/utils";
import { GoogleLLMService, type GoogleLLMServiceOptions } from "../src/llm.ts";
import { GoogleVertexLLMService, type GoogleVertexLLMServiceOptions } from "../src/vertex/llm.ts";

/** A service account's JSON, as the Vertex services take it. */
export const SERVICE_ACCOUNT_JSON = JSON.stringify({
  type: "service_account",
  project_id: "test-project",
});

/** A stream that yields the given chunks and then ends. */
export function chunks(
  ...responses: GenerateContentResponse[]
): () => AsyncGenerator<GenerateContentResponse> {
  return async function* stream() {
    for (const response of responses) {
      yield response;
    }
  };
}

export interface FakeGenaiModelsOptions {
  /** What a one-shot `generateContent` request returns. */
  response?: GenerateContentResponse | null;
  /** Raised by every request instead of answering it. */
  error?: unknown;
}

/**
 * Answers the client's `models` requests with canned responses.
 *
 * Each streamed request gets the next of the given streams, the last one
 * again once they run out. Every request's arguments are recorded.
 */
export class FakeGenaiModels {
  requests: Record<string, any>[] = [];
  streams: (() => AsyncGenerator<GenerateContentResponse>)[];
  response: GenerateContentResponse;
  error: unknown;

  /**
   * @param streams Each one makes the chunks of one streamed response.
   * @param options.response What a one-shot `generateContent` request returns.
   * @param options.error Raised by every request instead of answering it.
   */
  constructor(
    streams: (() => AsyncGenerator<GenerateContentResponse>)[] = [],
    options: FakeGenaiModelsOptions = {},
  ) {
    this.streams = streams.length > 0 ? streams : [chunks()];
    this.response =
      options.response ?? Object.assign(new GenerateContentResponse(), { candidates: [] });
    this.error = options.error ?? null;
  }

  /** Record a streamed request and return its stream. */
  async generateContentStream(
    params: Record<string, any>,
  ): Promise<AsyncGenerator<GenerateContentResponse>> {
    this.requests.push(params);
    if (this.error) {
      throw this.error;
    }
    return this.streams[Math.min(this.requests.length, this.streams.length) - 1]!();
  }

  /** Record a one-shot request and return its response. */
  async generateContent(params: Record<string, any>): Promise<GenerateContentResponse> {
    this.requests.push(params);
    if (this.error) {
      throw this.error;
    }
    return this.response;
  }
}

/** A client whose `models` is the given fake. */
export function fakeGenaiClient(models: FakeGenaiModels): any {
  return { models, aclose: async () => {} };
}

/** A GoogleLLMService that sends its requests to the given fake. */
export function googleLlmService(
  models: FakeGenaiModels | null = null,
  options: Partial<GoogleLLMServiceOptions> = {},
): GoogleLLMService {
  const client = fakeGenaiClient(models ?? new FakeGenaiModels());
  const createClient = spyOn(GoogleLLMService.prototype, "createClient").mockImplementation(
    function (this: GoogleLLMService) {
      (this as any)._client = client;
    },
  );
  try {
    return new GoogleLLMService({ apiKey: "test-key", ...options });
  } finally {
    createClient.mockRestore();
  }
}

/**
 * A GoogleVertexLLMService that sends its requests to the given fake.
 *
 * @returns The service and the mock standing in for the client class: each
 *   client the service creates records its constructor options as a call.
 */
export function googleVertexLlmService(
  models: FakeGenaiModels | null = null,
  options: Partial<GoogleVertexLLMServiceOptions> = {},
): [GoogleVertexLLMService, Mock<(options: Record<string, any>) => void>] {
  const client = fakeGenaiClient(models ?? new FakeGenaiModels());
  const clientClass = mock((_options: Record<string, any>) => {});
  const createClient = spyOn(GoogleVertexLLMService.prototype, "createClient").mockImplementation(
    function (this: any) {
      // The parent constructor calls this before the Vertex options are stored.
      if (this._location === undefined) {
        return;
      }
      clientClass({
        vertexai: true,
        project: this._projectId,
        location: this._location,
      });
      this._client = client;
    },
  );
  try {
    const service = new GoogleVertexLLMService({
      projectId: "test-project",
      credentials: SERVICE_ACCOUNT_JSON,
      ...options,
    });
    return [service, clientClass];
  } finally {
    createClient.mockRestore();
  }
}

export interface RunContextOptions {
  /** Whether the service reports its token usage. */
  usageMetrics?: boolean;
}

/**
 * Run a context through the service in a pipeline.
 *
 * @param service The service to run.
 * @param context The context to send; an empty one by default.
 * @returns The frames the service pushed downstream and upstream.
 */
export async function runContext(
  service: GoogleLLMService,
  context: LLMContext | null = null,
  options: RunContextOptions = {},
): Promise<[Frame[], Frame[]]> {
  const usageMetrics = options.usageMetrics ?? false;
  const params = new PipelineParams({
    enableMetrics: usageMetrics,
    enableUsageMetrics: usageMetrics,
  });
  const [down, up] = await runTest(service, {
    framesToSend: [new LLMContextFrame({ context: context ?? new LLMContext() })],
    pipelineParams: params,
  });
  return [[...down], [...up]];
}
