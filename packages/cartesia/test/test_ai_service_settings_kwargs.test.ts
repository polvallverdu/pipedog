// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_ai_service_settings_kwargs.py

/** A `Settings` name passed as a service constructor option is ignored with a warning. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { logger } from "@pipedog/core/utils/logger";

import { DeepgramSTTService } from "../../deepgram/src/stt.ts";
import { SarvamTTSService } from "../../sarvam/src/tts.ts";
import { CartesiaSTTService } from "../src/stt.ts";
import { CartesiaTTSService } from "../src/tts.ts";

// The `warnings_logged` fixture: collect WARNING messages for each test.
let warningsLogged: string[] = [];
let removeSink: (() => void) | null = null;

beforeEach(() => {
  warningsLogged = [];
  const messages = warningsLogged;
  removeSink = logger.addSink((record) => {
    if (record.level === "WARNING") messages.push(record.message);
  });
});

afterEach(() => {
  removeSink?.();
  removeSink = null;
});

function _settingsWarnings(messages: string[]): string[] {
  return messages.filter((m) => m.includes("passed to the constructor"));
}

type ServiceClass = new (options: any) => { settings: any; name: string };

const cases: [string, ServiceClass, Record<string, unknown>, string][] = [
  [
    "CartesiaTTSService",
    CartesiaTTSService as unknown as ServiceClass,
    { voice: "my-voice" },
    "CartesiaTTSService: `voice` passed to the constructor will be ignored. " +
      "Use `settings=CartesiaTTSService.Settings(voice=...)` instead.",
  ],
  [
    "DeepgramSTTService",
    DeepgramSTTService as unknown as ServiceClass,
    { language: "fr" },
    "DeepgramSTTService: `language` passed to the constructor will be ignored. " +
      "Use `settings=DeepgramSTTService.Settings(language=...)` instead.",
  ],
  [
    "CartesiaSTTService",
    CartesiaSTTService as unknown as ServiceClass,
    { language: "fr", extra: { a: 1 } },
    "CartesiaSTTService: `extra`, `language` passed to the constructor will be " +
      "ignored. Use `settings=CartesiaSTTService.Settings(extra=..., language=...)` " +
      "instead.",
  ],
];

describe("test_settings_field_kwarg_is_ignored_with_a_warning", () => {
  for (const [id, serviceCls, kwargs, expected] of cases) {
    test(id, () => {
      const service = new serviceCls({ apiKey: "test-key", ...kwargs });

      expect(_settingsWarnings(warningsLogged)).toEqual([expected]);
      for (const [name, value] of Object.entries(kwargs)) {
        expect(service.settings[name]).not.toEqual(value);
      }
    });
  }
});

test("test_settings_alias_kwarg_names_the_canonical_field", () => {
  new SarvamTTSService({
    apiKey: "test-key",
    speaker: "anushka",
    targetLanguageCode: "hi-IN",
  } as never);

  // The warning names the option as passed: `targetLanguageCode`, camelCase.
  expect(_settingsWarnings(warningsLogged)).toEqual([
    "SarvamTTSService: `speaker`, `targetLanguageCode` passed to the constructor " +
      "will be ignored. Use `settings=SarvamTTSService.Settings(voice=..., language=...)` " +
      "instead.",
  ]);
});

test("test_base_class_kwargs_do_not_warn", () => {
  const service = new CartesiaTTSService({
    apiKey: "test-key",
    name: "my-tts",
    appendTrailingSpace: true,
  });

  expect(service.name).toBe("my-tts");
  expect(_settingsWarnings(warningsLogged)).toEqual([]);
});

// Deprecated APIs are not ported: DeepgramTTSService has no `voice` constructor option.
test.skip("test_deprecated_init_param_still_applies_without_the_new_warning", () => {});

// DIVERGENCE: upstream walks every service module and inspects `__init__` signatures
// through the MRO; TypeScript options types are erased at runtime, so there is nothing
// to introspect. The compile-time options types cover the same ground.
test.skip("test_no_base_class_takes_a_settings_name_as_a_kwarg", () => {});
