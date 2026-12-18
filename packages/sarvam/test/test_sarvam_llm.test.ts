// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_sarvam_llm.py

/**
 * Tests for SarvamLLMService.
 *
 * Porting notes:
 * - `patch.object(SarvamLLMService, "create_client")` -> `spyOn` on the
 *   prototype's `createClient`, restored right after construction. The base
 *   class's `createClient` is spied on `OpenAILLMService.prototype`, which is
 *   what `super.createClient()` reaches. `patch("...base_llm.AsyncOpenAI",
 *   return_value=client)` is the same spy returning the mock client.
 * - DIVERGENCE: the Python SDK takes `extra_body` as a keyword and merges it
 *   into the request on the wire, so upstream asserts on
 *   `call_kwargs["extra_body"]`. Here the service flattens `extra_body` into
 *   the request body itself (`_requestBody`), so the client mock sees
 *   `wiki_grounding` at the top level and no `extra_body` key.
 * - `patch("pipecat.services.llm_service.logger")` -> `spyOn` on the shared
 *   `logger`, keeping the thinking-default records by level.
 * - `_FakeSarvamError(body)` keeps its `body` attribute.
 * - `_contains_pipecat_not_given` also treats `undefined` (the OpenAI SDK's
 *   not-given value in this port) as not given.
 * - The JS SDK's stream is closed through `stream.controller.abort()`
 *   (Python: `stream.close()`).
 */

import { expect, mock, spyOn, test } from "bun:test";
import { Event, TimeoutError } from "@pipedog/asyncio";
import {
  OPENAI_NOT_GIVEN,
  type OpenAILLMInvocationParams,
} from "@pipedog/core/adapters/llm/services/open_ai_adapter";
import {
  ErrorFrame,
  InterruptionFrame,
  LLMContextFrame,
  LLMUpdateSettingsFrame,
} from "@pipedog/core/frames/frames";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { LOG_LEVELS, type LogLevel, logger } from "@pipedog/core/utils/logger";
import { NotGiven } from "@pipedog/core/utils/types";
import { OpenAILLMService } from "@pipedog/openai/llm";
import { sdkHeaders } from "../src/_sdk.ts";
import { SarvamLLMService } from "../src/llm.ts";

type Any = any;

// Pipecat/<version> Python/<version> upstream; the TS port sends its own User-Agent.
const PIPECAT_USER_AGENT = sdkHeaders()["User-Agent"];

const IMAGE_MESSAGE = {
  role: "user",
  content: [
    { type: "text", text: "Describe this image." },
    {
      type: "image_url",
      image_url: { url: "data:image/png;base64,iVBORw0KGgo...", detail: "auto" },
    },
  ],
};

/** A mocked OpenAI client whose `chat.completions.create` is a mock. */
function mockClient(): Any {
  return {
    chat: { completions: { create: mock(async (..._args: Any[]): Promise<Any> => undefined) } },
  };
}

/** A service and the mock OpenAI client it sends its requests to. */
function _service(settings: SarvamLLMService.Settings): [SarvamLLMService, Any] {
  const client = mockClient();
  const spy = spyOn(OpenAILLMService.prototype, "createClient").mockImplementation(
    () => client as Any,
  );
  try {
    return [new SarvamLLMService({ apiKey: "test-key", settings }), client];
  } finally {
    spy.mockRestore();
  }
}

function _completion(text: string): Any {
  return { choices: [{ message: { content: text } }] };
}

function _hello(): LLMContext {
  return new LLMContext({ messages: [{ role: "user", content: "Hello" }] });
}

/** The errors the service reports while answering a context in a pipeline. */
async function _errors(service: SarvamLLMService, context: LLMContext): Promise<string[]> {
  const [, up] = await runTest(service, { framesToSend: [new LLMContextFrame({ context })] });
  return up.filter((f): f is ErrorFrame => f instanceof ErrorFrame).map((f) => f.error);
}

/** A chunk stream that sends one empty chunk and then waits forever, recording its close. */
class HangingStream {
  closed = false;
  // The SDK's stream is closed through its controller.
  controller = {
    abort: () => {
      this.closed = true;
    },
  };

  async *[Symbol.asyncIterator](): AsyncGenerator<Any> {
    yield { usage: null, model: null, choices: [] };
    await new Event().wait();
  }
}

class FakeSarvamError extends Error {
  body: unknown;
  constructor(body: unknown) {
    super("Request failed");
    this.body = body;
  }
}

class FakeSarvamResponseError extends Error {}

function containsPipecatNotGiven(value: unknown): boolean {
  if (value instanceof NotGiven) return true;
  if (value === undefined) return true;
  if (Array.isArray(value)) return value.some(containsPipecatNotGiven);
  if (value !== null && typeof value === "object") {
    return Object.values(value).some(containsPipecatNotGiven);
  }
  return false;
}

function invocation(overrides: Partial<OpenAILLMInvocationParams> = {}): OpenAILLMInvocationParams {
  return {
    messages: [{ role: "user", content: "Hello" }],
    tools: OPENAI_NOT_GIVEN,
    tool_choice: OPENAI_NOT_GIVEN,
    ...overrides,
  } as OpenAILLMInvocationParams;
}

/** Construct a service with `createClient` stubbed (patch.object(cls, "create_client")). */
function make(settings?: Any, extra: Record<string, unknown> = {}): Any {
  const spy = spyOn(SarvamLLMService.prototype, "createClient").mockImplementation(
    () => ({}) as Any,
  );
  try {
    return new SarvamLLMService({
      apiKey: "test-key",
      settings: settings ? new SarvamLLMService.Settings(settings) : null,
      ...extra,
    });
  } finally {
    spy.mockRestore();
  }
}

/** Construct a service while recording what the base `createClient` receives. */
function makeRecording(
  settings?: Any,
  extra: Record<string, unknown> = {},
): { calls: Any[][]; service: Any } {
  const spy = spyOn(OpenAILLMService.prototype, "createClient").mockImplementation(
    () => ({}) as Any,
  );
  try {
    const service = new SarvamLLMService({
      apiKey: "test-key",
      settings: settings ? new SarvamLLMService.Settings(settings) : null,
      ...extra,
    });
    return { calls: spy.mock.calls as Any[][], service };
  } finally {
    spy.mockRestore();
  }
}

function mockAdapter(inv?: OpenAILLMInvocationParams): Any {
  // Adapter mock with an async getLlmInvocationParams.
  return {
    getLlmInvocationParams: mock(async () => inv),
    getMessagesForLogging: mock(() => []),
  };
}

test("test_sarvam_llm_constructor_rejects_unsupported_model", () => {
  expect(() => make({ model: "sarvam-100b" })).toThrow("Unsupported Sarvam LLM model");
});

test.each([
  "deepseekv4.1-flash",
  "deepseekv4.1-flash-1017",
  "deepseekv4.1-flash-1017-interactive",
  "gemma4",
  "glm5.3",
  "glm5.3-flash",
  "qwen38-27b",
  "sarvam-105b",
  "sarvam-105b-conversations",
])("test_sarvam_llm_constructor_accepts_supported_models[%s]", (model) => {
  const service = make({ model });
  expect(service._settings.model).toBe(model);
});

test("test_sarvam_llm_default_model_is_sarvam_105b", () => {
  const service = make();
  expect(service._settings.model).toBe("sarvam-105b");
});

test.each([
  ["sarvam-105b", "https://api.sarvam.ai/v2"],
  ["deepseekv4.1-flash", "https://api.sarvam.ai/v2"],
  ["deepseekv4.1-flash-1017", "https://api.sarvam.ai/v2"],
  ["deepseekv4.1-flash-1017-interactive", "https://api.sarvam.ai/v2"],
  ["gemma4", "https://api.sarvam.ai/v2"],
  ["glm5.3", "https://api.sarvam.ai/v2"],
  ["glm5.3-flash", "https://api.sarvam.ai/v2"],
  ["qwen38-27b", "https://api.sarvam.ai/v2"],
  ["sarvam-105b-conversations", "https://api.sarvam.ai/v1"],
])("test_sarvam_llm_default_base_url_resolved_per_model[%s-%s]", (model, expectedBaseUrl) => {
  const { calls } = makeRecording({ model });
  expect(calls[0]![0].baseUrl).toBe(expectedBaseUrl);
});

test("test_sarvam_llm_explicit_base_url_overrides_model_default", () => {
  const { calls } = makeRecording(
    { model: "sarvam-105b-conversations" },
    { baseUrl: "https://custom.example.com/v3" },
  );
  expect(calls[0]![0].baseUrl).toBe("https://custom.example.com/v3");
});

test("test_sarvam_llm_create_client_injects_required_headers", () => {
  const { calls } = makeRecording({ model: "sarvam-105b" });

  const headers = calls[0]![0].defaultHeaders;
  expect(headers["api-subscription-key"]).toBe("test-key");
  expect(headers["User-Agent"]).toBe(PIPECAT_USER_AGENT);
});

test.each(["none", "low", "medium", "high", "max"])(
  "test_sarvam_llm_reasoning_effort_passed_to_request[%s]",
  (reasoningEffort) => {
    const service = make({ model: "sarvam-105b", reasoningEffort });

    const builtParams = service.buildChatCompletionParams(invocation());
    expect(builtParams.reasoning_effort).toBe(reasoningEffort);
  },
);

test("test_sarvam_llm_create_client_merges_default_headers", () => {
  const { calls } = makeRecording(
    { model: "sarvam-105b" },
    { defaultHeaders: { "X-Test-Header": "enabled", "User-Agent": "custom-agent" } },
  );

  const headers = calls[0]![0].defaultHeaders;
  expect(headers["X-Test-Header"]).toBe("enabled");
  expect(headers["api-subscription-key"]).toBe("test-key");
  expect(headers["User-Agent"]).toBe(PIPECAT_USER_AGENT);
});

test("test_sarvam_llm_build_params_excludes_pipecat_not_given_sentinel", () => {
  const service = make({ model: "sarvam-105b" });

  const builtParams = service.buildChatCompletionParams(invocation());

  // `undefined` values are dropped from the request body by JSON encoding;
  // the OpenAI-side sentinel is only checked here for Pipecat's NOT_GIVEN.
  expect(
    Object.values(builtParams).some((v) => v instanceof NotGiven) ||
      containsPipecatNotGiven(JSON.parse(JSON.stringify(builtParams))),
  ).toBe(false);
});

test("test_sarvam_llm_omits_optional_sarvam_fields_when_unset", () => {
  const service = make({ model: "sarvam-105b" });

  const builtParams = service.buildChatCompletionParams(invocation());

  expect("wiki_grounding" in builtParams).toBe(false);
  expect("reasoning_effort" in builtParams).toBe(false);
});

test("test_sarvam_llm_wiki_grounding_passed_via_extra_body", () => {
  const service = make({ model: "sarvam-105b", wikiGrounding: true });

  const builtParams = service.buildChatCompletionParams(invocation());

  expect("wiki_grounding" in builtParams).toBe(false);
  expect(builtParams.extra_body.wiki_grounding).toBe(true);
});

test("test_sarvam_llm_build_chat_completion_params_filters_unsupported_fields", () => {
  const service = make({
    model: "sarvam-105b",
    temperature: 0.7,
    maxTokens: 128,
    wikiGrounding: false,
    reasoningEffort: "medium",
  });

  const builtParams = service.buildChatCompletionParams(invocation());

  expect("stream_options" in builtParams).toBe(false);
  expect("max_completion_tokens" in builtParams).toBe(false);
  expect("service_tier" in builtParams).toBe(false);
  expect("wiki_grounding" in builtParams).toBe(false);
  expect(builtParams.extra_body.wiki_grounding).toBe(false);
  expect(builtParams.reasoning_effort).toBe("medium");
});

test("test_sarvam_llm_build_params_forward_core_and_extra_fields", () => {
  const service = make({
    model: "sarvam-105b",
    temperature: 0.9,
    topP: 0.8,
    frequencyPenalty: 0.1,
    presencePenalty: 0.2,
    seed: 11,
    maxTokens: 222,
    extra: { n: 2 },
  });

  const builtParams = service.buildChatCompletionParams(invocation());

  expect(builtParams.temperature).toBe(0.9);
  expect(builtParams.top_p).toBe(0.8);
  expect(builtParams.frequency_penalty).toBe(0.1);
  expect(builtParams.presence_penalty).toBe(0.2);
  expect(builtParams.seed).toBe(11);
  expect(builtParams.max_tokens).toBe(222);
  expect(builtParams.n).toBe(2);
});

test.each([
  [{ maxCompletionTokens: 64 }, 64],
  [{ extra: { max_completion_tokens: 48 } }, 48],
  [{ maxTokens: 32, maxCompletionTokens: 64 }, 32],
  [{ maxTokens: null, maxCompletionTokens: 64 }, 64],
  [{ maxCompletionTokens: null }, OPENAI_NOT_GIVEN],
  [{}, OPENAI_NOT_GIVEN],
])(
  "test_sarvam_llm_max_completion_tokens_sent_as_max_tokens[%#]",
  (settingsKwargs, expectedMaxTokens) => {
    const service = make({ model: "sarvam-105b", ...settingsKwargs });

    const builtParams = service.buildChatCompletionParams(invocation());

    expect(builtParams.max_tokens).toBe(expectedMaxTokens);
    expect("max_completion_tokens" in builtParams).toBe(false);
  },
);

test("test_sarvam_llm_extra_body_merges_with_user_extra", () => {
  const service = make({
    model: "sarvam-105b",
    wikiGrounding: true,
    extra: { extra_body: { user_field: 1 } },
  });

  const builtParams = service.buildChatCompletionParams(invocation());

  expect(builtParams.extra_body.user_field).toBe(1);
  expect(builtParams.extra_body.wiki_grounding).toBe(true);
});

test("test_sarvam_llm_tool_choice_requires_non_empty_tools", async () => {
  const [service, client] = _service(new SarvamLLMService.Settings({ model: "sarvam-105b" }));

  const errors = await _errors(
    service,
    new LLMContext({ messages: [{ role: "user", content: "Hello" }], toolChoice: "required" }),
  );

  expect(errors).toHaveLength(1);
  expect(client.chat.completions.create).not.toHaveBeenCalled();
  expect(errors[0]).toContain("requires non-empty `tools`");
});

test("test_sarvam_llm_tool_choice_with_tools_is_allowed", () => {
  const service = make({ model: "sarvam-105b" });

  const builtParams = service.buildChatCompletionParams(
    invocation({
      tools: [
        {
          type: "function",
          function: {
            name: "lookup_weather",
            description: "Lookup weather",
            parameters: {
              type: "object",
              properties: { city: { type: "string" } },
              required: ["city"],
            },
          },
        },
      ],
      tool_choice: "required",
    }),
  );
  expect(builtParams.tool_choice).toBe("required");
  expect(builtParams.tools[0].function.name).toBe("lookup_weather");
});

test("test_sarvam_llm_rejects_image_input_on_non_vision_model", async () => {
  const [service, client] = _service(new SarvamLLMService.Settings({ model: "sarvam-105b" }));

  const errors = await _errors(service, new LLMContext({ messages: [IMAGE_MESSAGE as Any] }));

  expect(errors).toHaveLength(1);
  expect(client.chat.completions.create).not.toHaveBeenCalled();
  expect(errors[0]).toContain("does not support image input");
});

test.each(["gemma4", "qwen38-27b"])(
  "test_sarvam_llm_accepts_image_input_on_vision_models[%s]",
  (model) => {
    const service = make({ model });

    const builtParams = service.buildChatCompletionParams(
      invocation({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Describe this image." },
              {
                type: "image_url",
                image_url: { url: "data:image/png;base64,iVBORw0KGgo...", detail: "auto" },
              },
            ],
          },
        ] as Any,
      }),
    );
    expect(builtParams.model).toBe(model);
  },
);

test("test_sarvam_llm_conversations_rejects_reasoning_effort", async () => {
  const [service, client] = _service(
    new SarvamLLMService.Settings({ model: "sarvam-105b-conversations", reasoningEffort: "high" }),
  );

  const errors = await _errors(service, _hello());

  expect(errors).toHaveLength(1);
  expect(client.chat.completions.create).not.toHaveBeenCalled();
  expect(errors[0]).toContain("does not support reasoning_effort");
});

test("test_sarvam_llm_conversations_rejects_wiki_grounding", async () => {
  const [service, client] = _service(
    new SarvamLLMService.Settings({ model: "sarvam-105b-conversations", wikiGrounding: true }),
  );

  const errors = await _errors(service, _hello());

  expect(errors).toHaveLength(1);
  expect(client.chat.completions.create).not.toHaveBeenCalled();
  expect(errors[0]).toContain("does not support wiki_grounding");
});

test("test_sarvam_llm_conversations_rejects_image_input", async () => {
  const [service, client] = _service(
    new SarvamLLMService.Settings({ model: "sarvam-105b-conversations" }),
  );

  const errors = await _errors(service, new LLMContext({ messages: [IMAGE_MESSAGE as Any] }));

  expect(errors).toHaveLength(1);
  expect(client.chat.completions.create).not.toHaveBeenCalled();
  expect(errors[0]).toContain("does not support image input");
});

test("test_sarvam_llm_conversations_supports_tool_calling", () => {
  const service = make({ model: "sarvam-105b-conversations" });

  const builtParams = service.buildChatCompletionParams(
    invocation({
      messages: [{ role: "user", content: "Weather in Delhi?" }],
      tools: [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "Get weather for a city",
            parameters: {
              type: "object",
              properties: { city: { type: "string" } },
              required: ["city"],
            },
          },
        },
      ],
      tool_choice: "auto",
    }),
  );
  expect(builtParams.tool_choice).toBe("auto");
  expect(builtParams.tools[0].function.name).toBe("get_weather");
});

test("test_sarvam_llm_glm53_supports_reasoning_effort", () => {
  const service = make({ model: "glm5.3", reasoningEffort: "high" });

  const builtParams = service.buildChatCompletionParams(invocation());
  expect(builtParams.reasoning_effort).toBe("high");
});

test("test_sarvam_llm_glm53_rejects_wiki_grounding", async () => {
  const [service, client] = _service(
    new SarvamLLMService.Settings({ model: "glm5.3", wikiGrounding: true }),
  );

  const errors = await _errors(service, _hello());

  expect(errors).toHaveLength(1);
  expect(client.chat.completions.create).not.toHaveBeenCalled();
  expect(errors[0]).toContain("does not support wiki_grounding");
});

test("test_sarvam_llm_glm53_rejects_image_input", async () => {
  const [service, client] = _service(new SarvamLLMService.Settings({ model: "glm5.3" }));

  const errors = await _errors(service, new LLMContext({ messages: [IMAGE_MESSAGE as Any] }));

  expect(errors).toHaveLength(1);
  expect(client.chat.completions.create).not.toHaveBeenCalled();
  expect(errors[0]).toContain("does not support image input");
});

test("test_sarvam_llm_update_settings_applies_runtime_sarvam_fields", async () => {
  const [service] = _service(new SarvamLLMService.Settings({ model: "sarvam-105b" }));

  const [, up] = await runTest(service, {
    framesToSend: [
      new LLMUpdateSettingsFrame({
        delta: new SarvamLLMService.Settings({ wikiGrounding: true, reasoningEffort: "low" }),
      }),
    ],
  });

  const builtParams = service.buildChatCompletionParams(invocation());

  expect(up.some((f) => f instanceof ErrorFrame)).toBe(false);
  expect(builtParams.extra_body.wiki_grounding).toBe(true);
  expect(builtParams.reasoning_effort).toBe("low");
});

test("test_sarvam_llm_vision_validation_skips_non_dict_messages", async () => {
  const [service, client] = _service(new SarvamLLMService.Settings({ model: "sarvam-105b" }));
  client.chat.completions.create.mockImplementation(async () => _completion("Hi"));

  // Non-dict entries should be skipped by vision validation, not cause an error
  const adapter = mockAdapter(
    invocation({ messages: ["not a dict", null, { role: "user", content: "Hello" }] as Any }),
  );
  (service as Any).getLlmAdapter = mock(() => adapter);

  const result = await service.runInference(new LLMContext());

  expect(result).toBe("Hi");
  expect(client.chat.completions.create).toHaveBeenCalledTimes(1);
});

test("test_sarvam_llm_run_inference_with_llm_context", async () => {
  const settings = new SarvamLLMService.Settings({
    model: "sarvam-105b",
    temperature: 0.7,
    maxTokens: 100,
    frequencyPenalty: 0.5,
    seed: 42,
    wikiGrounding: true,
    reasoningEffort: "high",
    systemInstruction: "You are a helpful assistant",
  });
  const [service, client] = _service(settings);
  client.chat.completions.create.mockImplementation(async () =>
    _completion("Hello! How can I help you today?"),
  );
  const context = new LLMContext({ messages: [{ role: "user", content: "Hello, world!" }] });

  const result = await service.runInference(context);

  expect(result).toBe("Hello! How can I help you today?");
  const callKwargs = client.chat.completions.create.mock.calls[0][0];
  expect(callKwargs.stream).toBe(false);
  expect("stream_options" in callKwargs).toBe(false);
  expect("max_completion_tokens" in callKwargs).toBe(false);
  expect("service_tier" in callKwargs).toBe(false);
  // The request body carries `extra_body` flattened (see the porting notes).
  expect("extra_body" in callKwargs).toBe(false);
  expect(callKwargs.wiki_grounding).toBe(true);
  expect(callKwargs.reasoning_effort).toBe("high");
});

test("test_sarvam_llm_run_inference_with_llm_context_object", async () => {
  const [service, client] = _service(
    new SarvamLLMService.Settings({ model: "sarvam-105b", wikiGrounding: true }),
  );
  client.chat.completions.create.mockImplementation(async () =>
    _completion("Hello from LLM context"),
  );

  const result = await service.runInference(_hello());

  expect(result).toBe("Hello from LLM context");
  const callKwargs = client.chat.completions.create.mock.calls[0][0];
  expect("extra_body" in callKwargs).toBe(false);
  expect(callKwargs.wiki_grounding).toBe(true);
});

test("test_sarvam_llm_run_inference_max_tokens_override", async () => {
  const [service, client] = _service(
    new SarvamLLMService.Settings({ model: "sarvam-105b", maxTokens: 100 }),
  );
  client.chat.completions.create.mockImplementation(async () => _completion("token override"));

  await service.runInference(_hello(), { maxTokens: 23 });

  const callKwargs = client.chat.completions.create.mock.calls[0][0];
  expect(callKwargs.max_tokens).toBe(23);
  expect("max_completion_tokens" in callKwargs).toBe(false);
});

test.each([
  [null, 100],
  [23, 23],
])(
  "test_sarvam_llm_run_inference_max_completion_tokens[%p-%p]",
  async (override, expectedMaxTokens) => {
    const [service, client] = _service(
      new SarvamLLMService.Settings({ model: "sarvam-105b", maxCompletionTokens: 100 }),
    );
    client.chat.completions.create.mockImplementation(async () => _completion("token limit"));

    await service.runInference(_hello(), { maxTokens: override });

    const callKwargs = client.chat.completions.create.mock.calls[0][0];
    expect(callKwargs.max_tokens).toBe(expectedMaxTokens);
    expect("max_completion_tokens" in callKwargs).toBe(false);
  },
);

test("test_sarvam_llm_run_inference_forwards_system_instruction", async () => {
  const [service, client] = _service(new SarvamLLMService.Settings({ model: "sarvam-105b" }));
  client.chat.completions.create.mockImplementation(async () =>
    _completion("instruction override"),
  );

  await service.runInference(_hello(), { systemInstruction: "You are a concise assistant." });

  const messages = client.chat.completions.create.mock.calls[0][0].messages;
  expect(messages[0]).toEqual({ role: "system", content: "You are a concise assistant." });
});

test("test_sarvam_llm_timeout_errors_are_not_wrapped", async () => {
  const [service, client] = _service(new SarvamLLMService.Settings({ model: "sarvam-105b" }));
  client.chat.completions.create.mockImplementation(async () => {
    throw new TimeoutError();
  });

  await expect(service.runInference(_hello())).rejects.toBeInstanceOf(TimeoutError);
});

test("test_sarvam_llm_run_inference_surfaces_raw_server_error", async () => {
  const [service, client] = _service(new SarvamLLMService.Settings({ model: "sarvam-105b" }));
  client.chat.completions.create.mockImplementation(async () => {
    throw new FakeSarvamError({ error: { message: "model is not available for this account" } });
  });

  let caught: unknown = null;
  try {
    await service.runInference(_hello());
  } catch (e) {
    caught = e;
  }

  expect(caught).toBeInstanceOf(FakeSarvamError);
  expect((caught as FakeSarvamError).body).toEqual({
    error: { message: "model is not available for this account" },
  });
});

test("test_sarvam_llm_get_chat_completions_propagates_response_error", async () => {
  const [service, client] = _service(new SarvamLLMService.Settings({ model: "sarvam-105b" }));
  client.chat.completions.create.mockImplementation(async () => {
    throw new FakeSarvamResponseError("invalid request format");
  });

  await expect(service.getChatCompletions(_hello())).rejects.toThrow("invalid request format");
});

test("test_sarvam_llm_process_frame_surfaces_raw_server_error", async () => {
  const [service, client] = _service(new SarvamLLMService.Settings({ model: "sarvam-105b" }));
  client.chat.completions.create.mockImplementation(async () => {
    throw new FakeSarvamError({ error: { message: "tool schema is invalid" } });
  });

  const [, up] = await runTest(service, {
    framesToSend: [new LLMContextFrame({ context: _hello() })],
  });

  const errors = up.filter((f): f is ErrorFrame => f instanceof ErrorFrame);
  expect(errors).toHaveLength(1);
  const error = errors[0]!;
  expect(error.error).toContain("Error during completion: Request failed");
  expect(error.exception).toBeInstanceOf(FakeSarvamError);
  expect((error.exception as FakeSarvamError).body).toEqual({
    error: { message: "tool schema is invalid" },
  });
});

test("test_sarvam_llm_stream_closed_on_interruption", async () => {
  const [service, client] = _service(new SarvamLLMService.Settings({ model: "sarvam-105b" }));
  const stream = new HangingStream();
  client.chat.completions.create.mockImplementation(async () => stream);

  await runTest(service, {
    framesToSend: [
      new LLMContextFrame({ context: _hello() }),
      new SleepFrame({ sleep: 0.2 }),
      new InterruptionFrame(),
    ],
  });

  expect(client.chat.completions.create).toHaveBeenCalledTimes(1);
  expect(stream.closed).toBe(true);
});

function _thinkingParams(service: Any): Record<string, any> {
  return service.buildChatCompletionParams(invocation());
}

function _thinkingService(baseUrl: string | null = null, settings: Any = {}): Any {
  return make(settings, { baseUrl });
}

/**
 * Capture the shared logger's records (`patch("pipecat.services.llm_service.logger")`),
 * grouped by level method.
 */
function mockLogger(): {
  info: { mock: { calls: string[][] } };
  warning: { mock: { calls: string[][] } };
  debug: { mock: { calls: string[][] } };
  restore: () => void;
} {
  const calls: Record<string, string[][]> = { INFO: [], WARNING: [], DEBUG: [] };
  const previous = (Object.keys(LOG_LEVELS) as LogLevel[])
    .sort((a, b) => LOG_LEVELS[a] - LOG_LEVELS[b])
    .find((l) => logger.isEnabledFor(l));
  logger.setLevel("TRACE");
  const remove = logger.addSink((record) => {
    // Only the thinking-default lines of the service under test.
    if (record.message.includes("thinking") && record.level in calls) {
      calls[record.level]!.push([record.message]);
    }
  });
  return {
    info: { mock: { calls: calls.INFO! } },
    warning: { mock: { calls: calls.WARNING! } },
    debug: { mock: { calls: calls.DEBUG! } },
    restore: () => {
      remove();
      if (previous) logger.setLevel(previous);
    },
  };
}

test.each([
  ["gemma4", "none"],
  ["deepseekv4.1-flash", "none"],
  ["deepseekv4.1-flash-1017", "none"],
  ["deepseekv4.1-flash-1017-interactive", "none"],
  ["glm5.3", "low"],
  ["glm5.3-flash", "low"],
  ["qwen38-27b", "none"],
])("test_sarvam_llm_sends_the_lowest_reasoning_setting_by_default[%s-%s]", (model, effort) => {
  // A voice agent needs a fast first reply, so reasoning is off unless configured.
  const service = _thinkingService(null, { model });
  const log = mockLogger();
  let params: Record<string, any>;
  try {
    params = _thinkingParams(service);
    _thinkingParams(service);
  } finally {
    log.restore();
  }
  expect(params.extra_body.reasoning_effort).toBe(effort);
  expect("reasoning_effort" in params).toBe(false);
  expect(log.info.mock.calls).toHaveLength(1);
  const message = log.info.mock.calls[0][0];
  expect(message).toContain(`sending extra_body={'reasoning_effort': '${effort}'} to ${model}`);
  expect(message).toContain("set `reasoning_effort` in SarvamLLMService.Settings");
  expect(log.warning.mock.calls).toHaveLength(0);
});

test("test_sarvam_llm_configured_reasoning_effort_wins_over_the_default", () => {
  const service = _thinkingService(null, { model: "glm5.3", reasoningEffort: "high" });
  const log = mockLogger();
  let params: Record<string, any>;
  try {
    params = _thinkingParams(service);
  } finally {
    log.restore();
  }
  expect(params.reasoning_effort).toBe("high");
  expect("reasoning_effort" in (params.extra_body ?? {})).toBe(false);
  expect(log.info.mock.calls).toHaveLength(0);
  expect(log.warning.mock.calls).toHaveLength(0);
});

test.each([[{ reasoning_effort: "low" }], [{ extra_body: { reasoning_effort: "low" } }]])(
  "test_sarvam_llm_reasoning_effort_in_extra_wins_over_the_default[%#]",
  (extra) => {
    const service = _thinkingService(null, { model: "glm5.3", extra });
    const params = _thinkingParams(service);
    const sent = params.reasoning_effort || params.extra_body.reasoning_effort;
    expect(sent).toBe("low");
  },
);

test("test_sarvam_llm_use_provider_thinking_default_sends_no_default", () => {
  const service = _thinkingService(null, { model: "glm5.3", useProviderThinkingDefault: true });
  const log = mockLogger();
  let params: Record<string, any>;
  try {
    params = _thinkingParams(service);
  } finally {
    log.restore();
  }
  expect("reasoning_effort" in (params.extra_body ?? {})).toBe(false);
  expect(log.debug.mock.calls).toHaveLength(1);
  expect(log.debug.mock.calls[0][0]).toContain("runs at Sarvam's default");
});

test.each([[null], ["https://api.sarvam.ai/v1"]])(
  "test_sarvam_llm_105b_keeps_sarvams_reasoning_default[%p]",
  (baseUrl) => {
    // sarvam-105b skips some tool calls without reasoning, so it gets no default.
    const service = _thinkingService(baseUrl, { model: "sarvam-105b" });
    const log = mockLogger();
    let params: Record<string, any>;
    try {
      params = _thinkingParams(service);
      _thinkingParams(service);
    } finally {
      log.restore();
    }
    expect("reasoning_effort" in params).toBe(false);
    expect("reasoning_effort" in (params.extra_body ?? {})).toBe(false);
    expect(log.info.mock.calls).toHaveLength(0);
    expect(log.warning.mock.calls).toHaveLength(1);
    expect(log.warning.mock.calls[0][0]).toContain("no thinking default for sarvam-105b");
  },
);

test("test_sarvam_llm_105b_accepts_none_when_configured", () => {
  const service = _thinkingService(null, { model: "sarvam-105b", reasoningEffort: "none" });
  const params = _thinkingParams(service);
  expect(params.reasoning_effort).toBe("none");
});

test("test_sarvam_llm_v1_api_sends_no_v2_values", () => {
  // A /v2 default like glm5.3's "low" isn't sent to an explicit /v1 base_url.
  const service = _thinkingService("https://api.sarvam.ai/v1/", { model: "glm5.3" });
  const params = _thinkingParams(service);
  expect("reasoning_effort" in (params.extra_body ?? {})).toBe(false);
});

test("test_sarvam_llm_model_without_reasoning_gets_no_default_and_no_log", () => {
  const service = _thinkingService(null, { model: "sarvam-105b-conversations" });
  const log = mockLogger();
  let params: Record<string, any>;
  try {
    params = _thinkingParams(service);
  } finally {
    log.restore();
  }
  expect("reasoning_effort" in (params.extra_body ?? {})).toBe(false);
  expect(log.info.mock.calls).toHaveLength(0);
  expect(log.warning.mock.calls).toHaveLength(0);
});
