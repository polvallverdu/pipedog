// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_google_thinking_defaults.py

/** Tests for the lowest-thinking defaults in GoogleLLMService. */

import { expect, test } from "bun:test";

import { ThinkingLevel } from "@google/genai";
import { LLMContextFrame, LLMUpdateSettingsFrame } from "@pipedog/core/frames/frames";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { runTest } from "@pipedog/core/tests/utils";
import { LOG_LEVELS, type LogLevel, logger } from "@pipedog/core/utils/logger";

import { GoogleLLMService } from "../src/llm.ts";
import { GoogleVertexLLMService } from "../src/vertex/llm.ts";
import { FakeGenaiModels, googleLlmService, googleVertexLlmService } from "./google_llm_helpers.ts";

type Internals = any;

/** The generation config a one-shot request from the service carries. */
async function _sentConfig(service: GoogleLLMService, models: FakeGenaiModels): Promise<any> {
  await service.runInference(new LLMContext());
  return models.requests.at(-1)?.config;
}

/**
 * Collect log output at `level` and above while calling `build`, one line per
 * record, formatted as loguru's `format` would (`{level}` and `{message}`).
 */
async function _captureLogs(
  level: LogLevel,
  withLevel: boolean,
  build: () => unknown,
  exclude: string | null = null,
): Promise<string> {
  const lines: string[] = [];
  const remove = logger.addSink((record) => {
    if (exclude !== null && record.message.includes(exclude)) {
      return;
    }
    if (LOG_LEVELS[record.level] >= LOG_LEVELS[level]) {
      lines.push(withLevel ? `${record.level} ${record.message}` : record.message);
    }
  });
  try {
    await build();
  } finally {
    remove();
  }
  return lines.map((line) => `${line}\n`).join("");
}

function _splitlines(text: string): string[] {
  return text === "" ? [] : text.replace(/\n$/, "").split("\n");
}

/** Return the thinking config the service sends for a model, if any. */
async function _appliedThinkingConfig(model: string): Promise<Record<string, unknown> | null> {
  const models = new FakeGenaiModels();
  const service = googleLlmService(models, { settings: new GoogleLLMService.Settings({ model }) });

  const config = await _sentConfig(service, models);

  return config.thinkingConfig ?? null;
}

/** Return the WARNING-level log output produced while calling build. */
async function _warningsFrom(build: () => unknown): Promise<string> {
  return await _captureLogs("WARNING", false, build);
}

/**
 * Return what two requests log, at INFO and above, for each model in turn.
 *
 * The line each model switch logs is left out.
 */
async function _logLines(...models: string[]): Promise<string[]> {
  const service = googleLlmService(null, {
    settings: new GoogleLLMService.Settings({ model: models[0] }),
  });
  const frames: any[] = [];
  for (const model of models) {
    frames.push(
      new LLMUpdateSettingsFrame({ delta: new GoogleLLMService.Settings({ model }) }),
      new LLMContextFrame({ context: new LLMContext() }),
      new LLMContextFrame({ context: new LLMContext() }),
    );
  }
  const output = await _captureLogs(
    "INFO",
    true,
    () => runTest(service, { framesToSend: frames }),
    "updated settings",
  );
  return _splitlines(output);
}

// --- default thinking config per model --------------------------------------

test("test_gemini_25_flash_lite_disables_thinking_with_a_budget", async () => {
  // 2.5 Flash-Lite takes a budget, and zero turns thinking off.
  expect(await _appliedThinkingConfig("gemini-2.5-flash-lite")).toEqual({ thinkingBudget: 0 });
});

test("test_rerouted_gemini_25_models_use_their_successors_level", async () => {
  // gemini-2.5-flash and -pro are served by Gemini 3 models, which take a level.
  expect(await _appliedThinkingConfig("gemini-2.5-flash")).toEqual({ thinkingLevel: "MINIMAL" });
  expect(await _appliedThinkingConfig("gemini-2.5-pro")).toEqual({ thinkingLevel: "LOW" });
});

test.each(["gemini-3.6-flash", "gemini-3.5-flash-lite", "gemma-4-31b-it"])(
  "test_models_that_accept_it_use_the_minimal_level[%s]",
  async (model) => {
    // Gemini 3 and Gemma 4 models take a level, and minimal is the lowest.
    expect(await _appliedThinkingConfig(model)).toEqual({ thinkingLevel: "MINIMAL" });
  },
);

test("test_gemini_31_pro_uses_the_lowest_level_it_accepts", async () => {
  // 3.1 Pro doesn't support minimal, so it gets low instead.
  expect(await _appliedThinkingConfig("gemini-3.1-pro-preview")).toEqual({ thinkingLevel: "LOW" });
});

test("test_gemini_37_flash_uses_the_lowest_level_it_accepts", async () => {
  // 3.7 Flash rejects minimal outright, so it gets low instead.
  expect(await _appliedThinkingConfig("gemini-3.7-flash")).toEqual({ thinkingLevel: "LOW" });
});

test("test_gemini_38_flash_uses_the_lowest_level_it_accepts", async () => {
  // 3.8 Flash rejects minimal outright, so it gets low instead.
  expect(await _appliedThinkingConfig("gemini-3.8-flash")).toEqual({ thinkingLevel: "LOW" });
});

test.each(["gemini-4-argon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-neon"])(
  "test_gemini_4_models_use_the_lowest_level_they_accept[%s]",
  async (model) => {
    // Gemini 4 models reject minimal outright, so they get low instead.
    expect(await _appliedThinkingConfig(model)).toEqual({ thinkingLevel: "LOW" });
  },
);

test("test_every_id_form_of_a_listed_model_is_recognized", async () => {
  // Resource paths and version suffixes name the same model.
  expect(await _appliedThinkingConfig("models/gemini-3.6-flash")).toEqual({
    thinkingLevel: "MINIMAL",
  });
  expect(await _appliedThinkingConfig("publishers/google/models/gemini-3.6-flash")).toEqual({
    thinkingLevel: "MINIMAL",
  });
  expect(await _appliedThinkingConfig("gemini-2.5-flash-lite-001")).toEqual({
    thinkingBudget: 0,
  });
});

test("test_unlisted_models_run_at_googles_default", async () => {
  // Only listed models get a thinking default, so a new model is never guessed at.
  for (const model of ["gemini-3.9-flash", "gemini-flash-latest", "gemini-3.1-flash-image"]) {
    expect(await _appliedThinkingConfig(model), model).toBeNull();
  }
});

test("test_thinking_config_in_extra_is_left_alone", async () => {
  // A thinking config passed through extra wins too.
  const models = new FakeGenaiModels();
  const service = googleLlmService(models, {
    settings: new GoogleLLMService.Settings({
      model: "gemini-3.6-flash",
      extra: { thinking_config: { thinking_level: "high" } },
    }),
  });

  const config = await _sentConfig(service, models);

  expect(config.thinkingConfig).toEqual({ thinkingLevel: "HIGH" });
});

test("test_the_applied_default_is_logged_once_per_model", async () => {
  // The developer learns what Pipecat sent, and when to change it, once per model.
  const lines = await _logLines("gemini-3.6-flash", "gemini-3.8-flash");

  expect(lines.length).toBe(2);
  expect(lines.every((line) => line.startsWith("INFO"))).toBe(true);
  expect(lines[0]).toContain("thinking_config={'thinking_level': 'minimal'} to gemini-3.6-flash,");
  expect(lines[0]).toContain("multistep reasoning");
  expect(lines[0]).toContain("set `thinking` in GoogleLLMService.Settings");
  expect(lines[1]).toContain("to gemini-3.8-flash,");
});

test.each(["gemini-3.9-flash", "gemini-flash-latest", "gemma-4-e4b-it"])(
  "test_an_unlisted_model_that_can_think_is_warned_about_once[%s]",
  async (model) => {
    // A model without a default may think before replying, so the developer hears.
    const lines = await _logLines(model);

    expect(lines.length).toBe(1);
    expect(lines[0]?.startsWith("WARNING")).toBe(true);
    expect(lines[0]).toContain(`no thinking default for ${model}`);
  },
);

test.each(["gemini-2.0-flash", "gemini-3.1-flash-image"])(
  "test_nothing_is_logged_for_a_model_that_cant_think[%s]",
  async (model) => {
    // Models without thinking have no latency to recover.
    expect(await _logLines(model)).toEqual([]);
  },
);

test("test_nothing_is_logged_when_thinking_is_configured", async () => {
  // An explicit setting is the developer's choice, and needs no comment.
  const service = googleLlmService(null, {
    settings: new GoogleLLMService.Settings({
      model: "gemini-3.9-flash",
      thinking: new GoogleLLMService.ThinkingConfig({ thinkingLevel: "low" }),
    }),
  });
  const output = await _captureLogs("INFO", false, () => service.runInference(new LLMContext()));

  expect(output).toBe("");
});

test("test_a_configured_thinking_config_is_left_alone", async () => {
  // An explicit thinking config wins over the low-latency default.
  const models = new FakeGenaiModels();
  const service = googleLlmService(models, {
    settings: new GoogleLLMService.Settings({
      model: "gemini-3.7-flash",
      thinking: new GoogleLLMService.ThinkingConfig({ thinkingLevel: "high" }),
    }),
  });

  const config = await _sentConfig(service, models);

  expect(config.thinkingConfig).toEqual({ thinkingLevel: "HIGH" });
});

// --- every inference path ----------------------------------------------------

test("test_run_inference_applies_the_thinking_default", async () => {
  // Out-of-band inference gets the same default as the in-pipeline path.
  const models = new FakeGenaiModels();
  const service = googleLlmService(models, {
    settings: new GoogleLLMService.Settings({
      model: "gemini-3.6-flash",
      systemInstruction: "You are helpful.",
    }),
  });

  await service.runInference(new LLMContext({ messages: [{ role: "user", content: "hi" }] }));

  const config = models.requests.at(-1)?.config;
  expect(config.thinkingConfig.thinkingLevel).toBe(ThinkingLevel.MINIMAL);
});

test("test_streamed_inference_applies_the_thinking_default", async () => {
  // The in-pipeline path sends the default too.
  const models = new FakeGenaiModels();
  const service = googleLlmService(models, {
    settings: new GoogleLLMService.Settings({ model: "gemini-3.6-flash" }),
  });

  await runTest(service, { framesToSend: [new LLMContextFrame({ context: new LLMContext() })] });

  const config = models.requests.at(-1)?.config;
  expect(config.thinkingConfig.thinkingLevel).toBe(ThinkingLevel.MINIMAL);
});

// --- warning on a budget that may not control thinking ----------------------

test("test_thinking_budget_on_a_gemini_3_model_warns", async () => {
  // Gemini 3 takes a level, so a budget set on one may not apply.
  const output = await _warningsFrom(
    () =>
      new GoogleLLMService({
        apiKey: "test-key",
        settings: new GoogleLLMService.Settings({
          model: "gemini-3.6-flash",
          thinking: new GoogleLLMService.ThinkingConfig({ thinkingBudget: 0 }),
        }),
      }),
  );

  expect(output).toContain("thinking_budget");
  expect(output).toContain("gemini-3.6-flash");
  expect(output).toContain("thinking_level");
});

test("test_thinking_budget_on_a_gemma_4_model_warns", async () => {
  // Gemma 4 takes a level too.
  const output = await _warningsFrom(
    () =>
      new GoogleLLMService({
        apiKey: "test-key",
        settings: new GoogleLLMService.Settings({
          model: "models/gemma-4-31b-it",
          thinking: new GoogleLLMService.ThinkingConfig({ thinkingBudget: 0 }),
        }),
      }),
  );

  expect(output).toContain("thinking_budget");
});

test("test_thinking_budget_on_a_gemini_4_model_warns", async () => {
  // Gemini 4 takes a level, and rejects a budget.
  const output = await _warningsFrom(
    () =>
      new GoogleLLMService({
        apiKey: "test-key",
        settings: new GoogleLLMService.Settings({
          model: "gemini-4-argon",
          thinking: new GoogleLLMService.ThinkingConfig({ thinkingBudget: 0 }),
        }),
      }),
  );

  expect(output).toContain("thinking_budget");
});

test.each(["gemini-2.5-flash", "gemini-2.5-pro"])(
  "test_thinking_budget_on_a_rerouted_gemini_25_model_warns[%s]",
  async (model) => {
    // gemini-2.5-flash and -pro are served by Gemini 3 models, which take a level.
    const output = await _warningsFrom(
      () =>
        new GoogleLLMService({
          apiKey: "test-key",
          settings: new GoogleLLMService.Settings({
            model,
            thinking: new GoogleLLMService.ThinkingConfig({ thinkingBudget: 0 }),
          }),
        }),
    );

    expect(output).toContain("thinking_budget");
  },
);

test("test_thinking_budget_on_a_gemini_25_model_does_not_warn", async () => {
  // 2.5 Flash-Lite honors a budget, so there is nothing to warn about.
  const output = await _warningsFrom(
    () =>
      new GoogleLLMService({
        apiKey: "test-key",
        settings: new GoogleLLMService.Settings({
          model: "gemini-2.5-flash-lite",
          thinking: new GoogleLLMService.ThinkingConfig({ thinkingBudget: 0 }),
        }),
      }),
  );

  expect(output).not.toContain("thinking_budget");
});

test("test_thinking_level_on_a_gemini_3_model_does_not_warn", async () => {
  // A level is the right control for Gemini 3.
  const output = await _warningsFrom(
    () =>
      new GoogleLLMService({
        apiKey: "test-key",
        settings: new GoogleLLMService.Settings({
          model: "gemini-3.6-flash",
          thinking: new GoogleLLMService.ThinkingConfig({ thinkingLevel: "low" }),
        }),
      }),
  );

  expect(output).not.toContain("thinking_budget");
});

test("test_switching_to_a_gemini_3_model_at_runtime_warns", async () => {
  // Changing the model re-checks the thinking configuration against it.
  const service = googleLlmService(null, {
    settings: new GoogleLLMService.Settings({
      model: "gemini-2.5-flash-lite",
      thinking: new GoogleLLMService.ThinkingConfig({ thinkingBudget: 0 }),
    }),
  });

  const output = await _captureLogs("WARNING", false, () =>
    runTest(service, {
      framesToSend: [
        new LLMUpdateSettingsFrame({
          delta: new GoogleLLMService.Settings({ model: "gemini-3.6-flash" }),
        }),
      ],
    }),
  );

  expect(output).toContain("thinking_budget");
});

// --- Vertex defaults --------------------------------------------------

test("test_vertex_defaults_to_gemini_3_on_the_global_endpoint", () => {
  // Vertex serves the Gemini 3 series only from global, so both defaults pair.
  const [service, clientClass] = googleVertexLlmService();

  expect((service as Internals)._settings.model).toBe("gemini-3.8-flash");
  expect(clientClass.mock.calls.at(-1)?.[0].location).toBe("global");
});

test("test_vertex_shares_the_thinking_defaults", async () => {
  // The Vertex service picks its thinking default from the same per-model table.
  const models = new FakeGenaiModels();
  const [service] = googleVertexLlmService(models, {
    settings: new GoogleVertexLLMService.Settings({ model: "gemini-3.7-flash" }),
  });

  const config = await _sentConfig(service, models);

  expect(config.thinkingConfig).toEqual({ thinkingLevel: "LOW" });
});

test("test_vertex_warns_on_a_thinking_budget_for_gemini_3", async () => {
  // The warning covers the Vertex service too.
  const output = await _warningsFrom(() =>
    googleVertexLlmService(null, {
      settings: new GoogleVertexLLMService.Settings({
        model: "gemini-3.6-flash",
        thinking: new GoogleVertexLLMService.ThinkingConfig({ thinkingBudget: 0 }),
      }),
    }),
  );

  expect(output).toContain("thinking_budget");
});

// --- use_provider_thinking_default -------------------------------------------

test("test_use_provider_thinking_default_runs_at_googles_default", async () => {
  // The setting sends no default and logs the reason at DEBUG.
  const models = new FakeGenaiModels();
  const service = googleLlmService(models, {
    settings: new GoogleLLMService.Settings({
      model: "gemini-3.6-flash",
      useProviderThinkingDefault: true,
    }),
  });
  const output = await _captureLogs("DEBUG", true, async () => {
    await service.runInference(new LLMContext());
    await service.runInference(new LLMContext());
  });
  const lines = _splitlines(output);

  expect(models.requests[0]?.config.thinkingConfig).toBeUndefined();
  expect(lines.length).toBe(1);
  expect(lines[0]?.startsWith("DEBUG")).toBe(true);
  expect(lines[0]).toContain("use_provider_thinking_default is set, so gemini-3.6-flash runs");
});
