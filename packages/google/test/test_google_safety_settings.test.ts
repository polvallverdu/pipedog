// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_google_safety_settings.py

/** Tests for safety settings support in GoogleLLMService. */

import { expect, test } from "bun:test";

import { HarmBlockThreshold, HarmCategory, type SafetySetting } from "@google/genai";
import { LLMContextFrame, LLMUpdateSettingsFrame } from "@pipedog/core/frames/frames";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { runTest } from "@pipedog/core/tests/utils";
import { isGiven } from "@pipedog/core/utils/types";

import { GoogleLLMService, type GoogleLLMServiceOptions, GoogleLLMSettings } from "../src/llm.ts";
import { FakeGenaiModels, googleLlmService } from "./google_llm_helpers.ts";

function _safetySetting(
  category: HarmCategory = HarmCategory.HARM_CATEGORY_HATE_SPEECH,
  threshold: HarmBlockThreshold = HarmBlockThreshold.BLOCK_LOW_AND_ABOVE,
): SafetySetting {
  return { category, threshold };
}

/** The generation config a one-shot request carries. */
async function _sentConfig(options: Partial<GoogleLLMServiceOptions> = {}): Promise<any> {
  const models = new FakeGenaiModels();
  const service = googleLlmService(models, options);

  await service.runInference(new LLMContext());

  return models.requests[models.requests.length - 1]!.config;
}

test("test_safety_settings_omitted_by_default", async () => {
  // Requests carry no safety settings unless configured.
  const config = await _sentConfig();

  expect(config.safetySettings ?? null).toBeNull();
});

test("test_safety_settings_sent_with_the_request", async () => {
  // Configured safety settings reach the request's config.
  const config = await _sentConfig({
    settings: new GoogleLLMService.Settings({ safetySettings: [_safetySetting()] }),
  });

  expect(config.safetySettings).not.toBeNull();
  expect(config.safetySettings).toBeDefined();
  expect(config.safetySettings[0].category).toBe(HarmCategory.HARM_CATEGORY_HATE_SPEECH);
  expect(config.safetySettings[0].threshold).toBe(HarmBlockThreshold.BLOCK_LOW_AND_ABOVE);
});

test("test_safety_settings_updated_at_runtime", async () => {
  // A settings delta replaces the safety settings on the live service.
  const models = new FakeGenaiModels();
  const service = googleLlmService(models, {
    settings: new GoogleLLMService.Settings({ safetySettings: [_safetySetting()] }),
  });
  const updated = [
    _safetySetting(HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, HarmBlockThreshold.BLOCK_NONE),
  ];

  await runTest(service, {
    framesToSend: [
      new LLMUpdateSettingsFrame({
        delta: new GoogleLLMService.Settings({ safetySettings: updated }),
      }),
      new LLMContextFrame({ context: new LLMContext() }),
    ],
  });

  expect(models.requests[models.requests.length - 1]!.config.safetySettings).toEqual(updated);
});

test("test_from_mapping_coerces_dict_entries", () => {
  // Plain dicts from a dict-based settings update become SafetySetting objects.
  const settings = GoogleLLMSettings.fromMapping({
    safety_settings: [
      {
        category: "HARM_CATEGORY_HATE_SPEECH",
        threshold: "BLOCK_LOW_AND_ABOVE",
      },
    ],
  }) as GoogleLLMSettings;

  expect(settings.safetySettings).toEqual([_safetySetting()]);
});

test("test_from_mapping_leaves_safety_setting_objects_untouched", () => {
  // Already-typed entries pass through from_mapping unchanged.
  const safety = [_safetySetting()];

  const settings = GoogleLLMSettings.fromMapping({ safety_settings: safety }) as GoogleLLMSettings;

  expect(settings.safetySettings).toEqual(safety);
});

test("test_from_mapping_without_safety_settings_is_not_given", () => {
  // Omitting safety_settings leaves the delta field unset.
  const settings = GoogleLLMSettings.fromMapping({ temperature: 0.5 }) as GoogleLLMSettings;

  expect(isGiven(settings.safetySettings)).toBe(false);
});
