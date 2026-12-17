// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/processors/frameworks/rtvi/spec/__init__.py

/**
 * Machine-readable specification of the RTVI protocol.
 *
 * `MESSAGES` lists every message a Pipecat server accepts from an RTVI
 * client and every message it sends back, with the direction, the payload type,
 * an example and what makes the server send it, and `BEHAVIORS` the rules
 * the server follows across messages. `buildSpec` turns those tables into
 * an [AsyncAPI 3.0](https://www.asyncapi.com/docs/reference/specification/v3.0.0)
 * document, written from the server's point of view: it receives the client's
 * messages and sends its own.
 *
 * Each protocol version's document is kept in the repository as
 * `<version>/rtvi.asyncapi.json` next to this module, so client SDKs can
 * generate their protocol code from it at a pinned version. The current
 * version's document is the one `buildSpec` builds.
 *
 * `README.md` next to this module describes the documents and how to change
 * the protocol.
 *
 * `released.json` records each protocol version a Pipecat release has shipped,
 * with the hash of its wire format, which never changes after the release.
 *
 * Porting notes:
 * - PARTIAL: upstream builds the JSON Schema of every message's `data` by
 *   introspecting pydantic models and their docstrings (`TypeAdapter.json_schemas`
 *   with a custom `GenerateJsonSchema`). The TypeScript RTVI models are
 *   hand-written parser tables without type annotations or docstrings, so the
 *   schemas cannot be derived from them. `buildSpec` therefore takes a
 *   `SchemaProvider` (the replacement for `TypeAdapter.json_schemas`); without
 *   one it throws "not ported yet". The pure post-processing that upstream's
 *   `_SchemaGenerator` does (`describeSchema`, `asSent`, `markdown`, `summary`,
 *   `parameters`) is ported and exported for such a provider to use.
 * - Everything else is ported: `RTVIMessageSpec`, `MESSAGES`, `GROUPS`,
 *   `BEHAVIORS`, the envelope/example/notes/message builders, `contractSha256`.
 * - `Path`-returning helpers become URL-returning ones (`specPath`,
 *   `releasedPath`), and the ones that read files (`released`,
 *   `contractSha256`) take an injected reader, as core never imports `node:fs`.
 *   `contractSha256` is async (`crypto.subtle`).
 * - `_server` reads the model's fields from its static `fields` table. The
 *   type of a message's `data` has no annotation to read, so it comes from the
 *   `SERVER_DATA` table below, which mirrors the annotations in models.py.
 *   Likewise the docstring texts upstream reads at import time (the `data`
 *   entry of a server model, a standard UI command's summary) are tables.
 * - Dropped (deprecated upstream, and dropped from models.ts): the
 *   `llm-function-call` message (`LLMFunctionCallMessage`). Its type stays in
 *   its group so the group lists match upstream.
 */

import * as RTVI from "@pipedog/core/processors/frameworks/rtvi/models";
import { RTVIObserverParams } from "@pipedog/core/processors/frameworks/rtvi/observer";

export type RTVIMessageDirection = "client-to-server" | "server-to-client";

/**
 * A description of the type of a message's `data`: a model class from the RTVI
 * models, a union of them, a raw JSON Schema, or a standard UI command (a model
 * upstream builds with `create_model`).
 */
export type RTVIDataType =
  | { readonly name: string }
  | { readonly anyOf: readonly RTVIDataType[] }
  | { readonly schema: Record<string, unknown> }
  | {
      readonly uiCommand: string;
      readonly modelName: string;
      readonly description: string;
      readonly payload: RTVIDataType;
    }
  | { readonly uiAppCommand: true };

/** Each observer setting's default, for whether a message it turns on is on by default. */
const _OBSERVER_DEFAULTS: Record<string, unknown> = (() => {
  const params = new RTVIObserverParams() as unknown as Record<string, unknown>;
  const defaults: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(params)) {
    defaults[name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)] = value;
  }
  // Dropped from `RTVIObserverParams` as deprecated, but `user-transcription`
  // still names it: the observer always sends the message, as upstream's
  // default (`True`) does.
  defaults.user_transcription_enabled = true;
  return defaults;
})();

/** Marks a message that carries no `data` field. */
const _NO_DATA = Symbol("no-data");

export interface RTVIMessageSpecOptions {
  type: string;
  direction: RTVIMessageDirection;
  description: string;
  data: RTVIDataType | null;
  dataRequired: boolean;
  hasId: boolean;
  example: unknown;
  enabledBy?: string | null;
  minClientVersion?: string | null;
  deprecated?: string | null;
  details?: string | null;
  dataDescription?: string | null;
}

/**
 * One RTVI message type, as the specification describes it.
 *
 * - `type`: The message's `type` on the wire, e.g. `"bot-ready"`.
 * - `direction`: Who sends it.
 * - `description`: What the message means.
 * - `data`: The type of the message's `data`, or `null` when it carries none.
 * - `dataRequired`: Whether a message of this type must carry `data`.
 * - `hasId`: Whether the message carries an `id`. A response repeats the
 *   `id` of the client message it answers.
 * - `example`: An example `data`, or `null` when the message carries none.
 * - `enabledBy`: The `RTVIObserverParams` field (snake_case, as on the wire
 *   of the specification) that turns the message on, for a message the server
 *   only sends when it is set.
 * - `minClientVersion`: The lowest client protocol version the server sends
 *   the message to once the client has sent `client-ready`.
 * - `deprecated`: What replaces a deprecated message.
 * - `details`: More about the message, for a reader who needs it beyond the
 *   description, as Markdown.
 * - `dataDescription`: What the message's `data` holds, for data whose type
 *   has no description of its own.
 */
export class RTVIMessageSpec {
  readonly type: string;
  readonly direction: RTVIMessageDirection;
  readonly description: string;
  readonly data: RTVIDataType | null;
  readonly dataRequired: boolean;
  readonly hasId: boolean;
  readonly example: unknown;
  readonly enabledBy: string | null;
  readonly minClientVersion: string | null;
  readonly deprecated: string | null;
  readonly details: string | null;
  readonly dataDescription: string | null;

  constructor(options: RTVIMessageSpecOptions) {
    this.type = options.type;
    this.direction = options.direction;
    this.description = options.description;
    this.data = options.data;
    this.dataRequired = options.dataRequired;
    this.hasId = options.hasId;
    this.example = options.example;
    this.enabledBy = options.enabledBy ?? null;
    this.minClientVersion = options.minClientVersion ?? null;
    this.deprecated = options.deprecated ?? null;
    this.details = options.details ?? null;
    this.dataDescription = options.dataDescription ?? null;
    Object.freeze(this);
  }
}

const _ROLE = /:(?:class|meth|attr|func|mod|data|obj):`~?([^`]+)`/g;
const _JSON_VALUES: [string, string][] = [
  ["`None`", "`null`"],
  ["`True`", "`true`"],
  ["`False`", "`false`"],
];
// A deprecation in a field's entry, which ends it: its first sentence names the
// replacement, and the rest is about Pipecat's releases, not the protocol.
const _DEPRECATED = /\.\. deprecated::[^\n]*\n\s*([^.]*\.)[\s\S]*/g;
const _DEPRECATION = ".. deprecated::";

/**
 * Docstring text as one line of Markdown, as a reader of the document needs it.
 *
 * Sphinx roles and markup become code, Python's values JSON's, and a
 * deprecation its replacement.
 */
export function markdown(text: string): string {
  let out = text.replace(_DEPRECATED, (_m, sentence: string) => `Deprecated: ${sentence}`);
  out = out.replace(_ROLE, (_m, name: string) => `\`${name.slice(name.lastIndexOf(".") + 1)}\``);
  out = out.replaceAll("``", "`");
  for (const [python, jsonValue] of _JSON_VALUES) {
    out = out.replaceAll(python, jsonValue);
  }
  return out.split(/\s+/).filter(Boolean).join(" ");
}

/** The first paragraph of a docstring, as Markdown. */
export function summary(doc: string): string {
  return markdown(doc.split("\n\n")[0] ?? "");
}

/** The field entries in a docstring's `Parameters:` section, as written. */
export function parameters(doc: string): Record<string, string> {
  const fields: Record<string, string> = {};
  const section = /^Parameters:\n([\s\S]*?)(?=^\S|(?![\s\S]))/m.exec(doc);
  if (section) {
    for (const entry of (section[1] as string).split(/^ {4}(?=\S)/m)) {
      const i = entry.indexOf(":");
      const name = (i < 0 ? entry : entry.slice(0, i)).trim();
      const text = i < 0 ? "" : entry.slice(i + 1);
      if (name) fields[name] = text;
    }
  }
  return fields;
}

/** Whether a docstring's summary part (before `Parameters:`) is deprecated. */
export function isDeprecatedDoc(doc: string): boolean {
  return (doc.split("\nParameters:")[0] ?? "").includes(_DEPRECATION);
}

/** The names of a docstring's entries that are deprecated. */
export function deprecatedFields(entries: Record<string, string>): Set<string> {
  return new Set(
    Object.entries(entries)
      .filter(([, text]) => text.includes(_DEPRECATION))
      .map(([name]) => name),
  );
}

/**
 * Describe a message's `data` type with a model's docs.
 *
 * Describes each model by its docstring's summary, and each field by its entry.
 * A model or field the docstring deprecates is marked `deprecated`. A field that
 * refers to another schema and has its own description wraps the reference in
 * `allOf`, since JSON Schema draft 7, which AsyncAPI's schemas follow, ignores
 * the keywords next to a `$ref`. In `serialization` mode the schema is
 * described as the server sends it (see `asSent`).
 */
export function describeSchema(
  jsonSchema: Record<string, any>,
  doc: {
    summary: string;
    fields: Record<string, string>;
    deprecated: boolean;
    deprecatedFields: Set<string>;
  },
  mode: "validation" | "serialization",
): void {
  if (doc.summary) {
    jsonSchema.description = doc.summary;
  } else {
    delete jsonSchema.description;
  }
  if (doc.deprecated) jsonSchema.deprecated = true;
  if (mode === "serialization") asSent(jsonSchema);
  const properties: Record<string, any> = jsonSchema.properties ?? {};
  for (const [name, field] of Object.entries(properties)) {
    if (name in doc.fields && !("description" in field)) field.description = doc.fields[name];
    if (doc.deprecatedFields.has(name)) field.deprecated = true;
    if ("$ref" in field && Object.keys(field).length > 1) {
      const { $ref, ...rest } = field;
      properties[name] = { allOf: [{ $ref }], ...rest };
    }
  }
}

const _NULL = { type: "null" };
// Keywords that constrain a value: a schema without any of them allows any value, null too.
const _TYPED = new Set(["type", "$ref", "anyOf", "allOf", "oneOf", "const", "enum"]);

function jsonEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * An object's schema as the server sends it, leaving out each field that is `null`.
 *
 * The server's messages are described as the server sends them: it leaves out
 * each field whose value is `null`. So in them a field that can be `null` is
 * optional and never `null`, and every other field is always there.
 */
export function asSent(jsonSchema: Record<string, any>): void {
  const properties: Record<string, any> = jsonSchema.properties ?? {};
  const required: string[] = [];
  for (const [name, original] of Object.entries(properties)) {
    let field: Record<string, any> = original;
    const options: any[] = field.anyOf ?? [];
    const hasNull = options.some((o) => jsonEqual(o, _NULL));
    const nullable = hasNull || ("default" in field && field.default === null);
    if (hasNull) {
      const rest = options.filter((o) => !jsonEqual(o, _NULL));
      const { anyOf: _anyOf, ...others } = field;
      field = rest.length === 1 ? { ...rest[0], ...others } : { anyOf: rest, ...others };
    }
    if ("default" in field && field.default === null) delete field.default;
    properties[name] = field;
    if (!nullable && Object.keys(field).some((k) => _TYPED.has(k))) required.push(name);
  }
  delete jsonSchema.required;
  if (required.length > 0) jsonSchema.required = required;
}

type MessageModel = {
  readonly name: string;
  readonly fields: Record<string, { default?: () => unknown }>;
};

/** Describe a message the client sends. Every client message carries an `id`. */
function _client(
  type: string,
  description: string,
  data: RTVIDataType | typeof _NO_DATA = _NO_DATA,
  example: unknown = null,
  details: string | null = null,
): RTVIMessageSpec {
  const hasData = data !== _NO_DATA;
  return new RTVIMessageSpec({
    type,
    direction: "client-to-server",
    description,
    data: hasData ? (data as RTVIDataType) : null,
    dataRequired: hasData,
    hasId: true,
    example,
    details,
  });
}

/** The type of each server message's `data`, as models.py annotates it. */
const _TEXT = RTVI.TextMessageData;
const _SERVER_DATA: Record<string, RTVIDataType | undefined> = {
  ServerResponse: RTVI.RawServerResponseData,
  ErrorResponse: RTVI.ErrorResponseData,
  Error: RTVI.ErrorData,
  BotReady: RTVI.BotReadyData,
  LLMFunctionCallStartMessage: RTVI.LLMFunctionCallStartMessageData,
  LLMFunctionCallInProgressMessage: RTVI.LLMFunctionCallInProgressMessageData,
  LLMFunctionCallStoppedMessage: RTVI.LLMFunctionCallStoppedMessageData,
  BotOutputMessage: RTVI.BotOutputMessageData,
  BotTranscriptionMessage: _TEXT,
  BotLLMTextMessage: _TEXT,
  BotLLMMarkerMessage: RTVI.BotLLMMarkerMessageData,
  BotTTSTextMessage: _TEXT,
  UserTranscriptionMessage: RTVI.UserTranscriptionMessageData,
  UserInputMessage: RTVI.UserInputMessageData,
  UserLLMTextMessage: _TEXT,
  STTRawTextMessage: RTVI.STTRawTextMessageData,
  LLMRawTextMessage: _TEXT,
  TTSRawTextMessage: _TEXT,
  MetricsMessage: { schema: { type: "object" } },
  ServerMessage: { schema: {} },
  FlowNodeEnteredMessage: RTVI.FlowNodeEnteredMessageData,
  UserAudioLevelMessage: RTVI.AudioLevelMessageData,
  BotAudioLevelMessage: RTVI.AudioLevelMessageData,
  SystemLogMessage: _TEXT,
  UIEventMessage: RTVI.UIEventData,
  UICommandMessage: RTVI.UICommandData,
  UISnapshotMessage: RTVI.UISnapshotData,
  UICancelJobGroupMessage: RTVI.UICancelJobGroupData,
  UIJobGroupMessage: {
    anyOf: [
      RTVI.UIJobGroupStartedData,
      RTVI.UIJobUpdateData,
      RTVI.UIJobCompletedData,
      RTVI.UIJobGroupCompletedData,
    ],
  },
};

/**
 * The entry for `data` in each server message model's docstring, as Markdown
 * (upstream reads it with `_docstring(model)`).
 */
const _DATA_DESCRIPTIONS: Record<string, string> = {
  ServerMessage: markdown(
    "The application's own data, any JSON value, as the bot's application\n            sent it.",
  ),
};

interface ServerOptions {
  dataType?: RTVIDataType | null;
  enabledBy?: string | null;
  minClientVersion?: string | null;
  deprecated?: string | null;
  details?: string | null;
}

/**
 * Describe a message the server sends, from the model it sends it with.
 *
 * `dataType` describes the message's `data` more precisely than the
 * model does, for data the model leaves open but the server sends in a
 * known shape.
 */
function _server(
  model: abstract new (...args: any[]) => unknown,
  description: string,
  example: unknown = null,
  options: ServerOptions = {},
): RTVIMessageSpec {
  const cls = model as unknown as MessageModel;
  const fields = cls.fields;
  const data = fields.data;
  const typeDefault = fields.type?.default;
  if (!typeDefault) throw new Error(`${cls.name} has no default type`);
  return new RTVIMessageSpec({
    type: typeDefault() as string,
    direction: "server-to-client",
    description,
    data: options.dataType ?? (data ? (_SERVER_DATA[cls.name] ?? null) : null),
    dataRequired: Boolean(data && !data.default),
    hasId: "id" in fields,
    example,
    dataDescription: _DATA_DESCRIPTIONS[cls.name] ?? null,
    enabledBy: options.enabledBy,
    minClientVersion: options.minClientVersion,
    deprecated: options.deprecated,
    details: options.details,
  });
}

/**
 * The first paragraph of each standard UI command's payload docstring
 * (upstream reads it with `inspect.getdoc`).
 */
const _UI_COMMAND_SUMMARIES: Record<string, string> = {
  toast: "A transient notification surface shown on the client.",
  navigate: "Client-side navigation to a named view.",
  scroll_to: "Scroll a target element into view.",
  highlight: "Briefly emphasize a target element (flash, glow, pulse).",
  focus: "Move input focus to a target element.",
  click: "Click an element on the client.",
  set_input_value: "Write a value into a text input or textarea on the client.",
  select_text: "Select text on the page so the user can see what the worker means.",
};

/** The data of a `ui-command`: one of the standard commands, or one of the application's own. */
function _uiCommandData(): RTVIDataType {
  const commands: RTVIDataType[] = [];
  for (const [name, payload] of Object.entries(RTVI.STANDARD_UI_COMMANDS)) {
    const doc = _UI_COMMAND_SUMMARIES[name];
    if (!doc) throw new Error(`No summary for the standard UI command ${name}`);
    commands.push({
      uiCommand: name,
      modelName: `UI${name
        .split("_")
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
        .join("")}Command`,
      description:
        `The standard \`${name}\` command: ${doc.charAt(0).toLowerCase()}${doc.slice(1)}\n\n` +
        "Parameters:\n" +
        "    command: The command's name.\n" +
        "    payload: The command's payload.",
      payload,
    });
  }
  return { anyOf: [...commands, { uiAppCommand: true }] };
}

/** Keep the standard commands' names out of an application command's schema. */
export function reserveStandardCommands(schema: Record<string, any>): void {
  schema.properties.command.not = { enum: Object.keys(RTVI.STANDARD_UI_COMMANDS) };
}

const _TIMESTAMP = "2026-01-01T12:00:00.000Z";

const _FUNCTION_CALL_REPORT_LEVELS =
  "How much it carries depends on the server's report level for the function: " +
  "`none` sends only the call's id, `name` adds the function's name, `arguments` its " +
  "arguments, and `full` its result. At `disabled`, the server sends no messages about " +
  "the call.";

const _FUNCTION_CALL_STARTED_REPORT_LEVELS =
  "The server's report level for the function decides whether it carries the " +
  "function's name: `name`, `arguments` and `full` do, and `none` doesn't. At " +
  "`disabled`, the server sends no messages about the call.";

/** Every message of the RTVI protocol, in the order the specification lists them. */
export const MESSAGES: readonly RTVIMessageSpec[] = [
  // -- Client to server --
  _client(
    "client-ready",
    "Tells the server the client is ready, with the protocol version it speaks. " +
      "The server answers with bot-ready.",
    RTVI.ClientReadyData,
    {
      version: RTVI.PROTOCOL_VERSION,
      about: { library: "@pipecat-ai/client-js", library_version: "1.16.0" },
    },
    "Typically sent once the transport has connected.",
  ),
  _client(
    "disconnect-bot",
    "Asks the server to end the session.",
    _NO_DATA,
    null,
    "Disconnecting from the transport ends the session too. This message is for a " +
      "client that wants to stay connected to the transport but end its conversation " +
      "with the bot.",
  ),
  _client(
    "client-message",
    "A custom message for the application. The server answers with server-response " +
      "or error-response.",
    RTVI.RawClientMessageData,
    { t: "get-weather", d: { city: "Lisbon" } },
  ),
  _client(
    "send-text",
    "Text the user typed, sent to the bot as if the user had said it.",
    RTVI.SendTextData,
    { content: "What's the weather like?", options: { run_immediately: true } },
  ),
  _client("send-file", "A file for the bot, with text that goes with it.", RTVI.SendFileData, {
    content: "What is in this picture?",
    file: {
      format: "image/png",
      name: "photo.png",
      source: { type: "url", url: "https://example.com/photo.png" },
    },
  }),
  _client("dtmf", "Keypad presses, delivered in order.", RTVI.DTMFInputData, {
    buttons: ["1", "#"],
  }),
  _client(
    "llm-function-call-result",
    "The result of a function call the client ran for the bot's LLM.",
    RTVI.LLMFunctionCallResultData,
    {
      function_name: "get_weather",
      tool_call_id: "call_123",
      arguments: { city: "Lisbon" },
      result: { temperature: 21 },
    },
  ),
  _client(
    "raw-audio",
    "A chunk of the user's audio, for transports that don't carry media.",
    RTVI.RawAudioData,
    { base64Audio: "AAAAAA==", sampleRate: 16000, numChannels: 1 },
  ),
  _client(
    "raw-audio-batch",
    "Several chunks of the user's audio, for transports that don't carry media.",
    RTVI.RawAudioBatchData,
    { base64AudioBatch: ["AAAAAA==", "AAAAAA=="], sampleRate: 16000, numChannels: 1 },
  ),
  _client("ui-event", "An event from the client's UI, for a UI worker.", RTVI.UIEventData, {
    event: "button-clicked",
    payload: { id: "checkout" },
  }),
  _client(
    "ui-snapshot",
    "An accessibility snapshot of the client's UI, for a UI worker.",
    RTVI.UISnapshotData,
    {
      tree: {
        root: {
          ref: "e1",
          role: "main",
          children: [{ ref: "e2", role: "button" }],
        },
        captured_at: 1767268800000,
      },
    },
    "Sent whenever the client's UI changes, so the bot works from what is on screen.",
  ),
  _client(
    "ui-cancel-job-group",
    "Asks the server to cancel a job group it reported with ui-job-group.",
    RTVI.UICancelJobGroupData,
    { job_id: "job_1", reason: "User closed the panel" },
    "The server cancels the group only if it reported the group as cancellable.",
  ),
  // -- Server to client: session --
  _server(
    RTVI.BotReady,
    "Answers client-ready once the bot is ready to talk, with the protocol version " +
      "the server speaks to this client, information about the bot, and what it can do. " +
      "Its id is the client-ready's id.",
    {
      version: RTVI.PROTOCOL_VERSION,
      about: { library: "pipecat-ai", library_version: "1.3.0" },
      capabilities: { audio_in: true, audio_out: true, video_in: false },
    },
    {
      details:
        "`about` is the bot's own information: Pipecat's library and version, unless the " +
        "application replaces it. An application shouldn't put anything sensitive in it.",
    },
  ),
  _server(
    RTVI.Error,
    "Reports an error in the bot, such as an AI service that failed. When fatal is " +
      "true, the bot can't go on and the session ends.",
    { error: "The LLM service failed", fatal: false },
  ),
  _server(
    RTVI.ErrorResponse,
    "Answers a client message the server couldn't handle, with what went wrong. Its " +
      "id is the id of the message it answers.",
    { error: "Unsupported type foo" },
  ),
  _server(
    RTVI.ServerResponse,
    "The bot's answer to a client-message. Its id is the client-message's id, and t " +
      "is the client-message's t.",
    { t: "get-weather", d: { temperature: 21 } },
  ),
  _server(
    RTVI.ServerMessage,
    "A message from the bot's application to the client, with data of the application's own.",
    { event: "order-updated", status: "shipped" },
  ),
  _server(
    RTVI.MetricsMessage,
    "Performance metrics of the bot's services, such as how long each took to respond " +
      "and how much it processed.",
    { ttfb: [{ processor: "OpenAILLMService#0", value: 0.42 }] },
    { dataType: RTVI.MetricsMessageData, enabledBy: "metrics_enabled" },
  ),
  _server(
    RTVI.SystemLogMessage,
    "A line of the server's log, for debugging.",
    { text: "Pipeline started" },
    { enabledBy: "system_logs_enabled" },
  ),
  // -- Server to client: speaking --
  _server(
    RTVI.UserStartedSpeakingMessage,
    "The user's turn started: the bot considers the user to be speaking.",
    null,
    { enabledBy: "user_speaking_enabled" },
  ),
  _server(
    RTVI.UserStoppedSpeakingMessage,
    "The user's turn ended: the bot considers the user done speaking.",
    null,
    { enabledBy: "user_speaking_enabled" },
  ),
  _server(
    RTVI.VADUserStartedSpeakingMessage,
    "Voice activity detection (VAD) heard the user start speaking. It reacts to any " +
      "voice, sooner than user-started-speaking, which comes when the bot decides the " +
      "user's turn started.",
    null,
    { enabledBy: "vad_user_speaking_enabled" },
  ),
  _server(
    RTVI.VADUserStoppedSpeakingMessage,
    "Voice activity detection (VAD) heard the user stop speaking. It reacts to any " +
      "pause, sooner than user-stopped-speaking, which comes when the bot decides the " +
      "user's turn ended.",
    null,
    { enabledBy: "vad_user_speaking_enabled" },
  ),
  _server(
    RTVI.UserMuteStartedMessage,
    "The bot stopped listening to the user, for example while it says something that " +
      "must not be interrupted.",
    null,
    {
      enabledBy: "user_mute_enabled",
      details:
        "The client should keep sending audio. It may show the user that their input " +
        "isn't being processed.",
    },
  ),
  _server(RTVI.UserMuteStoppedMessage, "The bot listens to the user again.", null, {
    enabledBy: "user_mute_enabled",
    details: "The client may show the user that their input is being processed again.",
  }),
  _server(
    RTVI.BotStartedSpeakingMessage,
    "The bot started speaking: its audio started playing to the user.",
    null,
    { enabledBy: "bot_speaking_enabled" },
  ),
  _server(RTVI.BotStoppedSpeakingMessage, "The bot stopped speaking.", null, {
    enabledBy: "bot_speaking_enabled",
  }),
  _server(
    RTVI.BotInterruptedMessage,
    "The bot was interrupted and stopped what it was saying. A client should drop the " +
      "bot's text that hadn't been spoken yet.",
    null,
    {
      enabledBy: "bot_speaking_enabled",
      details:
        "The user speaking over the bot interrupts it, and so does a send-text with " +
        "`run_immediately`.",
    },
  ),
  _server(
    RTVI.UserAudioLevelMessage,
    "How loud the user's audio is, from 0 (quiet) to 1 (loud), as the server's pipeline " +
      "receives it, sent regularly while the user's audio comes in.",
    { value: 0.3 },
    {
      enabledBy: "user_audio_level_enabled",
      details:
        "Sent every 0.15 seconds by default, the server's `audio_level_period_secs` setting. " +
        "The server measures the level, so it isn't the level a client measures on the " +
        "device, such as the one its transport reports for the microphone.",
    },
  ),
  _server(
    RTVI.BotAudioLevelMessage,
    "How loud the bot's audio is, from 0 (quiet) to 1 (loud), as the server's pipeline " +
      "produces it, sent regularly while the bot speaks.",
    { value: 0.5 },
    {
      enabledBy: "bot_audio_level_enabled",
      details:
        "Sent every 0.15 seconds by default, the server's `audio_level_period_secs` setting. " +
        "The server measures the level, so it isn't the level a client measures on the " +
        "device, such as the one its transport reports for the audio it plays.",
    },
  ),
  // -- Server to client: what the user said --
  _server(
    RTVI.UserInputMessage,
    "What the user said or typed: a transcription of their speech, text the client " +
      "sent, or a short acknowledgment the user said while the bot talks.",
    {
      text: "What's the weather like?",
      input_type: "transcription",
      timestamp: _TIMESTAMP,
      final: true,
      user_id: "user_1",
    },
    {
      enabledBy: "user_input_enabled",
      details:
        "Sent for each transcription of the user's speech; for each short acknowledgment " +
        "the user says while the bot talks, which neither interrupts the bot nor reaches " +
        "its LLM; and for each send-text message, with the send-text's id in `msg_id`.",
    },
  ),
  _server(
    RTVI.UserLLMTextMessage,
    "The user's message as the bot's LLM receives it.",
    { text: "What's the weather like?" },
    { enabledBy: "user_llm_enabled" },
  ),
  _server(
    RTVI.STTRawTextMessage,
    "A transcription of the user's speech as the speech-to-text service produces it, " +
      "including interim transcriptions that may still change.",
    { text: "What's the", user_id: "user_1", timestamp: _TIMESTAMP, final: false },
    { enabledBy: "stt_raw_text_enabled", minClientVersion: "2.2.0" },
  ),
  _server(
    RTVI.UserTranscriptionMessage,
    "A transcription of the user's speech, including interim transcriptions that may " +
      "still change.",
    { text: "What's the", user_id: "user_1", timestamp: _TIMESTAMP, final: false },
    {
      enabledBy: "user_transcription_enabled",
      deprecated: "Use user-input or stt-raw-text instead.",
    },
  ),
  // -- Server to client: what the bot says --
  _server(
    RTVI.BotOutputMessage,
    "Text the bot says or shows, a sentence or another unit at a time, with whether " +
      "it will be spoken and how much of it has been spoken.",
    {
      text: "It's sunny in Lisbon.",
      output_type: "sentence",
      segment_id: 1,
      will_be_spoken: true,
      spoken_status: "in-progress",
      spoken_progress: { accumulated_text: "It's sunny", remaining_text: " in Lisbon." },
    },
    { enabledBy: "bot_output_enabled" },
  ),
  _server(RTVI.BotLLMStartedMessage, "The bot's LLM started generating a response.", null, {
    enabledBy: "bot_llm_enabled",
  }),
  _server(RTVI.BotLLMStoppedMessage, "The bot's LLM finished generating a response.", null, {
    enabledBy: "bot_llm_enabled",
  }),
  _server(
    RTVI.BotTTSStartedMessage,
    "The bot's text-to-speech service started turning a response into speech.",
    null,
    { enabledBy: "bot_tts_enabled" },
  ),
  _server(
    RTVI.BotTTSStoppedMessage,
    "The bot's text-to-speech service finished turning a response into speech.",
    null,
    { enabledBy: "bot_tts_enabled" },
  ),
  _server(
    RTVI.LLMRawTextMessage,
    "Text exactly as the bot's LLM streams it, a chunk at a time.",
    { text: "It's sunny" },
    { enabledBy: "llm_raw_text_enabled", minClientVersion: "2.2.0" },
  ),
  _server(
    RTVI.TTSRawTextMessage,
    "Text the bot's text-to-speech service speaks, as it speaks it.",
    { text: "It's" },
    { enabledBy: "tts_raw_text_enabled", minClientVersion: "2.2.0" },
  ),
  _server(
    RTVI.BotLLMMarkerMessage,
    "The marker the bot's LLM put in a response, outside the text it speaks, such as " +
      "one saying whether the user's turn was complete. Sent once per response, when it " +
      "ends.",
    { text: "✓", kind: "complete", raw: "✓ It's sunny in Lisbon.", markers: ["✓"] },
    {
      enabledBy: "bot_llm_marker_enabled",
      details:
        "It carries the raw text of the whole response, so it's meant for evaluation and " +
        "debugging rather than for the user.",
    },
  ),
  _server(
    RTVI.BotTranscriptionMessage,
    "The text of the bot's LLM response, a whole sentence at a time.",
    { text: "It's sunny in Lisbon." },
    {
      enabledBy: "bot_llm_enabled",
      details: "It carries no timing. For text as the bot speaks it, use tts-raw-text.",
      deprecated: "Use bot-output instead.",
    },
  ),
  _server(
    RTVI.BotLLMTextMessage,
    "Text as the bot's LLM streams it, a chunk at a time.",
    { text: "It's sunny" },
    { enabledBy: "bot_llm_enabled", deprecated: "Use llm-raw-text instead." },
  ),
  _server(
    RTVI.BotTTSTextMessage,
    "Text the bot's text-to-speech service speaks, as it speaks it.",
    { text: "It's" },
    { enabledBy: "bot_tts_enabled", deprecated: "Use tts-raw-text instead." },
  ),
  // -- Server to client: function calls --
  _server(
    RTVI.LLMFunctionCallStartMessage,
    "The bot's LLM started calling a function. The server's settings decide whether " +
      "it includes the function's name.",
    { function_name: "get_weather" },
    { details: _FUNCTION_CALL_STARTED_REPORT_LEVELS },
  ),
  _server(
    RTVI.LLMFunctionCallInProgressMessage,
    "A function call is running, with its id and, as the server's settings decide, " +
      "the function's name and arguments.",
    {
      tool_call_id: "call_123",
      function_name: "get_weather",
      arguments: { city: "Lisbon" },
    },
    {
      details:
        `${_FUNCTION_CALL_REPORT_LEVELS} ` +
        "A client that runs the function itself answers with llm-function-call-result.",
    },
  ),
  _server(
    RTVI.LLMFunctionCallStoppedMessage,
    "A function call finished or was cancelled, with its id and, as the server's " +
      "settings decide, the function's name and result.",
    { tool_call_id: "call_123", cancelled: false, function_name: "get_weather" },
    { details: _FUNCTION_CALL_REPORT_LEVELS },
  ),
  // DROPPED (deprecated upstream): the `llm-function-call` message
  // (RTVI.LLMFunctionCallMessage), "Use llm-function-call-in-progress instead."
  // -- Server to client: conversation flows --
  _server(
    RTVI.FlowNodeEnteredMessage,
    "The bot's conversation flow entered a node, so a client can follow the " +
      "conversation through the flow.",
    {
      node: "verify.check_birthday",
      previous_node: "greet",
      function: "wants_to_book",
      metadata: { step: 2 },
      parent: "verify",
    },
    {
      details:
        "Sent each time a Pipecat Flows conversation enters a node, including its first " +
        "node and a node it enters again, before the bot responds in that node.",
      minClientVersion: "2.4.0",
    },
  ),
  // -- Server to client: UI worker --
  _server(
    RTVI.UICommandMessage,
    "A command from the bot to the client's UI, such as showing a notification.",
    { command: "toast", payload: { title: "Order shipped" } },
    {
      dataType: _uiCommandData(),
      details:
        "The standard commands each have a payload of their own, and " +
        "`@pipecat-ai/client-react` has a default handler for each. An application can " +
        "also send commands of its own.",
    },
  ),
  _server(
    RTVI.UIJobGroupMessage,
    "Progress of work the bot handed to other workers, for the client's UI: the work " +
      "started, a worker's update or result, or all of it completed.",
    {
      kind: "group_started",
      job_id: "job_1",
      workers: ["researcher"],
      label: "Researching",
      cancellable: true,
      at: 1767268800000,
    },
  ),
];

export interface RTVIMessageGroupOptions {
  name: string;
  description: string;
  messages: readonly string[];
}

/**
 * A group of related messages, as the documentation shows them together.
 *
 * Groups only organize the documentation: they become the document's tags,
 * which the generated reference uses for its sections. They aren't part of
 * the protocol, so regrouping messages changes nothing on the wire and
 * leaves a released version's contract hash as it is.
 *
 * - `name`: The group's name, e.g. `"User Interface"`.
 * - `description`: What the group's messages are about.
 * - `messages`: The types of the group's messages, in the order to show them.
 */
export class RTVIMessageGroup {
  readonly name: string;
  readonly description: string;
  readonly messages: readonly string[];

  constructor(options: RTVIMessageGroupOptions) {
    this.name = options.name;
    this.description = options.description;
    this.messages = options.messages;
    Object.freeze(this);
  }
}

/** Every message in exactly one group, in the order the documentation shows them. */
export const GROUPS: readonly RTVIMessageGroup[] = [
  new RTVIMessageGroup({
    name: "Connection Management",
    description: "Starting and ending a session, and errors.",
    messages: ["client-ready", "bot-ready", "disconnect-bot", "error", "system-log"],
  }),
  new RTVIMessageGroup({
    name: "Speaking and Transcription",
    description: "Who is speaking, the user's audio, and what the user and the bot said.",
    messages: [
      "user-started-speaking",
      "user-stopped-speaking",
      "vad-user-started-speaking",
      "vad-user-stopped-speaking",
      "bot-started-speaking",
      "bot-stopped-speaking",
      "bot-interrupted",
      "user-audio-level",
      "bot-audio-level",
      "user-mute-started",
      "user-mute-stopped",
      "raw-audio",
      "raw-audio-batch",
      "user-transcription",
      "user-input",
      "bot-output",
      "bot-transcription",
    ],
  }),
  new RTVIMessageGroup({
    name: "Client-Server Messaging",
    description: "Messages of the application's own, and the answers to client messages.",
    messages: ["server-message", "client-message", "server-response", "error-response"],
  }),
  new RTVIMessageGroup({
    name: "Advanced LLM Interactions",
    description: "Text, files and keypresses for the bot, and the bot's function calls.",
    messages: [
      "send-text",
      "send-file",
      "dtmf",
      "llm-function-call-started",
      "llm-function-call-in-progress",
      "llm-function-call-stopped",
      "llm-function-call",
      "llm-function-call-result",
    ],
  }),
  new RTVIMessageGroup({
    name: "Service-Specific Insights",
    description: "What the bot's speech-to-text, LLM and text-to-speech services are doing.",
    messages: [
      "stt-raw-text",
      "bot-llm-started",
      "bot-llm-stopped",
      "user-llm-text",
      "bot-llm-text",
      "llm-raw-text",
      "bot-llm-marker",
      "bot-tts-started",
      "bot-tts-stopped",
      "bot-tts-text",
      "tts-raw-text",
    ],
  }),
  new RTVIMessageGroup({
    name: "Metrics and Monitoring",
    description: "How the bot's services perform.",
    messages: ["metrics"],
  }),
  new RTVIMessageGroup({
    name: "Conversation Flows",
    description: "Where the bot is in a conversation flow.",
    messages: ["flow-node-entered"],
  }),
  new RTVIMessageGroup({
    name: "User Interface",
    description: "The bot observing and driving the client's UI.",
    messages: ["ui-snapshot", "ui-event", "ui-cancel-job-group", "ui-command", "ui-job-group"],
  }),
];

const _GROUP_OF: Record<string, string> = Object.fromEntries(
  GROUPS.flatMap((group) => group.messages.map((type) => [type, group.name] as const)),
);

export interface RTVIBehaviorSpecOptions {
  id: string;
  description: string;
  messages: readonly string[];
}

/**
 * A rule the server follows across messages, beyond the shape of each one.
 *
 * - `id`: The behavior's name, e.g. `"bot-ready-answers-client-ready"`.
 * - `description`: What the server does.
 * - `messages`: The types of the messages the behavior involves.
 */
export class RTVIBehaviorSpec {
  readonly id: string;
  readonly description: string;
  readonly messages: readonly string[];

  constructor(options: RTVIBehaviorSpecOptions) {
    this.id = options.id;
    this.description = options.description;
    this.messages = options.messages;
    Object.freeze(this);
  }
}

/** The rules the server follows across messages, each checked by a conformance test. */
export const BEHAVIORS: readonly RTVIBehaviorSpec[] = [
  new RTVIBehaviorSpec({
    id: "bot-ready-answers-client-ready",
    description:
      "Once the bot is ready, the server answers client-ready with a bot-ready carrying " +
      "the client-ready's id.",
    messages: ["client-ready", "bot-ready"],
  }),
  new RTVIBehaviorSpec({
    id: "bot-ready-version",
    description:
      "bot-ready's version is the protocol version the server speaks to the client: the " +
      "server's own for a client of the same major version, and the client's own for a " +
      "1.x client.",
    messages: ["client-ready", "bot-ready"],
  }),
  new RTVIBehaviorSpec({
    id: "current-version-before-client-ready",
    description:
      "Until client-ready, the server sends messages as it does to a client of its own " +
      "protocol version, so what the bot does before the client says its version, such " +
      "as a greeting, reaches the client. From client-ready on, the client's version " +
      "decides which messages it gets.",
    messages: ["client-ready"],
  }),
  new RTVIBehaviorSpec({
    id: "client-ready-version-check",
    description:
      "A client-ready without a version, with a malformed one, or of a major version the " +
      "server doesn't speak gets an error-response carrying its id. The session goes on, " +
      "and the server still answers with bot-ready.",
    messages: ["client-ready", "error-response", "bot-ready"],
  }),
  new RTVIBehaviorSpec({
    id: "failed-request-gets-error-response",
    description:
      "A client message the server can't handle, of an unknown type or with data that " +
      "doesn't match its payload, gets an error-response carrying the message's id.",
    messages: ["error-response"],
  }),
  new RTVIBehaviorSpec({
    id: "invalid-message-gets-error",
    description:
      'A transport message labeled "rtvi-ai" that isn\'t an RTVI message, such as one ' +
      "without an id, gets an error, since there is no id to answer. The server ignores " +
      'a message without the "rtvi-ai" label.',
    messages: ["error"],
  }),
  new RTVIBehaviorSpec({
    id: "client-message-answer",
    description:
      "The bot answers a client-message with a server-response or an error-response " +
      "carrying the client-message's id. A server-response's t is the client-message's t.",
    messages: ["client-message", "server-response", "error-response"],
  }),
  new RTVIBehaviorSpec({
    id: "disconnect-bot-ends-session",
    description: "disconnect-bot ends the bot's session.",
    messages: ["disconnect-bot"],
  }),
  new RTVIBehaviorSpec({
    id: "messages-turned-off",
    description:
      "The server sends a message that has x-rtvi-enabled-by only while the server " +
      "setting it names is on. The settings are fields of Pipecat's RTVIObserverParams.",
    messages: [],
  }),
  new RTVIBehaviorSpec({
    id: "spoken-output-waits-for-speech",
    description:
      "bot-output for text the bot will speak waits for the bot to start speaking: the " +
      "server sends it after bot-started-speaking, in the order the text came.",
    messages: ["bot-started-speaking", "bot-output"],
  }),
  new RTVIBehaviorSpec({
    id: "interruption-drops-unspoken-output",
    description:
      "On an interruption, the server sends bot-interrupted, and never sends the " +
      "bot-output it was holding for speech that the interruption cut off.",
    messages: ["bot-interrupted", "bot-output"],
  }),
];

/** The name (`key`) of a message's schema pass, and the pass's mode. */
export type SchemaMode = "validation" | "serialization";

/**
 * Builds the JSON Schemas of the messages' `data` types, as upstream's
 * `TypeAdapter.json_schemas` with `_SchemaGenerator` does: one schema per input,
 * keyed by message type, with shared models as `$defs` referenced by
 * `#/components/schemas/{model}`.
 */
export type SchemaProvider = (
  inputs: readonly { type: string; mode: SchemaMode; data: RTVIDataType }[],
) => { schemas: Record<string, Record<string, any>>; definitions: Record<string, any> };

/** The message's name in the document's `components`. */
function _messageKey(spec: RTVIMessageSpec): string {
  return spec.type.replaceAll("-", "_");
}

/** The schema of a whole message: its envelope and its data. */
function _envelope(spec: RTVIMessageSpec, dataSchema: Record<string, any> | undefined) {
  const properties: Record<string, any> = {
    label: { const: RTVI.MESSAGE_LABEL },
    type: { const: spec.type },
  };
  const required = ["label", "type"];
  if (spec.hasId) {
    properties.id = { type: "string" };
    required.push("id");
  }
  if (spec.data !== null) {
    let schema = dataSchema as Record<string, any>;
    if (spec.dataDescription && !["$ref", "anyOf", "description"].some((key) => key in schema)) {
      schema = { ...schema, description: spec.dataDescription };
    }
    properties.data = schema;
    if (spec.dataRequired) required.push("data");
  }
  return { type: "object", properties, required };
}

/** An example of a whole message. */
function _example(spec: RTVIMessageSpec): Record<string, unknown> {
  const message: Record<string, unknown> = { label: RTVI.MESSAGE_LABEL, type: spec.type };
  if (spec.hasId) message.id = "msg_1";
  if (spec.example !== null) message.data = spec.example;
  return message;
}

/** What the message's extension fields say, as sentences for its summary. */
function _notes(spec: RTVIMessageSpec): string[] {
  const notes: string[] = [];
  if (spec.enabledBy) {
    if (!(spec.enabledBy in _OBSERVER_DEFAULTS)) {
      throw new Error(`Unknown RTVIObserverParams setting: ${spec.enabledBy}`);
    }
    if (_OBSERVER_DEFAULTS[spec.enabledBy]) {
      notes.push(`On by default; turned off by the server's \`${spec.enabledBy}\` setting.`);
    } else {
      notes.push(`Off by default; turned on by the server's \`${spec.enabledBy}\` setting.`);
    }
  }
  if (spec.minClientVersion) {
    notes.push(
      `Sent to clients of protocol ${spec.minClientVersion} or later, and to any ` +
        "client before its client-ready.",
    );
  }
  if (spec.deprecated) notes.push(`Deprecated. ${spec.deprecated}`);
  return notes;
}

/** A message's entry in the document's `components`. */
function _message(spec: RTVIMessageSpec, dataSchema: Record<string, any> | undefined) {
  const message: Record<string, unknown> = {
    name: spec.type,
    title: spec.type,
    summary: [spec.description, ..._notes(spec)].join(" "),
    tags: [{ name: _GROUP_OF[spec.type] }],
    payload: _envelope(spec, dataSchema),
    examples: [{ payload: _example(spec) }],
  };
  if (spec.details) message.description = spec.details;
  if (spec.enabledBy) message["x-rtvi-enabled-by"] = spec.enabledBy;
  if (spec.minClientVersion) message["x-rtvi-min-client-version"] = spec.minClientVersion;
  if (spec.deprecated) message["x-rtvi-deprecated"] = spec.deprecated;
  return message;
}

/**
 * Build the AsyncAPI document of the RTVI protocol.
 *
 * PARTIAL: the schemas of the messages' `data` come from `schemaProvider`
 * (see `SchemaProvider`); pydantic's JSON Schema generation is not ported yet.
 *
 * @param schemaProvider Builds the `data` JSON Schemas.
 * @returns The document, as JSON-compatible data.
 */
export function buildSpec(schemaProvider?: SchemaProvider): Record<string, any> {
  // What the server accepts is the client's messages as the models validate
  // them, and what it produces is its own as the models serialize them.
  const inputs = MESSAGES.filter((spec) => spec.data !== null).map((spec) => ({
    type: spec.type,
    mode: (spec.direction === "client-to-server" ? "validation" : "serialization") as SchemaMode,
    data: spec.data as RTVIDataType,
  }));
  if (!schemaProvider) {
    // STUB: pydantic's TypeAdapter.json_schemas has no equivalent over the TS models.
    throw new Error("buildSpec: JSON Schema generation for the RTVI models is not ported yet");
  }
  const { schemas: dataSchemas, definitions } = schemaProvider(inputs);
  for (const schema of Object.values(definitions)) {
    if (typeof schema === "object" && schema !== null && "description" in schema) {
      schema.description = summary(schema.description);
    }
  }

  const messages = Object.fromEntries(
    MESSAGES.map((spec) => [_messageKey(spec), _message(spec, dataSchemas[spec.type])]),
  );

  const refs = (direction: RTVIMessageDirection) =>
    MESSAGES.filter((spec) => spec.direction === direction).map((spec) => ({
      $ref: `#/channels/rtvi/messages/${_messageKey(spec)}`,
    }));

  return {
    asyncapi: "3.0.0",
    info: {
      title: "RTVI",
      version: RTVI.PROTOCOL_VERSION,
      description:
        "RTVI (Real-Time Voice Interface) is the protocol a client app and a Pipecat " +
        "bot use to talk to each other during a session. This document describes it " +
        "from the server's point of view: receiveClientMessages lists the messages a " +
        "client sends, and sendServerMessages the messages the server sends.\n\n" +
        `Every message is a JSON object with the label "${RTVI.MESSAGE_LABEL}", a ` +
        "type, its data, and an id on every message a client sends and on the " +
        "server's answers to them. The session's transport carries messages as data " +
        "messages, next to the audio and video.\n\n" +
        "A receiver ignores a field it doesn't know in a message's data, so a later " +
        "protocol version can add fields without breaking an earlier client or " +
        "server. A client also ignores a message of a type it doesn't know; the " +
        "server answers one with an error-response.\n\n" +
        "A message can also have x-rtvi-enabled-by, the server setting that turns it " +
        "on (a field of Pipecat's RTVIObserverParams); x-rtvi-min-client-version, the " +
        "lowest client protocol version the server sends it to; and " +
        "x-rtvi-deprecated, what replaces a deprecated message. x-rtvi-behaviors lists " +
        "the rules the server follows across messages.",
      tags: GROUPS.map((group) => ({ name: group.name, description: group.description })),
    },
    defaultContentType: "application/json",
    channels: {
      rtvi: {
        description: "The session's data channel, in both directions.",
        messages: Object.fromEntries(
          Object.keys(messages).map((key) => [key, { $ref: `#/components/messages/${key}` }]),
        ),
      },
    },
    operations: {
      receiveClientMessages: {
        action: "receive",
        summary: "Messages the client sends to the server.",
        channel: { $ref: "#/channels/rtvi" },
        messages: refs("client-to-server"),
      },
      sendServerMessages: {
        action: "send",
        summary: "Messages the server sends to the client.",
        channel: { $ref: "#/channels/rtvi" },
        messages: refs("server-to-client"),
      },
    },
    components: {
      messages,
      schemas: definitions,
    },
    "x-rtvi-behaviors": BEHAVIORS.map((b) => ({
      id: b.id,
      description: b.description,
      messages: [...b.messages],
    })),
  };
}

/**
 * The location of a protocol version's document.
 *
 * @param version The protocol version. Defaults to the current one.
 * @returns The URL of the version's `rtvi.asyncapi.json`.
 */
export function specPath(version: string = RTVI.PROTOCOL_VERSION): URL {
  return new URL(`./${version}/rtvi.asyncapi.json`, import.meta.url);
}

function _pythonJson(value: unknown, indent: number | null, sortKeys: boolean): string {
  const sorted = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sorted);
    if (typeof v === "object" && v !== null) {
      const keys = Object.keys(v);
      if (sortKeys) keys.sort();
      return Object.fromEntries(keys.map((k) => [k, sorted((v as Record<string, unknown>)[k])]));
    }
    return v;
  };
  return JSON.stringify(sorted(value), null, indent ?? undefined);
}

/** The content of the current protocol version's `rtvi.asyncapi.json`. */
export function renderSpec(schemaProvider?: SchemaProvider): string {
  // json.dumps(..., indent=2, ensure_ascii=False) + "\n"
  return `${_pythonJson(buildSpec(schemaProvider), 2, false)}\n`;
}

/** The location of `released.json`, the record of released protocol versions. */
export function releasedPath(): URL {
  return new URL("./released.json", import.meta.url);
}

/** Reads a text file, e.g. `(url) => readFile(url, "utf-8")` from `node:fs/promises`. */
export type TextReader = (url: URL) => Promise<string>;

/**
 * The protocol versions a Pipecat release has shipped.
 *
 * @param read Reads `released.json`.
 * @returns For each version, the SHA-256 of its contract (`contract_sha256`, see
 * `contractSha256`) and the Pipecat release that first shipped it (`pipecat`).
 */
export async function released(read: TextReader): Promise<Record<string, Record<string, any>>> {
  return JSON.parse(await read(releasedPath()));
}

// Keys that only describe, and maps whose keys are names rather than keywords. A
// deprecation describes too: a deprecated message or field is sent and accepted as
// before.
const _PROSE = new Set([
  "description",
  "summary",
  "title",
  "examples",
  "tags",
  "deprecated",
  "x-rtvi-deprecated",
]);
const _NAMED = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "schemas",
  "messages",
  "channels",
  "operations",
]);

/** A document without its prose: what a client and a server must agree on. */
export function contract(node: unknown, named = false): unknown {
  if (Array.isArray(node)) return node.map((item) => contract(item));
  if (typeof node !== "object" || node === null) return node;
  const entries = Object.entries(node as Record<string, unknown>);
  if (named) return Object.fromEntries(entries.map(([key, value]) => [key, contract(value)]));
  return Object.fromEntries(
    entries
      .filter(([key]) => !_PROSE.has(key))
      .map(([key, value]) => [key, contract(value, _NAMED.has(key))]),
  );
}

/**
 * The SHA-256 of a protocol version's contract, as hex.
 *
 * The contract is the document without its descriptions, summaries, titles,
 * examples, tags and deprecations, so clearer wording doesn't change it, and
 * any change to the wire format does.
 *
 * @param read Reads the version's document (see `specPath`).
 * @param version The protocol version. Defaults to the current one.
 */
export async function contractSha256(
  read: TextReader,
  version: string = RTVI.PROTOCOL_VERSION,
): Promise<string> {
  const document = JSON.parse(await read(specPath(version)));
  // json.dumps(..., sort_keys=True, separators=(",", ":")), ensure_ascii on.
  const text = _pythonJson(contract(document), null, true).replace(
    /[\u007f-￿]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
