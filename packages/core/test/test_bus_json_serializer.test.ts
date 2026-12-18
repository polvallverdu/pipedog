// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_bus_json_serializer.py

/** Unit tests for JSON bus messages and their type adapters. */

import { beforeEach, describe, expect, test } from "bun:test";
import { FunctionSchema } from "../src/adapters/llm/schemas/function_schema.ts";
import { AdapterType, ToolsSchema } from "../src/adapters/llm/schemas/tools_schema.ts";
import { KeypadEntry } from "../src/audio/dtmf/types.ts";
import {
  BusDataMessage,
  BusFrameMessage,
  type BusMessage,
  type BusMessageOptions,
} from "../src/bus/messages.ts";
import { JSONMessageSerializer, registerSerializableType } from "../src/bus/serializers/json.ts";
import {
  type Frame,
  LLMContextFrame,
  LLMUpdateSettingsFrame,
  OutputDTMFFrame,
  STTUpdateSettingsFrame,
  TextFrame,
  TranscriptionFrame,
} from "../src/frames/frames.ts";
import { LLMContext } from "../src/processors/aggregators/llm_context.ts";
import { FrameDirection } from "../src/processors/frame_processor.ts";
import { LLMSettings, STTSettings } from "../src/services/settings.ts";
import { Language } from "../src/transcriptions/language.ts";
import { NOT_GIVEN } from "../src/utils/types.ts";

interface NullableMessageOptions extends BusMessageOptions {
  value?: string | null;
  values?: string[] | null;
  callback?: (() => void) | null;
}

/** Message with nullable fields whose defaults are not null. */
class NullableMessage extends BusDataMessage {
  value: string | null;
  values: string[] | null;
  callback: (() => void) | null;

  constructor(options: NullableMessageOptions) {
    super(options);
    this.value = options.value !== undefined ? options.value : "default";
    this.values = options.values !== undefined ? options.values : [];
    this.callback = options.callback ?? null;
  }
}

interface ValueMessageOptions extends BusMessageOptions {
  value?: unknown;
}

/** Message carrying any value the serializer has to restore. */
class ValueMessage extends BusDataMessage {
  value: unknown;

  constructor(options: ValueMessageOptions) {
    super(options);
    this.value = options.value ?? null;
  }
}

/** Metadata model with a nullable field and a non-null default. */
class NullableModel {
  value: string | null;

  constructor(options: { value?: string | null } = {}) {
    this.value = options.value !== undefined ? options.value : "default";
  }
}

/** Metadata model with a nullable field that defaults to null. */
class UnsetModel {
  value: string | null;

  constructor(options: { value?: string | null } = {}) {
    this.value = options.value ?? null;
  }
}

// Upstream resolves any importable class by its qualified name; here, the registry.
registerSerializableType("tests.test_bus_json_serializer.NullableMessage", NullableMessage);
registerSerializableType("tests.test_bus_json_serializer.ValueMessage", ValueMessage);
registerSerializableType("tests.test_bus_json_serializer.NullableModel", NullableModel);
registerSerializableType("tests.test_bus_json_serializer.UnsetModel", UnsetModel);

/** Explicit nulls remain distinct from omitted settings across a network bus. */
describe("TestExplicitNullRoundTrip", () => {
  let serializer: JSONMessageSerializer;

  beforeEach(() => {
    serializer = new JSONMessageSerializer();
  });

  function roundTrip<T extends BusMessage>(message: T): T {
    return serializer.deserialize(serializer.serialize(message)) as T;
  }

  test("test_nullable_dataclass_fields", () => {
    const message = new NullableMessage({ source: "controller", value: null, values: null });

    const restored = roundTrip(message);

    expect(restored.value).toBeNull();
    expect(restored.values).toBeNull();
    expect(restored.target).toBeNull();
    expect(restored.id).toEqual(message.id);
  });

  test("test_nullable_pydantic_metadata", () => {
    const frame = new TextFrame({ text: "hello" });
    frame.metadata.config = new NullableModel({ value: null });
    const message = new BusFrameMessage({
      source: "controller",
      frame,
      direction: FrameDirection.DOWNSTREAM,
    });

    const restored = roundTrip(message);

    expect(restored.frame.metadata.config).toBeInstanceOf(NullableModel);
    expect((restored.frame.metadata.config as NullableModel).value).toBeNull();
  });

  // DIVERGENCE: Pydantic's `model_fields_set` has no TS equivalent. Models are
  // plain classes here, so an unset null and an explicit null can't be told
  // apart (see the porting notes in bus/serializers/json.ts).
  test.skip("test_unset_pydantic_fields_stay_unset", () => {});

  test("test_llm_delta_clears_settings", () => {
    const delta = new LLMSettings({ temperature: null, maxTokens: null });
    const message = new BusFrameMessage({
      source: "controller",
      frame: new LLMUpdateSettingsFrame({ delta }),
      direction: FrameDirection.DOWNSTREAM,
    });

    const restored = roundTrip(message);
    const receivedDelta = (restored.frame as LLMUpdateSettingsFrame).delta as LLMSettings;
    expect(receivedDelta.givenFields()).toEqual(delta.givenFields());
    expect(receivedDelta.model).toBe(NOT_GIVEN);

    const current = new LLMSettings({ model: "example-model", temperature: 0.7, maxTokens: 256 });
    current.applyUpdate(receivedDelta);
    expect(current.temperature).toBeNull();
    expect(current.maxTokens).toBeNull();
    expect(current.model).toEqual("example-model");
  });

  test("test_stt_delta_clears_language", () => {
    const delta = new STTSettings({ language: null });
    const message = new BusFrameMessage({
      source: "controller",
      frame: new STTUpdateSettingsFrame({ delta }),
      direction: FrameDirection.DOWNSTREAM,
    });

    const restored = roundTrip(message);
    const receivedDelta = (restored.frame as STTUpdateSettingsFrame).delta as STTSettings;
    expect(receivedDelta.givenFields()).toEqual({ language: null });
    const current = new STTSettings({ model: "example-stt", language: "en" });
    current.applyUpdate(receivedDelta);
    expect(current.language).toBeNull();
    expect(current.model).toEqual("example-stt");
  });

  test("test_falsy_and_unspecified_settings", () => {
    const delta = new LLMSettings({
      temperature: 0.0,
      maxTokens: 0,
      useProviderThinkingDefault: false,
    });
    const message = new BusFrameMessage({
      source: "controller",
      frame: new LLMUpdateSettingsFrame({ delta }),
      direction: FrameDirection.DOWNSTREAM,
    });

    const restored = roundTrip(message);
    const receivedDelta = (restored.frame as LLMUpdateSettingsFrame).delta as LLMSettings;

    expect(receivedDelta.givenFields()).toEqual(delta.givenFields());
    expect(receivedDelta.model).toBe(NOT_GIVEN);
  });

  test("test_unsupported_callable_remains_omitted", () => {
    const message = new NullableMessage({ source: "controller", callback: () => {} });

    const encoded = serializer.serialize(message);
    const restored = serializer.deserialize(encoded) as NullableMessage;

    expect(JSON.parse(new TextDecoder().decode(encoded)).__data__).not.toHaveProperty("callback");
    expect(restored.callback).toBeNull();
  });
});

/** String enums come back as their enum, not as the plain string value. */
describe("TestStrEnumRoundTrip", () => {
  let serializer: JSONMessageSerializer;

  beforeEach(() => {
    serializer = new JSONMessageSerializer();
  });

  function roundTrip<T extends Frame>(frame: T): T {
    const message = new BusFrameMessage({
      source: "worker-a",
      frame,
      direction: FrameDirection.DOWNSTREAM,
    });
    return (serializer.deserialize(serializer.serialize(message)) as BusFrameMessage).frame as T;
  }

  test("test_dtmf_buttons_keep_their_type", () => {
    const restored = roundTrip(OutputDTMFFrame.fromString("12#"));

    expect(restored.buttons).toEqual([KeypadEntry.ONE, KeypadEntry.TWO, KeypadEntry.POUND]);
    // `as const` enum members are plain strings: check each is a KeypadEntry member.
    const members: unknown[] = Object.values(KeypadEntry);
    expect(restored.buttons!.every((b) => members.includes(b))).toBe(true);
    expect(restored.toDialString()).toEqual("12#");
  });

  test("test_transcription_language_keeps_its_type", () => {
    const frame = new TranscriptionFrame({
      text: "hola",
      userId: "user",
      timestamp: "",
      language: Language.ES,
    });

    const restored = roundTrip(frame);

    expect(restored.language).toBe(Language.ES);
  });
});

/**
 * Bus adapters must preserve `ToolsSchema.customTools` (e.g. Gemini's
 * `google_search`) when a frame crosses a network bus (Redis/pgmq), not
 * just the in-process case.
 */
describe("TestToolsSchemaCustomToolsRoundTrip", () => {
  let serializer: JSONMessageSerializer;
  let standardTool: FunctionSchema;

  beforeEach(() => {
    serializer = new JSONMessageSerializer();
    standardTool = new FunctionSchema({
      name: "get_weather",
      description: "Get the weather",
      properties: { location: { type: "string" } },
      required: ["location"],
    });
  });

  function roundTrip(value: unknown): unknown {
    const message = new ValueMessage({ source: "controller", value });
    return (serializer.deserialize(serializer.serialize(message)) as ValueMessage).value;
  }

  test("test_tools_schema_preserves_custom_tools", () => {
    const tools = new ToolsSchema({
      standardTools: [standardTool],
      customTools: { [AdapterType.GEMINI]: [{ google_search: {} }] },
    });

    const restored = roundTrip(tools) as ToolsSchema;

    expect(restored).toBeInstanceOf(ToolsSchema);
    expect(restored.standardTools.length).toEqual(1);
    expect(restored.standardTools[0]!.name).toEqual("get_weather");
    expect(restored.customTools).toEqual({ [AdapterType.GEMINI]: [{ google_search: {} }] });
  });

  test("test_tools_schema_without_custom_tools_round_trips_to_none", () => {
    const tools = new ToolsSchema({ standardTools: [standardTool] });

    const restored = roundTrip(tools) as ToolsSchema;

    expect(restored.customTools).toBeNull();
  });

  test("test_llm_context_tools_preserve_custom_tools", () => {
    const tools = new ToolsSchema({
      standardTools: [standardTool],
      customTools: { [AdapterType.OPENAI]: [{ type: "web_search" }] },
    });
    const context = new LLMContext({ messages: [{ role: "user", content: "hi" }], tools });

    const restored = roundTrip(context) as LLMContext;

    expect(restored).toBeInstanceOf(LLMContext);
    expect((restored.tools as ToolsSchema).customTools).toEqual({
      [AdapterType.OPENAI]: [{ type: "web_search" }],
    });
  });

  test("test_bytes_round_trip_through_serialize_deserialize", () => {
    // End-to-end sanity check that the full JSON encode/decode cycle preserves custom_tools.
    // Mirrors an `LLMContextFrame` crossing a network bus (Redis/pgmq).
    const tools = new ToolsSchema({
      standardTools: [standardTool],
      customTools: { [AdapterType.GEMINI]: [{ google_search: {} }] },
    });
    const context = new LLMContext({ messages: [{ role: "user", content: "hi" }], tools });
    const message = new BusFrameMessage({
      source: "worker-a",
      frame: new LLMContextFrame({ context }),
      direction: FrameDirection.DOWNSTREAM,
    });

    const raw = serializer.serialize(message);
    const restoredMessage = serializer.deserialize(raw) as BusFrameMessage;

    expect(
      ((restoredMessage.frame as LLMContextFrame).context.tools as ToolsSchema).customTools,
    ).toEqual({ [AdapterType.GEMINI]: [{ google_search: {} }] });
  });
});
