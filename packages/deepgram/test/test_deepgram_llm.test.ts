// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_deepgram_llm.py

/**
 * Unit tests for the Deepgram LLM service's wire format.
 *
 * Porting note: `tests.openai_http_helpers.answered_by` patches httpx for the
 * duration of the service's construction. Here the service's client calls
 * `globalThis.fetch` at request time, so `fetch` is swapped for the whole test and
 * restored in `afterEach`.
 */

import { afterEach, expect, test } from "bun:test";
import { FunctionSchema } from "@pipedog/core/adapters/llm/schemas/function_schema";
import { ToolsSchema } from "@pipedog/core/adapters/llm/schemas/tools_schema";
import { LLMContextFrame, LLMTextFrame } from "@pipedog/core/frames/frames";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { runTest } from "@pipedog/core/tests/utils";
import { DeepgramLLMService, type DeepgramLLMServiceOptions } from "../src/llm.ts";

const _CHUNK = {
  id: "chatcmpl-1",
  object: "chat.completion.chunk",
  created: 0,
  model: "think-fast",
  choices: [{ index: 0, delta: { role: "assistant", content: "hi" } }],
};

const _COMPLETION = {
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 0,
  model: "think-fast",
  choices: [
    {
      index: 0,
      finish_reason: "stop",
      message: { role: "assistant", content: "hi" },
    },
  ],
};

interface RecordedRequest {
  url: URL;
  headers: Headers;
  content: string;
}

const _originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = _originalFetch;
});

/** A service whose requests, streamed or not, are recorded and answered locally. */
function _service(
  requests: RecordedRequest[],
  options: Partial<DeepgramLLMServiceOptions> = {},
): DeepgramLLMService {
  globalThis.fetch = (async (input: any, init?: any) => {
    const request = new Request(input, init);
    const content = await request.text();
    requests.push({ url: new URL(request.url), headers: request.headers, content });
    if (JSON.parse(content).stream) {
      const body = `data: ${JSON.stringify(_CHUNK)}\n\ndata: [DONE]\n\n`;
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return Response.json(_COMPLETION);
  }) as typeof fetch;
  return new DeepgramLLMService({ apiKey: "test-key", ...options });
}

test("test_request_matches_what_think_accepts", async () => {
  const requests: RecordedRequest[] = [];
  const service = _service(requests, {
    settings: new DeepgramLLMService.Settings({ temperature: 0.2, maxTokens: 20, topP: 0.5 }),
  });
  const context = new LLMContext({
    messages: [{ role: "developer", content: "Introduce yourself." }],
  });

  const [down] = await runTest(service, { framesToSend: [new LLMContextFrame({ context })] });

  expect(requests).toHaveLength(1);
  const request = requests[0]!;
  const body = JSON.parse(request.content);
  expect(request.url.host).toBe("api.deepgram.com");
  expect(request.url.pathname).toBe("/v1/think");
  expect(request.headers.get("authorization")).toBe("Token test-key");
  // `/v1/think` rejects unknown fields, so `max_tokens` and `top_p` must be left out.
  expect(new Set(Object.keys(body))).toEqual(
    new Set(["model", "temperature", "messages", "stream", "stream_options"]),
  );
  expect(body.temperature).toBe(0.2);
  expect(body.stream_options).toEqual({ include_usage: true });
  expect(body.messages).toEqual([{ role: "user", content: "Introduce yourself." }]);
  expect(
    down
      .filter((f): f is LLMTextFrame => f instanceof LLMTextFrame)
      .map((f) => f.text)
      .join(""),
  ).toBe("hi");
});

test("test_reasoning_effort_mip_opt_out_and_tools_reach_the_request", async () => {
  const requests: RecordedRequest[] = [];
  const service = _service(requests, {
    mipOptOut: false,
    settings: new DeepgramLLMService.Settings({ reasoningEffort: "none" }),
  });
  const tool = new FunctionSchema({
    name: "get_weather",
    description: "Get the weather.",
    properties: { location: { type: "string" } },
    required: ["location"],
  });
  const context = new LLMContext({
    messages: [{ role: "user", content: "Weather in Paris?" }],
    tools: new ToolsSchema({ standardTools: [tool] }),
    toolChoice: "auto",
  });

  await runTest(service, { framesToSend: [new LLMContextFrame({ context })] });

  expect(requests).toHaveLength(1);
  const body = JSON.parse(requests[0]!.content);
  expect(body.reasoning_effort).toBe("none");
  expect(body.mip_opt_out).toBe(false);
  expect(body.tools[0].function.name).toBe("get_weather");
  expect("tool_choice" in body).toBe(false);
});

test("test_run_inference_leaves_out_max_tokens_and_response_format", async () => {
  const requests: RecordedRequest[] = [];
  const service = _service(requests);
  const context = new LLMContext({ messages: [{ role: "user", content: "Say hi." }] });

  const result = await service.runInference(context, {
    maxTokens: 10,
    responseSchema: { type: "object" },
  });

  expect(requests).toHaveLength(1);
  const body = JSON.parse(requests[0]!.content);
  expect(result).toBe("hi");
  expect(requests[0]!.url.pathname).toBe("/v1/think");
  expect(new Set(Object.keys(body))).toEqual(new Set(["model", "messages", "stream"]));
  expect(body.stream).toBe(false);
});
