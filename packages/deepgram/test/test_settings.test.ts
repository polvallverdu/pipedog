// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_settings.py

/**
 * Tests for the typed settings infrastructure in `@pipedog/core/services/settings`.
 *
 * Porting notes:
 * - Settings fields and the keys of `applyUpdate`'s result are camelCase
 *   (`max_tokens` -> `maxTokens`, `system_instruction` -> `systemInstruction`,
 *   `session_properties` -> `sessionProperties`); `fromMapping` input dicts keep upstream's
 *   snake_case spelling, which it accepts.
 * - The `websockets` server in `_deepgram_connects` is a `Bun.serve` websocket server, with
 *   `process_request` (recording the handshake) as `fetch()` before the upgrade.
 * - `patch(...SageMakerBidiClient...)` is the service's `client` option, a fake SageMaker
 *   runtime client one level below `SageMakerBidiClient`: its `modelQueryString` is what
 *   upstream reads from `client_cls.call_args.kwargs`.
 * - `LiveOptions` is deprecated upstream and not ported, so the tests that use it are skipped.
 */

import { describe, expect, test } from "bun:test";
import { abortable } from "@pipedog/asyncio";
import type {
  InvokeEndpointWithBidirectionalStreamInput,
  SageMakerBidiStream,
  SageMakerRuntimeHTTP2ClientLike,
} from "@pipedog/aws/sagemaker/bidi_client";
import { STTUpdateSettingsFrame } from "@pipedog/core/frames/frames";
import {
  LLMSettings,
  ServiceSettings,
  STTSettings,
  TTSSettings,
} from "@pipedog/core/services/settings";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import { isGiven, NOT_GIVEN, NotGiven } from "@pipedog/core/utils/types";
import * as events from "@pipedog/openai/realtime/events";
import { OpenAIRealtimeLLMService, OpenAIRealtimeLLMSettings } from "@pipedog/openai/realtime/llm";
import * as inworldEvents from "../../inworld/src/realtime/events.ts";
import { InworldRealtimeLLMSettings } from "../../inworld/src/realtime/llm.ts";
import * as grokEvents from "../../xai/src/realtime/events.ts";
import { GrokRealtimeLLMSettings } from "../../xai/src/realtime/llm.ts";
import { DeepgramSageMakerSTTService, DeepgramSageMakerSTTSettings } from "../src/sagemaker/stt.ts";
import { DeepgramSTTService, DeepgramSTTSettings } from "../src/stt.ts";

/** The set of keys of a `changed` dict, to compare with `dict.keys() == {...}`. */
function keys(changed: Record<string, unknown>): Set<string> {
  return new Set(Object.keys(changed));
}

/** Run a Deepgram STT service and return the query parameters of each connection. */
async function deepgramConnects(
  frames: any[] = [],
  kwargs: Record<string, any> = {},
): Promise<Record<string, string>[]> {
  const queries: Record<string, string>[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req, srv) => {
      queries.push(Object.fromEntries(new URL(req.url).searchParams));
      if (srv.upgrade(req)) return undefined;
      return new Response("not a websocket", { status: 400 });
    },
    websocket: { message() {} },
  });
  try {
    const svc = new DeepgramSTTService({
      apiKey: "test-key",
      sampleRate: 16000,
      baseUrl: `ws://127.0.0.1:${server.port}`,
      ...kwargs,
    });
    await runTest(svc, { framesToSend: [...frames] });
  } finally {
    await server.stop(true);
  }
  return queries;
}

// ---------------------------------------------------------------------------
// NOT_GIVEN sentinel
// ---------------------------------------------------------------------------

describe("TestNotGiven", () => {
  test("test_singleton", () => {
    // NOT_GIVEN is a singleton: every reference is the same object.
    expect(new NotGiven()).toBe(new NotGiven());
    expect(NOT_GIVEN).toBe(new NotGiven());
  });

  test("test_repr", () => {
    expect(String(NOT_GIVEN)).toBe("NOT_GIVEN");
  });

  // DIVERGENCE: upstream's NOT_GIVEN is falsy (`__bool__`); JavaScript objects are always
  // truthy, so the port has no falsy sentinel (use `isGiven()`).
  test.skip("test_bool_is_false", () => {});

  test("test_is_given_with_not_given", () => {
    expect(isGiven(NOT_GIVEN)).toBe(false);
  });

  test("test_is_given_with_none", () => {
    expect(isGiven(null)).toBe(true);
  });

  test("test_is_given_with_values", () => {
    expect(isGiven(0)).toBe(true);
    expect(isGiven("")).toBe(true);
    expect(isGiven(false)).toBe(true);
    expect(isGiven(42)).toBe(true);
    expect(isGiven("hello")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// ServiceSettings base
// ---------------------------------------------------------------------------

describe("TestServiceSettings", () => {
  test("test_default_fields_are_not_given", () => {
    const s = new ServiceSettings();
    expect(isGiven(s.model)).toBe(false);
    expect(s.extra).toEqual({});
  });

  test("test_given_fields_empty_by_default", () => {
    const s = new ServiceSettings();
    expect(s.givenFields()).toEqual({});
  });

  test("test_given_fields_includes_set_values", () => {
    const s = new ServiceSettings({ model: "gpt-4o" });
    expect(s.givenFields()).toEqual({ model: "gpt-4o" });
  });

  test("test_given_fields_includes_extra", () => {
    const s = new ServiceSettings({ model: "gpt-4o" });
    s.extra = { custom_key: 42 };
    const result = s.givenFields();
    expect(result).toEqual({ model: "gpt-4o", custom_key: 42 });
  });

  test("test_copy_is_deep", () => {
    const s = new ServiceSettings({ model: "gpt-4o" });
    s.extra = { nested: { a: 1 } };
    const c = s.copy();
    expect(c.model).toBe("gpt-4o");
    expect(c.extra).toEqual({ nested: { a: 1 } });
    // Mutating the copy shouldn't affect the original
    (c.extra.nested as Record<string, number>).a = 999;
    expect((s.extra.nested as Record<string, number>).a).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// apply_update
// ---------------------------------------------------------------------------

describe("TestApplyUpdate", () => {
  test("test_apply_update_basic", () => {
    const current = new TTSSettings({ voice: "alice", language: "en" });
    const delta = new TTSSettings({ voice: "bob" });
    const changed = current.applyUpdate(delta);
    expect(keys(changed)).toEqual(new Set(["voice"]));
    expect(changed.voice).toBe("alice"); // old value
    expect(current.voice).toBe("bob");
    expect(current.language).toBe("en");
  });

  test("test_apply_update_no_change", () => {
    const current = new TTSSettings({ voice: "alice", language: "en" });
    const delta = new TTSSettings({ voice: "alice" });
    const changed = current.applyUpdate(delta);
    expect(changed).toEqual({});
    expect(current.voice).toBe("alice");
  });

  test("test_apply_update_not_given_skipped", () => {
    const current = new TTSSettings({ voice: "alice", language: "en" });
    const delta = new TTSSettings(); // all NOT_GIVEN
    const changed = current.applyUpdate(delta);
    expect(changed).toEqual({});
    expect(current.voice).toBe("alice");
    expect(current.language).toBe("en");
  });

  test("test_apply_update_multiple_fields", () => {
    const current = new LLMSettings({ temperature: 0.7, maxTokens: 100 });
    const delta = new LLMSettings({ temperature: 0.9, maxTokens: 200, topP: 0.95 });
    const changed = current.applyUpdate(delta);
    expect(keys(changed)).toEqual(new Set(["temperature", "maxTokens", "topP"]));
    expect(changed.temperature).toBe(0.7);
    expect(changed.maxTokens).toBe(100);
    expect(current.temperature).toBe(0.9);
    expect(current.maxTokens).toBe(200);
    expect(current.topP).toBe(0.95);
  });

  test("test_apply_update_extra_merged", () => {
    const current = new TTSSettings({ voice: "alice" });
    current.extra = { speed: 1.0, stability: 0.5 };
    const delta = new TTSSettings();
    delta.extra = { speed: 1.2 };
    const changed = current.applyUpdate(delta);
    expect("speed" in changed).toBe(true);
    expect(changed.speed).toBe(1.0); // old value
    expect(current.extra).toEqual({ speed: 1.2, stability: 0.5 });
  });

  test("test_apply_update_extra_no_change", () => {
    const current = new TTSSettings({ voice: "alice" });
    current.extra = { speed: 1.0 };
    const delta = new TTSSettings();
    delta.extra = { speed: 1.0 };
    const changed = current.applyUpdate(delta);
    expect(changed).toEqual({});
  });

  test("test_apply_update_model_field", () => {
    const current = new ServiceSettings({ model: "old-model" });
    const delta = new ServiceSettings({ model: "new-model" });
    const changed = current.applyUpdate(delta);
    expect(keys(changed)).toEqual(new Set(["model"]));
    expect(changed.model).toBe("old-model");
    expect(current.model).toBe("new-model");
  });

  test("test_apply_update_none_is_a_valid_value", () => {
    // Setting a field to None should be treated as a change from NOT_GIVEN.
    const current = new TTSSettings();
    const delta = new TTSSettings({ language: null });
    const changed = current.applyUpdate(delta);
    expect("language" in changed).toBe(true);
    expect(current.language).toBeNull();
  });

  test("test_apply_update_none_to_value", () => {
    const current = new TTSSettings({ language: null });
    const delta = new TTSSettings({ language: "en" });
    const changed = current.applyUpdate(delta);
    expect("language" in changed).toBe(true);
    expect(changed.language).toBeNull(); // old value was None
    expect(current.language).toBe("en");
  });
});

// ---------------------------------------------------------------------------
// from_mapping
// ---------------------------------------------------------------------------

describe("TestFromMapping", () => {
  test("test_basic_mapping", () => {
    const s = TTSSettings.fromMapping({ voice: "alice", language: "en" });
    expect(s.voice).toBe("alice");
    expect(s.language).toBe("en");
    expect(isGiven(s.model)).toBe(false);
  });

  test("test_alias_resolution", () => {
    // 'voice_id' is an alias for 'voice' in TTSSettings.
    const s = TTSSettings.fromMapping({ voice_id: "alice" });
    expect(s.voice).toBe("alice");
  });

  test("test_unknown_keys_go_to_extra", () => {
    const s = TTSSettings.fromMapping({ voice: "alice", speed: 1.2, stability: 0.5 });
    expect(s.voice).toBe("alice");
    expect(s.extra).toEqual({ speed: 1.2, stability: 0.5 });
  });

  test("test_model_field", () => {
    const s = LLMSettings.fromMapping({ model: "gpt-4o", temperature: 0.7 });
    expect(s.model).toBe("gpt-4o");
    expect(s.temperature).toBe(0.7);
  });

  test("test_empty_mapping", () => {
    const s = ServiceSettings.fromMapping({});
    expect(s.givenFields()).toEqual({});
  });

  test("test_all_unknown_keys", () => {
    const s = ServiceSettings.fromMapping({ foo: 1, bar: 2 });
    expect(isGiven(s.model)).toBe(false);
    expect(s.extra).toEqual({ foo: 1, bar: 2 });
  });

  test("test_llm_settings_from_mapping", () => {
    const s = LLMSettings.fromMapping({ temperature: 0.5, max_tokens: 1000, custom_param: true });
    expect(s.temperature).toBe(0.5);
    expect(s.maxTokens).toBe(1000);
    expect(s.extra).toEqual({ custom_param: true });
  });

  test("test_stt_settings_from_mapping", () => {
    const s = STTSettings.fromMapping({ language: "fr", model: "whisper-large" });
    expect(s.language).toBe("fr");
    expect(s.model).toBe("whisper-large");
  });
});

// ---------------------------------------------------------------------------
// LLMSettings specifics
// ---------------------------------------------------------------------------

describe("TestLLMSettings", () => {
  test("test_all_fields_not_given_by_default", () => {
    const s = new LLMSettings() as unknown as Record<string, unknown>;
    for (const name of [
      "model",
      "temperature",
      "maxTokens",
      "topP",
      "topK",
      "frequencyPenalty",
      "presencePenalty",
      "seed",
    ]) {
      expect(isGiven(s[name]), `${name} should be NOT_GIVEN`).toBe(false);
    }
  });

  test("test_given_fields", () => {
    const s = new LLMSettings({ temperature: 0.7, seed: 42 });
    expect(s.givenFields()).toEqual({ temperature: 0.7, seed: 42 });
  });
});

// ---------------------------------------------------------------------------
// TTSSettings specifics
// ---------------------------------------------------------------------------

describe("TestTTSSettings", () => {
  test("test_all_fields_not_given_by_default", () => {
    const s = new TTSSettings() as unknown as Record<string, unknown>;
    for (const name of ["model", "voice", "language"]) {
      expect(isGiven(s[name]), `${name} should be NOT_GIVEN`).toBe(false);
    }
  });

  test("test_given_fields", () => {
    const s = new TTSSettings({ voice: "alice" });
    expect(s.givenFields()).toEqual({ voice: "alice" });
  });
});

// ---------------------------------------------------------------------------
// STTSettings specifics
// ---------------------------------------------------------------------------

describe("TestSTTSettings", () => {
  test("test_all_fields_not_given_by_default", () => {
    const s = new STTSettings() as unknown as Record<string, unknown>;
    for (const name of ["model", "language"]) {
      expect(isGiven(s[name]), `${name} should be NOT_GIVEN`).toBe(false);
    }
  });

  test("test_given_fields", () => {
    const s = new STTSettings({ language: "en", model: "whisper-large" });
    expect(s.givenFields()).toEqual({ language: "en", model: "whisper-large" });
  });
});

// ---------------------------------------------------------------------------
// Integration: roundtrip from_mapping -> apply_update
// ---------------------------------------------------------------------------

describe("TestRoundtrip", () => {
  test("test_from_mapping_then_apply_update", () => {
    // Simulate the real flow: dict arrives via frame, gets converted, applied.
    // Simulating current service state
    const current = new TTSSettings({ model: "eleven_flash_v2_5", voice: "alice", language: "en" });
    current.extra = { stability: 0.5, speed: 1.0 };

    // Incoming dict-based update
    const raw = { voice_id: "bob", speed: 1.2 };
    const delta = TTSSettings.fromMapping(raw);

    const changed = current.applyUpdate(delta);
    expect(keys(changed)).toEqual(new Set(["voice", "speed"]));
    expect(changed.voice).toBe("alice");
    expect(changed.speed).toBe(1.0);
    expect(current.voice).toBe("bob");
    expect(current.language).toBe("en");
    expect(current.extra.speed).toBe(1.2);
    expect(current.extra.stability).toBe(0.5);
  });

  test("test_from_mapping_preserves_model", () => {
    const current = new LLMSettings({ model: "gpt-4o", temperature: 0.7 });
    const delta = LLMSettings.fromMapping({ model: "gpt-4o-mini", temperature: 0.9 });
    const changed = current.applyUpdate(delta);
    expect(keys(changed)).toEqual(new Set(["model", "temperature"]));
    expect(changed.model).toBe("gpt-4o");
    expect(current.model).toBe("gpt-4o-mini");
    expect(current.temperature).toBe(0.9);
  });
});

// ---------------------------------------------------------------------------
// DeepgramSTTSettings: flat field apply_update
// ---------------------------------------------------------------------------

describe("TestDeepgramSTTSettingsApplyUpdate", () => {
  /** Helper to build a store-mode DeepgramSTTSettings. */
  function makeStore(overrides: Record<string, unknown> = {}): DeepgramSTTSettings {
    return new DeepgramSTTSettings({
      model: "nova-3-general",
      language: "en",
      interimResults: true,
      smartFormat: false,
      punctuate: true,
      profanityFilter: true,
      ...overrides,
    });
  }

  test("test_apply_update_merges_flat_fields_as_delta", () => {
    // Only the given fields in the delta are merged.
    const current = makeStore();
    expect(current.punctuate).toBe(true);

    const delta = new DeepgramSTTSettings({ punctuate: false });
    const changed = current.applyUpdate(delta);

    expect(current.punctuate).toBe(false);
    expect("punctuate" in changed).toBe(true);
    // Other fields are untouched
    expect(current.model).toBe("nova-3-general");
    expect(current.language).toBe("en");
  });

  test("test_apply_update_model", () => {
    // model field is updated directly.
    const current = makeStore();
    expect(current.model).toBe("nova-3-general");

    const delta = new DeepgramSTTSettings({ model: "nova-2" });
    const changed = current.applyUpdate(delta);

    expect(current.model).toBe("nova-2");
    expect("model" in changed).toBe(true);
  });

  test("test_apply_update_language", () => {
    // language field is updated directly.
    const current = makeStore();
    expect(current.language).toBe("en");

    const delta = new DeepgramSTTSettings({ language: "es" });
    const changed = current.applyUpdate(delta);

    expect(current.language).toBe("es");
    expect("language" in changed).toBe(true);
  });

  test("test_apply_update_no_change", () => {
    // Delta with same values should report no changes.
    const current = makeStore();
    const delta = new DeepgramSTTSettings({ punctuate: true });
    const changed = current.applyUpdate(delta);
    expect(changed).toEqual({});
  });

  test("test_apply_update_multiple_fields", () => {
    // Multiple flat fields updated at once.
    const current = makeStore();

    const delta = new DeepgramSTTSettings({ model: "nova-2", language: "fr", punctuate: false });
    const changed = current.applyUpdate(delta);

    expect(current.model).toBe("nova-2");
    expect(current.language).toBe("fr");
    expect(current.punctuate).toBe(false);
    expect(keys(changed)).toEqual(new Set(["model", "language", "punctuate"]));
  });
});

describe("TestDeepgramSTTSettingsFromMapping", () => {
  test("test_known_flat_fields_mapped_directly", () => {
    // Deepgram field names map directly to flat settings fields.
    const delta = DeepgramSTTSettings.fromMapping({ punctuate: false, diarize: true });
    expect(delta.punctuate).toBe(false);
    expect(delta.diarize).toBe(true);
  });

  test("test_model_and_language_top_level", () => {
    // model and language are top-level fields.
    const delta = DeepgramSTTSettings.fromMapping({ model: "nova-2", language: "es" });
    expect(delta.model).toBe("nova-2");
    expect(delta.language).toBe("es");
  });

  test("test_unknown_keys_go_to_extra", () => {
    // Keys that aren't declared fields go to extra.
    const delta = DeepgramSTTSettings.fromMapping({ unknown_param: 42 });
    expect(delta.extra).toEqual({ unknown_param: 42 });
  });

  test("test_mixed_keys", () => {
    // model + known Deepgram fields + unknown keys are routed correctly.
    const delta = DeepgramSTTSettings.fromMapping({
      model: "nova-2",
      punctuate: false,
      unknown: "val",
    });
    expect(delta.model).toBe("nova-2");
    expect(delta.punctuate).toBe(false);
    expect(delta.extra).toEqual({ unknown: "val" });
  });

  test("test_roundtrip_from_mapping_apply_update", () => {
    // Simulate dict-style update: from_mapping -> apply_update.
    const current = new DeepgramSTTSettings({
      model: "nova-3-general",
      language: "en",
      interimResults: true,
      punctuate: true,
      profanityFilter: true,
    });

    const raw = { punctuate: false, diarize: true };
    const delta = DeepgramSTTSettings.fromMapping(raw);
    const changed = current.applyUpdate(delta);

    expect(current.punctuate).toBe(false);
    expect(current.diarize).toBe(true);
    // Unchanged fields stay put
    expect(current.model).toBe("nova-3-general");
    expect("punctuate" in changed).toBe(true);
  });

  test("test_roundtrip_model_via_dict", () => {
    // Dict update with model should change top-level model field.
    const current = new DeepgramSTTSettings({ model: "nova-3-general", language: "en" });

    const raw = { model: "nova-2" };
    const delta = DeepgramSTTSettings.fromMapping(raw);
    const changed = current.applyUpdate(delta);

    expect(current.model).toBe("nova-2");
    expect("model" in changed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// DeepgramSageMakerSTTSettings: smoke test that flat base is inherited
// ---------------------------------------------------------------------------

describe("TestDeepgramSageMakerSTTSettings", () => {
  test("test_inherits_flat_settings_behavior", () => {
    // Smoke test: SageMaker settings inherit the flat base correctly.
    const store = new DeepgramSageMakerSTTSettings({ model: "nova-3", language: "en" });
    const delta = new DeepgramSageMakerSTTSettings({ model: "nova-2" });
    const changed = store.applyUpdate(delta);

    expect(store.model).toBe("nova-2");
    expect(store.language).toBe("en");
    expect("model" in changed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// DeepgramSTTService: settings initialization with extra syncing
// ---------------------------------------------------------------------------

describe("TestDeepgramSTTSettingsExtraSync", () => {
  // Test that settings.extra values are synced to declared fields at init time.

  function makeService(kwargs: Record<string, any> = {}): DeepgramSTTService {
    return new DeepgramSTTService({ apiKey: "test-key", sampleRate: 16000, ...kwargs });
  }

  // `LiveOptions` is deprecated upstream and not ported.
  test.skip("test_extra_synced_to_declared_field_at_init", () => {});

  // `LiveOptions` is deprecated upstream and not ported.
  test.skip("test_declared_field_from_live_options", () => {});

  test("test_sync_after_from_mapping_with_extra", () => {
    // If we use from_mapping with keys matching declared fields, they sync.
    // Simulate a dict-style update with both declared and undeclared keys
    const rawDict = {
      diarize: true, // matches declared field
      punctuate: false, // matches declared field
      custom_param: "value", // doesn't match - stays in extra
    };

    const delta = DeepgramSTTSettings.fromMapping(rawDict);

    // After from_mapping, declared fields should be set
    expect(delta.diarize).toBe(true);
    expect(delta.punctuate).toBe(false);
    // Unknown stays in extra
    expect(delta.extra.custom_param).toBe("value");
  });

  test("test_sync_promotes_extra_to_field_when_not_given", () => {
    // Extra entries matching declared fields are promoted to those fields.
    const settings = new DeepgramSTTSettings();
    // Populate extra with keys matching declared fields
    settings.extra = { diarize: true, punctuate: false, unknown: "value" };

    // Before the service syncs them, the fields are NOT_GIVEN
    expect(isGiven(settings.diarize)).toBe(false);
    expect(isGiven(settings.punctuate)).toBe(false);

    const svc = makeService({ settings });

    // Now the matching fields should be promoted
    const s = svc.settings as DeepgramSTTSettings;
    expect(s.diarize).toBe(true);
    expect(s.punctuate).toBe(false);
    // And removed from extra
    expect("diarize" in s.extra).toBe(false);
    expect("punctuate" in s.extra).toBe(false);
    // Unknown stays
    expect(s.extra.unknown).toBe("value");
  });

  test("test_sync_doesnt_overwrite_already_set_field", () => {
    // If a field is already set, extra shouldn't overwrite it.
    const settings = new DeepgramSTTSettings({ punctuate: true });
    // Try to put a different value in extra
    settings.extra = { punctuate: false };

    const svc = makeService({ settings });

    // The already-set field should win
    const s = svc.settings as DeepgramSTTSettings;
    expect(s.punctuate).toBe(true);
    // extra entry should still be removed to avoid confusion
    expect("punctuate" in s.extra).toBe(false);
  });

  // `LiveOptions` is deprecated upstream and not ported.
  test.skip("test_connect_uses_synced_settings", () => {});

  test("test_connect_serializes_language_enum_to_value", async () => {
    // A Language member serializes to its code, not its enum name.
    const [query] = await deepgramConnects([], {
      settings: new DeepgramSTTService.Settings({ language: Language.EN }),
    });

    expect(query?.language).toBe("en");
  });

  test("test_connect_serializes_regional_language_enum", async () => {
    // Regional members keep the exact code, which differs from the member name.
    const [query] = await deepgramConnects([], {
      settings: new DeepgramSTTService.Settings({ language: Language.ES_MX }),
    });

    expect(query?.language).toBe("es-MX");
  });

  test("test_connect_passes_through_unrecognized_language", async () => {
    // A language code with no matching Language member is forwarded as given.
    const [query] = await deepgramConnects([], {
      settings: new DeepgramSTTService.Settings({ language: "en-XX-custom" }),
    });

    expect(query?.language).toBe("en-XX-custom");
  });

  // `LiveOptions` is deprecated upstream and not ported.
  test.skip("test_unknown_params_stay_in_extra_and_appear_in_query", () => {});
});

// ---------------------------------------------------------------------------
// DeepgramSTTSettings.version: pinning a model version
// ---------------------------------------------------------------------------

describe("TestDeepgramVersionSetting", () => {
  // Test that `version` reaches Deepgram as a request parameter.

  /** Run a SageMaker service and return the query string it connects with. */
  async function sagemakerQueryString(kwargs: Record<string, any> = {}): Promise<string> {
    const queryStrings: string[] = [];
    const endpoint: SageMakerRuntimeHTTP2ClientLike = {
      async invokeEndpointWithBidirectionalStream(
        input: InvokeEndpointWithBidirectionalStreamInput,
      ): Promise<SageMakerBidiStream> {
        queryStrings.push(input.modelQueryString ?? "");
        return {
          inputStream: { send: async () => {}, close: async () => {} },
          awaitOutput: async () => [
            null,
            { receive: () => abortable(new Promise<never>(() => {})) },
          ],
        } as unknown as SageMakerBidiStream;
      },
    };
    const svc = new DeepgramSageMakerSTTService({
      endpointName: "test-endpoint",
      region: "us-east-1",
      sampleRate: 16000,
      client: endpoint,
      awsAccessKeyId: "key",
      awsSecretAccessKey: "secret",
      ...kwargs,
    });
    await runTest(svc, { framesToSend: [new SleepFrame({ sleep: 0.05 })] });
    return queryStrings[0] as string;
  }

  test("test_version_omitted_by_default", async () => {
    // Without a version, the parameter is left off so Deepgram picks the default.
    const [query] = await deepgramConnects();
    expect(query).toBeDefined();
    expect("version" in (query as Record<string, string>)).toBe(false);
  });

  test("test_version_forwarded_when_set", async () => {
    const [query] = await deepgramConnects([], {
      settings: new DeepgramSTTService.Settings({ version: "2021-03-17.0" }),
    });

    expect(query?.version).toBe("2021-03-17.0");
  });

  test("test_version_forwarded_from_extra", async () => {
    // A version passed through `extra` is promoted to the declared field.
    const [query] = await deepgramConnects([], {
      settings: new DeepgramSTTService.Settings({ extra: { version: "2021-03-17.0" } }),
    });

    expect(query?.version).toBe("2021-03-17.0");
  });

  test("test_version_updated_by_delta", async () => {
    // A settings delta repins the version without disturbing other fields.
    const connects = await deepgramConnects(
      [new STTUpdateSettingsFrame({ delta: new DeepgramSTTSettings({ version: "2024-01-09.0" }) })],
      { settings: new DeepgramSTTService.Settings({ version: "2021-03-17.0" }) },
    );

    expect(connects.at(-1)?.version).toBe("2024-01-09.0");
    expect(connects.at(-1)?.model).toBe("nova-3-general");
  });

  test("test_version_updated_from_extra_at_runtime", async () => {
    // A runtime update passing version through `extra` still repins it.
    const delta = new DeepgramSTTSettings({ extra: { version: "2024-01-09.0" } });
    const connects = await deepgramConnects([new STTUpdateSettingsFrame({ delta })]);

    expect(connects.at(-1)?.version).toBe("2024-01-09.0");
  });

  test("test_sagemaker_version_omitted_by_default", async () => {
    expect(await sagemakerQueryString()).not.toContain("version");
  });

  test("test_sagemaker_version_forwarded_when_set", async () => {
    const queryString = await sagemakerQueryString({
      settings: new DeepgramSageMakerSTTSettings({ version: "2021-03-17.0" }),
    });

    expect(queryString).toContain("version=2021-03-17.0");
  });
});

// ---------------------------------------------------------------------------
// OpenAIRealtimeLLMSettings: apply_update with bidirectional sync
// ---------------------------------------------------------------------------

describe("TestOpenAIRealtimeSettingsApplyUpdate", () => {
  /** Helper to build a store-mode OpenAIRealtimeLLMSettings. */
  function makeStore(overrides: Record<string, unknown> = {}): OpenAIRealtimeLLMSettings {
    return new OpenAIRealtimeLLMSettings({
      model: "gpt-realtime-1.5",
      systemInstruction: null,
      temperature: null,
      maxTokens: null,
      topP: null,
      topK: null,
      frequencyPenalty: null,
      presencePenalty: null,
      seed: null,
      filterIncompleteUserTurns: false,
      userTurnCompletionConfig: null,
      sessionProperties: new events.SessionProperties(),
      ...overrides,
    });
  }

  test("test_top_level_model_syncs_to_sp", () => {
    // Updating top-level model should propagate to session_properties.model.
    const store = makeStore();
    const delta = new OpenAIRealtimeLLMSettings({ model: "gpt-realtime-2.0" });
    const changed = store.applyUpdate(delta);

    expect("model" in changed).toBe(true);
    expect(store.model).toBe("gpt-realtime-2.0");
    expect((store.sessionProperties as events.SessionProperties).model).toBe("gpt-realtime-2.0");
  });

  test("test_top_level_system_instruction_syncs_to_sp", () => {
    // Updating top-level system_instruction should propagate to session_properties.instructions.
    const store = makeStore();
    const delta = new OpenAIRealtimeLLMSettings({ systemInstruction: "Be helpful." });
    const changed = store.applyUpdate(delta);

    expect("systemInstruction" in changed).toBe(true);
    expect(store.systemInstruction).toBe("Be helpful.");
    expect((store.sessionProperties as events.SessionProperties).instructions).toBe("Be helpful.");
  });

  test("test_sp_replaces_wholesale", () => {
    // session_properties in delta replaces the entire stored SP.
    const store = makeStore({
      sessionProperties: new events.SessionProperties({
        outputModalities: ["audio", "text"],
        instructions: "Old instructions.",
      }),
      systemInstruction: "Old instructions.",
    });

    const newSp = new events.SessionProperties({ outputModalities: ["text"] });
    const delta = new OpenAIRealtimeLLMSettings({ sessionProperties: newSp });
    const changed = store.applyUpdate(delta);

    expect("sessionProperties" in changed).toBe(true);
    expect((store.sessionProperties as events.SessionProperties).outputModalities).toEqual([
      "text",
    ]);
    // Fields not in the new SP become None (wholesale replacement)
    // But model is synced from top-level
    expect((store.sessionProperties as events.SessionProperties).model).toBe("gpt-realtime-1.5");
  });

  test("test_sp_model_syncs_to_top_level", () => {
    // session_properties.model should sync to top-level model.
    const store = makeStore();
    const newSp = new events.SessionProperties({ model: "gpt-realtime-2.0" });
    const delta = new OpenAIRealtimeLLMSettings({ sessionProperties: newSp });
    const changed = store.applyUpdate(delta);

    expect("model" in changed).toBe(true);
    expect(store.model).toBe("gpt-realtime-2.0");
    expect((store.sessionProperties as events.SessionProperties).model).toBe("gpt-realtime-2.0");
  });

  test("test_sp_instructions_syncs_to_top_level", () => {
    // session_properties.instructions should sync to top-level system_instruction.
    const store = makeStore();
    const newSp = new events.SessionProperties({ instructions: "New instructions." });
    const delta = new OpenAIRealtimeLLMSettings({ sessionProperties: newSp });
    const changed = store.applyUpdate(delta);

    expect("systemInstruction" in changed).toBe(true);
    expect(store.systemInstruction).toBe("New instructions.");
    expect((store.sessionProperties as events.SessionProperties).instructions).toBe(
      "New instructions.",
    );
  });

  test("test_top_level_model_takes_precedence_over_sp_model", () => {
    // When both model and session_properties.model are in the delta, top-level wins.
    const store = makeStore();
    const newSp = new events.SessionProperties({ model: "sp-model" });
    const delta = new OpenAIRealtimeLLMSettings({ model: "top-model", sessionProperties: newSp });
    store.applyUpdate(delta);

    expect(store.model).toBe("top-model");
    expect((store.sessionProperties as events.SessionProperties).model).toBe("top-model");
  });

  test("test_top_level_si_takes_precedence_over_sp_instructions", () => {
    // When both system_instruction and SP.instructions are in delta, top-level wins.
    const store = makeStore();
    const newSp = new events.SessionProperties({ instructions: "sp instructions" });
    const delta = new OpenAIRealtimeLLMSettings({
      systemInstruction: "top instructions",
      sessionProperties: newSp,
    });
    store.applyUpdate(delta);

    expect(store.systemInstruction).toBe("top instructions");
    expect((store.sessionProperties as events.SessionProperties).instructions).toBe(
      "top instructions",
    );
  });

  test("test_non_synced_field_update_does_not_affect_sp", () => {
    // Updating a non-synced field like temperature shouldn't touch session_properties.
    const store = makeStore({
      sessionProperties: new events.SessionProperties({ instructions: "Keep me." }),
      systemInstruction: "Keep me.",
    });
    const originalSp = store.sessionProperties as events.SessionProperties;

    const delta = new OpenAIRealtimeLLMSettings({ temperature: 0.5 });
    const changed = store.applyUpdate(delta);

    expect("temperature" in changed).toBe(true);
    expect(store.temperature).toBe(0.5);
    // SP should be untouched (same object)
    expect(store.sessionProperties).toBe(originalSp);
    expect(originalSp.instructions).toBe("Keep me.");
  });
});

describe("TestOpenAIRealtimeSessionProperties", () => {
  /** The input transcription a service built with *transcription* keeps. */
  function transcriptionKept(
    transcription: events.InputAudioTranscription,
  ): events.InputAudioTranscription | null | undefined {
    const sessionProperties = new events.SessionProperties({
      audio: new events.AudioConfiguration({
        input: new events.AudioInput({ transcription }),
      }),
    });
    const svc = new OpenAIRealtimeLLMService({
      apiKey: "test",
      settings: new OpenAIRealtimeLLMService.Settings({ sessionProperties }),
    });
    return (svc.settings as OpenAIRealtimeLLMSettings as any).sessionProperties.audio.input
      .transcription;
  }

  test("test_realtime_whisper_prompt_is_omitted", () => {
    // gpt-realtime-whisper, the default model, does not support a prompt.
    const transcription = new events.InputAudioTranscription({ prompt: "Keywords: metoprolol" });

    expect(transcriptionKept(transcription)?.prompt).toBeNull();
  });

  test("test_supported_transcription_model_keeps_prompt", () => {
    // Other input transcription models can keep prompt settings.
    const transcription = new events.InputAudioTranscription({
      model: "gpt-4o-transcribe",
      prompt: "Keywords: metoprolol",
    });

    expect(transcriptionKept(transcription)?.prompt).toBe("Keywords: metoprolol");
  });
});

// ---------------------------------------------------------------------------
// OpenAIRealtimeLLMSettings: from_mapping
// ---------------------------------------------------------------------------

describe("TestOpenAIRealtimeSettingsFromMapping", () => {
  test("test_sp_keys_route_to_session_properties", () => {
    // SessionProperties fields (instructions, audio, etc.) route into nested SP.
    const delta = OpenAIRealtimeLLMSettings.fromMapping({
      instructions: "Be concise.",
      output_modalities: ["text"],
    });
    expect(isGiven(delta.sessionProperties)).toBe(true);
    const sp = delta.sessionProperties as events.SessionProperties;
    expect(sp.instructions).toBe("Be concise.");
    expect(sp.outputModalities).toEqual(["text"]);
  });

  test("test_model_routes_to_top_level", () => {
    // model should go to the top-level field, not session_properties.
    const delta = OpenAIRealtimeLLMSettings.fromMapping({ model: "gpt-realtime-2.0" });
    expect(delta.model).toBe("gpt-realtime-2.0");
    // No session_properties should be created since no SP keys were present
    expect(isGiven(delta.sessionProperties)).toBe(false);
  });

  test("test_unknown_keys_go_to_extra", () => {
    // Unrecognized keys should land in extra.
    const delta = OpenAIRealtimeLLMSettings.fromMapping({ unknown_param: 42 });
    expect(isGiven(delta.model)).toBe(false);
    expect(isGiven(delta.sessionProperties)).toBe(false);
    expect(delta.extra).toEqual({ unknown_param: 42 });
  });

  test("test_mixed_keys", () => {
    // model + SP keys + unknown keys are routed correctly.
    const delta = OpenAIRealtimeLLMSettings.fromMapping({
      model: "gpt-realtime-2.0",
      instructions: "Be helpful.",
      unknown: "val",
    });
    expect(delta.model).toBe("gpt-realtime-2.0");
    expect(isGiven(delta.sessionProperties)).toBe(true);
    expect((delta.sessionProperties as events.SessionProperties).instructions).toBe("Be helpful.");
    expect(delta.extra).toEqual({ unknown: "val" });
  });

  test("test_roundtrip_from_mapping_apply_update", () => {
    // Simulate dict-style update: from_mapping -> apply_update.
    const store = new OpenAIRealtimeLLMSettings({
      model: "gpt-realtime-1.5",
      systemInstruction: null,
      temperature: null,
      maxTokens: null,
      topP: null,
      topK: null,
      frequencyPenalty: null,
      presencePenalty: null,
      seed: null,
      filterIncompleteUserTurns: false,
      userTurnCompletionConfig: null,
      sessionProperties: new events.SessionProperties(),
    });

    const raw = { instructions: "Be concise.", output_modalities: ["text"] };
    const delta = OpenAIRealtimeLLMSettings.fromMapping(raw);
    const changed = store.applyUpdate(delta);

    const sp = store.sessionProperties as events.SessionProperties;
    expect("sessionProperties" in changed).toBe(true);
    expect(sp.instructions).toBe("Be concise.");
    expect(sp.outputModalities).toEqual(["text"]);
    expect(store.systemInstruction).toBe("Be concise.");
  });
});

// ---------------------------------------------------------------------------
// GrokRealtimeLLMSettings: apply_update
// ---------------------------------------------------------------------------

describe("TestGrokRealtimeSettingsApplyUpdate", () => {
  /** Helper to build a store-mode GrokRealtimeLLMSettings. */
  function makeStore(overrides: Record<string, unknown> = {}): GrokRealtimeLLMSettings {
    return new GrokRealtimeLLMSettings({
      model: null,
      systemInstruction: null,
      temperature: null,
      maxTokens: null,
      topP: null,
      topK: null,
      frequencyPenalty: null,
      presencePenalty: null,
      seed: null,
      filterIncompleteUserTurns: false,
      userTurnCompletionConfig: null,
      sessionProperties: new grokEvents.SessionProperties(),
      ...overrides,
    });
  }

  test("test_top_level_system_instruction_syncs_to_sp", () => {
    // Updating top-level system_instruction should propagate to session_properties.instructions.
    const store = makeStore();
    const delta = new GrokRealtimeLLMSettings({ systemInstruction: "Be helpful." });
    const changed = store.applyUpdate(delta);

    expect("systemInstruction" in changed).toBe(true);
    expect(store.systemInstruction).toBe("Be helpful.");
    expect((store.sessionProperties as grokEvents.SessionProperties).instructions).toBe(
      "Be helpful.",
    );
  });

  test("test_sp_replaces_wholesale", () => {
    // session_properties in delta replaces the entire stored SP.
    const store = makeStore({
      sessionProperties: new grokEvents.SessionProperties({
        voice: "Rex",
        instructions: "Old instructions.",
      }),
      systemInstruction: "Old instructions.",
    });

    const newSp = new grokEvents.SessionProperties({ voice: "Sal" });
    const delta = new GrokRealtimeLLMSettings({ sessionProperties: newSp });
    const changed = store.applyUpdate(delta);

    const sp = store.sessionProperties as grokEvents.SessionProperties;
    expect("sessionProperties" in changed).toBe(true);
    expect(sp.voice).toBe("Sal");
    // instructions is synced from top-level system_instruction
    expect(sp.instructions).toBe("Old instructions.");
  });

  test("test_sp_instructions_syncs_to_top_level", () => {
    // session_properties.instructions should sync to top-level system_instruction.
    const store = makeStore();
    const newSp = new grokEvents.SessionProperties({ instructions: "New instructions." });
    const delta = new GrokRealtimeLLMSettings({ sessionProperties: newSp });
    const changed = store.applyUpdate(delta);

    expect("systemInstruction" in changed).toBe(true);
    expect(store.systemInstruction).toBe("New instructions.");
    expect((store.sessionProperties as grokEvents.SessionProperties).instructions).toBe(
      "New instructions.",
    );
  });

  test("test_top_level_si_takes_precedence_over_sp_instructions", () => {
    // When both system_instruction and SP.instructions are in delta, top-level wins.
    const store = makeStore();
    const newSp = new grokEvents.SessionProperties({ instructions: "sp instructions" });
    const delta = new GrokRealtimeLLMSettings({
      systemInstruction: "top instructions",
      sessionProperties: newSp,
    });
    store.applyUpdate(delta);

    expect(store.systemInstruction).toBe("top instructions");
    expect((store.sessionProperties as grokEvents.SessionProperties).instructions).toBe(
      "top instructions",
    );
  });

  test("test_non_synced_field_update_does_not_affect_sp", () => {
    // Updating a non-synced field like temperature shouldn't touch session_properties.
    const store = makeStore({
      sessionProperties: new grokEvents.SessionProperties({ instructions: "Keep me." }),
      systemInstruction: "Keep me.",
    });
    const originalSp = store.sessionProperties as grokEvents.SessionProperties;

    const delta = new GrokRealtimeLLMSettings({ temperature: 0.5 });
    const changed = store.applyUpdate(delta);

    expect("temperature" in changed).toBe(true);
    expect(store.temperature).toBe(0.5);
    // SP should be untouched (same object)
    expect(store.sessionProperties).toBe(originalSp);
    expect(originalSp.instructions).toBe("Keep me.");
  });
});

// ---------------------------------------------------------------------------
// GrokRealtimeLLMSettings: from_mapping
// ---------------------------------------------------------------------------

describe("TestGrokRealtimeSettingsFromMapping", () => {
  test("test_sp_keys_route_to_session_properties", () => {
    // SessionProperties fields (instructions, voice, etc.) route into nested SP.
    const delta = GrokRealtimeLLMSettings.fromMapping({
      instructions: "Be concise.",
      voice: "Rex",
    });
    expect(isGiven(delta.sessionProperties)).toBe(true);
    const sp = delta.sessionProperties as grokEvents.SessionProperties;
    expect(sp.instructions).toBe("Be concise.");
    expect(sp.voice).toBe("Rex");
  });

  test("test_model_routes_to_top_level", () => {
    // model should go to the top-level field, not session_properties.
    const delta = GrokRealtimeLLMSettings.fromMapping({ model: "some-model" });
    expect(delta.model).toBe("some-model");
    // No session_properties should be created since no SP keys were present
    expect(isGiven(delta.sessionProperties)).toBe(false);
  });

  test("test_unknown_keys_go_to_extra", () => {
    // Unrecognized keys should land in extra.
    const delta = GrokRealtimeLLMSettings.fromMapping({ unknown_param: 42 });
    expect(isGiven(delta.model)).toBe(false);
    expect(isGiven(delta.sessionProperties)).toBe(false);
    expect(delta.extra).toEqual({ unknown_param: 42 });
  });

  test("test_mixed_keys", () => {
    // model + SP keys + unknown keys are routed correctly.
    const delta = GrokRealtimeLLMSettings.fromMapping({
      model: "some-model",
      instructions: "Be helpful.",
      unknown: "val",
    });
    expect(delta.model).toBe("some-model");
    expect(isGiven(delta.sessionProperties)).toBe(true);
    expect((delta.sessionProperties as grokEvents.SessionProperties).instructions).toBe(
      "Be helpful.",
    );
    expect(delta.extra).toEqual({ unknown: "val" });
  });

  test("test_roundtrip_from_mapping_apply_update", () => {
    // Simulate dict-style update: from_mapping -> apply_update.
    const store = new GrokRealtimeLLMSettings({
      model: null,
      systemInstruction: null,
      temperature: null,
      maxTokens: null,
      topP: null,
      topK: null,
      frequencyPenalty: null,
      presencePenalty: null,
      seed: null,
      filterIncompleteUserTurns: false,
      userTurnCompletionConfig: null,
      sessionProperties: new grokEvents.SessionProperties(),
    });

    const raw = { instructions: "Be concise.", voice: "Eve" };
    const delta = GrokRealtimeLLMSettings.fromMapping(raw);
    const changed = store.applyUpdate(delta);

    const sp = store.sessionProperties as grokEvents.SessionProperties;
    expect("sessionProperties" in changed).toBe(true);
    expect(sp.instructions).toBe("Be concise.");
    expect(sp.voice).toBe("Eve");
    expect(store.systemInstruction).toBe("Be concise.");
  });
});

// ---------------------------------------------------------------------------
// InworldRealtimeLLMSettings: apply_update with bidirectional sync
// ---------------------------------------------------------------------------

describe("TestInworldRealtimeSettingsApplyUpdate", () => {
  /** Helper to build a store-mode InworldRealtimeLLMSettings. */
  function makeStore(overrides: Record<string, unknown> = {}): InworldRealtimeLLMSettings {
    return new InworldRealtimeLLMSettings({
      model: "openai/gpt-4.1-nano",
      systemInstruction: null,
      temperature: null,
      maxTokens: null,
      topP: null,
      topK: null,
      frequencyPenalty: null,
      presencePenalty: null,
      seed: null,
      filterIncompleteUserTurns: false,
      userTurnCompletionConfig: null,
      sessionProperties: new inworldEvents.SessionProperties(),
      ...overrides,
    });
  }

  test("test_top_level_model_syncs_to_sp", () => {
    // Updating top-level model should propagate to session_properties.model.
    const store = makeStore();
    const delta = new InworldRealtimeLLMSettings({ model: "openai/gpt-4.1" });
    const changed = store.applyUpdate(delta);

    expect("model" in changed).toBe(true);
    expect(store.model).toBe("openai/gpt-4.1");
    expect((store.sessionProperties as inworldEvents.SessionProperties).model).toBe(
      "openai/gpt-4.1",
    );
  });

  test("test_top_level_system_instruction_syncs_to_sp", () => {
    // Updating top-level system_instruction should propagate to session_properties.instructions.
    const store = makeStore();
    const delta = new InworldRealtimeLLMSettings({ systemInstruction: "Be helpful." });
    const changed = store.applyUpdate(delta);

    expect("systemInstruction" in changed).toBe(true);
    expect(store.systemInstruction).toBe("Be helpful.");
    expect((store.sessionProperties as inworldEvents.SessionProperties).instructions).toBe(
      "Be helpful.",
    );
  });

  test("test_sp_replaces_wholesale", () => {
    // session_properties in delta replaces the entire stored SP.
    const store = makeStore({
      sessionProperties: new inworldEvents.SessionProperties({
        outputModalities: ["audio", "text"],
        instructions: "Old instructions.",
      }),
      systemInstruction: "Old instructions.",
    });

    const newSp = new inworldEvents.SessionProperties({ outputModalities: ["text"] });
    const delta = new InworldRealtimeLLMSettings({ sessionProperties: newSp });
    const changed = store.applyUpdate(delta);

    const sp = store.sessionProperties as inworldEvents.SessionProperties;
    expect("sessionProperties" in changed).toBe(true);
    expect(sp.outputModalities).toEqual(["text"]);
    // model is synced from top-level
    expect(sp.model).toBe("openai/gpt-4.1-nano");
  });

  test("test_sp_model_syncs_to_top_level", () => {
    // session_properties.model should sync to top-level model.
    const store = makeStore();
    const newSp = new inworldEvents.SessionProperties({ model: "openai/gpt-4.1" });
    const delta = new InworldRealtimeLLMSettings({ sessionProperties: newSp });
    const changed = store.applyUpdate(delta);

    expect("model" in changed).toBe(true);
    expect(store.model).toBe("openai/gpt-4.1");
    expect((store.sessionProperties as inworldEvents.SessionProperties).model).toBe(
      "openai/gpt-4.1",
    );
  });

  test("test_sp_instructions_syncs_to_top_level", () => {
    // session_properties.instructions should sync to top-level system_instruction.
    const store = makeStore();
    const newSp = new inworldEvents.SessionProperties({ instructions: "New instructions." });
    const delta = new InworldRealtimeLLMSettings({ sessionProperties: newSp });
    const changed = store.applyUpdate(delta);

    expect("systemInstruction" in changed).toBe(true);
    expect(store.systemInstruction).toBe("New instructions.");
    expect((store.sessionProperties as inworldEvents.SessionProperties).instructions).toBe(
      "New instructions.",
    );
  });

  test("test_top_level_model_takes_precedence_over_sp_model", () => {
    // When both model and session_properties.model are in the delta, top-level wins.
    const store = makeStore();
    const newSp = new inworldEvents.SessionProperties({ model: "sp-model" });
    const delta = new InworldRealtimeLLMSettings({ model: "top-model", sessionProperties: newSp });
    store.applyUpdate(delta);

    expect(store.model).toBe("top-model");
    expect((store.sessionProperties as inworldEvents.SessionProperties).model).toBe("top-model");
  });

  test("test_top_level_si_takes_precedence_over_sp_instructions", () => {
    // When both system_instruction and SP.instructions are in delta, top-level wins.
    const store = makeStore();
    const newSp = new inworldEvents.SessionProperties({ instructions: "sp instructions" });
    const delta = new InworldRealtimeLLMSettings({
      systemInstruction: "top instructions",
      sessionProperties: newSp,
    });
    store.applyUpdate(delta);

    expect(store.systemInstruction).toBe("top instructions");
    expect((store.sessionProperties as inworldEvents.SessionProperties).instructions).toBe(
      "top instructions",
    );
  });

  test("test_non_synced_field_update_does_not_affect_sp", () => {
    // Updating a non-synced field like temperature shouldn't touch session_properties.
    const store = makeStore({
      sessionProperties: new inworldEvents.SessionProperties({ instructions: "Keep me." }),
      systemInstruction: "Keep me.",
    });
    const originalSp = store.sessionProperties as inworldEvents.SessionProperties;

    const delta = new InworldRealtimeLLMSettings({ temperature: 0.5 });
    const changed = store.applyUpdate(delta);

    expect("temperature" in changed).toBe(true);
    expect(store.temperature).toBe(0.5);
    // SP should be untouched (same object)
    expect(store.sessionProperties).toBe(originalSp);
    expect(originalSp.instructions).toBe("Keep me.");
  });
});

// ---------------------------------------------------------------------------
// InworldRealtimeLLMSettings: from_mapping
// ---------------------------------------------------------------------------

describe("TestInworldRealtimeSettingsFromMapping", () => {
  test("test_sp_keys_route_to_session_properties", () => {
    // SessionProperties fields (instructions, output_modalities) route into nested SP.
    const delta = InworldRealtimeLLMSettings.fromMapping({
      instructions: "Be concise.",
      output_modalities: ["text"],
    });
    expect(isGiven(delta.sessionProperties)).toBe(true);
    const sp = delta.sessionProperties as inworldEvents.SessionProperties;
    expect(sp.instructions).toBe("Be concise.");
    expect(sp.outputModalities).toEqual(["text"]);
  });

  test("test_model_routes_to_top_level", () => {
    // model should go to the top-level field, not session_properties.
    const delta = InworldRealtimeLLMSettings.fromMapping({ model: "openai/gpt-4.1" });
    expect(delta.model).toBe("openai/gpt-4.1");
    // No session_properties should be created since no SP keys were present
    expect(isGiven(delta.sessionProperties)).toBe(false);
  });

  test("test_unknown_keys_go_to_extra", () => {
    // Unrecognized keys should land in extra.
    const delta = InworldRealtimeLLMSettings.fromMapping({ unknown_param: 42 });
    expect(isGiven(delta.model)).toBe(false);
    expect(isGiven(delta.sessionProperties)).toBe(false);
    expect(delta.extra).toEqual({ unknown_param: 42 });
  });

  test("test_mixed_keys", () => {
    // model + SP keys + unknown keys are routed correctly.
    const delta = InworldRealtimeLLMSettings.fromMapping({
      model: "openai/gpt-4.1",
      instructions: "Be helpful.",
      unknown: "val",
    });
    expect(delta.model).toBe("openai/gpt-4.1");
    expect(isGiven(delta.sessionProperties)).toBe(true);
    expect((delta.sessionProperties as inworldEvents.SessionProperties).instructions).toBe(
      "Be helpful.",
    );
    expect(delta.extra).toEqual({ unknown: "val" });
  });

  test("test_roundtrip_from_mapping_apply_update", () => {
    // Simulate dict-style update: from_mapping -> apply_update.
    const store = new InworldRealtimeLLMSettings({
      model: "openai/gpt-4.1-nano",
      systemInstruction: null,
      temperature: null,
      maxTokens: null,
      topP: null,
      topK: null,
      frequencyPenalty: null,
      presencePenalty: null,
      seed: null,
      filterIncompleteUserTurns: false,
      userTurnCompletionConfig: null,
      sessionProperties: new inworldEvents.SessionProperties(),
    });

    const raw = { instructions: "Be concise.", output_modalities: ["text"] };
    const delta = InworldRealtimeLLMSettings.fromMapping(raw);
    const changed = store.applyUpdate(delta);

    const sp = store.sessionProperties as inworldEvents.SessionProperties;
    expect("sessionProperties" in changed).toBe(true);
    expect(sp.instructions).toBe("Be concise.");
    expect(sp.outputModalities).toEqual(["text"]);
    expect(store.systemInstruction).toBe("Be concise.");
  });
});
