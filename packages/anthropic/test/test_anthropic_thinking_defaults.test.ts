// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_anthropic_thinking_defaults.py

/** Tests for the lowest-thinking default and effort setting in AnthropicLLMService. */

import { expect, test } from "bun:test";
import { LLMContextFrame, LLMUpdateSettingsFrame } from "@pipedog/core/frames/frames";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { runTest } from "@pipedog/core/tests/utils";
import { LOG_LEVELS, type LogLevel, logger } from "@pipedog/core/utils/logger";
import { AnthropicLLMService } from "../src/llm.ts";
import { FakeAnthropicClient } from "./anthropic_llm_helpers.ts";

type Params = Record<string, any>;

function _context(): LLMContext {
  return new LLMContext({ messages: [{ role: "user", content: "hi" }] });
}

/** Return the request params run_inference sends for a service with these settings. */
async function _request(
  settings: AnthropicLLMService.Settings,
  options: { responseSchema?: Record<string, unknown> } = {},
): Promise<Params> {
  const client = new FakeAnthropicClient();
  const service = new AnthropicLLMService({
    apiKey: "test-key",
    settings,
    client: client as any,
  });

  await service.runInference(_context(), options);

  return client.requests[0]!;
}

/** Return the request fields that decide how much the model thinks. */
function _reasoning(request: Params): Params {
  const out: Params = {};
  for (const name of ["thinking", "output_config"]) {
    if (name in request) out[name] = request[name];
  }
  return out;
}

/** Return the reasoning fields the service sends for a model with nothing configured. */
async function _appliedDefault(
  model: string,
  options: { responseSchema?: Record<string, unknown> } = {},
): Promise<Params> {
  return _reasoning(await _request(new AnthropicLLMService.Settings({ model }), options));
}

/** Split like Python's `str.splitlines()`. */
function splitlines(s: string): string[] {
  return s === "" ? [] : s.replace(/\n$/, "").split("\n");
}

/**
 * Stream two responses per model in turn, switching models with a settings update.
 *
 * @returns The streaming requests sent, and the thinking-default log lines at
 *   `level` and above.
 */
async function _stream(
  models: string[],
  options: { level?: LogLevel; settings?: Record<string, unknown> } = {},
): Promise<[Params[], string[]]> {
  const level = options.level ?? "INFO";
  const client = new FakeAnthropicClient();
  const service = new AnthropicLLMService({
    apiKey: "test-key",
    settings: new AnthropicLLMService.Settings({ model: models[0], ...options.settings } as any),
    client: client as any,
  });
  const frames = [];
  for (const model of models) {
    frames.push(
      new LLMUpdateSettingsFrame({ delta: new AnthropicLLMService.Settings({ model }) }),
      new LLMContextFrame({ context: _context() }),
      new LLMContextFrame({ context: _context() }),
    );
  }
  // loguru's sink level applies whatever the global level is.
  const previous = (Object.keys(LOG_LEVELS) as LogLevel[])
    .sort((a, b) => LOG_LEVELS[a] - LOG_LEVELS[b])
    .find((l) => logger.isEnabledFor(l));
  logger.setLevel("TRACE");
  let out = "";
  const remove = logger.addSink((record) => {
    if (LOG_LEVELS[record.level] >= LOG_LEVELS[level] && record.message.includes("thinking")) {
      out += `${record.level} ${record.message}\n`;
    }
  });
  try {
    await runTest(service, { framesToSend: frames });
  } finally {
    remove();
    if (previous) logger.setLevel(previous);
  }
  return [client.requests, splitlines(out)];
}

// --- default thinking config per model --------------------------------------

test.each([
  "claude-opus-5",
  "claude-sonnet-5",
  "claude-opus-4-8",
  "claude-sonnet-4-6",
  "claude-haiku-4-5",
])("test_models_that_allow_it_get_thinking_disabled[%s]", async (model) => {
  // Turning thinking off is the lowest setting wherever a model allows it.
  expect(await _appliedDefault(model)).toEqual({ thinking: { type: "disabled" } });
});

test("test_sonnet_5_5_gets_between_tools", async () => {
  // Sonnet 5.5 rejects "disabled"; "between_tools" is its lowest setting.
  expect(await _appliedDefault("claude-sonnet-5-5")).toEqual({
    thinking: { type: "between_tools" },
  });
});

test.each(["claude-opus-5-5", "claude-fable-5-1", "claude-fable-5"])(
  "test_models_that_always_think_get_low_effort[%s]",
  async (model) => {
    // Models whose thinking can't be turned off get the lowest effort instead.
    expect(await _appliedDefault(model)).toEqual({ output_config: { effort: "low" } });
  },
);

test("test_haiku_5_5_gets_low_effort", async () => {
  // Haiku 5.5 speaks its reasoning with thinking disabled, so it gets low effort.
  expect(await _appliedDefault("claude-haiku-5-5")).toEqual({ output_config: { effort: "low" } });
});

test("test_low_effort_joins_a_response_schema_in_output_config", async () => {
  // The effort default doesn't displace a response schema already in output_config.
  const schema = { type: "object" };

  const reasoning = await _appliedDefault("claude-opus-5-5", { responseSchema: schema });

  expect(reasoning.output_config).toEqual({
    format: { type: "json_schema", schema },
    effort: "low",
  });
});

test("test_every_id_form_of_a_model_is_recognized", async () => {
  // Bedrock prefixes, Vertex versions and dated snapshots name the same model.
  for (const model of [
    "anthropic.claude-sonnet-5",
    "us.anthropic.claude-sonnet-5",
    "claude-sonnet-5@20260630",
    "claude-sonnet-5-20260630",
    "claude-haiku-4-5-20251001",
    "anthropic.claude-haiku-4-5-20251001-v1:0",
  ]) {
    expect(await _appliedDefault(model), model).toEqual({ thinking: { type: "disabled" } });
  }
});

test("test_unlisted_models_run_at_anthropics_default", async () => {
  // Only listed models get a thinking default, so a new model is never guessed at.
  for (const model of ["claude-sonnet-6", "claude-mythos-5", "claude-3-5-sonnet-20241022"]) {
    expect(await _appliedDefault(model), model).toEqual({});
  }
});

// --- explicit configuration wins --------------------------------------------

test("test_a_configured_thinking_config_is_left_alone", async () => {
  // An explicit thinking config wins over the low-latency default.
  const request = await _request(
    new AnthropicLLMService.Settings({
      model: "claude-sonnet-5",
      thinking: new AnthropicLLMService.ThinkingConfig({ type: "adaptive", display: "summarized" }),
    }),
  );

  expect(request.thinking).toEqual({ type: "adaptive", display: "summarized" });
});

test("test_thinking_passed_through_extra_is_left_alone", async () => {
  // A thinking config in extra wins too.
  const request = await _request(
    new AnthropicLLMService.Settings({
      model: "claude-sonnet-5",
      extra: { thinking: { type: "adaptive" } },
    }),
  );

  expect(request.thinking).toEqual({ type: "adaptive" });
});

test("test_a_configured_effort_replaces_the_thinking_default", async () => {
  // Effort and thinking together decide how much the model thinks, so either one wins.
  const request = await _request(
    new AnthropicLLMService.Settings({ model: "claude-sonnet-5", effort: "low" }),
  );

  expect("thinking" in request).toBe(false);
  expect(request.output_config).toEqual({ effort: "low" });
});

test("test_effort_passed_through_extra_replaces_the_thinking_default", async () => {
  // An effort in extra wins too.
  const request = await _request(
    new AnthropicLLMService.Settings({
      model: "claude-sonnet-5",
      extra: { output_config: { effort: "low" } },
    }),
  );

  expect("thinking" in request).toBe(false);
  expect(request.output_config).toEqual({ effort: "low" });
});

// --- effort setting ------------------------------------------------------------

test("test_effort_is_omitted_when_unset", async () => {
  // Without an effort setting, only a default can add one.
  const request = await _request(new AnthropicLLMService.Settings({ model: "claude-sonnet-5" }));

  expect("output_config" in request).toBe(false);
});

test("test_effort_and_response_schema_share_output_config", async () => {
  // A response schema doesn't displace the effort setting, nor the reverse.
  const schema = { type: "object", properties: { ok: { type: "boolean" } } };

  const request = await _request(
    new AnthropicLLMService.Settings({ model: "claude-opus-5-5", effort: "medium" }),
    { responseSchema: schema },
  );

  expect(request.output_config).toEqual({
    effort: "medium",
    format: { type: "json_schema", schema },
  });
});

// --- logging -------------------------------------------------------------------

test("test_the_applied_default_is_logged_once_per_model", async () => {
  // The developer learns what Pipecat sent, and when to change it, once per model.
  const [, lines] = await _stream([
    "claude-sonnet-5",
    "claude-sonnet-5-20260630",
    "claude-opus-5-5",
  ]);

  expect(lines.length).toEqual(3);
  expect(lines.every((line) => line.startsWith("INFO"))).toBe(true);
  expect(lines[0]).toContain("thinking={'type': 'disabled'} to claude-sonnet-5,");
  expect(lines[0]).toContain("multistep reasoning");
  expect(lines[0]).toContain("set `thinking` or `effort`");
  expect(lines[1]).toContain("to claude-sonnet-5-20260630,");
  expect(lines[2]).toContain("output_config={'effort': 'low'} to claude-opus-5-5,");
});

test("test_an_unlisted_claude_model_is_warned_about_once", async () => {
  // A Claude model without a default may think before replying, so the developer hears.
  const [, lines] = await _stream(["claude-sonnet-6"]);

  expect(lines.length).toEqual(1);
  expect(lines[0]!.startsWith("WARNING")).toBe(true);
  expect(lines[0]).toContain("no thinking default for claude-sonnet-6");
});

test("test_nothing_is_logged_for_a_model_id_that_names_no_claude_model", async () => {
  // A Bedrock inference profile ARN doesn't say which model it runs.
  const profile = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123";
  const [, lines] = await _stream([profile]);

  expect(lines).toEqual([]);
});

test("test_nothing_is_logged_when_reasoning_is_configured", async () => {
  // An explicit setting is the developer's choice, and needs no comment.
  const thinking = new AnthropicLLMService.ThinkingConfig({ type: "adaptive" });
  const [, thinkingLines] = await _stream(["claude-sonnet-6"], { settings: { thinking } });
  const [, effortLines] = await _stream(["claude-sonnet-6"], { settings: { effort: "low" } });

  expect(thinkingLines).toEqual([]);
  expect(effortLines).toEqual([]);
});

// --- use_provider_thinking_default -------------------------------------------

test("test_use_provider_thinking_default_runs_at_anthropics_default", async () => {
  // The setting sends no default and logs the reason at DEBUG.
  const [requests, lines] = await _stream(["claude-opus-5-5"], {
    level: "DEBUG",
    settings: { useProviderThinkingDefault: true },
  });

  expect(requests.map((request) => _reasoning(request))).toEqual([{}, {}]);
  expect(lines.length).toEqual(1);
  expect(lines[0]!.startsWith("DEBUG")).toBe(true);
  expect(lines[0]).toContain("use_provider_thinking_default is set, so claude-opus-5-5 runs");
});

// --- every inference path ----------------------------------------------------

test("test_run_inference_applies_the_thinking_default", async () => {
  // Out-of-band inference gets the same default as the in-pipeline path.
  const request = await _request(new AnthropicLLMService.Settings({ model: "claude-sonnet-5" }));

  expect(request.thinking).toEqual({ type: "disabled" });
});

test("test_streaming_applies_the_thinking_default_and_effort", async () => {
  // The in-pipeline request carries the default, and the effort setting when set.
  const [defaultRequests] = await _stream(["claude-sonnet-5"]);
  const [effortRequests] = await _stream(["claude-sonnet-5-5"], { settings: { effort: "low" } });

  expect(defaultRequests[0]!.thinking).toEqual({ type: "disabled" });
  expect("output_config" in defaultRequests[0]!).toBe(false);
  expect("thinking" in effortRequests[0]!).toBe(false);
  expect(effortRequests[0]!.output_config).toEqual({ effort: "low" });
});
