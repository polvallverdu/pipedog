// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_rtvi_spec.py

import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import * as RTVI from "@pipedog/core/processors/frameworks/rtvi/models";
import { RTVIObserverParams } from "@pipedog/core/processors/frameworks/rtvi/observer";
import {
  BEHAVIORS,
  buildSpec,
  contractSha256,
  GROUPS,
  MESSAGES,
  type RTVIDataType,
  released,
  type SchemaProvider,
  specPath,
} from "../src/rtvi/spec/index.ts";

const _read = (url: URL) => readFile(url, "utf-8");

// Message models the specification leaves out, since the server never sends them.
const _UNSENT_MODELS = new Set(["bot-tts-audio"]);

// Upstream builds the JSON Schemas of the messages' data with pydantic, which has no
// equivalent over the TS models (see the porting notes of `../src/rtvi/spec/index.ts`).
// The tests below that only look at the document's structure use this provider, which
// returns an empty schema for every message.
const _emptySchemas: SchemaProvider = (inputs) => ({
  schemas: Object.fromEntries(inputs.map((i) => [i.type, {}])),
  definitions: {},
});

type ModelClass = {
  name: string;
  fields: Record<string, { default?: () => unknown }>;
  modelValidate(data: unknown): unknown;
};

/** Every RTVI message model, by its type: each model with a label and a fixed type. */
function _messageModels(): Record<string, ModelClass> {
  const models: Record<string, ModelClass> = {};
  for (const obj of Object.values(RTVI)) {
    if (typeof obj === "function" && obj.prototype instanceof RTVI.BaseModel && "fields" in obj) {
      const cls = obj as unknown as ModelClass;
      const type = cls.fields.type;
      if ("label" in cls.fields && type?.default) {
        const value = type.default();
        if (typeof value === "string") models[value] = cls;
      }
    }
  }
  return models;
}

/** The message types RTVIProcessor has a `case` for in its `message.type` switch. */
async function _handledTypes(): Promise<Set<string>> {
  const source = await readFile(
    new URL("../../core/src/processors/frameworks/rtvi/processor.ts", import.meta.url),
    "utf-8",
  );
  const start = source.indexOf("switch (message.type) {");
  expect(start).toBeGreaterThanOrEqual(0);
  const types = new Set<string>();
  // The switch's cases are at the indentation of its first one.
  const body = source.slice(start + "switch (message.type) {".length);
  const indent = /^\n(\s*)case /.exec(body)?.[1] ?? "";
  for (const line of body.split("\n").slice(1)) {
    // The switch's closing brace is one level out from its cases.
    if (
      line.startsWith(indent.slice(2)) &&
      line.slice(indent.length - 2).startsWith("}") &&
      !line.startsWith(indent)
    ) {
      break;
    }
    const m = new RegExp(`^${indent}case "([^"]+)":`).exec(line);
    if (m) types.add(m[1] as string);
  }
  return types;
}

/** Validate an example against a message's data type, as `TypeAdapter(spec.data).validate_python`. */
function _validate(data: RTVIDataType, example: unknown): void {
  if ("name" in data) {
    const cls = (RTVI as unknown as Record<string, ModelClass>)[data.name];
    expect(cls).toBeDefined();
    (cls as ModelClass).modelValidate(example);
  } else if ("anyOf" in data) {
    const errors: unknown[] = [];
    for (const option of data.anyOf) {
      try {
        _validate(option, example);
        return;
      } catch (e) {
        errors.push(e);
      }
    }
    throw new globalThis.Error(`no variant validates: ${errors.join("; ")}`);
  } else if ("schema" in data) {
    // A raw JSON Schema: `{"type": "object"}` or no constraint at all.
    if (data.schema.type === "object") {
      expect(typeof example === "object" && example !== null && !Array.isArray(example)).toBe(true);
    } else {
      expect(Object.keys(data.schema)).toEqual([]);
    }
  } else if ("uiCommand" in data) {
    // A standard UI command: its name and its payload's model.
    const body = example as { command?: unknown; payload?: unknown };
    if (body.command !== data.uiCommand) throw new globalThis.Error("wrong command");
    _validate(data.payload, body.payload);
  } else {
    RTVI.UICommandData.modelValidate(example);
  }
}

describe("TestRTVISpec", () => {
  test.todo(
    "test_shipped_spec_file_is_current (renderSpec needs a JSON Schema provider: pydantic's TypeAdapter.json_schemas is unported)",
  );

  test("test_released_wire_formats_are_unchanged", async () => {
    // A client implements a released version from its document, so its wire
    // format never changes; a change to the wire format is a new version.
    // Descriptions and examples can still be improved.
    for (const [version, entry] of Object.entries(await released(_read))) {
      await _read(specPath(version)); // spec/{version} was released
      expect(await contractSha256(_read, version)).toEqual(entry.contract_sha256);
    }
  });

  test("test_message_types_are_unique", () => {
    const types = MESSAGES.map((spec) => spec.type);
    expect(types.length).toEqual(new Set(types).size);
  });

  test("test_examples_match_their_data", () => {
    for (const spec of MESSAGES) {
      if (spec.data === null) {
        expect(spec.example).toBeNull();
      } else {
        expect(spec.example).not.toBeNull();
        _validate(spec.data, spec.example);
      }
    }
  });

  test("test_enabled_by_names_an_observer_param", () => {
    const params = new RTVIObserverParams() as unknown as Record<string, unknown>;
    const fields = new Set(
      Object.keys(params).map((name) => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)),
    );
    // Dropped from RTVIObserverParams as deprecated; the spec still names it.
    fields.add("user_transcription_enabled");
    for (const spec of MESSAGES) {
      if (spec.enabledBy) {
        expect(fields.has(spec.enabledBy)).toBe(true);
      }
    }
  });

  test("test_document_version_is_the_protocol_version", () => {
    expect(buildSpec(_emptySchemas).info.version).toEqual(RTVI.PROTOCOL_VERSION);
  });

  test("test_operations_split_messages_by_direction", () => {
    const operations = buildSpec(_emptySchemas).operations;
    const received = operations.receiveClientMessages.messages.length;
    const sent = operations.sendServerMessages.messages.length;
    expect(received).toEqual(MESSAGES.filter((s) => s.direction === "client-to-server").length);
    expect(sent).toEqual(MESSAGES.filter((s) => s.direction === "server-to-client").length);
  });

  test("test_behaviors_are_unique_and_name_known_messages", () => {
    const ids = BEHAVIORS.map((behavior) => behavior.id);
    expect(ids.length).toEqual(new Set(ids).size);
    const types = new Set(MESSAGES.map((spec) => spec.type));
    for (const behavior of BEHAVIORS) {
      expect(behavior.messages.filter((m) => !types.has(m))).toEqual([]);
    }
  });

  test("test_every_message_is_in_one_group", () => {
    const grouped = GROUPS.flatMap((group) => [...group.messages]);
    expect(grouped.sort()).toEqual(MESSAGES.map((spec) => spec.type).sort());
  });

  test.todo(
    "test_every_field_has_a_description (needs the generated JSON Schemas: pydantic's TypeAdapter.json_schemas is unported)",
  );

  test("test_every_message_model_is_in_the_spec", () => {
    // A message the server sends needs its entry in MESSAGES, with a
    // description and an example, even before anything sends it.
    const types = new Set(MESSAGES.map((spec) => spec.type));
    const missing = Object.keys(_messageModels()).filter(
      (t) => !_UNSENT_MODELS.has(t) && !types.has(t),
    );
    expect(missing).toEqual([]);
  });

  test("test_every_handled_client_message_is_in_the_spec", async () => {
    // A message RTVIProcessor handles needs its entry in MESSAGES, and a
    // message the specification lists needs its case in the processor.
    const handled = await _handledTypes();
    expect(handled.size).toBeGreaterThan(0);
    const clients = new Set(
      MESSAGES.filter((spec) => spec.direction === "client-to-server").map((s) => s.type),
    );
    expect([...handled].sort()).toEqual([...clients].sort());
  });

  test("test_responses_carry_an_id", () => {
    const specs = new Map(MESSAGES.map((spec) => [spec.type, spec]));
    for (const type of ["bot-ready", "server-response", "error-response"]) {
      expect(specs.get(type)?.hasId).toBe(true);
    }
  });
});
