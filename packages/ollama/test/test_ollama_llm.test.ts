// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_ollama_llm.py

/**
 * Unit tests for the Ollama LLM service's client configuration and requests.
 *
 * Porting note: `tests.openai_http_helpers.answered_by` patches httpx for the
 * duration of the service's construction. Here the SDK reads `globalThis.fetch`
 * when the client is created, so `fetch` is swapped for the same span.
 */

import { expect, test } from "bun:test";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { OLLamaLLMService, type OLLamaLLMServiceOptions } from "../src/llm.ts";

const _COMPLETION = {
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 0,
  model: "llama2",
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Hi!" } }],
};

interface RecordedRequest {
  url: URL;
  headers: Headers;
  content: string;
}

/** A service whose requests are recorded and answered locally. */
function _service(requests: RecordedRequest[], options: OLLamaLLMServiceOptions = {}) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const request = new Request(input, init);
    requests.push({
      url: new URL(request.url),
      headers: request.headers,
      content: await request.text(),
    });
    return new Response(JSON.stringify(_COMPLETION), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    return new OLLamaLLMService(options);
  } finally {
    globalThis.fetch = original;
  }
}

async function _sayHello(
  service: OLLamaLLMService,
  options: { maxTokens?: number | null } = {},
): Promise<string | null> {
  const context = new LLMContext({ messages: [{ role: "user", content: "Hello" }] });
  return await service.runInference(context, options);
}

test("test_api_key_is_sent_to_the_server", async () => {
  const requests: RecordedRequest[] = [];
  const service = _service(requests, { apiKey: "proxy-key" });

  await _sayHello(service);

  expect(requests).toHaveLength(1);
  expect(requests[0]!.headers.get("authorization")).toBe("Bearer proxy-key");
});

test("test_local_ollama_needs_no_api_key", async () => {
  const requests: RecordedRequest[] = [];
  const service = _service(requests);

  await _sayHello(service);

  expect(requests).toHaveLength(1);
  expect(requests[0]!.url.hostname).toBe("localhost");
  expect(requests[0]!.headers.get("authorization")).toBe("Bearer ollama");
});

test("test_run_inference_caps_the_reply_with_max_tokens", async () => {
  const requests: RecordedRequest[] = [];
  const service = _service(requests);

  const result = await _sayHello(service, { maxTokens: 50 });

  expect(result).toBe("Hi!");
  expect(requests).toHaveLength(1);
  const params = JSON.parse(requests[0]!.content);
  expect(params.max_tokens).toBe(50);
  expect("max_completion_tokens" in params).toBe(false);
});
