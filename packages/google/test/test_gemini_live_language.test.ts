// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause

/** Tests for language settings in GeminiLiveLLMService. */

import { expect, test } from "bun:test";
import { LLMUpdateSettingsFrame } from "@pipedog/core/frames/frames";
import { Language } from "@pipedog/core/transcriptions/language";
import { GeminiLiveLLMService, type GeminiLiveLLMSettingsOptions } from "../src/gemini_live/llm.ts";
import { FakeLiveAPI, LivePipeline } from "./gemini_live_helpers.ts";

function _service(settings: GeminiLiveLLMSettingsOptions = {}): GeminiLiveLLMService {
  return new FakeLiveAPI().service({ settings: new GeminiLiveLLMService.Settings(settings) });
}

/** Update a running service's language and return the language it settles on. */
async function _updatedLanguage(language: Language | string): Promise<string | null> {
  const service = _service();
  await new LivePipeline(service).running(async (pipeline) => {
    await pipeline.send(
      new LLMUpdateSettingsFrame({ delta: new GeminiLiveLLMService.Settings({ language }) }),
    );
  });
  expect(service.settings).toBeInstanceOf(GeminiLiveLLMService.Settings);
  return (service.settings as InstanceType<typeof GeminiLiveLLMService.Settings>).language as
    | string
    | null;
}

test("test_constructor_converts_language_to_locale_code", () => {
  const service = _service({ language: Language.ES });
  expect(service.settings.language).toEqual("es-ES");
});

test("test_constructor_keeps_language_string_as_given", () => {
  const service = _service({ language: "es-MX" });
  expect(service.settings.language).toEqual("es-MX");
});

test("test_settings_update_converts_language_to_locale_code", async () => {
  expect(await _updatedLanguage(Language.FR)).toEqual("fr-FR");
});

test("test_settings_update_keeps_language_string_as_given", async () => {
  expect(await _updatedLanguage("fr-CA")).toEqual("fr-CA");
});
