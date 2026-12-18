// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_rtvi_conformance.py

/**
 * Tests that a Pipecat server speaks RTVI as its specification says.
 *
 * Each protocol version's document (`spec/<version>/rtvi.asyncapi.json`) is the
 * contract. The real `RTVIProcessor` and `RTVIObserver` run a session with a
 * client of that version, and every message they put on the wire is checked
 * against the document: it must be a message the server sends, its payload must
 * match the document's schema, and the client must be new enough to receive it.
 * Messages a client sends are checked the other way: the server accepts the
 * document's examples. Each of the document's `x-rtvi-behaviors` has a test
 * here of its own.
 */

import { afterEach, describe, expect, mock, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { sleep } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  AggregatedTextFrame,
  BotStartedSpeakingFrame,
  BotStoppedSpeakingFrame,
  EndWorkerFrame,
  type Frame,
  FunctionCallFromLLM,
  FunctionCallInProgressFrame,
  FunctionCallResultFrame,
  FunctionCallsStartedFrame,
  InputAudioRawFrame,
  InputTransportMessageFrame,
  InterruptionFrame,
  LLMContextFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMMarkerResponseFrame,
  LLMTextFrame,
  MetricsFrame,
  OutputTransportMessageUrgentFrame,
  StartFrame,
  TranscriptionFrame,
  TTSAudioRawFrame,
  TTSStartedFrame,
  TTSStoppedFrame,
  TTSTextFrame,
  UserMuteStartedFrame,
  UserMuteStoppedFrame,
  UserStartedSpeakingFrame,
  UserStoppedSpeakingFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import {
  LLMTokenUsage,
  LLMUsageMetricsData,
  ProcessingMetricsData,
  STTUsage,
  STTUsageMetricsData,
  TTFAMetricsData,
  TTFATMetricsData,
  TTFBMetricsData,
  TTSUsageMetricsData,
} from "@pipedog/core/metrics/metrics";
import { FramePushed } from "@pipedog/core/observers/base_observer";
import { BotCapabilities } from "@pipedog/core/pipeline/capabilities";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import {
  FrameDirection,
  FrameProcessor,
  FrameProcessorSetup,
} from "@pipedog/core/processors/frame_processor";
import {
  RTVIClientMessageFrame,
  RTVIFlowNodeEnteredFrame,
  RTVIServerMessageFrame,
  RTVIServerResponseFrame,
  RTVIUICommandFrame,
  RTVIUIJobGroupFrame,
} from "@pipedog/core/processors/frameworks/rtvi/frames";
import * as RTVI from "@pipedog/core/processors/frameworks/rtvi/models";
import {
  RTVIFunctionCallReportLevel,
  type RTVIObserver,
  RTVIObserverParams,
  type RTVIObserverParamsOptions,
} from "@pipedog/core/processors/frameworks/rtvi/observer";
import { RTVIProcessor } from "@pipedog/core/processors/frameworks/rtvi/processor";
import { BaseOutputTransport } from "@pipedog/core/transports/base_output";
import { TransportParams } from "@pipedog/core/transports/base_transport";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { logger } from "@pipedog/core/utils/logger";
import { TextType } from "@pipedog/core/utils/text/base_text_aggregator";
import Ajv, { type ErrorObject, type ValidateFunction } from "ajv";
import { specPath } from "../src/rtvi/spec/index.ts";

/** Upstream's `frame_processor_setup` (tests/frame_processor_helpers.py). */
function frameProcessorSetup(taskManager: TaskManager | null = null): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    taskManager: taskManager as TaskManager,
  });
}

/** Python's `subTest`: run `fn`, and say which case failed if it throws. */
async function subTest(label: Record<string, unknown>, fn: () => unknown): Promise<void> {
  try {
    await fn();
  } catch (e) {
    const described = Object.entries(label)
      .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
      .join(", ");
    if (e instanceof Error) e.message = `[${described}] ${e.message}`;
    throw e;
  }
}

type Json = any;

function _parse(version: string): number[] {
  return version.split(".").map((part) => Number.parseInt(part, 10));
}

/** Python's list comparison. */
function _cmp(a: number[], b: number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return (a[i] as number) - (b[i] as number);
  }
  return a.length - b.length;
}

function _read(url: URL): string {
  return readFileSync(url, "utf-8");
}

/** Every protocol version that has a document. */
function _versions(): string[] {
  const root = new URL("../", specPath());
  const folders = readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .filter((name) => {
      try {
        _read(new URL(`${name}/rtvi.asyncapi.json`, root));
        return true;
      } catch {
        return false;
      }
    });
  return folders.sort((a, b) => _cmp(_parse(a), _parse(b)));
}

/**
 * The versions with a document whose clients the server still serves.
 *
 * The processor accepts a client of the current major version or of
 * `LEGACY_SUPPORTED_MAJOR`, and rejects any other.
 */
function _supportedVersions(): string[] {
  const majors = new Set([_parse(RTVI.PROTOCOL_VERSION)[0], RTVI.LEGACY_SUPPORTED_MAJOR]);
  return _versions().filter((version) => majors.has(_parse(version)[0]));
}

const _sorted = (values: Iterable<string>) => [...values].sort();

// A value of each JSON type, for a field that doesn't allow that type.
const _WRONG_VALUES: [string, unknown][] = [
  ["object", { unexpected: true }],
  ["array", ["unexpected"]],
  ["string", "unexpected"],
  ["number", 12345],
];
// What the server accepts although the document forbids it, and why.
const _LENIENT: Record<string, string> = {
  "client-ready\0no about": "the session starts without knowing the client's library",
  "client-ready\0about of the wrong type": "an invalid about is ignored, as a missing one",
};

/** Python's `_JSON_TYPE[type(value)]`. */
function _jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return "string";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  throw new globalThis.Error(`no JSON type for ${value}`);
}

/** A client message as it arrives on the wire. */
function _wire(type: string, data: unknown): Json {
  const message: Json = { label: RTVI.MESSAGE_LABEL, type, id: "under-test" };
  if (data !== null && data !== undefined) message.data = data;
  return message;
}

const _isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Draft 7 validation of whole messages, with ajv in place of `jsonschema`. */
interface Validator {
  isValid(message: unknown): boolean;
  errors(message: unknown): { path: string; message: string }[];
}

/** One protocol version's document, and checks of messages against it. */
class _Spec {
  version: string;
  document: Json;
  messages: Record<string, Json>;
  clientTypes: Set<string>;
  serverTypes: Set<string>;

  constructor(version: string) {
    this.version = version;
    this.document = JSON.parse(_read(specPath(version)));
    this.messages = {};
    for (const m of Object.values<Json>(this.document.components.messages)) {
      this.messages[m.name] = m;
    }
    const operations = this.document.operations;
    this.clientTypes = this._types(operations.receiveClientMessages);
    this.serverTypes = this._types(operations.sendServerMessages);
  }

  private _types(operation: Json): Set<string> {
    const keys = operation.messages.map((ref: Json) => ref.$ref.split("/").pop() as string);
    return new Set(keys.map((key: string) => this.document.components.messages[key].name));
  }

  /** The messages the server may send to a client of `clientVersion`. */
  serverTypesFor(clientVersion: string): Set<string> {
    return new Set(
      [...this.serverTypes].filter(
        (type) =>
          _cmp(
            _parse(this.messages[type]["x-rtvi-min-client-version"] ?? "0.0.0"),
            _parse(clientVersion),
          ) <= 0,
      ),
    );
  }

  /** A validator of whole messages of `type`. */
  validator(type: string): Validator {
    // The payload schemas point into the document's components.
    const schema = { ...this.messages[type].payload, components: this.document.components };
    const ajv = new Ajv({ strict: false, allErrors: true });
    const validate: ValidateFunction = ajv.compile(schema);
    return {
      isValid: (message) => validate(message) as boolean,
      errors: (message) => {
        validate(message);
        return (validate.errors ?? []).map((error: ErrorObject) => ({
          path: error.instancePath
            .split("/")
            .filter((p) => p !== "")
            .join("/"),
          message: error.message ?? "",
        }));
      },
    };
  }

  /** The schema a `$ref` points to, also from an `allOf` of one, or the schema itself. */
  resolve(schema: Json): Json {
    while ("$ref" in schema || (schema.allOf ?? []).length === 1) {
      if ("allOf" in schema) {
        schema = schema.allOf[0];
        continue;
      }
      schema = this.document.components.schemas[schema.$ref.split("/").pop() as string];
    }
    return schema;
  }

  /**
   * Data the document doesn't allow for a client message of `type`, by what's wrong.
   *
   * Built from the message's schema: no data when it's required, and data
   * missing each required field or with a field of the wrong type.
   */
  invalidData(type: string): [string, unknown][] {
    const payload = this.messages[type].payload;
    const variants: [string, unknown][] = [];
    if ((payload.required ?? []).includes("data")) variants.push(["no data", null]);
    const dataSchema = this.resolve(payload.properties.data ?? {});
    const example = this.messages[type].examples[0].payload.data;
    if (dataSchema.type !== "object" || !_isObject(example)) return variants;
    for (const field of dataSchema.required ?? []) {
      const { [field]: _omitted, ...rest } = example;
      variants.push([`no ${field}`, rest]);
    }
    for (const [field, fieldSchema] of Object.entries<Json>(dataSchema.properties ?? {})) {
      const allowed = this._jsonTypes(fieldSchema);
      const wrong = _WRONG_VALUES.find(([t]) => !allowed.has(t))?.[1];
      if (allowed.size > 0 && wrong !== undefined) {
        variants.push([`${field} of the wrong type`, { ...example, [field]: wrong }]);
      }
    }
    // Keep only the variants the document rejects: a field of any type has none.
    const validator = this.validator(type);
    return variants.filter(([_problem, data]) => !validator.isValid(_wire(type, data)));
  }

  /** The JSON types a schema allows, or none when it doesn't say. */
  private _jsonTypes(schemaIn: Json): Set<string> {
    const schema = this.resolve(schemaIn);
    if ("anyOf" in schema || "oneOf" in schema) {
      const parts = (schema.anyOf ?? schema.oneOf).map((s: Json) => this._jsonTypes(s));
      if (!parts.every((p: Set<string>) => p.size > 0)) return new Set();
      return new Set(parts.flatMap((p: Set<string>) => [...p]));
    }
    if ("const" in schema) return new Set([_jsonTypeOf(schema.const)]);
    const types = schema.type;
    if (types === undefined || types === null) {
      return "properties" in schema ? new Set(["object"]) : new Set();
    }
    const result = new Set<string>(typeof types === "string" ? [types] : types);
    // Python's `types | {"number"} if "integer" in types else types`.
    if (result.has("integer")) result.add("number");
    return result;
  }

  /** What is wrong with a message the server sent to a client of `clientVersion`. */
  violations(message: Json, clientVersion: string): string[] {
    const type = message.type;
    if (!this.serverTypes.has(type)) {
      return [`'${type}' isn't a message the server sends in ${this.version}`];
    }
    const problems: string[] = [];
    if (!this.serverTypesFor(clientVersion).has(type)) {
      const minimum = this.messages[type]["x-rtvi-min-client-version"];
      problems.push(`'${type}' needs a ${minimum} client, sent to ${clientVersion}`);
    }
    for (const error of this.validator(type).errors(message)) {
      problems.push(`'${type}' at ${error.path || "(message)"}: ${error.message}`);
    }
    return problems;
  }
}

// The id of the client message that marks the end of the messages before it.
const _SYNC_ID = "sync";

/** A real RTVIProcessor and RTVIObserver, with the wire messages they send. */
class _Session {
  processor: RTVIProcessor;
  observer: RTVIObserver;
  sent: Json[] = [];
  pushed: Frame[] = [];
  output: BaseOutputTransport;
  source: FrameProcessor;
  #synced: PromiseWithResolvers<void> = Promise.withResolvers<void>();

  constructor(params: RTVIObserverParams | null = null) {
    this.processor = new RTVIProcessor();
    this.observer = this.processor.createRtviObserver({ params });
    this.output = new BaseOutputTransport(new TransportParams());
    this.source = new FrameProcessor();
    this.processor.pushFrame = (frame: Frame, _direction?: FrameDirection) => this._record(frame);
  }

  /** A session whose processor has started. */
  static async create(params: RTVIObserverParams | null = null): Promise<_Session> {
    const session = new _Session(params);
    // The worker the processor would run in: bot-ready reports its
    // capabilities, and send-text flushes its pipeline.
    const worker = {
      capabilities: new BotCapabilities({ audioIn: true, audioOut: true }),
      flushPipeline: mock(async () => {}),
    };
    const setup = frameProcessorSetup(new TaskManager());
    setup.pipelineWorker = worker as never;
    await session.processor.setup(setup);
    await session.processor.processFrame(new StartFrame(), FrameDirection.DOWNSTREAM);
    session.pushed.length = 0;
    return session;
  }

  /** Handle a message from the client. */
  async receive(type: string, data: unknown = null, id = "msg_1"): Promise<void> {
    const message: Json = { label: RTVI.MESSAGE_LABEL, type, id };
    if (data !== null && data !== undefined) message.data = data;
    await this.receiveTransportMessage(message);
  }

  /** Handle what the transport got from the client, and wait until it's handled. */
  async receiveTransportMessage(message: unknown): Promise<void> {
    await this.processor.processFrame(
      new InputTransportMessageFrame({ message }),
      FrameDirection.DOWNSTREAM,
    );
    // Messages are handled in order, so once this one is, so is the one before.
    this.#synced = Promise.withResolvers<void>();
    await this.processor.handleMessage(
      new RTVI.Message({ type: "client-message", id: _SYNC_ID, data: { t: "sync" } }),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.#synced.promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new globalThis.Error("timed out")), 5000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Show the observer a frame pushed in the pipeline. */
  async push(frame: Frame, source: FrameProcessor | null = null): Promise<void> {
    const src = source ?? this.source;
    await this.observer.onPushFrame(
      new FramePushed({
        source: src,
        destination: src,
        frame,
        direction: FrameDirection.DOWNSTREAM,
        timestamp: 0,
        firstPush: true,
      }),
    );
  }

  responsesTo(id: string): Json[] {
    return this.sent.filter((m) => m.id === id && m.type !== "bot-ready");
  }

  async cleanup(): Promise<void> {
    await this.observer.cleanup();
    await this.processor.cleanup();
  }

  private async _record(frame: Frame): Promise<void> {
    if (frame instanceof RTVIClientMessageFrame && frame.msgId === _SYNC_ID) {
      this.#synced.resolve();
    } else if (frame instanceof OutputTransportMessageUrgentFrame) {
      this.sent.push(frame.message);
    } else {
      this.pushed.push(frame);
    }
  }
}

// DIVERGENCE: the deprecated `llm-function-call` message (sent by upstream's deprecated
// `RTVIProcessor.handle_function_call`) is not ported, so the session never sends it.
const _NOT_PORTED_MESSAGES = new Set(["llm-function-call"]);
// DIVERGENCE: the deprecated `RTVIObserverParams.user_transcription_enabled` is not ported
// (`user-transcription` is always sent), so there is no switch to turn that message off.
const _NOT_PORTED_SWITCHES = new Set(["user_transcription_enabled"]);

const _camel = (name: string) => name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

// Every message the observer can send, turned on.
const _EVERYTHING: RTVIObserverParamsOptions = {
  botLlmMarkerEnabled: true,
  botAudioLevelEnabled: true,
  userAudioLevelEnabled: true,
  vadUserSpeakingEnabled: true,
  systemLogsEnabled: true,
  sttRawTextEnabled: true,
  llmRawTextEnabled: true,
  ttsRawTextEnabled: true,
  audioLevelPeriodSecs: 0,
  functionCallReportLevel: { "*": RTVIFunctionCallReportLevel.FULL },
};

/**
 * Hold a session that makes the server send every message it can.
 *
 * @param clientVersion The protocol version the client speaks.
 * @param params Which of the observer's messages are turned on.
 * @returns The messages the server sent, as they went on the wire.
 */
async function _runSession(
  clientVersion: string,
  params: RTVIObserverParamsOptions = _EVERYTHING,
): Promise<Json[]> {
  const session = await _Session.create(new RTVIObserverParams(params));
  try {
    // Session: handshake, errors, and replies to client messages.
    await session.receive(
      "client-ready",
      { version: clientVersion, about: { library: "conformance-test" } },
      "ready",
    );
    await session.processor.setBotReady();
    await session.receive("not-a-message-type", null, "unknown");
    await session.processor.sendError("The LLM service failed");
    await session.processor.sendServerMessage({ event: "order-updated" });
    const clientMessage = new RTVIClientMessageFrame({
      msgId: "cm",
      type: "get-weather",
      data: {},
    });
    await session.push(new RTVIServerResponseFrame({ clientMsg: clientMessage, data: { t: 21 } }));
    await session.push(new RTVIServerResponseFrame({ clientMsg: clientMessage, error: "No city" }));
    await session.push(new RTVIServerMessageFrame({ data: { event: "order-shipped" } }));
    await session.push(
      new RTVIFlowNodeEnteredFrame({
        data: new RTVI.FlowNodeEnteredMessageData({
          node: "verify.check_birthday",
          previousNode: "greet",
          function: "wants_to_book",
          metadata: { step: 2 },
          functionMetadata: { exit: "booking" },
          parent: "verify",
        }),
      }),
    );
    // Every kind of metric, so the document's metrics schema is checked whole.
    await session.push(
      new MetricsFrame({
        data: [
          new TTFBMetricsData({ processor: "OpenAILLMService#0", value: 0.4 }),
          new TTFAMetricsData({
            processor: "CartesiaTTSService#0",
            ttfa: 0.6,
            ttfb: 0.2,
            leadingSilence: 0.4,
          }),
          new TTFATMetricsData({
            processor: "OpenAILLMService#0",
            ttfat: 0.9,
            ttfb: 0.4,
            thinkingTime: 0.5,
          }),
          new ProcessingMetricsData({ processor: "OpenAILLMService#0", value: 0.05 }),
          new LLMUsageMetricsData({
            processor: "OpenAILLMService#0",
            value: new LLMTokenUsage({ promptTokens: 10, completionTokens: 20, totalTokens: 30 }),
          }),
          new STTUsageMetricsData({
            processor: "DeepgramSTTService#0",
            value: new STTUsage({ audioSeconds: 1.5 }),
          }),
          new TTSUsageMetricsData({ processor: "CartesiaTTSService#0", value: 42 }),
        ],
      }),
    );
    logger.info("Conformance test log line");
    // Python's `await logger.complete()`: the TS logger's sinks are synchronous.

    // The user speaks.
    await session.push(new VADUserStartedSpeakingFrame());
    await session.push(new UserStartedSpeakingFrame());
    await session.push(
      new InputAudioRawFrame({
        audio: new Uint8Array(160).fill(0).map((_, i) => (i % 2 === 0 ? 1 : 0)),
        sampleRate: 16000,
        numChannels: 1,
      }),
    );
    await session.push(
      new TranscriptionFrame({ text: "What's the weather?", userId: "user_1", timestamp: "now" }),
    );
    await session.push(new VADUserStoppedSpeakingFrame());
    await session.push(new UserStoppedSpeakingFrame());
    await session.push(new UserMuteStartedFrame());
    await session.push(new UserMuteStoppedFrame());
    const context = new LLMContext({
      messages: [{ role: "user", content: "What's the weather?" }],
    });
    await session.push(new LLMContextFrame({ context }));

    // The bot answers, with a function call.
    await session.push(new LLMFullResponseStartFrame());
    await session.push(new LLMTextFrame({ text: "It's sunny." }));
    await session.push(new LLMMarkerResponseFrame({ raw: "✓ It's sunny.", marker: "✓" }));
    await session.push(new LLMFullResponseEndFrame());
    const call = new FunctionCallFromLLM({
      functionName: "get_weather",
      toolCallId: "call_1",
      arguments: { city: "Lisbon" },
      context,
    });
    await session.push(new FunctionCallsStartedFrame({ functionCalls: [call] }));
    await session.push(
      new FunctionCallInProgressFrame({
        functionName: "get_weather",
        toolCallId: "call_1",
        arguments: {},
      }),
    );
    await session.push(
      new FunctionCallResultFrame({
        functionName: "get_weather",
        toolCallId: "call_1",
        arguments: {},
        result: { temperature: 21 },
      }),
    );
    // Upstream also sends the deprecated llm-function-call here, through
    // `RTVIProcessor.handle_function_call`. It is not ported.
    await session.push(new TTSStartedFrame());
    await session.push(new BotStartedSpeakingFrame());
    await session.push(
      new TTSAudioRawFrame({
        audio: new Uint8Array(160).map((_, i) => (i % 2 === 0 ? 1 : 0)),
        sampleRate: 16000,
        numChannels: 1,
      }),
    );
    const spoken = new AggregatedTextFrame({ text: "It's sunny.", textType: TextType.SENTENCE });
    spoken.willBeSpoken = true;
    await session.push(spoken, session.output);
    await session.push(
      new TTSTextFrame({ text: "It's sunny.", textType: TextType.SENTENCE }),
      session.output,
    );
    await session.push(new InterruptionFrame());
    await session.push(new BotStoppedSpeakingFrame());
    await session.push(new TTSStoppedFrame());

    // A UI worker drives the client's UI.
    await session.push(new RTVIUICommandFrame({ command: "toast", payload: { title: "Shipped" } }));
    await session.push(new RTVIUICommandFrame({ command: "open-cart", payload: { items: 2 } }));
    await session.push(
      new RTVIUIJobGroupFrame({ data: new RTVI.UIJobGroupStartedData({ jobId: "job_1" }) }),
    );

    // Let the system log sink deliver what it queued.
    await sleep(0);
    return session.sent;
  } finally {
    await session.cleanup();
  }
}

/** Cleanups registered by a test (`addAsyncCleanup`), run after it. */
const _cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (_cleanups.length > 0) await (_cleanups.pop() as () => Promise<void>)();
});

describe("TestRTVIServerSends", () => {
  // What the server sends obeys each protocol version's document.

  test("test_every_message_obeys_its_version", async () => {
    for (const version of _supportedVersions()) {
      await subTest({ version }, async () => {
        const spec = new _Spec(version);
        const sent = await _runSession(version);
        const problems = sent.flatMap((m) => spec.violations(m, version));
        expect(problems).toEqual([]);
      });
    }
  });

  test("test_the_session_sends_every_message_of_the_current_version", async () => {
    // A message the spec lists but this session never sends goes unchecked.
    // Add what makes the server send it to _runSession.
    const spec = new _Spec(RTVI.PROTOCOL_VERSION);
    const sent = new Set((await _runSession(RTVI.PROTOCOL_VERSION)).map((m) => m.type));
    expect(
      _sorted([...spec.serverTypes].filter((t) => !sent.has(t) && !_NOT_PORTED_MESSAGES.has(t))),
    ).toEqual([]);
  });

  test("test_older_clients_only_get_the_messages_for_their_version", async () => {
    const spec = new _Spec(RTVI.PROTOCOL_VERSION);
    const minimums = new Set<string>(
      Object.values(spec.messages)
        .filter((m) => "x-rtvi-min-client-version" in m)
        .map((m) => m["x-rtvi-min-client-version"]),
    );
    for (const minimum of [...minimums].sort((a, b) => _cmp(_parse(a), _parse(b)))) {
      // The newest client that is still too old for these messages.
      const [major, minor] = _parse(minimum) as [number, number, number];
      const older = minor ? `${major}.${minor - 1}.0` : `${major - 1}.0.0`;
      await subTest({ clientVersion: older }, async () => {
        const sent = await _runSession(older);
        const problems = sent.flatMap((m) => spec.violations(m, older));
        expect(problems).toEqual([]);
        const expected = new Set(
          [...spec.serverTypesFor(older)].filter(
            (t) => spec.serverTypes.has(t) && !_NOT_PORTED_MESSAGES.has(t),
          ),
        );
        expect(_sorted(new Set(sent.map((m) => m.type)))).toEqual(_sorted(expected));
      });
    }
  });
});

describe("TestRTVIServerReceives", () => {
  // What the server accepts obeys each protocol version's document.

  async function _receive(version: string, type: string, data: unknown): Promise<_Session> {
    const session = await _Session.create();
    _cleanups.push(() => session.cleanup());
    await session.receive(type, data, "under-test");
    const spec = new _Spec(version);
    const problems = session.sent.flatMap((m) => spec.violations(m, version));
    expect(problems).toEqual([]);
    return session;
  }

  test("test_examples_match_the_document", async () => {
    for (const version of _versions()) {
      const spec = new _Spec(version);
      for (const type of _sorted(spec.clientTypes)) {
        const example = spec.messages[type].examples[0].payload;
        await subTest({ version, type }, () => {
          const errors = spec
            .validator(type)
            .errors(example)
            .map((e) => e.message);
          expect(errors).toEqual([]);
        });
      }
    }
  });

  test("test_messages_the_document_forbids_get_an_error_response", async () => {
    // What the current document requires of a client message, the server
    // enforces: it answers a message without required data, missing a
    // required field, or with a field of the wrong type with an
    // error-response. Older documents aren't checked: a later version may
    // accept what they forbid, and their clients never send it.
    const version = RTVI.PROTOCOL_VERSION;
    const spec = new _Spec(version);
    for (const type of _sorted(spec.clientTypes)) {
      for (const [problem, data] of spec.invalidData(type)) {
        if (`${type}\0${problem}` in _LENIENT) continue;
        await subTest({ type, problem }, async () => {
          const session = await _receive(version, type, data);
          const responses = session.responsesTo("under-test").map((m) => m.type);
          expect(responses).toEqual(["error-response"]);
        });
      }
    }
  });

  test("test_examples_are_accepted", async () => {
    for (const version of _supportedVersions()) {
      const spec = new _Spec(version);
      for (const type of _sorted(spec.clientTypes)) {
        const example = spec.messages[type].examples[0].payload;
        await subTest({ version, type }, async () => {
          const session = await _receive(version, type, example.data);
          expect(session.responsesTo("under-test")).toEqual([]);
        });
      }
    }
  });

  test("test_unknown_fields_are_ignored", async () => {
    // A later protocol version can add a field to a client message's data.
    for (const version of _supportedVersions()) {
      const spec = new _Spec(version);
      for (const type of _sorted(spec.clientTypes)) {
        const data = spec.messages[type].examples[0].payload.data;
        if (!_isObject(data)) continue;
        await subTest({ version, type }, async () => {
          const session = await _receive(version, type, { ...data, x_unknown: 1 });
          expect(session.responsesTo("under-test")).toEqual([]);
        });
      }
    }
  });
});

describe("TestRTVIBehaviors", () => {
  // The server follows each of the document's behaviors.
  //
  // A behavior's test is named after its id: `test_<id>`, with underscores.

  async function _session(params: RTVIObserverParams | null = null): Promise<_Session> {
    const session = await _Session.create(params);
    _cleanups.push(() => session.cleanup());
    return session;
  }

  async function _ready(
    session: _Session,
    version: string | null = RTVI.PROTOCOL_VERSION,
  ): Promise<void> {
    const data = version === null ? {} : { version };
    await session.receive("client-ready", data, "ready");
    await session.processor.setBotReady();
  }

  // The tests of this class, by name, for test_every_behavior_has_a_test.
  const _tests = new Set<string>();
  const behaviorTest = (name: string, fn: () => Promise<void> | void) => {
    _tests.add(name);
    test(name, fn);
  };

  test("test_every_behavior_has_a_test", () => {
    for (const version of _supportedVersions()) {
      for (const behavior of new _Spec(version).document["x-rtvi-behaviors"]) {
        const name = `test_${behavior.id.replaceAll("-", "_")}`;
        expect(_tests.has(name)).toBe(true);
      }
    }
  });

  behaviorTest("test_bot_ready_answers_client_ready", async () => {
    const session = await _session();
    await _ready(session);
    const botReady = session.sent.filter((m) => m.type === "bot-ready");
    expect(botReady.map((m) => m.id)).toEqual(["ready"]);
  });

  behaviorTest("test_bot_ready_version", async () => {
    for (const [client, expected] of [
      [RTVI.PROTOCOL_VERSION, RTVI.PROTOCOL_VERSION],
      [`${RTVI.PROTOCOL_VERSION.split(".")[0]}.0.0`, RTVI.PROTOCOL_VERSION],
      ["1.2.0", "1.2.0"],
    ] as [string, string][]) {
      await subTest({ client }, async () => {
        const session = await _session();
        await _ready(session, client);
        const botReady = session.sent.filter((m) => m.type === "bot-ready");
        expect(botReady).toHaveLength(1);
        expect(botReady[0].data.version).toEqual(expected);
      });
    }
  });

  behaviorTest("test_client_ready_version_check", async () => {
    const major = Number.parseInt(RTVI.PROTOCOL_VERSION.split(".")[0] as string, 10);
    for (const version of [null, "2.x", "2.3", `${major + 1}.0.0`]) {
      await subTest({ version }, async () => {
        const session = await _session();
        await _ready(session, version);
        expect(session.sent.filter((m) => m.id === "ready").map((m) => m.type)).toEqual([
          "error-response",
          "bot-ready",
        ]);
      });
    }
    for (const version of [RTVI.PROTOCOL_VERSION, "1.0.0"]) {
      await subTest({ version }, async () => {
        const session = await _session();
        await _ready(session, version);
        expect(session.responsesTo("ready")).toEqual([]);
      });
    }
  });

  behaviorTest("test_failed_request_gets_error_response", async () => {
    const spec = new _Spec(RTVI.PROTOCOL_VERSION);
    const malformed: [string, unknown][] = _sorted(spec.clientTypes)
      .filter((type) => spec.messages[type].payload.required.includes("data"))
      .map((type) => [type, null]);
    for (const [type, data] of [["not-a-message-type", null], ...malformed] as [
      string,
      unknown,
    ][]) {
      await subTest({ type }, async () => {
        const session = await _session();
        await session.receive(type, data, "under-test");
        const responses = session.responsesTo("under-test");
        expect(responses.map((m) => m.type)).toEqual(["error-response"]);
      });
    }
  });

  behaviorTest("test_invalid_message_gets_error", async () => {
    let session = await _session();
    const noId = { label: RTVI.MESSAGE_LABEL, type: "send-text", data: { content: "Hi" } };
    await session.receiveTransportMessage(noId);
    expect(session.sent.map((m) => m.type)).toEqual(["error"]);

    session = await _session();
    const notRtvi = { label: "other", type: "send-text", id: "1" };
    await session.receiveTransportMessage(notRtvi);
    expect(session.sent).toEqual([]);
  });

  behaviorTest("test_client_message_answer", async () => {
    const session = await _session();
    await session.receive("client-message", { t: "get-weather", d: {} }, "cm");
    const requests = session.pushed.filter((f) => f instanceof RTVIClientMessageFrame);
    expect(requests).toHaveLength(1);
    const request = requests[0] as RTVIClientMessageFrame;
    await session.push(
      new RTVIServerResponseFrame({ clientMsg: request, data: { temperature: 21 } }),
    );
    await session.push(new RTVIServerResponseFrame({ clientMsg: request, error: "No city" }));
    const clientMessage = new RTVI.ClientMessage({ msgId: "cm", type: "get-weather", data: {} });
    await session.processor.sendServerResponse(clientMessage, { temperature: 21 });
    await session.processor.sendErrorResponse(clientMessage, "No city");
    const answers = session.responsesTo("cm");
    expect(answers.map((m) => m.type)).toEqual([
      "server-response",
      "error-response",
      "server-response",
      "error-response",
    ]);
    for (const answer of answers) {
      if (answer.type === "server-response") expect(answer.data.t).toEqual("get-weather");
    }
  });

  behaviorTest("test_disconnect_bot_ends_session", async () => {
    const session = await _session();
    await session.receive("disconnect-bot");
    expect(session.pushed.some((f) => f instanceof EndWorkerFrame)).toBe(true);
  });

  behaviorTest("test_messages_turned_off", async () => {
    const spec = new _Spec(RTVI.PROTOCOL_VERSION);
    // The param that turns each message on.
    const switches: Record<string, string> = {};
    for (const m of Object.values(spec.messages)) {
      if ("x-rtvi-enabled-by" in m) switches[m.name] = m["x-rtvi-enabled-by"];
    }
    for (const field of _sorted(new Set(Object.values(switches)))) {
      if (_NOT_PORTED_SWITCHES.has(field)) continue;
      await subTest({ off: field }, async () => {
        const params = { ..._EVERYTHING, [_camel(field)]: false };
        const sent = new Set((await _runSession(RTVI.PROTOCOL_VERSION, params)).map((m) => m.type));
        const turnedOff = new Set(
          Object.entries(switches)
            .filter(([, f]) => f === field)
            .map(([type]) => type),
        );
        expect(_sorted([...sent].filter((t) => turnedOff.has(t)))).toEqual([]);
        // Turning one off leaves the rest on.
        expect(
          Object.keys(switches)
            .filter((t) => !turnedOff.has(t))
            .every((t) => sent.has(t)),
        ).toBe(true);
      });
    }
  });

  function _spoken(text: string): AggregatedTextFrame {
    const frame = new AggregatedTextFrame({ text, textType: TextType.SENTENCE });
    frame.willBeSpoken = true;
    return frame;
  }

  behaviorTest("test_current_version_before_client_ready", async () => {
    // llm-raw-text is for clients of 2.2.0 and later.
    const session = await _session(new RTVIObserverParams({ llmRawTextEnabled: true }));
    await session.push(new LLMTextFrame({ text: "Hello." }));
    expect(session.sent.map((m) => m.type)).toContain("llm-raw-text");
    session.sent.length = 0;
    await _ready(session, "2.1.0");
    await session.push(new LLMTextFrame({ text: "Hello." }));
    expect(session.sent.map((m) => m.type)).not.toContain("llm-raw-text");
  });

  behaviorTest("test_spoken_output_waits_for_speech", async () => {
    const session = await _session();
    await _ready(session);
    await session.push(_spoken("It's sunny."), session.output);
    await session.push(_spoken("In Lisbon."), session.output);
    expect(session.sent.map((m) => m.type)).not.toContain("bot-output");
    await session.push(new BotStartedSpeakingFrame());
    const after = session.sent.filter((m) =>
      ["bot-started-speaking", "bot-output"].includes(m.type),
    );
    expect(after.map((m) => [m.type, m.data?.text ?? null])).toEqual([
      ["bot-started-speaking", null],
      ["bot-output", "It's sunny."],
      ["bot-output", "In Lisbon."],
    ]);
  });

  behaviorTest("test_interruption_drops_unspoken_output", async () => {
    const session = await _session();
    await _ready(session);
    await session.push(_spoken("It's sunny."), session.output);
    await session.push(new InterruptionFrame());
    await session.push(new BotStartedSpeakingFrame());
    const types = session.sent.map((m) => m.type);
    expect(types).toContain("bot-interrupted");
    expect(types).not.toContain("bot-output");
  });
});
