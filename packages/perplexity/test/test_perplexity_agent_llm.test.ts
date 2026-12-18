// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_perplexity_agent_llm.py

/**
 * Tests for the requests and usage of PerplexityAgentHttpLLMService.
 *
 * Porting notes:
 * - The fake body, like a real `fetch` response, is closed when its request is
 *   aborted (the JS SDK aborts the request to close a stream).
 * - Upstream answers the OpenAI SDK's HTTP requests through an httpx
 *   `MockTransport` (`answered_by`). Here `globalThis.fetch`, which the JS SDK
 *   captures when its client is built, is replaced while the service is
 *   constructed, and answers with a `Response`.
 * - `EventStream.aclose()` is the response body's `cancel()`.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { sleep } from "@pipedog/asyncio";
import { FunctionSchema } from "@pipedog/core/adapters/llm/schemas/function_schema";
import { ToolsSchema } from "@pipedog/core/adapters/llm/schemas/tools_schema";
import {
  ErrorFrame,
  type Frame,
  FunctionCallInProgressFrame,
  InterruptionFrame,
  LLMContextFrame,
  LLMTextFrame,
  LLMUpdateSettingsFrame,
  MetricsFrame,
} from "@pipedog/core/frames/frames";
import { LLMUsageMetricsData } from "@pipedog/core/metrics/metrics";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { LOG_LEVELS, type LogLevel, type LogRecord, logger } from "@pipedog/core/utils/logger";
import { PerplexityAgentHttpLLMService } from "../src/llm.ts";

type Dict = Record<string, any>;

// Request fields that are Perplexity's own rather than the Responses protocol's.
const _PERPLEXITY_FIELDS = ["preset", "max_steps", "language_preference"];

const _RESPONSE = {
  id: "resp_1",
  object: "response",
  created_at: 0,
  model: "openai/gpt-5.6-luna",
  status: "completed",
  output: [
    {
      type: "message",
      id: "msg_1",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "Hi", annotations: [] }],
    },
  ],
};

/**
 * A streamed response body of server-sent events, recording whether it's closed.
 *
 * With `hang` it waits for more events forever after the last one.
 */
class EventStream {
  events: Dict[];
  hang: boolean;
  closed = false;

  constructor(events: Dict[], hang: boolean) {
    this.events = events;
    this.hang = hang;
  }

  body(signal?: AbortSignal | null): ReadableStream<Uint8Array> {
    // A real `fetch` tears the response body down when its request is aborted.
    const aborted = new Promise<void>((resolve) => {
      signal?.addEventListener("abort", () => {
        this.closed = true;
        resolve();
      });
    });
    const encoder = new TextEncoder();
    let number = 0;
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (number < this.events.length) {
          const event = { ...this.events[number]!, sequence_number: number };
          number += 1;
          controller.enqueue(
            encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
          );
        } else if (this.hang) {
          await aborted;
          controller.error(new DOMException("Aborted", "AbortError"));
        } else {
          controller.close();
        }
      },
      cancel: () => {
        this.closed = true;
      },
    });
  }
}

/**
 * Answers the service's Agent API requests locally, recording each request body.
 *
 * A streamed request gets `events`; any other gets a one-message response.
 */
class AgentServer {
  events: Dict[];
  hang: boolean;
  requests: Dict[] = [];
  streams: EventStream[] = [];

  constructor(events: Dict[] | null = null, hang = false) {
    this.events = events ?? [];
    this.hang = hang;
  }

  handle = async (_input: unknown, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(init?.body as string) as Dict;
    this.requests.push(body);
    if (!body.stream) {
      return Response.json(_RESPONSE);
    }
    const stream = new EventStream(this.events, this.hang);
    this.streams.push(stream);
    return new Response(stream.body(init?.signal), {
      headers: { "content-type": "text/event-stream" },
    });
  };
}

/** A service whose requests `server` answers. */
function _service(
  server: AgentServer | null = null,
  options: Dict = {},
): PerplexityAgentHttpLLMService {
  const answering = server ?? new AgentServer();
  const original = globalThis.fetch;
  globalThis.fetch = answering.handle as unknown as typeof fetch;
  try {
    return new PerplexityAgentHttpLLMService({ apiKey: "test-key", ...options });
  } finally {
    globalThis.fetch = original;
  }
}

function _perplexityFields(body: Dict): Dict {
  const fields: Dict = {};
  for (const name of _PERPLEXITY_FIELDS) {
    if (name in body) fields[name] = body[name];
  }
  return fields;
}

/** Collect INFO-and-above log records emitted within `fn`. */
async function _capturedLogs(fn: () => Promise<void>): Promise<LogRecord[]> {
  // loguru's sink level applies whatever the global level is.
  const previous = (Object.keys(LOG_LEVELS) as LogLevel[])
    .sort((a, b) => LOG_LEVELS[a] - LOG_LEVELS[b])
    .find((l) => logger.isEnabledFor(l));
  logger.setLevel("TRACE");
  const records: LogRecord[] = [];
  const remove = logger.addSink((record) => {
    if (LOG_LEVELS[record.level] >= LOG_LEVELS.INFO) {
      records.push(record);
    }
  });
  try {
    await fn();
  } finally {
    remove();
    if (previous) logger.setLevel(previous);
  }
  return records;
}

/** The body of the request the service sends for one inference. */
async function _request(
  service: PerplexityAgentHttpLLMService,
  server: AgentServer,
  context: LLMContext | null = null,
): Promise<Dict> {
  const ctx = context ?? new LLMContext({ messages: [{ role: "user", content: "Hi" }] });
  await service.runInference(ctx);
  return server.requests.at(-1)!;
}

/** The body of the request a service built with `options` sends for one inference. */
async function _requestWith(context: LLMContext | null = null, options: Dict = {}): Promise<Dict> {
  const server = new AgentServer();
  return _request(_service(server, options), server, context);
}

// The service captures `globalThis.fetch` when built, and runs inference later.
// Answer every request through the server whose service is being used.
let _originalFetch: typeof fetch;
beforeEach(() => {
  _originalFetch = globalThis.fetch;
});
afterEach(() => {
  globalThis.fetch = _originalFetch;
});

test("test_default_request_uses_the_fast_preset_with_a_pinned_model", async () => {
  const body = await _requestWith();

  expect(body.model).toBe("openai/gpt-5.6-luna");
  expect(_perplexityFields(body)).toEqual({ preset: "fast" });
  // The preset decides how much to reason.
  expect("reasoning" in body).toBe(false);
  expect(body.tools).toEqual([{ type: "web_search" }]);
});

test("test_preset_alone_chooses_the_model", async () => {
  const body = await _requestWith(null, {
    settings: new PerplexityAgentHttpLLMService.Settings({ model: null, preset: "fast" }),
  });

  expect("model" in body).toBe(false);
  expect(_perplexityFields(body)).toEqual({ preset: "fast" });
  expect("reasoning" in body).toBe(false);
});

test("test_neither_model_nor_preset_is_rejected", () => {
  expect(
    () =>
      new PerplexityAgentHttpLLMService({
        apiKey: "test-key",
        settings: new PerplexityAgentHttpLLMService.Settings({ model: null }),
      }),
  ).toThrow("needs a `model`, a `preset`");
});

test("test_update_leaving_neither_model_nor_preset_reports_an_error", async () => {
  const service = _service();

  const [, up] = await runTest(service, {
    framesToSend: [
      new LLMUpdateSettingsFrame({
        delta: new PerplexityAgentHttpLLMService.Settings({ model: null }),
      }),
    ],
  });

  const errors = up.filter((f): f is ErrorFrame => f instanceof ErrorFrame);
  expect(errors.length).toBe(1);
  expect(errors[0]!.error).toContain("needs a `model`, a `preset`");
});

for (const model of [
  "openai/gpt-5.5",
  "anthropic/claude-haiku-4-5",
  "google/gemini-3.8-flash",
  "xai/grok-4.6",
]) {
  test(`test_every_model_gets_the_fast_preset[${model}]`, async () => {
    const body = await _requestWith(null, {
      settings: new PerplexityAgentHttpLLMService.Settings({ model }),
    });

    expect(body.model).toBe(model);
    expect(_perplexityFields(body)).toEqual({ preset: "fast" });
    expect("reasoning" in body).toBe(false);
  });
}

test("test_web_search_joins_context_tools_once", async () => {
  const weather = new FunctionSchema({
    name: "get_weather",
    description: "Get the weather.",
    properties: { city: { type: "string" } },
    required: ["city"],
  });
  const context = new LLMContext({
    messages: [{ role: "user", content: "Hi" }],
    tools: new ToolsSchema({ standardTools: [weather] }),
  });
  const body = await _requestWith(context);

  expect((body.tools as Dict[]).map((tool) => tool.type)).toEqual(["function", "web_search"]);
});

test("test_web_search_can_be_turned_off", async () => {
  const body = await _requestWith(null, {
    settings: new PerplexityAgentHttpLLMService.Settings({ webSearch: false }),
  });

  expect("tools" in body).toBe(false);
});

test("test_perplexity_fields_join_the_request_body", async () => {
  const body = await _requestWith(null, {
    settings: new PerplexityAgentHttpLLMService.Settings({
      maxSteps: 2,
      extra: { extra_body: { language_preference: "en" } },
    }),
  });

  expect(_perplexityFields(body)).toEqual({
    language_preference: "en",
    preset: "fast",
    max_steps: 2,
  });
});

test("test_usage_reports_cache_creation_tokens", async () => {
  const usage = {
    input_tokens: 3046,
    input_tokens_details: {
      cached_tokens: 1780,
      cache_creation_input_tokens: 1263,
      cache_read_input_tokens: 1780,
    },
    output_tokens: 29,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 3075,
  };
  const server = new AgentServer([
    { type: "response.completed", response: { ..._RESPONSE, output: [], usage } },
  ]);
  const context = new LLMContext({ messages: [{ role: "user", content: "Hi" }] });

  const service = _service(server);
  const [down] = await runTest(service, {
    framesToSend: [new LLMContextFrame({ context })],
    pipelineParams: new PipelineParams({ enableMetrics: true, enableUsageMetrics: true }),
  });

  const tokens = down
    .filter((frame): frame is MetricsFrame => frame instanceof MetricsFrame)
    .flatMap((frame) => frame.data)
    .filter((data): data is LLMUsageMetricsData => data instanceof LLMUsageMetricsData)
    .map((data) => data.value);
  expect(tokens.length).toBe(1);
  expect(tokens[0]!.promptTokens).toBe(3046);
  expect(tokens[0]!.cacheReadInputTokens).toBe(1780);
  expect(tokens[0]!.cacheCreationInputTokens).toBe(1263);
  expect(tokens[0]!.totalTokens).toBe(3075);
});

test("test_a_preset_keeps_the_model_unless_it_is_cleared", async () => {
  let body = await _requestWith(null, {
    settings: new PerplexityAgentHttpLLMService.Settings({ preset: "high" }),
  });
  expect(body.model).toBe("openai/gpt-5.6-luna");

  body = await _requestWith(null, {
    settings: new PerplexityAgentHttpLLMService.Settings({ preset: "high", model: null }),
  });
  expect("model" in body).toBe(false);
});

test("test_an_explicit_model_with_a_preset_keeps_the_preset_reasoning", async () => {
  const body = await _requestWith(null, {
    settings: new PerplexityAgentHttpLLMService.Settings({
      preset: "high",
      model: "openai/gpt-5.5",
    }),
  });

  expect(body.model).toBe("openai/gpt-5.5");
  expect("reasoning" in body).toBe(false);
});

test("test_explicit_reasoning_is_sent_as_configured", async () => {
  const body = await _requestWith(null, {
    settings: new PerplexityAgentHttpLLMService.Settings({
      reasoning: new PerplexityAgentHttpLLMService.ReasoningConfig({ effort: "low" }),
    }),
  });

  expect(body.reasoning).toEqual({ effort: "low" });
  expect(_perplexityFields(body)).toEqual({});
});

test("test_a_preset_in_extra_is_left_alone", async () => {
  const body = await _requestWith(null, {
    settings: new PerplexityAgentHttpLLMService.Settings({
      extra: { extra_body: { preset: "high" } },
    }),
  });

  expect(_perplexityFields(body)).toEqual({ preset: "high" });
});

test("test_a_preset_update_leaves_the_model_alone", async () => {
  const service = _service();

  await runTest(service, {
    framesToSend: [
      new LLMUpdateSettingsFrame({
        delta: new PerplexityAgentHttpLLMService.Settings({ preset: "high" }),
      }),
    ],
  });

  expect(service.settings.model).toBe("openai/gpt-5.6-luna");
});

test("test_provider_thinking_default_sends_no_preset", async () => {
  const body = await _requestWith(null, {
    settings: new PerplexityAgentHttpLLMService.Settings({ useProviderThinkingDefault: true }),
  });

  expect(body.model).toBe("openai/gpt-5.6-luna");
  expect(_perplexityFields(body)).toEqual({});
  expect("reasoning" in body).toBe(false);
});

test("test_provider_thinking_default_keeps_a_chosen_preset", async () => {
  const body = await _requestWith(null, {
    settings: new PerplexityAgentHttpLLMService.Settings({
      preset: "fast",
      useProviderThinkingDefault: true,
    }),
  });

  expect(_perplexityFields(body)).toEqual({ preset: "fast" });
});

test("test_the_default_preset_is_logged_once", async () => {
  const server = new AgentServer();
  const service = _service(server);

  const records = await _capturedLogs(async () => {
    await _request(service, server);
    await _request(service, server);
  });

  const infos = records
    .filter((r) => r.level === "INFO" && r.message.includes("preset"))
    .map((r) => r.message);
  expect(infos.length).toBe(1);
  expect(infos[0]).toContain("'preset': 'fast'");
});

test("test_a_chosen_preset_is_not_logged", async () => {
  const server = new AgentServer();
  const service = _service(server, {
    settings: new PerplexityAgentHttpLLMService.Settings({ preset: "high" }),
  });

  const records = await _capturedLogs(async () => {
    await _request(service, server);
  });

  expect(records.filter((r) => r.message.includes("preset"))).toEqual([]);
});

function _callAdded(outputIndex: number, itemId: string, name: string): Dict {
  const item = {
    type: "function_call",
    id: itemId,
    call_id: `call_${itemId}`,
    name,
    arguments: "",
    status: "in_progress",
  };
  return { type: "response.output_item.added", output_index: outputIndex, item };
}

function _argumentsDelta(outputIndex: number, itemId: string, delta: string): Dict {
  return {
    type: "response.function_call_arguments.delta",
    output_index: outputIndex,
    item_id: itemId,
    delta,
  };
}

function _callDone(outputIndex: number, itemId: string, name: string, args: string): Dict {
  const item = {
    type: "function_call",
    id: itemId,
    call_id: `call_${itemId}`,
    name,
    arguments: args,
    status: "completed",
  };
  return { type: "response.output_item.done", output_index: outputIndex, item };
}

function _searchResultsDone(outputIndex: number): Dict {
  const item = { type: "search_results", results: [] };
  return { type: "response.output_item.done", output_index: outputIndex, item };
}

function _textDelta(delta: string): Dict {
  return {
    type: "response.output_text.delta",
    item_id: "msg_1",
    output_index: 2,
    content_index: 0,
    delta,
    logprobs: [],
  };
}

/**
 * Run a service against `server` with every function registered.
 *
 * Returns the downstream frames and the calls the service ran.
 */
async function _respond(
  server: AgentServer,
  framesAfter: Frame[] = [],
): Promise<[Frame[], [string, unknown][]]> {
  const service = _service(server);
  const calls: [string, unknown][] = [];

  service.registerFunction(null, async (params) => {
    calls.push([params.functionName, params.arguments]);
    await params.resultCallback(null);
  });
  const context = new LLMContext({
    messages: [{ role: "user", content: "Weather in Paris?" }],
  });
  const [down] = await runTest(service, {
    framesToSend: [new LLMContextFrame({ context }), ...framesAfter],
  });
  return [down, calls];
}

function _text(down: Frame[]): string {
  return down
    .filter((f): f is LLMTextFrame => f instanceof LLMTextFrame)
    .map((f) => f.text)
    .join("");
}

test("test_a_search_the_server_runs_is_dropped", async () => {
  const server = new AgentServer([
    _callAdded(0, "fc_1", "search_web"),
    _searchResultsDone(0),
    _textDelta("Sunny."),
  ]);

  const [down, calls] = await _respond(server);

  expect(calls).toEqual([]);
  expect(down.filter((f) => f instanceof FunctionCallInProgressFrame)).toEqual([]);
  expect(_text(down)).toBe("Sunny.");
});

test("test_a_function_call_passes_through", async () => {
  const server = new AgentServer([
    _callAdded(1, "fc_2", "get_weather"),
    _argumentsDelta(1, "fc_2", '{"city": "Paris"}'),
    _textDelta("Checking."),
    _callDone(1, "fc_2", "get_weather", '{"city": "Paris"}'),
  ]);

  const [down, calls] = await _respond(server);

  expect(calls).toEqual([["get_weather", { city: "Paris" }]]);
  expect(_text(down)).toBe("Checking.");
});

test("test_only_application_function_calls_run", async () => {
  const server = new AgentServer([
    _callAdded(0, "fc_1", "search_web"),
    _searchResultsDone(0),
    _callAdded(1, "fc_2", "get_weather"),
    _callDone(1, "fc_2", "get_weather", '{"city": "Paris"}'),
  ]);

  const [down, calls] = await _respond(server);

  expect(calls).toEqual([["get_weather", { city: "Paris" }]]);
  const inProgress = down.filter(
    (f): f is FunctionCallInProgressFrame => f instanceof FunctionCallInProgressFrame,
  );
  expect(inProgress.map((f) => f.functionName)).toEqual(["get_weather"]);
});

test("test_an_interruption_closes_the_stream", async () => {
  const server = new AgentServer([_textDelta("a")], true);

  const [down] = await _respond(server, [new SleepFrame({ sleep: 0.2 }), new InterruptionFrame()]);
  // Let the aborted response body finish cancelling.
  await sleep(0.05);

  expect(_text(down)).toBe("a");
  expect(server.streams.length).toBe(1);
  expect(server.streams[0]!.closed).toBe(true);
});
