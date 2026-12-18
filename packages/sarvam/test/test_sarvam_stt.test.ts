// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_sarvam_stt.py

/**
 * Tests for the Sarvam STT services.
 *
 * Porting notes:
 * - `monkeypatch.setattr("pipecat.services.websocket_service.websocket_connect", fake)`
 *   is `mock.module("@pipedog/core/services/websocket_service", ...)`, as in the
 *   AssemblyAI and Cartesia STT tests. The `connect` fixture is `useConnect()`,
 *   which restores the real module after each test.
 * - `websockets.asyncio.server.serve` is `Bun.serve` with WebSocket handlers.
 * - `frame_processor_setup` (tests/frame_processor_helpers.py) is ported locally.
 * - The `sarvamai` SDK fake (`_FakeSarvamAI`, `_FakeSarvamSocket`) is gone with the
 *   SDK: this port speaks Sarvam's WebSocket protocol directly. The legacy
 *   `SarvamSTTService` tests therefore deliver messages through the same fake
 *   websocket as the realtime ones (`{type: "data", data: {transcript,
 *   language_code}}` JSON), and read the connection parameters off the URL
 *   (`language-code` rather than the SDK's `language_code` keyword). The REST
 *   `SarvamHttpSTTService` tests use a fake `fetch` (`_FakeFetch`) in place of
 *   `AsyncSarvamAI.speech_to_text.transcribe`, and read the multipart form
 *   fields where upstream reads the call's keyword arguments.
 * - `test_legacy_sdk_carries_keyterms_on_every_connection` patched the SDK's
 *   `websockets_client_connect`; here the connect fake records the handshake.
 * - `ErrorFrame.fatal` is deprecated upstream and not ported, so the assertions on it
 *   are dropped.
 * - The deprecated `Settings.language_code` tests are skipped: that setting is
 *   not ported.
 * - `test_endpointing_is_not_a_setting`: Python raises `TypeError` for the
 *   unknown keyword; TypeScript rejects it at compile time (checked with
 *   `@ts-expect-error`) and the settings class never declares the field.
 * - `test_connect_uses_subscription_key_and_user_agent`: the User-Agent travels
 *   in `additionalHeaders` (there is no `user_agent_header` option).
 * - `test_string_language_setting_does_not_use_enum_converter` patched the
 *   module function; here the service's `languageToServiceLanguage` is spied.
 * - `test_dropped_connection_is_reopened` gives the reconnect backoff a short
 *   floor so the test does not wait out the default.
 * - `_FakeSarvamRealtime`: `websocket.transport.abort()` becomes `terminate()`. A
 *   Bun server keeps delivering messages while a handler awaits, so a dropped
 *   connection ignores the audio that arrives during its pre-drop pause.
 * - `test_connections_that_never_confirm_are_given_up_after_three` patched the
 *   `QuickFailureTracker` class; here the service's tracker is replaced.
 * - `test_base_language_settings_use_sarvam_locale_codes`: both services connect
 *   through the one fake, so the realtime query is the second connection.
 */

import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { abortable, sleep, timeout } from "@pipedog/asyncio";
import { pcmToWav, readWav } from "@pipedog/core/audio/utils";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  EndFrame,
  ErrorFrame,
  type Frame,
  InputAudioRawFrame,
  InterimTranscriptionFrame,
  MetricsFrame,
  OutputTransportMessageUrgentFrame,
  ProposedUserStartedSpeakingFrame,
  ProposedUserStoppedSpeakingFrame,
  STTUpdateSettingsFrame,
  StartFrame,
  TranscriptionFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import {
  ProcessingMetricsData,
  STTUsageMetricsData,
  TTFBMetricsData,
} from "@pipedog/core/metrics/metrics";
import { Pipeline } from "@pipedog/core/pipeline/pipeline";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import {
  FrameDirection,
  FrameProcessor,
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import * as RTVI from "@pipedog/core/processors/frameworks/rtvi/models";
import { RTVIProcessor } from "@pipedog/core/processors/frameworks/rtvi/processor";
import { STTSettings } from "@pipedog/core/services/settings";
import * as websocketServiceModule from "@pipedog/core/services/websocket_service";
import {
  ConnectionClosedError,
  State,
  type WebsocketClientConnection,
  type WebsocketConnectOptions,
} from "@pipedog/core/services/websocket_service";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import { ExternalUserTurnStrategies } from "@pipedog/core/turns/user_turn_strategies";
import {
  type BaseTaskManager,
  getRunningLoop,
  TaskManager,
} from "@pipedog/core/utils/asyncio/task_manager";
import { bytesToBase64 } from "@pipedog/core/utils/base64";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { LOG_LEVELS, type LogLevel, type LogRecord, logger } from "@pipedog/core/utils/logger";
import { QuickFailureTracker } from "@pipedog/core/utils/network";
import { pyJsonDumps } from "@pipedog/core/utils/py_json";
import type { ServerWebSocket } from "bun";
import { sdkHeaders } from "../src/_sdk.ts";
import {
  MODEL_CONFIGS,
  SarvamHttpSTTService,
  SarvamRealtimeSTTService,
  SarvamRealtimeSTTSettings,
  SarvamSTTService,
} from "../src/stt.ts";

type Dict = Record<string, any>;

// Snapshot before any test mocks the module: mock.module also changes the namespace object.
const originalWebsocketServiceModule = { ...websocketServiceModule };

afterEach(() => {
  mock.module("@pipedog/core/services/websocket_service", () => originalWebsocketServiceModule);
});

/** Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`. */
function frameProcessorSetup(
  taskManager: BaseTaskManager,
  options: Partial<FrameProcessorSetupOptions> = {},
): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    ...options,
    taskManager,
  });
}

const _SESSION_BEGIN = JSON.stringify({ event: "session.begin", request_id: "test-request" });

// The User-Agent Pipedog identifies itself with to Sarvam.
const _USER_AGENT = sdkHeaders()["User-Agent"];

/** Wait until `predicate()` holds. */
async function _until(predicate: () => unknown, timeoutSeconds = 2.0): Promise<void> {
  await timeout(timeoutSeconds, async () => {
    while (!predicate()) {
      await sleep(0.005);
    }
  });
}

type FrameClass<T extends Frame> = abstract new (...args: any[]) => T;

/** Records the frames that reach it and passes them on. */
class _Capture extends FrameProcessor {
  frames: Frame[] = [];

  constructor() {
    super({ enableDirectMode: true });
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    this.frames.push(frame);
    await this.pushFrame(frame, direction);
  }

  of<T extends Frame>(...types: FrameClass<T>[]): T[] {
    return this.frames.filter((frame): frame is T => types.some((t) => frame instanceof t));
  }

  async waitFor<T extends Frame>(frameType: FrameClass<T>, count = 1): Promise<T[]> {
    await _until(() => this.of(frameType).length >= count);
    return this.of(frameType);
  }
}

/**
 * Set up and start `service` between two captures, then call `body`.
 *
 * `body` gets the capture before the service, which records what it pushes
 * upstream, and the one after it, which records what it pushes downstream.
 */
async function _running(
  service: FrameProcessor,
  body: (before: _Capture, after: _Capture) => Promise<void> | void = () => {},
  options: { sampleRate?: number } & Partial<FrameProcessorSetupOptions> = {},
): Promise<void> {
  const { sampleRate = 16000, ...setupOptions } = options;
  const manager = new TaskManager({ loop: getRunningLoop() });
  const setup = frameProcessorSetup(manager, { audioInSampleRate: sampleRate, ...setupOptions });
  const before = new _Capture();
  const after = new _Capture();
  before.link(service);
  service.link(after);
  const processors = [before, service, after];
  for (const processor of processors) {
    await processor.setup(setup);
  }
  await service.processFrame(new StartFrame(), FrameDirection.DOWNSTREAM);
  try {
    await body(before, after);
  } finally {
    for (const processor of processors) {
      await processor.cleanup();
    }
    for (const task of [...manager.currentTasks()]) {
      await manager.cancelTask(task);
    }
  }
}

async function _send(service: FrameProcessor, ...frames: Frame[]): Promise<void> {
  for (const frame of frames) {
    await service.processFrame(frame, FrameDirection.DOWNSTREAM);
  }
}

/** Byte count for `seconds` of 16-bit mono audio. */
function _secondsToBytes(seconds: number, options: { sampleRate?: number } = {}): number {
  return Math.trunc(seconds * (options.sampleRate ?? 16000) * 2);
}

/** Send `seconds` of audio in 50 ms frames, the size of one Sarvam chunk. */
async function _sendAudio(
  service: FrameProcessor,
  seconds: number,
  options: { sampleRate?: number } = {},
): Promise<void> {
  const sampleRate = options.sampleRate ?? 16000;
  const chunk = new Uint8Array(2 * Math.trunc(sampleRate / 20));
  for (let i = 0; i < chunk.length; i += 2) chunk[i] = 1;
  for (let i = 0; i < Math.round(seconds * 20); i++) {
    await _send(service, new InputAudioRawFrame({ audio: chunk, sampleRate, numChannels: 1 }));
  }
}

/** Collect the log records written at `level` or above while `body` runs. */
async function _logged(
  body: (records: LogRecord[]) => Promise<void> | void,
  level: LogLevel = "WARNING",
): Promise<LogRecord[]> {
  const previous = (Object.keys(LOG_LEVELS) as LogLevel[])
    .sort((a, b) => LOG_LEVELS[a] - LOG_LEVELS[b])
    .find((l) => logger.isEnabledFor(l));
  logger.setLevel("TRACE");
  const records: LogRecord[] = [];
  const remove = logger.addSink((record) => {
    if (LOG_LEVELS[record.level] >= LOG_LEVELS[level]) records.push(record);
  });
  try {
    await body(records);
  } finally {
    remove();
    if (previous) logger.setLevel(previous);
  }
  return records;
}

function _usageSeconds(frames: Frame[]): number[] {
  return frames
    .filter((frame): frame is MetricsFrame => frame instanceof MetricsFrame)
    .flatMap((frame) => frame.data)
    .filter((data): data is STTUsageMetricsData => data instanceof STTUsageMetricsData)
    .map((data) => data.value.audioSeconds);
}

// ---------------------------------------------------------------------------
// Sarvam realtime: a fake connection
// ---------------------------------------------------------------------------

interface _FakeWebsocketOptions {
  confirm?: boolean;
  messages?: (Dict | string | Uint8Array)[];
  failSend?: boolean;
  dropOnEnd?: boolean;
}

/**
 * A Sarvam connection.
 *
 * Records what the service sends and replays what the test feeds it. Unless
 * `confirm` is false, the server confirms the session first.
 */
class _FakeWebsocket {
  state: State = State.OPEN;
  sent: string[] = [];
  failSend: boolean;
  dropOnEnd: boolean;
  sendTimeout: number | null = null;
  // `null` ends the iteration; an Error is raised to the reader.
  readonly #incoming: (string | Uint8Array | Error | null)[] = [];
  #waiter: (() => void) | null = null;

  constructor(options: _FakeWebsocketOptions = {}) {
    this.failSend = options.failSend ?? false;
    this.dropOnEnd = options.dropOnEnd ?? false;
    if (options.confirm ?? true) {
      this.feed(_SESSION_BEGIN);
    }
    this.feed(...(options.messages ?? []));
  }

  /** Queue server messages, given as dicts or as raw text or bytes. */
  feed(...messages: (Dict | string | Uint8Array)[]): void {
    for (const message of messages) {
      this.#incoming.push(
        typeof message === "string" || message instanceof Uint8Array
          ? message
          : JSON.stringify(message),
      );
    }
    this.#wake();
  }

  /** End the connection, raising `error` to the reader if given. */
  drop(error: Error | null = null): void {
    this.state = State.CLOSED;
    this.#incoming.push(error);
    this.#wake();
  }

  events(): Dict[] {
    return this.sent.map((message) => JSON.parse(message));
  }

  async send(message: string): Promise<void> {
    if (this.failSend) {
      throw new Error("socket went away");
    }
    this.sent.push(message);
    if (
      this.dropOnEnd &&
      JSON.stringify(JSON.parse(message)) === JSON.stringify({ event: "end" })
    ) {
      this.drop(new ConnectionClosedError(1006, "Abnormal closure"));
      // Let the reader see the drop before the service moves on.
      await sleep(0.05);
    }
  }

  async ping(): Promise<void> {}

  async close(): Promise<void> {
    if (this.state !== State.CLOSED) {
      this.drop();
    }
  }

  #wake(): void {
    const waiter = this.#waiter;
    this.#waiter = null;
    waiter?.();
  }

  [Symbol.asyncIterator](): AsyncIterator<string | Uint8Array> {
    return {
      next: async () => {
        while (this.#incoming.length === 0) {
          // Cancellable, as `asyncio.Queue.get()` is.
          await abortable(
            new Promise<void>((resolve) => {
              this.#waiter = resolve;
            }),
          );
        }
        const item = this.#incoming.shift() as string | Uint8Array | Error | null;
        if (item === null) return { done: true, value: undefined };
        if (item instanceof Error) throw item;
        return { done: false, value: item };
      },
    };
  }
}

function _parseQuery(url: string): Record<string, string[]> {
  const params = new URL(url).searchParams;
  const out: Record<string, string[]> = {};
  for (const key of new Set(params.keys())) {
    out[key] = params.getAll(key);
  }
  return out;
}

/** Stands in for `websocketConnect`, opening a `_FakeWebsocket` each time. */
class _FakeConnect {
  socketOptions: _FakeWebsocketOptions = {};
  error: Error | null = null;
  urls: string[] = [];
  kwargs: WebsocketConnectOptions[] = [];
  sockets: _FakeWebsocket[] = [];

  connect = async (url: string, options: WebsocketConnectOptions = {}): Promise<unknown> => {
    if (this.error) {
      throw this.error;
    }
    this.urls.push(url);
    this.kwargs.push(options);
    const websocket = new _FakeWebsocket(this.socketOptions);
    this.sockets.push(websocket);
    return websocket as unknown as WebsocketClientConnection;
  };

  query(index = 0): Record<string, string[]> {
    return _parseQuery(this.urls[index] as string);
  }
}

/** The `connect` fixture. The real module is restored after the test. */
function useConnect(options: _FakeWebsocketOptions = {}): _FakeConnect {
  const fake = new _FakeConnect();
  fake.socketOptions = options;
  mock.module("@pipedog/core/services/websocket_service", () => ({
    ...originalWebsocketServiceModule,
    websocketConnect: fake.connect,
  }));
  return fake;
}

/** The query string `service` connects to Sarvam with. */
async function _query(
  service: FrameProcessor,
  connect: _FakeConnect,
  options: { sampleRate?: number } = {},
): Promise<Record<string, string[]>> {
  await _running(service, () => {}, { sampleRate: options.sampleRate ?? 16000 });
  return connect.query();
}

function _fastReconnect(options: Dict = {}): SarvamRealtimeSTTService {
  return new SarvamRealtimeSTTService({
    apiKey: "test-key",
    reconnectBackoffMinWait: 0.01,
    reconnectBackoffMaxWait: 0.01,
    ...options,
  });
}

/** Record each time `service` fires the event `name`. */
function _countEvent(service: FrameProcessor, name: string): unknown[][] {
  const calls: unknown[][] = [];
  service.eventHandler(name, async (_service: unknown, ...args: unknown[]) => {
    calls.push(args);
  });
  return calls;
}

/** The settings store of a realtime or legacy service, untyped. */
function _settings(service: unknown): any {
  return (service as { settings: unknown }).settings;
}

/** A transcript message of the transcription socket, as the SDK's fake delivered it. */
function _legacyMessage(transcript: string, languageCode: string | null = null): Dict {
  return { type: "data", data: { transcript, language_code: languageCode } };
}

/** Deliver messages to a running legacy `service` and return its transcriptions. */
async function _transcribeMessages(
  service: SarvamSTTService,
  connect: _FakeConnect,
  ...messages: Dict[]
): Promise<TranscriptionFrame[]> {
  let frames: TranscriptionFrame[] = [];
  await _running(service, async (_, after) => {
    for (const message of messages) {
      (connect.sockets[0] as _FakeWebsocket).feed(message);
    }
    frames = await after.waitFor(TranscriptionFrame, messages.length);
  });
  return frames;
}

/** The connect fake for the legacy service, whose socket sends no `session.begin`. */
function useLegacyConnect(): _FakeConnect {
  return useConnect({ confirm: false });
}

test("test_supported_models", () => {
  // The sunset saarika:v2.5 and saaras:v2.5 models are no longer offered.
  expect(new Set(Object.keys(MODEL_CONFIGS))).toEqual(new Set(["saaras:v3", "saaras:v4"]));
});

test("test_default_model", () => {
  // Constructing without a model picks up the latest one.
  const service = new SarvamSTTService({ apiKey: "test-key" });
  expect(_settings(service).model).toBe("saaras:v4");
});

test("test_sunset_model_raises", () => {
  // A model that was removed reports what it can be replaced with.
  expect(
    () =>
      new SarvamSTTService({
        apiKey: "test-key",
        settings: new SarvamSTTService.Settings({ model: "saaras:v2.5" }),
      }),
  ).toThrow("saaras:v3, saaras:v4");
});

test("test_sarvam_vad_signals_recommend_external_strategies", () => {
  // With `vadSignals` on, Sarvam's boundaries are what drive turns.
  const service = new SarvamSTTService({
    apiKey: "test-key",
    settings: new SarvamSTTService.Settings({ model: "saaras:v3", vadSignals: true }),
  });
  const strategies = service.serviceMetadataFrame().userTurnStrategies;
  expect(strategies).toBeInstanceOf(ExternalUserTurnStrategies);
});

test("test_sarvam_without_vad_signals_recommends_no_strategies", () => {
  // Without them Sarvam proposes no turns, so the defaults stand.
  const service = new SarvamSTTService({ apiKey: "test-key" });
  expect(service.serviceMetadataFrame().userTurnStrategies).toBeNull();
});

test("test_default_configuration_leaves_language_unset", async () => {
  // No configured language and no language_code on the message -- Sarvam's own
  // "unknown" auto-detect placeholder -- leaves the frame's language unset
  // rather than guessing one.
  const connect = useLegacyConnect();
  const service = new SarvamSTTService({ apiKey: "test-key" });

  const frames = await _transcribeMessages(service, connect, _legacyMessage("Hello there"));

  expect(frames).toHaveLength(1);
  expect(frames[0]?.language).toBeNull();
});

test("test_unrecognized_language_code_leaves_language_unset", async () => {
  // An unrecognized code leaves the frame language unset and warns once.
  const connect = useLegacyConnect();
  const service = new SarvamSTTService({ apiKey: "test-key" });

  let frames: TranscriptionFrame[] = [];
  const records = await _logged(async () => {
    frames = await _transcribeMessages(
      service,
      connect,
      _legacyMessage("first", "new-IN"),
      _legacyMessage("second", "new-IN"),
    );
  });

  expect(frames[0]?.language).toBeNull();
  expect(frames[1]?.language).toBeNull();
  expect(records.filter((r) => r.message.includes("'new-IN'"))).toHaveLength(1);
});

test("test_recognized_language_code_is_mapped", async () => {
  // A language_code the table does have an entry for still resolves normally.
  const connect = useLegacyConnect();
  const service = new SarvamSTTService({ apiKey: "test-key" });

  const frames = await _transcribeMessages(service, connect, _legacyMessage("नमस्ते", "hi-IN"));

  expect(frames[0]?.language).toBe(Language.HI_IN);
});

describe("test_previously_missing_codes_now_map", () => {
  // Supported Sarvam locale codes resolve to exact Language members.
  test.each([
    ["ur-IN", Language.UR_IN],
    ["mai-IN", Language.MAI_IN],
    ["sd-IN", Language.SD_IN],
    ["kok-IN", Language.KOK_IN],
    ["ne-IN", Language.NE_IN],
    ["ks-IN", Language.KS_IN],
    ["sa-IN", Language.SA_IN],
    ["sat-IN", Language.SAT_IN],
    ["mni-IN", Language.MNI_IN],
    ["brx-IN", Language.BRX_IN],
    ["doi-IN", Language.DOI_IN],
  ])("%s", async (languageCode, language) => {
    const connect = useLegacyConnect();
    const service = new SarvamSTTService({ apiKey: "test-key" });
    expect(languageCode).toBe(language);

    const frames = await _transcribeMessages(
      service,
      connect,
      _legacyMessage("text", languageCode),
    );

    expect(frames[0]?.language).toBe(language);
  });
});

test("test_configured_language_is_used_when_message_has_none", async () => {
  // An explicitly configured language is honored when the message carries none.
  const connect = useLegacyConnect();
  const service = new SarvamSTTService({
    apiKey: "test-key",
    settings: new SarvamSTTService.Settings({ language: Language.EN_IN }),
  });

  const frames = await _transcribeMessages(service, connect, _legacyMessage("hello"));

  expect(frames[0]?.language).toBe(Language.EN_IN);
});

describe("test_base_language_settings_use_sarvam_locale_codes", () => {
  test.each([
    [Language.HI, "hi-IN", "hi-IN"],
    [Language.OR, "od-IN", "or-IN"],
    [Language.NE, "ne-IN", "ne-IN"],
    [Language.SA, "sa-IN", "sa-IN"],
    [Language.KOK, "kok-IN", "kok-IN"],
    [Language.MAI, "mai-IN", "mai-IN"],
    [Language.SD, "sd-IN", "sd-IN"],
    [Language.UR, "ur-IN", "ur-IN"],
  ])("%s", async (language, legacyCode, realtimeCode) => {
    const connect = useConnect();
    const legacy = new SarvamSTTService({
      apiKey: "test-key",
      settings: new SarvamSTTService.Settings({ language }),
    });
    const realtime = new SarvamRealtimeSTTService({
      apiKey: "test-key",
      settings: new SarvamRealtimeSTTService.Settings({ language }),
    });

    await _running(legacy);

    expect(connect.query(0)["language-code"]).toEqual([legacyCode]);
    // The legacy service's connection came first.
    await _running(realtime);
    expect(connect.query(1).language_code).toEqual([realtimeCode]);
  });
});

test("test_realtime_unrecognized_language_is_passed_through", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({
    apiKey: "test-key",
    settings: new SarvamRealtimeSTTService.Settings({ language: "new-IN" }),
  });

  await _running(service, async () => {
    await _send(
      service,
      new STTUpdateSettingsFrame({ delta: new STTSettings({ language: "next-IN" }) }),
    );

    expect((connect.sockets[0] as _FakeWebsocket).events()).toEqual([
      { event: "config.update", language_code: "next-IN" },
    ]);
  });
  expect(connect.query().language_code).toEqual(["new-IN"]);
  expect(_settings(service).language).toBe("next-IN");
});

test("test_realtime_raw_language_through_pipeline_and_websocket", async () => {
  const queries: Record<string, string[]>[] = [];
  const messages: Dict[] = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, srv) {
      queries.push(_parseQuery(request.url));
      if (srv.upgrade(request)) return undefined;
      return new Response("upgrade failed", { status: 400 });
    },
    websocket: {
      message(_ws, raw) {
        messages.push(JSON.parse(String(raw)));
      },
    },
  });
  let service: SarvamRealtimeSTTService;
  try {
    service = new SarvamRealtimeSTTService({
      apiKey: "test-key",
      baseUrl: `ws://127.0.0.1:${server.port}/speech-to-text/realtime`,
      settings: new SarvamRealtimeSTTService.Settings({ language: "ne-IN" }),
    });
    await runTest(service, {
      framesToSend: [
        new STTUpdateSettingsFrame({ delta: new STTSettings({ language: "ks-IN" }) }),
        new STTUpdateSettingsFrame({ delta: new STTSettings({ language: null }) }),
        new STTUpdateSettingsFrame({ delta: new STTSettings({ language: "new-IN" }) }),
      ],
    });
    await sleep(0.05);
  } finally {
    await server.stop(true);
  }

  expect(queries[0]?.language_code).toEqual(["ne-IN"]);
  expect(messages.filter((message) => message.event === "config.update")).toEqual([
    { event: "config.update", language_code: "ks-IN" },
    { event: "config.update", language_code: "auto" },
    { event: "config.update", language_code: "new-IN" },
  ]);
  expect(_settings(service).language).toBe("new-IN");
});

describe("test_settings_fields_cannot_be_constructor_kwargs", () => {
  test.each([
    ["streamType", "balanced"],
    ["mode", "translate"],
  ])("%s", (field, value) => {
    expect(
      () => new SarvamRealtimeSTTService({ apiKey: "test-key", [field]: value } as any),
    ).toThrow("settings:");
    expect(
      () => new SarvamRealtimeSTTService({ apiKey: "test-key", [field]: value } as any),
    ).toThrow(TypeError);
  });
});

test("test_settings_values_are_applied_via_settings", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({
    apiKey: "test-key",
    settings: new SarvamRealtimeSTTService.Settings({
      streamType: "balanced",
      mode: "translate",
    }),
  });

  const query = await _query(service, connect);

  expect(query.stream_type).toEqual(["balanced"]);
  expect(query.mode).toEqual(["translate"]);
});

test("test_connection_only_values_are_applied_via_constructor_arguments", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({
    apiKey: "test-key",
    sampleRate: 8000,
    returnTimestamps: true,
    prefixPaddingMs: 200,
  });

  const query = await _query(service, connect);

  expect(query.sample_rate).toEqual(["8000"]);
  expect(query.return_timestamps).toEqual(["true"]);
  expect(query.prefix_padding_ms).toEqual(["200"]);
});

test("test_default_url_uses_realtime_contract_params", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  const query = await _query(service, connect);

  expect(connect.urls[0]?.startsWith("wss://api.sarvam.ai/speech-to-text-realtime/ws?")).toBe(true);
  expect(query.language_code).toEqual(["en-IN"]);
  expect(query.stream_type).toEqual(["balanced"]);
  expect(query.endpointing).toEqual(["vad"]);
  expect(query.encoding).toEqual(["linear16"]);
  expect(query.sample_rate).toEqual(["16000"]);
  expect(query.model).toEqual(["saaras:v4"]);
  expect(query.mode).toEqual(["transcribe"]);
  expect(query.return_timestamps).toEqual(["false"]);
});

test("test_settings_allow_beta_realtime_model", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({
    apiKey: "test-key",
    settings: new SarvamRealtimeSTTService.Settings({ model: "saaras:v3-realtime" }),
  });

  const query = await _query(service, connect);

  expect(query.model).toEqual(["saaras:v3-realtime"]);
});

test("test_validation_accepts_auto_language_and_modes", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({
    apiKey: "test-key",
    settings: new SarvamRealtimeSTTService.Settings({
      language: null,
      mode: "translate",
      threshold: 0.4,
      silenceDurationMs: 700,
    }),
  });

  const query = await _query(service, connect);

  expect(query.language_code).toEqual(["auto"]);
  expect(query.mode).toEqual(["translate"]);
  expect(query.threshold).toEqual(["0.4"]);
  expect(query.silence_duration_ms).toEqual(["700"]);
});

test("test_string_language_setting_does_not_use_enum_converter", async () => {
  const connect = useConnect();
  const spy = spyOn(SarvamRealtimeSTTService.prototype, "languageToServiceLanguage");
  try {
    const service = new SarvamRealtimeSTTService({
      apiKey: "test-key",
      settings: new SarvamRealtimeSTTService.Settings({ language: "hi-IN" }),
    });

    expect((await _query(service, connect)).language_code).toEqual(["hi-IN"]);
    // Resolved through the enum path rather than forwarded as a raw string.
    expect(spy.mock.calls.map((call) => call[0])).toContain(Language.HI_IN);
  } finally {
    spy.mockRestore();
  }
});

test("test_invalid_realtime_settings_raise", () => {
  // Only the settings this integration itself depends on are checked here.
  expect(
    () =>
      new SarvamRealtimeSTTService({
        apiKey: "test-key",
        settings: new SarvamRealtimeSTTService.Settings({ model: "saaras:v3" }),
      }),
  ).toThrow();
});

test("test_unusable_sample_rate_raises", () => {
  // The audio path has to produce this rate, so it can't wait for the wire.
  expect(() => new SarvamRealtimeSTTService({ apiKey: "test-key", sampleRate: 44100 })).toThrow(
    "44100",
  );
});

describe("test_sarvam_vocabulary_is_left_to_the_server", () => {
  // Sarvam rejects these on the wire, and the rejection reaches the app.
  //
  // Repeating its vocabulary here would block values Sarvam adds later, so
  // construction has to accept anything it does not itself depend on.
  test.each([
    ["language fr-FR", () => new SarvamRealtimeSTTService.Settings({ language: "fr-FR" })],
    [
      "stream_type slow",
      () => new SarvamRealtimeSTTService.Settings({ streamType: "slow" as any }),
    ],
    ["mode sing", () => new SarvamRealtimeSTTService.Settings({ mode: "sing" as any })],
    ["threshold 1.1", () => new SarvamRealtimeSTTService.Settings({ threshold: 1.1 })],
  ])("%s", (_name, makeSettings) => {
    new SarvamRealtimeSTTService({ apiKey: "test-key", settings: makeSettings() });
  });
});

test("test_endpointing_is_not_a_setting", () => {
  // The mode picks the turn strategies, which are announced once at startup.
  //
  // Leaving it out of `Settings` is what makes a mid-session switch -- which the
  // user aggregator would never see -- impossible to express.
  // @ts-expect-error `endpointing` is not a settings option.
  const settings = new SarvamRealtimeSTTService.Settings({ endpointing: "manual" });
  expect("endpointing" in settings).toBe(false);
});

test("test_connect_uses_subscription_key_and_user_agent", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key", wsCloseTimeout: 0.25 });

  await _running(service);

  expect(connect.urls[0]?.startsWith("wss://api.sarvam.ai/speech-to-text-realtime/ws?")).toBe(true);
  expect(connect.kwargs[0]?.additionalHeaders).toEqual({
    "API-SUBSCRIPTION-KEY": "test-key",
    "User-Agent": _USER_AGENT,
  });
  // Routed through the base helper, so teardown uses the service's close
  // timeout rather than the library's much longer default.
  expect(connect.kwargs[0]?.closeTimeout).toBe(0.25);
});

test("test_failed_connect_leaves_the_service_usable", async () => {
  // A socket that never opened can still be opened on a later attempt.
  //
  // `_tryReconnect` skips a service that has stopped being usable, so
  // reporting the failure as permanent would bar the retry that could fix it.
  const connect = useConnect();
  connect.error = new Error("no route to host");
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  let errors: ErrorFrame[] = [];
  await _running(service, (before) => {
    expect(service.isUsable).toBe(true);
    errors = before.of(ErrorFrame);
  });

  expect(connect.sockets).toEqual([]);
  expect(errors.some((error) => error.error.includes("no route to host"))).toBe(true);
});

describe("test_client_sends_50ms_chunks_regardless_of_stream_type", () => {
  test.each(["fast", "balanced", "simulated"] as const)("%s", async (streamType) => {
    const connect = useConnect();
    const service = new SarvamRealtimeSTTService({
      apiKey: "test-key",
      settings: new SarvamRealtimeSTTService.Settings({ streamType }),
    });

    const audio = (data: Uint8Array) =>
      new InputAudioRawFrame({ audio: data, sampleRate: 16000, numChannels: 1 });

    await _running(service, async () => {
      const websocket = connect.sockets[0] as _FakeWebsocket;

      // 16 kHz linear16 => 1600 bytes per 50 ms.
      await _send(service, audio(new Uint8Array(800).fill(1)));
      expect(websocket.sent).toEqual([]);

      await _send(service, audio(new Uint8Array(800).fill(2)));

      const expectedAudio = new Uint8Array(1600);
      expectedAudio.fill(1, 0, 800);
      expectedAudio.fill(2, 800);
      expect(websocket.sent).toEqual([
        pyJsonDumps({ event: "audio_input", audio: bytesToBase64(expectedAudio) }),
      ]);
    });
  });
});

test("test_manual_endpointing_sends_speech_boundaries", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key", endpointing: "manual" });

  await _running(service, async () => {
    await _send(service, new VADUserStartedSpeakingFrame(), new VADUserStoppedSpeakingFrame());

    expect((connect.sockets[0] as _FakeWebsocket).sent).toEqual([
      pyJsonDumps({ event: "speech_start" }),
      pyJsonDumps({ event: "speech_end" }),
    ]);
  });
});

test("test_manual_endpointing_flushes_buffered_audio_before_speech_end", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key", endpointing: "manual" });

  await _running(service, async () => {
    const websocket = connect.sockets[0] as _FakeWebsocket;

    // Less than one 50 ms chunk, so it stays buffered until the turn ends.
    await _send(
      service,
      new InputAudioRawFrame({
        audio: new Uint8Array(400).fill(1),
        sampleRate: 16000,
        numChannels: 1,
      }),
    );
    expect(websocket.sent).toEqual([]);

    await _send(service, new VADUserStoppedSpeakingFrame());

    expect(websocket.sent).toEqual([
      pyJsonDumps({ event: "audio_input", audio: bytesToBase64(new Uint8Array(400).fill(1)) }),
      pyJsonDumps({ event: "speech_end" }),
    ]);

    // The flushed audio left the buffer, so the next turn end sends none.
    await _send(service, new VADUserStoppedSpeakingFrame());
    expect(websocket.sent.slice(2)).toEqual([pyJsonDumps({ event: "speech_end" })]);
  });
});

test("test_partial_transcript_emits_interim_frame", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  let interims: InterimTranscriptionFrame[] = [];
  await _running(service, async (_, after) => {
    (connect.sockets[0] as _FakeWebsocket).feed(
      { event: "transcript.partial", text: "" },
      { event: "transcript.partial", utterance_idx: 7, text: "हेलो", language: "hi" },
    );
    interims = await after.waitFor(InterimTranscriptionFrame);
  });

  expect(interims).toHaveLength(1);
  expect(interims[0]?.text).toBe("हेलो");
  expect(interims[0]?.language).toBe(Language.HI_IN);
  expect(_result(interims[0]).utterance_idx).toBe(7);
  expect(_result(interims[0]).language).toBe("hi");
});

/** The `result` of a transcription frame. */
function _result(frame: { result?: unknown } | undefined): Dict {
  return (frame?.result ?? {}) as Dict;
}

function _speechBoundaries(frames: Frame[]): unknown[] {
  return frames
    .filter(
      (frame) =>
        frame instanceof ProposedUserStartedSpeakingFrame ||
        frame instanceof ProposedUserStoppedSpeakingFrame,
    )
    .map((frame) => frame.constructor);
}

test("test_speech_end_emits_eos_before_delayed_final", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  let frames: Frame[] = [];
  await _running(service, async (_, after) => {
    await _sendAudio(service, 1.25);
    (connect.sockets[0] as _FakeWebsocket).feed(
      { event: "vad.speech_start", utterance_idx: 3 },
      { event: "vad.speech_end", utterance_idx: 3 },
      { event: "transcript.final", utterance_idx: 3, text: "हेलो।" },
    );
    await after.waitFor(TranscriptionFrame);
    frames = [...after.frames];
  });

  expect(_speechBoundaries(frames)).toEqual([
    ProposedUserStartedSpeakingFrame,
    ProposedUserStoppedSpeakingFrame,
  ]);
  const transcripts = frames.filter(
    (f) => f instanceof InterimTranscriptionFrame || f instanceof TranscriptionFrame,
  ) as TranscriptionFrame[];
  expect(transcripts).toHaveLength(1);
  expect(transcripts[0]).toBeInstanceOf(TranscriptionFrame);
  expect(transcripts[0]?.text).toBe("हेलो।");
  expect(_result(transcripts[0]).speech_end_audio_position_s).toBe(1.25);
});

test("test_duplicate_speech_end_does_not_emit_duplicate_eos", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  let frames: Frame[] = [];
  await _running(service, async (_, after) => {
    (connect.sockets[0] as _FakeWebsocket).feed(
      { event: "vad.speech_start", utterance_idx: 1 },
      { event: "vad.speech_end", utterance_idx: 1 },
      { event: "vad.speech_end", utterance_idx: 1 },
      { event: "transcript.final", text: "done" },
    );
    await after.waitFor(TranscriptionFrame);
    frames = [...after.frames];
  });

  expect(_speechBoundaries(frames)).toEqual([
    ProposedUserStartedSpeakingFrame,
    ProposedUserStoppedSpeakingFrame,
  ]);
});

test("test_post_eos_partial_is_interim_without_changing_eos_timing", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  let frames: Frame[] = [];
  await _running(service, async (_, after) => {
    await _sendAudio(service, 2.0);
    (connect.sockets[0] as _FakeWebsocket).feed(
      { event: "vad.speech_start", utterance_idx: 2 },
      { event: "vad.speech_end", utterance_idx: 2 },
      { event: "transcript.partial", utterance_idx: 2, text: "हेल" },
      { event: "transcript.final", utterance_idx: 2, text: "हेलो।" },
    );
    await after.waitFor(TranscriptionFrame);
    frames = [...after.frames];
  });

  expect(_speechBoundaries(frames)).toEqual([
    ProposedUserStartedSpeakingFrame,
    ProposedUserStoppedSpeakingFrame,
  ]);
  const transcripts = frames.filter(
    (f) => f instanceof InterimTranscriptionFrame || f instanceof TranscriptionFrame,
  ) as TranscriptionFrame[];
  expect(transcripts.map((frame) => frame.constructor)).toEqual([
    InterimTranscriptionFrame,
    TranscriptionFrame,
  ]);
  expect(_result(transcripts.at(-1)).speech_end_audio_position_s).toBe(2.0);
});

test("test_config_updated_and_pong_are_noops", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  let frames: Frame[] = [];
  await _running(service, async (_, after) => {
    const start = after.frames.length;
    (connect.sockets[0] as _FakeWebsocket).feed(
      { event: "config.updated", applied: ["language_code"] },
      { event: "pong" },
      { event: "transcript.partial", text: "marker" },
    );
    await after.waitFor(InterimTranscriptionFrame);
    frames = after.frames.slice(start);
  });

  expect(frames.map((frame) => frame.constructor)).toEqual([InterimTranscriptionFrame]);
});

test("test_nonfatal_error_emits_raw_payload", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  let errors: ErrorFrame[] = [];
  await _running(service, async (before) => {
    (connect.sockets[0] as _FakeWebsocket).feed({
      event: "error",
      code: "transient_warning",
      message: "retrying",
      is_fatal: false,
    });
    errors = await before.waitFor(ErrorFrame);
  });

  expect(errors[0]?.error).toBe(
    'Sarvam realtime STT error: {"event": "error", "code": "transient_warning", ' +
      '"message": "retrying", "is_fatal": false}',
  );
  expect(errors[0]?.exception).toBeNull();
  // `ErrorFrame.fatal` is deprecated upstream and not ported.
});

test("test_sarvam_error_reaches_rtvi_client", async () => {
  const payload = {
    event: "error",
    code: "transient_warning",
    message: "retrying",
    is_fatal: false,
    diagnostic: { attempt: 2 },
  };
  useConnect({ messages: [payload] });
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  const [down] = await runTest(new Pipeline([new RTVIProcessor(), service]), {
    framesToSend: [new SleepFrame({ sleep: 0.1 })],
  });

  const clientMessages = down
    .filter((frame): frame is OutputTransportMessageUrgentFrame => {
      return (
        frame instanceof OutputTransportMessageUrgentFrame &&
        (frame.message as Dict).type === "error"
      );
    })
    .map((frame) => frame.message);
  const expected = new RTVI.Error({
    data: new RTVI.ErrorData({
      error:
        'Sarvam realtime STT error: {"event": "error", ' +
        '"code": "transient_warning", "message": "retrying", ' +
        '"is_fatal": false, "diagnostic": {"attempt": 2}}',
      fatal: false,
    }),
  });
  expect(clientMessages).toEqual([expected.modelDump({ excludeNone: true })]);
});

test("test_session_begin_logs_request_id_at_info", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });
  const expected = `${service} Sarvam realtime session.begin request_id=test-request`;

  const records = await _logged(async (collected) => {
    await _running(service, async () => {
      await _until(() => collected.some((r) => r.message === expected));
    });
  }, "DEBUG");
  expect(connect.sockets).toHaveLength(1);

  const matching = records.filter((r) => r.message === expected);
  expect(matching).toHaveLength(1);
  expect(matching[0]?.level).toBe("INFO");
  expect(records.filter((r) => r.level === "DEBUG" && r.message.includes("session.begin"))).toEqual(
    [],
  );
});

test("test_config_update_sends_without_reconnect", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  await _running(service, async () => {
    await service.updateConfig({
      language_code: "auto",
      mode: "translate",
      prompt: "prefer glossary",
    });

    expect((connect.sockets[0] as _FakeWebsocket).sent).toEqual([
      pyJsonDumps({
        event: "config.update",
        language_code: "auto",
        mode: "translate",
        prompt: "prefer glossary",
      }),
    ]);
  });
  expect(connect.sockets).toHaveLength(1);
});

test("test_update_config_rejects_a_field_sarvam_has_no_setting_for", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  await _running(service, async () => {
    await expect(service.updateConfig({ langauge_code: "hi-IN" })).rejects.toThrow("langauge_code");

    expect((connect.sockets[0] as _FakeWebsocket).sent).toEqual([]);
  });
});

describe("test_connection_only_fields_rejected_by_update_config", () => {
  // Connection-time values are constructor arguments, so `Settings` has none.
  //
  // That leaves nothing for a `config.update` to carry them in, which is what
  // keeps them from reaching a stream that cannot apply them.
  test.each([
    ["sample_rate", "sampleRate", 8000],
    ["return_timestamps", "returnTimestamps", true],
    ["prefix_padding_ms", "prefixPaddingMs", 200],
    ["endpointing", "endpointing", "manual"],
  ])("%s", async (field, settingsName, value) => {
    const connect = useConnect();
    expect(Object.keys(new SarvamRealtimeSTTSettings())).not.toContain(settingsName);

    const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

    await _running(service, async () => {
      await expect(service.updateConfig({ [field]: value })).rejects.toThrow(field);

      expect((connect.sockets[0] as _FakeWebsocket).sent).toEqual([]);
    });
  });
});

function _update(delta: STTSettings): STTUpdateSettingsFrame {
  return new STTUpdateSettingsFrame({ delta });
}

test("test_update_config_keeps_the_settings_store_in_step", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  await _running(service, async () => {
    const websocket = connect.sockets[0] as _FakeWebsocket;
    await service.updateConfig({ mode: "translate" });
    expect(_settings(service).mode).toBe("translate");

    // Without the write-back this diffs against a stale "transcribe" and sends
    // nothing, stranding the server in translate mode.
    websocket.sent.length = 0;
    await _send(service, _update(new SarvamRealtimeSTTService.Settings({ mode: "transcribe" })));

    expect(websocket.sent).toEqual([pyJsonDumps({ event: "config.update", mode: "transcribe" })]);
  });
  expect(_settings(service).mode).toBe("transcribe");
});

test("test_stream_type_change_is_left_to_the_server", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({
    apiKey: "test-key",
    settings: new SarvamRealtimeSTTService.Settings({ streamType: "simulated" }),
  });

  await _running(service, async () => {
    await _send(service, _update(new SarvamRealtimeSTTService.Settings({ streamType: "fast" })));

    expect((connect.sockets[0] as _FakeWebsocket).sent).toEqual([
      pyJsonDumps({ event: "config.update", stream_type: "fast" }),
    ]);
  });
  expect(_settings(service).streamType).toBe("fast");
});

test("test_language_delta_is_sent_as_language_code", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  await _running(service, async () => {
    await _send(
      service,
      _update(new SarvamRealtimeSTTService.Settings({ language: Language.HI_IN })),
    );

    expect((connect.sockets[0] as _FakeWebsocket).sent).toEqual([
      pyJsonDumps({ event: "config.update", language_code: "hi-IN" }),
    ]);
  });
  expect(_settings(service).language).toBe("hi-IN");
});

test("test_base_settings_delta_still_derives_a_language_code", async () => {
  // `STTUpdateSettingsFrame({ delta: new STTSettings(...) })` carries no Sarvam fields.
  //
  // Widening the delta is what lets a caller who never imports the Sarvam
  // settings change the language and have it reach the server.
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  await _running(service, async () => {
    await _send(service, _update(new STTSettings({ language: Language.HI_IN })));

    expect((connect.sockets[0] as _FakeWebsocket).sent).toEqual([
      pyJsonDumps({ event: "config.update", language_code: "hi-IN" }),
    ]);
  });
  expect(_settings(service).language).toBe("hi-IN");
});

test("test_sample_rate_defaults_to_the_pipeline_rate", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  expect((await _query(service, connect, { sampleRate: 8000 })).sample_rate).toEqual(["8000"]);
  expect(service.sampleRate).toBe(8000);
});

test("test_explicit_sample_rate_pins_the_rate", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key", sampleRate: 8000 });

  expect((await _query(service, connect, { sampleRate: 16000 })).sample_rate).toEqual(["8000"]);
  expect(service.sampleRate).toBe(8000);
});

test("test_unsupported_resolved_sample_rate_reports_and_skips_connect", async () => {
  // An unusable pipeline rate has to surface as an error frame.
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  let errors: ErrorFrame[] = [];
  await _running(
    service,
    (before) => {
      errors = before.of(ErrorFrame);
    },
    { sampleRate: 44100 },
  );

  expect(errors).toHaveLength(1);
  expect(errors[0]?.error).toContain("sample_rate");
  // `ErrorFrame.fatal` is deprecated upstream and not ported, so there is no
  // `fatal` to check; the error is non-fatal by construction.
  // Permanent, since the rate holds for the session: the service loses its
  // usability so the switcher stops handing it audio.
  expect(errors[0]?.category).toBe(ErrorCategory.INVALID_REQUEST);
  expect(errors[0]?.category?.isPermanent).toBe(true);
  expect(connect.urls).toEqual([]);
});

test("test_unsupported_resolved_sample_rate_costs_the_service_its_usability", async () => {
  // The verdict has to reach `isUsable`, which is what a switcher reads.
  useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  await _running(service, () => {}, { sampleRate: 44100 });

  expect(service.isUsable).toBe(false);
});

test("test_keepalive_uses_the_ping_event", async () => {
  // Sarvam's socket only accepts JSON events.
  //
  // The inherited keepalive writes raw PCM, which this endpoint rejects.
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({
    apiKey: "test-key",
    keepaliveTimeout: 0.05,
    keepaliveInterval: 0.02,
  });

  let websocket: _FakeWebsocket;
  await _running(service, async () => {
    websocket = connect.sockets[0] as _FakeWebsocket;
    await _until(() => websocket.sent.length > 0);
  });

  expect(websocket!.sent[0]).toBe(pyJsonDumps({ event: "ping" }));
  expect(websocket!.sent.every((message) => typeof message === "string")).toBe(true);
});

describe("test_final_transcript_reports_usage", () => {
  // Usage is a per-utterance billing event.
  //
  // Leaving it to the teardown flush reports one lump sum, and a cancelled
  // session reports nothing at all.
  test.each(["hello", "   "])("%p", async (finalText) => {
    const connect = useConnect();
    const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

    await _running(
      service,
      async (_, after) => {
        await _sendAudio(service, 2.5);
        const websocket = connect.sockets[0] as _FakeWebsocket;
        websocket.feed({ event: "transcript.final", text: finalText });
        await _until(() => _usageSeconds(after.frames).length > 0);
        expect(_usageSeconds(after.frames)).toEqual([expect.closeTo(2.5, 5)]);

        // The usage was reported once, so the next final has none left to report.
        websocket.feed({ event: "transcript.final", text: "marker" });
        await after.waitFor(TranscriptionFrame, finalText.trim() ? 2 : 1);
        expect(_usageSeconds(after.frames)).toEqual([expect.closeTo(2.5, 5)]);
      },
      { enableUsageMetrics: true },
    );
  });
});

test("test_provider_vad_events_are_ignored_under_manual_endpointing", async () => {
  // The pipeline owns turn boundaries in manual mode.
  //
  // Acting on server VAD telemetry too would give the aggregator two competing
  // sets of boundaries for the same utterance.
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key", endpointing: "manual" });

  let frames: Frame[] = [];
  await _running(service, async (_, after) => {
    (connect.sockets[0] as _FakeWebsocket).feed(
      { event: "vad.speech_start" },
      { event: "vad.speech_end" },
      { event: "transcript.partial", text: "marker" },
    );
    await after.waitFor(InterimTranscriptionFrame);
    frames = [...after.frames];
  });

  expect(_speechBoundaries(frames)).toEqual([]);
});

test("test_vad_params_are_omitted_for_manual_endpointing", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({
    apiKey: "test-key",
    endpointing: "manual",
    prefixPaddingMs: 200,
    settings: new SarvamRealtimeSTTService.Settings({
      threshold: 0.4,
      silenceDurationMs: 700,
      minSpeechDurationMs: 120,
    }),
  });

  const query = await _query(service, connect);

  for (const param of [
    "threshold",
    "silence_duration_ms",
    "min_speech_duration_ms",
    "prefix_padding_ms",
  ]) {
    expect(param in query).toBe(false);
  }
});

describe("test_speech_cycle_emits_no_processing_metrics", () => {
  // A processing window anchored to the speech boundary measures nothing useful.
  //
  // It would time how long the user talked, and the interruption raised on
  // speech start closes it immediately anyway.
  test.each(["hello", "   "])("%p", async (finalText) => {
    const connect = useConnect();
    const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

    let frames: Frame[] = [];
    await _running(
      service,
      async (_, after) => {
        (connect.sockets[0] as _FakeWebsocket).feed(
          { event: "vad.speech_start" },
          { event: "vad.speech_end" },
          { event: "transcript.final", text: finalText },
          { event: "transcript.partial", text: "marker" },
        );
        await after.waitFor(InterimTranscriptionFrame);
        frames = [...after.frames];
      },
      { enableMetrics: true },
    );

    expect(
      frames
        .filter((frame): frame is MetricsFrame => frame instanceof MetricsFrame)
        .flatMap((frame) => frame.data)
        .filter((data) => data instanceof ProcessingMetricsData),
    ).toEqual([]);
  });
});

function _ttfbValues(frames: Frame[]): number[] {
  return frames
    .filter((frame): frame is MetricsFrame => frame instanceof MetricsFrame)
    .flatMap((frame) => frame.data)
    .filter((data): data is TTFBMetricsData => data instanceof TTFBMetricsData)
    .map((data) => data.value);
}

test("test_ttfb_is_anchored_to_the_vad_stop_frame", async () => {
  // TTFB has to run from the real end of speech, like every other STT service.
  //
  // Sarvam's own `vad.speech_end` only arrives once the server's silence window
  // has elapsed, so timing from it would report a shorter interval than the
  // rest of the services do. The VAD frame carries the stop delay needed to
  // place the actual boundary.
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  let values: number[] = [];
  await _running(
    service,
    async (_, after) => {
      const websocket = connect.sockets[0] as _FakeWebsocket;

      // The provider boundary alone must not start the measurement.
      websocket.feed(
        { event: "vad.speech_start" },
        { event: "vad.speech_end" },
        { event: "transcript.final", text: "first" },
      );
      await after.waitFor(TranscriptionFrame);
      expect(_ttfbValues(after.frames)).toEqual([]);

      // The user stopped 0.2 s before the VAD decided, one second ago.
      await _send(
        service,
        new VADUserStoppedSpeakingFrame({ stopSecs: 0.2, timestamp: Date.now() / 1000 - 1 }),
      );
      websocket.feed({ event: "transcript.final", text: "second" });
      await after.waitFor(TranscriptionFrame, 2);
      values = _ttfbValues(after.frames);
    },
    { enableMetrics: true },
  );

  expect(values).toHaveLength(1);
  expect(values[0]).toBeGreaterThanOrEqual(1.2);
  expect(values[0]).toBeLessThan(2.0);
});

test("test_session_end_mid_utterance_completes_the_turn", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  let frames: Frame[] = [];
  await _running(service, async (_, after) => {
    (connect.sockets[0] as _FakeWebsocket).feed(
      { event: "vad.speech_start" },
      { event: "session.end", audio_duration_s: 1.0 },
    );
    await after.waitFor(ProposedUserStoppedSpeakingFrame);
    frames = [...after.frames];
  });

  expect(_speechBoundaries(frames)).toEqual([
    ProposedUserStartedSpeakingFrame,
    ProposedUserStoppedSpeakingFrame,
  ]);
});

test("test_socket_drop_mid_utterance_completes_the_turn", async () => {
  // A dropped socket must still close the turn.
  //
  // With reconnection off, the boundary can never arrive on its own and
  // external turn aggregation would wait on it forever.
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key", reconnectOnError: false });

  let frames: Frame[] = [];
  await _running(service, async (_, after) => {
    // The socket dies after speech starts, with no matching `vad.speech_end`.
    const websocket = connect.sockets[0] as _FakeWebsocket;
    websocket.feed({ event: "vad.speech_start" });
    websocket.drop();
    await after.waitFor(ProposedUserStoppedSpeakingFrame);
    frames = [...after.frames];
  });

  expect(_speechBoundaries(frames)).toEqual([
    ProposedUserStartedSpeakingFrame,
    ProposedUserStoppedSpeakingFrame,
  ]);
});

test("test_disconnect_tolerates_socket_closing_during_flush", async () => {
  const connect = useConnect({ failSend: true });
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  await _running(service, async (before) => {
    // Less than one chunk, so it is only sent by the flush on disconnect.
    await _send(
      service,
      new InputAudioRawFrame({
        audio: new Uint8Array(400).fill(1),
        sampleRate: 16000,
        numChannels: 1,
      }),
      new EndFrame(),
    );

    expect((connect.sockets[0] as _FakeWebsocket).state).toBe(State.CLOSED);
    expect(before.of(ErrorFrame).some((error) => error.error.includes("flush failed"))).toBe(true);
  });
});

test("test_confidence_defaults_to_one_when_not_numeric", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  let transcripts: (InterimTranscriptionFrame | TranscriptionFrame)[] = [];
  await _running(service, async (_, after) => {
    (connect.sockets[0] as _FakeWebsocket).feed(
      { event: "transcript.partial", text: "hi" },
      { event: "transcript.final", text: "hi", confidence: 0.42 },
    );
    await after.waitFor(TranscriptionFrame);
    transcripts = after.of(InterimTranscriptionFrame, TranscriptionFrame);
  });

  expect(_result(transcripts[0]).confidence).toBe(1.0);
  expect(_result(transcripts[1]).confidence).toBe(0.42);
});

describe("test_deprecated_language_code_sets_language", () => {
  // `Settings.language_code` is deprecated upstream and not ported.
  test.skip("hi-IN", () => {});
  test.skip("auto", () => {});
});

test.skip("test_deprecated_language_code_delta_is_sent_as_language", () => {
  // `Settings.language_code` is deprecated upstream and not ported.
});

test("test_service_metadata_recommends_external_turn_strategies_in_vad_mode", () => {
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });
  const frame = service.serviceMetadataFrame();
  expect(frame.userTurnStrategies).toBeInstanceOf(ExternalUserTurnStrategies);
});

describe("test_should_interrupt_reaches_the_turn_strategies", () => {
  // The strategies own the interruption, so the setting has to travel to them.
  //
  // Keeping it in the service would leave a pipeline that pins its own
  // `ExternalUserTurnStrategies` interrupting regardless.
  test.each([true, false])("%p", (shouldInterrupt) => {
    const service = new SarvamRealtimeSTTService({ apiKey: "test-key", shouldInterrupt });
    const strategies = service.serviceMetadataFrame().userTurnStrategies;
    expect(strategies).toBeInstanceOf(ExternalUserTurnStrategies);
    expect((strategies as ExternalUserTurnStrategies).enableInterruptions).toBe(shouldInterrupt);
  });
});

test("test_service_metadata_leaves_turn_strategies_unset_in_manual_mode", () => {
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key", endpointing: "manual" });
  const frame = service.serviceMetadataFrame();
  expect(frame.userTurnStrategies).toBeNull();
});

describe("test_reconnect_on_error_defaults_on_and_can_be_turned_off", () => {
  test.each([
    [{}, true],
    [{ reconnectOnError: false }, false],
  ])("%p", async (options, reconnects) => {
    const connect = useConnect();
    const service = _fastReconnect(options);

    await _running(service, async () => {
      (connect.sockets[0] as _FakeWebsocket).drop();
      if (reconnects) {
        await _until(() => connect.sockets.length === 2);
      } else {
        await _until(() => !service.isUsable);
      }
    });

    expect(connect.sockets).toHaveLength(reconnects ? 2 : 1);
  });
});

describe("test_receive_errors_are_reported_without_reconnect", () => {
  test.each([
    ["ConnectionClosedError", () => new ConnectionClosedError(1006, "Abnormal closure")],
    ["RuntimeError", () => new Error("unexpected receive failure")],
  ])("%s", async (_name, makeError) => {
    const connect = useConnect();
    const service = new SarvamRealtimeSTTService({ apiKey: "test-key", reconnectOnError: false });
    const connectionErrors = _countEvent(service, "on_connection_error");

    await _running(service, async () => {
      (connect.sockets[0] as _FakeWebsocket).drop(makeError());
      // With reconnection off, a dropped socket ends transcription for the
      // session and a switcher has to stop handing this service audio.
      await _until(() => !service.isUsable);
      await _until(() => connectionErrors.length > 0);
    });

    expect(connect.sockets).toHaveLength(1);
    expect(connectionErrors).toHaveLength(1);
  });
});

test("test_intentional_disconnect_leaves_the_service_usable", async () => {
  // Teardown ends the same loop, and must not be read as a failure.
  useConnect({ dropOnEnd: true });
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  await _running(service, async () => {
    await _send(service, new EndFrame());

    expect(service.isUsable).toBe(true);
  });
});

test("test_sarvam_error_is_reported_without_reconnect", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key", reconnectOnError: false });
  const connectionErrors = _countEvent(service, "on_connection_error");

  let errors: ErrorFrame[] = [];
  await _running(service, async (before) => {
    const websocket = connect.sockets[0] as _FakeWebsocket;
    websocket.feed({
      event: "error",
      code: "invalid_subscription_key",
      message: "Invalid subscription key",
      is_fatal: true,
    });
    websocket.drop();
    await _until(() => connectionErrors.length > 0);
    errors = before.of(ErrorFrame);
  });

  expect(errors[0]?.error).toContain("invalid_subscription_key");
  // `ErrorFrame.fatal` is deprecated upstream and not ported.
  expect(connect.sockets).toHaveLength(1);
  expect(connectionErrors).toHaveLength(1);
});

/**
 * Stream 2 s of audio to a local stand-in for the realtime endpoint.
 *
 * Each connection answers 500 ms of audio with one final transcript. The
 * first connection is then closed with `closeFirst` (a close code and
 * reason). The extra audio gives the second connection time to answer after
 * the reconnect.
 */
async function _runAgainstLocalSarvam(options: { closeFirst: [number, string] }): Promise<{
  service: SarvamRealtimeSTTService;
  handshakes: number;
  transcripts: string[];
}> {
  let handshakes = 0;

  const server = Bun.serve<{ connection: number; chunks: number }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, srv) {
      handshakes += 1;
      if (srv.upgrade(request, { data: { connection: handshakes, chunks: 0 } })) return undefined;
      return new Response("upgrade failed", { status: 400 });
    },
    websocket: {
      open(ws) {
        ws.send(_SESSION_BEGIN);
      },
      message(ws, raw) {
        if (JSON.parse(String(raw)).event !== "audio_input") return;
        ws.data.chunks += 1;
        if (ws.data.chunks === 10) {
          const text = `hello from connection ${ws.data.connection}`;
          ws.send(JSON.stringify({ event: "transcript.final", text }));
          if (ws.data.connection === 1) {
            ws.close(options.closeFirst[0], options.closeFirst[1]);
          }
        }
      },
    },
  });

  let service: SarvamRealtimeSTTService;
  let down: Frame[];
  try {
    service = new SarvamRealtimeSTTService({
      apiKey: "test-key",
      baseUrl: `ws://127.0.0.1:${server.port}/ws`,
      sampleRate: 8000,
      // DIVERGENCE: a short backoff floor, so a failed first attempt does not
      // hold the test for the default four seconds.
      reconnectBackoffMinWait: 0.05,
      reconnectBackoffMaxWait: 0.1,
    });
    const frames: Frame[] = [];
    for (let i = 0; i < 100; i++) {
      frames.push(
        new InputAudioRawFrame({ audio: new Uint8Array(320), sampleRate: 8000, numChannels: 1 }),
        new SleepFrame({ sleep: 0.02 }),
      );
    }
    [down] = await runTest(service, {
      framesToSend: frames,
      pipelineParams: new PipelineParams({ audioInSampleRate: 8000 }),
    });
  } finally {
    await server.stop(true);
  }

  const transcripts = down
    .filter((frame): frame is TranscriptionFrame => frame instanceof TranscriptionFrame)
    .map((frame) => frame.text);
  return { service, handshakes, transcripts };
}

test("test_dropped_connection_is_reopened", async () => {
  // Sarvam documents 1011 as an internal error to retry with backoff.
  const { service, handshakes, transcripts } = await _runAgainstLocalSarvam({
    closeFirst: [1011, "internal server error"],
  });

  expect(handshakes).toBe(2);
  expect(transcripts).toEqual(["hello from connection 1", "hello from connection 2"]);
  expect(service.isUsable).toBe(true);
});

type _FakeConnection = { index: number; done: boolean };

interface _FakeSarvamRealtimeOptions {
  dropMidUtterance?: boolean;
  finalBeforeDrop?: boolean;
  resumeUtterance?: boolean;
  dropFirstAfter?: number | null;
  rejectAfter?: number | null;
  openUtteranceAfter?: number | null;
  unconfirmed?: number | null;
  rejectSettings?: boolean;
  errorEvent?: Dict | null;
  errorCloseCode?: number;
}

/** A local stand-in for the realtime endpoint, counting audio per connection. */
class _FakeSarvamRealtime {
  // Open an utterance on the first connection just before dropping it.
  dropMidUtterance = false;
  // Send the utterance's final before dropping, so nothing is left pending.
  finalBeforeDrop = false;
  // Continue speaking on the second connection: a new utterance.
  resumeUtterance = false;
  dropFirstAfter: number | null = null;
  // Reject every handshake after this many.
  rejectAfter: number | null = null;
  // Open an utterance on the first connection after this many audio chunks;
  // it is never finalized.
  openUtteranceAfter: number | null = null;
  // How many connections, from the first, never get session.begin; null for all.
  unconfirmed: number | null = 0;
  // Close every connection as Sarvam does for a rejected parameter.
  rejectSettings = false;
  // Answer every connection with this error event, then close it with
  // `errorCloseCode`, as Sarvam does when it refuses a connection.
  errorEvent: Dict | null = null;
  errorCloseCode = 1003;
  handshakes = 0;
  audioPerConnection: number[] = [];

  constructor(options: _FakeSarvamRealtimeOptions = {}) {
    Object.assign(this, options);
  }

  processRequest(): Response | null {
    this.handshakes += 1;
    if (this.rejectAfter !== null && this.handshakes > this.rejectAfter) {
      return new Response("unavailable\n", { status: 503 });
    }
    return null;
  }

  open(websocket: ServerWebSocket<_FakeConnection>): void {
    websocket.data.index = this.audioPerConnection.length;
    this.audioPerConnection.push(0);
    if (this.rejectSettings) {
      websocket.data.done = true;
      websocket.close(4000, "Invalid model");
      return;
    }
    if (this.errorEvent !== null) {
      websocket.data.done = true;
      websocket.send(JSON.stringify(this.errorEvent));
      websocket.close(this.errorCloseCode, this.errorEvent.message);
      return;
    }
    if (this.unconfirmed !== null && websocket.data.index >= this.unconfirmed) {
      websocket.send(_SESSION_BEGIN);
    }
  }

  async message(websocket: ServerWebSocket<_FakeConnection>, raw: string | Buffer): Promise<void> {
    const data = websocket.data;
    if (data.done || JSON.parse(String(raw)).event !== "audio_input") {
      return;
    }
    const index = data.index;
    this.audioPerConnection[index]! += 1;
    const count = this.audioPerConnection[index];
    if (index === 0 && count === this.openUtteranceAfter) {
      _FakeSarvamRealtime._send(websocket, "vad.speech_start");
      _FakeSarvamRealtime._send(websocket, "transcript.partial", "hello there");
    }
    if (index === 1 && this.resumeUtterance && count === 3) {
      _FakeSarvamRealtime._send(websocket, "vad.speech_start");
      _FakeSarvamRealtime._send(websocket, "vad.speech_end");
      _FakeSarvamRealtime._send(websocket, "transcript.final", "how are you");
    }
    if (index === 0 && count === this.dropFirstAfter) {
      data.done = true;
      if (this.dropMidUtterance) {
        _FakeSarvamRealtime._send(websocket, "vad.speech_start");
        _FakeSarvamRealtime._send(websocket, "transcript.partial", "hello there");
        if (this.finalBeforeDrop) {
          _FakeSarvamRealtime._send(websocket, "vad.speech_end");
          _FakeSarvamRealtime._send(websocket, "transcript.final", "hello there");
        }
        await sleep(0.05);
      }
      websocket.terminate();
    }
  }

  static _send(
    websocket: ServerWebSocket<_FakeConnection>,
    event: string,
    text: string | null = null,
  ): void {
    const message: Dict = { event };
    if (text !== null) {
      message.text = text;
    }
    websocket.send(JSON.stringify(message));
  }
}

/** Waits only briefly for the server to confirm a session. */
class _QuickConfirmSarvamRealtime extends SarvamRealtimeSTTService {
  static override _CONNECTION_TIMEOUT = 0.1;
}

async function _runFakeSarvam(
  server: _FakeSarvamRealtime,
  seconds: number,
  options: {
    serviceClass?: typeof SarvamRealtimeSTTService;
    serviceOptions?: Dict;
    configure?: (service: SarvamRealtimeSTTService) => void;
  } = {},
): Promise<[SarvamRealtimeSTTService, Frame[], Frame[]]> {
  const ServiceClass = options.serviceClass ?? SarvamRealtimeSTTService;
  const s = Bun.serve<_FakeConnection>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, srv) {
      const rejected = server.processRequest();
      if (rejected) return rejected;
      if (srv.upgrade(request, { data: { index: -1, done: false } })) return undefined;
      return new Response("upgrade failed", { status: 400 });
    },
    websocket: {
      open: (ws) => server.open(ws),
      message: (ws, raw) => server.message(ws, raw),
    },
  });
  let service: SarvamRealtimeSTTService;
  let down: Frame[];
  let up: Frame[];
  try {
    service = new ServiceClass({
      apiKey: "test-key",
      baseUrl: `ws://127.0.0.1:${s.port}/ws`,
      sampleRate: 8000,
      ...options.serviceOptions,
    });
    options.configure?.(service);
    const frames: Frame[] = [];
    for (let i = 0; i < Math.trunc(seconds / 0.02); i++) {
      frames.push(
        new InputAudioRawFrame({ audio: new Uint8Array(320), sampleRate: 8000, numChannels: 1 }),
        new SleepFrame({ sleep: 0.02 }),
      );
    }
    [down, up] = await runTest(service, {
      framesToSend: frames,
      pipelineParams: new PipelineParams({ audioInSampleRate: 8000, enableUsageMetrics: true }),
    });
    // Give a connection still being served time to record what it received.
    await sleep(0.1);
  } finally {
    await s.stop(true);
  }
  return [service, down, up];
}

function _transcripts(down: Frame[]): [string, boolean][] {
  return down
    .filter((f): f is TranscriptionFrame => f instanceof TranscriptionFrame)
    .map((f) => [f.text, f.finalized]);
}

test("test_an_utterance_cut_short_by_a_drop_ends_with_its_partial_transcript", async () => {
  const server = new _FakeSarvamRealtime({ dropFirstAfter: 10, dropMidUtterance: true });

  const [, down] = await _runFakeSarvam(server, 1.0);

  expect(_transcripts(down)).toEqual([["hello there", false]]);
  const stops = down.flatMap((f, i) => (f instanceof ProposedUserStoppedSpeakingFrame ? [i] : []));
  const transcript = down.findIndex((f) => f instanceof TranscriptionFrame);
  expect(stops.length).toBe(1);
  // The same order as a normal utterance: the boundary, then its transcript.
  expect(stops[0]!).toBeLessThan(transcript);
  // Usage is reported ahead of the transcript, for the STT span it closes.
  expect(_usageSeconds(down.slice(0, transcript)).length).toBeGreaterThan(0);
  expect(server.audioPerConnection.length).toBe(2);
});

test("test_a_finalized_utterance_is_not_repeated_after_a_drop", async () => {
  const server = new _FakeSarvamRealtime({
    dropFirstAfter: 10,
    dropMidUtterance: true,
    finalBeforeDrop: true,
  });

  const [, down] = await _runFakeSarvam(server, 1.0);

  expect(_transcripts(down)).toEqual([["hello there", true]]);
});

test("test_speech_continuing_after_a_drop_becomes_a_new_utterance", async () => {
  const server = new _FakeSarvamRealtime({
    dropFirstAfter: 10,
    dropMidUtterance: true,
    resumeUtterance: true,
  });

  const [, down] = await _runFakeSarvam(server, 1.0);

  expect(_transcripts(down)).toEqual([
    ["hello there", false],
    ["how are you", true],
  ]);
  expect(down.filter((f) => f instanceof ProposedUserStoppedSpeakingFrame).length).toBe(2);
});

test("test_an_utterance_ends_when_reconnecting_gives_up", async () => {
  const server = new _FakeSarvamRealtime({
    dropFirstAfter: 10,
    dropMidUtterance: true,
    rejectAfter: 1,
  });

  const [service, down] = await _runFakeSarvam(server, 1.0, {
    serviceOptions: { reconnectBackoffMinWait: 0.01, reconnectBackoffMaxWait: 0.01 },
  });

  expect(_transcripts(down)).toEqual([["hello there", false]]);
  expect(down.filter((f) => f instanceof ProposedUserStoppedSpeakingFrame).length).toBe(1);
  expect(service.isUsable).toBe(false);
});

test("test_stopping_mid_utterance_pushes_no_partial_transcript", async () => {
  const server = new _FakeSarvamRealtime({ openUtteranceAfter: 5 });

  const [, down] = await _runFakeSarvam(server, 0.4);

  expect(_transcripts(down)).toEqual([]);
});

test("test_an_unconfirmed_connection_is_retried", async () => {
  const server = new _FakeSarvamRealtime({ unconfirmed: 1 });

  const [service] = await _runFakeSarvam(server, 0.5, {
    serviceClass: _QuickConfirmSarvamRealtime,
  });

  expect(server.handshakes).toBe(2);
  expect(server.audioPerConnection[1]!).toBeGreaterThan(0);
  expect(service.isUsable).toBe(true);
});

test("test_connections_that_never_confirm_are_given_up_after_three", async () => {
  // As in production, the wait for session.begin outlasts the time after which
  // a connection counts as stable rather than a quick failure.
  const server = new _FakeSarvamRealtime({ unconfirmed: null });

  const [service] = await _runFakeSarvam(server, 1.0, {
    serviceClass: _QuickConfirmSarvamRealtime,
    configure: (s) => {
      (s as any)._quickFailureTracker = new QuickFailureTracker({ minStableDuration: 0.05 });
    },
  });

  expect(server.handshakes).toBe(3);
  expect(service.isUsable).toBe(false);
});

test("test_rejected_settings_are_not_retried", async () => {
  const server = new _FakeSarvamRealtime({ rejectSettings: true });

  const [service, , up] = await _runFakeSarvam(server, 0.5);

  expect(server.handshakes).toBe(1);
  expect(service.isUsable).toBe(false);
  const errors = up.filter((f): f is ErrorFrame => f instanceof ErrorFrame);
  expect(errors[0]!.category).toBe(ErrorCategory.INVALID_REQUEST);
  expect(errors[0]!.error).toContain("Invalid model");
});

describe("test_permanent_error_event_is_not_retried", () => {
  // A refused key, model or account fails the same way on every reconnect.
  test.each([
    ["invalid_subscription_key", 401, 1003, ErrorCategory.AUTHENTICATION],
    ["beta_access_required", 403, 4000, ErrorCategory.AUTHORIZATION],
    ["invalid_model", 400, 4000, ErrorCategory.INVALID_REQUEST],
  ])("%s", async (code, statusCode, closeCode, category) => {
    const server = new _FakeSarvamRealtime({
      errorEvent: {
        event: "error",
        code,
        message: "refused",
        is_fatal: true,
        status_code: statusCode,
      },
      errorCloseCode: closeCode,
    });

    const [service, , up] = await _runFakeSarvam(server, 0.5);

    expect(server.handshakes).toBe(1);
    expect(service.isUsable).toBe(false);
    const errors = up.filter((f): f is ErrorFrame => f instanceof ErrorFrame);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.category).toBe(category);
  });
});

describe("test_transient_error_event_is_retried", () => {
  // Sarvam closes a rate limit and exhausted credits with the same 1003 as a bad key.
  test.each([
    ["rate_limit_exceeded", 429, ErrorCategory.RATE_LIMIT],
    ["quota_exceeded", 402, ErrorCategory.QUOTA],
  ])("%s", async (code, statusCode, category) => {
    const server = new _FakeSarvamRealtime({
      errorEvent: {
        event: "error",
        code,
        message: "try later",
        is_fatal: true,
        status_code: statusCode,
      },
    });

    const [, , up] = await _runFakeSarvam(server, 0.5);

    expect(server.handshakes).toBeGreaterThan(1);
    const errors = up.filter((f): f is ErrorFrame => f instanceof ErrorFrame);
    expect(errors[0]!.category).toBe(category);
  });
});

describe("test_error_event_category", () => {
  test.each([
    [{ code: "invalid_subscription_key", is_fatal: true }, ErrorCategory.AUTHENTICATION],
    [
      { code: "invalid_subscription_key", status_code: 401, is_fatal: true },
      ErrorCategory.AUTHENTICATION,
    ],
    [{ code: "model_unavailable", status_code: 503, is_fatal: true }, ErrorCategory.SERVER],
    [
      { code: "session_time_limit_exceeded", status_code: 408, is_fatal: true },
      ErrorCategory.UNKNOWN,
    ],
    [{ code: "transcriber_error", is_fatal: false }, ErrorCategory.UNKNOWN],
    // A rejected config.update: the session carries on, so it stays uncategorized.
    [{ code: "invalid_config", status_code: 400, is_fatal: false }, ErrorCategory.UNKNOWN],
    [{ code: "invalid_subscription_key", status_code: 401 }, ErrorCategory.UNKNOWN],
    [{ code: 401, status_code: true, is_fatal: true }, ErrorCategory.UNKNOWN],
  ])("%j", async (message, category) => {
    const connect = useConnect();
    const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

    let errors: ErrorFrame[] = [];
    await _running(service, async (before) => {
      (connect.sockets[0] as _FakeWebsocket).feed({ event: "error", ...message });
      errors = await before.waitFor(ErrorFrame);
    });

    expect(errors[0]?.category).toBe(category);
  });
});

test("test_connected_fires_once_the_session_begins", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });
  const connected = _countEvent(service, "on_connected");

  let interim: InterimTranscriptionFrame;
  await _running(service, async (_, after) => {
    await _until(() => connected.length > 0);
    // The session's request id is attached to what it transcribes.
    (connect.sockets[0] as _FakeWebsocket).feed({ event: "transcript.partial", text: "hello" });
    [interim] = await after.waitFor(InterimTranscriptionFrame);
  });

  expect(connected).toHaveLength(1);
  expect((interim!.result as Dict).request_id).toBe("test-request");
});

test("test_a_connection_closed_before_the_session_begins_is_not_connected", async () => {
  const connect = useConnect({ confirm: false });
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key", reconnectOnError: false });
  const connected = _countEvent(service, "on_connected");
  const connectionErrors = _countEvent(service, "on_connection_error");

  await _running(service, async () => {
    (connect.sockets[0] as _FakeWebsocket).drop();
    await _until(() => connectionErrors.length > 0);
  });

  expect(connected).toEqual([]);
});

test("test_undecodable_messages_are_skipped", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  let interims: InterimTranscriptionFrame[] = [];
  await _running(service, async (_, after) => {
    (connect.sockets[0] as _FakeWebsocket).feed(new Uint8Array([0x00, 0x01]), "not json", {
      event: "transcript.partial",
      text: "hello",
    });
    interims = await after.waitFor(InterimTranscriptionFrame);
  });

  expect(interims.map((f) => f.text)).toEqual(["hello"]);
});

test("test_reconnect_restarts_the_audio_position", async () => {
  // A new session's speech-end position counts from its own start.
  const connect = useConnect();
  const service = _fastReconnect();
  const connected = _countEvent(service, "on_connected");

  let transcript: TranscriptionFrame;
  await _running(service, async (_, after) => {
    await _until(() => connected.length > 0);
    await _sendAudio(service, 3.0);
    (connect.sockets[0] as _FakeWebsocket).drop();
    await _until(() => connected.length === 2);

    await _sendAudio(service, 0.5);
    (connect.sockets[1] as _FakeWebsocket).feed(
      { event: "vad.speech_start" },
      { event: "vad.speech_end" },
      { event: "transcript.final", text: "hello" },
    );
    [transcript] = await after.waitFor(TranscriptionFrame);
  });

  expect((transcript!.result as Dict).speech_end_audio_position_s).toBe(0.5);
});

describe("test_reconnect_reopens_an_open_manual_turn", () => {
  // Sarvam ignores a `speech_end` whose `speech_start` went to the old session.
  test.each([
    [[VADUserStartedSpeakingFrame], true],
    [[VADUserStartedSpeakingFrame, VADUserStoppedSpeakingFrame], false],
  ] as const)("%#", async (boundaries, resent) => {
    const connect = useConnect();
    const service = _fastReconnect({ endpointing: "manual" });
    const connected = _countEvent(service, "on_connected");

    await _running(service, async () => {
      await _until(() => connected.length > 0);
      await _send(service, ...boundaries.map((Boundary) => new Boundary()));
      (connect.sockets[0] as _FakeWebsocket).drop();
      await _until(() => connected.length === 2);

      const expected = resent ? [pyJsonDumps({ event: "speech_start" })] : [];
      expect((connect.sockets[1] as _FakeWebsocket).sent).toEqual(expected);
    });
  });
});

test("test_error_preserves_raw_payload", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key" });

  let errors: ErrorFrame[] = [];
  await _running(service, async (before) => {
    (connect.sockets[0] as _FakeWebsocket).feed({
      event: "error",
      code: "invalid_subscription_key",
      message: "Invalid subscription key",
      is_fatal: true,
      status_code: 1003,
    });
    errors = await before.waitFor(ErrorFrame);
  });

  expect(errors[0]?.error).toContain("invalid_subscription_key");
  expect(errors[0]?.exception).toBeNull();
  // `ErrorFrame.fatal` is deprecated upstream and not ported.
});

test("test_realtime_keyterms_are_json_encoded_and_copied", async () => {
  const connect = useConnect();
  const terms = [
    "New Delhi",
    "नाम",
    'quote" & plus+',
    "x".repeat(64),
    ...Array.from({ length: 46 }, (_, i) => `term${i}`),
  ];
  const service = new SarvamRealtimeSTTService({
    apiKey: "test-key",
    settings: new SarvamRealtimeSTTService.Settings({ model: "saaras:v4" }),
    keyterms: terms,
  });
  const expected = [...terms];
  terms.push("not part of the connection");

  const query = await _query(service, connect);

  expect(JSON.parse(query.keyterms?.[0] as string)).toEqual(expected);
  expect(query.model).toEqual(["saaras:v4"]);
  expect(query.language_code).toEqual(["en-IN"]);
});

test("test_realtime_query_has_no_keyterms_by_default", async () => {
  const connect = useConnect();

  const query = await _query(new SarvamRealtimeSTTService({ apiKey: "test-key" }), connect);

  expect("keyterms" in query).toBe(false);
});

describe("test_legacy_sdk_carries_keyterms_on_every_connection", () => {
  test.each([[null], [[]], [["New Delhi", "नाम", 'quote" & plus+']]] as (string[] | null)[][])(
    "keyterms %p",
    async (keyterms) => {
      const connect = useLegacyConnect();
      const service = new SarvamSTTService({ apiKey: "test-key", sampleRate: 16000, keyterms });
      const expected = keyterms !== null ? [...keyterms] : null;
      if (keyterms !== null) {
        keyterms.push("not part of the connection");
      }

      await _running(service, async () => {
        // A language change reconnects to apply it.
        await _send(service, _update(new STTSettings({ language: Language.HI_IN })));
      });

      expect(connect.urls).toHaveLength(2);
      for (const index of [0, 1]) {
        const query = connect.query(index);
        if (expected === null) {
          expect("keyterms" in query).toBe(false);
        } else {
          expect(JSON.parse(query.keyterms?.[0] as string)).toEqual(expected);
        }
        expect(query.model).toEqual(["saaras:v4"]);
        expect(query.sample_rate).toEqual(["16000"]);
      }
      expect(
        connect.kwargs.every(
          (options) =>
            (options.additionalHeaders as Record<string, string>)["User-Agent"] === _USER_AGENT,
        ),
      ).toBe(true);
    },
  );
});

test("test_realtime_websocket_receives_keyterms", async () => {
  const queries: Record<string, string[]>[] = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, srv) {
      queries.push(_parseQuery(request.url));
      if (srv.upgrade(request)) return undefined;
      return new Response("upgrade failed", { status: 400 });
    },
    websocket: { message() {} },
  });
  try {
    const service = new SarvamRealtimeSTTService({
      apiKey: "test-key",
      baseUrl: `ws://127.0.0.1:${server.port}`,
      settings: new SarvamRealtimeSTTService.Settings({ model: "saaras:v4" }),
      keyterms: ["New Delhi", "नाम"],
    });
    await runTest(service, { framesToSend: [] });
  } finally {
    await server.stop(true);
  }
  expect(JSON.parse(queries[0]?.keyterms?.[0] as string)).toEqual(["New Delhi", "नाम"]);
});

test("test_update_config_sends_keyterms_as_a_json_array", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({ apiKey: "test-key", keyterms: ["New Delhi"] });
  const terms = ["Sarvam", "नाम"];

  await _running(service, async () => {
    await service.updateConfig({ keyterms: terms });
    terms.push("not part of the update");

    // config.update takes the list itself; only the query string wants it
    // JSON-encoded into a string.
    expect((connect.sockets[0] as _FakeWebsocket).sent).toEqual([
      pyJsonDumps({ event: "config.update", keyterms: ["Sarvam", "नाम"] }),
    ]);
  });
  expect(_settings(service).keyterms).toEqual(["Sarvam", "नाम"]);
});

test("test_updated_keyterms_survive_a_reconnect", async () => {
  const connect = useConnect();
  const service = _fastReconnect({ keyterms: ["New Delhi"] });

  await _running(service, async () => {
    await _send(service, _update(new SarvamRealtimeSTTService.Settings({ keyterms: ["Sarvam"] })));

    expect((connect.sockets[0] as _FakeWebsocket).sent).toEqual([
      pyJsonDumps({ event: "config.update", keyterms: ["Sarvam"] }),
    ]);

    // A reconnect rebuilds the query from the settings store, so it has to
    // carry the updated terms and not the ones the service was built with.
    (connect.sockets[0] as _FakeWebsocket).drop();
    await _until(() => connect.urls.length === 2);
  });

  expect(JSON.parse(connect.query(1).keyterms?.[0] as string)).toEqual(["Sarvam"]);
});

test("test_keyterms_can_be_cleared_mid_stream", async () => {
  const connect = useConnect();
  const service = _fastReconnect({ keyterms: ["New Delhi"] });

  await _running(service, async () => {
    await _send(service, _update(new SarvamRealtimeSTTService.Settings({ keyterms: null })));

    expect((connect.sockets[0] as _FakeWebsocket).sent).toEqual([
      pyJsonDumps({ event: "config.update", keyterms: null }),
    ]);

    (connect.sockets[0] as _FakeWebsocket).drop();
    await _until(() => connect.urls.length === 2);
  });

  expect("keyterms" in connect.query(1)).toBe(false);
});

test("test_settings_keyterms_take_precedence_over_the_constructor_argument", async () => {
  const connect = useConnect();
  const service = new SarvamRealtimeSTTService({
    apiKey: "test-key",
    keyterms: ["New Delhi"],
    settings: new SarvamRealtimeSTTService.Settings({ keyterms: ["Sarvam"] }),
  });

  expect(JSON.parse((await _query(service, connect)).keyterms?.[0] as string)).toEqual(["Sarvam"]);
});

// ---------------------------------------------------------------------------
// SarvamHttpSTTService (REST)
// ---------------------------------------------------------------------------

interface _FetchCall {
  url: string;
  headers: Headers;
  file: [string, Uint8Array, string];
  form: FormData;
  /** The form's `model` field. */
  model: string | null;
  mode: string | null;
  languageCode: string | null;
  keyterms: string | null;
}

/** Stands in for `fetch`, recording Sarvam's REST requests and answering the test's responses. */
class _FakeFetch {
  calls: _FetchCall[] = [];
  /** The response to every request, unless `sideEffect` has one queued. */
  returnValue: Dict | null = null;
  /** Responses (or errors to throw) consumed one per request. */
  sideEffect: (Dict | Error)[] = [];

  get lastCall(): _FetchCall {
    return this.calls[this.calls.length - 1] as _FetchCall;
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const form = init?.body as FormData;
    const file = form.get("file") as File;
    this.calls.push({
      url: String(input),
      headers: new Headers(init?.headers),
      file: [file.name, new Uint8Array(await file.arrayBuffer()), file.type],
      form,
      model: form.get("model") as string | null,
      mode: form.get("mode") as string | null,
      languageCode: form.get("language_code") as string | null,
      keyterms: form.get("keyterms") as string | null,
    });
    const next = this.sideEffect.length > 0 ? this.sideEffect.shift() : this.returnValue;
    if (next instanceof Error) {
      throw next;
    }
    return new Response(JSON.stringify(next), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

function _httpService(sdk: _FakeFetch, options: Dict = {}): SarvamHttpSTTService {
  return new SarvamHttpSTTService({
    apiKey: "test-key",
    fetch: sdk.fetch as typeof fetch,
    ...options,
  });
}

function _restResponse(transcript: string, languageCode: string | null = null): Dict {
  return { transcript, language_code: languageCode };
}

async function _runStt(
  service: SarvamHttpSTTService,
  audio: Uint8Array = new TextEncoder().encode("RIFF-fake-wav"),
): Promise<Frame[]> {
  const frames: Frame[] = [];
  for await (const frame of service.runStt(audio)) {
    if (frame !== null) frames.push(frame);
  }
  return frames;
}

/** A WAV file of `seconds` of 16-bit mono audio. */
function _wav(seconds: number, sampleRate = 8000): Uint8Array {
  const samples = Math.trunc(sampleRate * seconds);
  const pcm = new Uint8Array(samples * 2);
  for (let i = 0; i < samples; i++) {
    pcm[i * 2] = 1;
    pcm[i * 2 + 1] = 2;
  }
  return pcmToWav(pcm, sampleRate);
}

function _wavSeconds(audio: Uint8Array): number {
  const wav = readWav(audio);
  return wav.audio.length / (wav.sampleWidth * wav.numChannels) / wav.sampleRate;
}

describe("test_http_accepts_websocket_models", () => {
  // The REST endpoint offers the same models as the WebSocket one.
  test.each(Object.keys(MODEL_CONFIGS).sort())("%s", (model) => {
    const service = _httpService(new _FakeFetch(), {
      settings: new SarvamHttpSTTService.Settings({ model }),
    });
    expect(_settings(service).model).toBe(model);
  });
});

test("test_http_default_model", () => {
  // Constructing without a model picks up the latest one, like the WS sibling.
  const service = _httpService(new _FakeFetch());
  expect(_settings(service).model).toBe("saaras:v4");
});

test("test_http_unsupported_model_raises", () => {
  // A model the REST service doesn't offer reports the allowed ones.
  expect(() =>
    _httpService(new _FakeFetch(), {
      settings: new SarvamHttpSTTService.Settings({ model: "saarika:v2.5" }),
    }),
  ).toThrow("saaras:v3, saaras:v4");
});

describe("test_http_mode_accepted_by_each_model", () => {
  test.each(Object.keys(MODEL_CONFIGS).sort())("%s", async (model) => {
    const sdk = new _FakeFetch();
    const service = _httpService(sdk, {
      mode: "codemix",
      settings: new SarvamHttpSTTService.Settings({ model }),
    });
    sdk.returnValue = _restResponse("hello");

    await _runStt(service);

    expect(sdk.lastCall.mode).toBe("codemix");
  });
});

describe("test_http_mode_defaults_to_transcribe", () => {
  test.each(Object.keys(MODEL_CONFIGS).sort())("%s", async (model) => {
    const sdk = new _FakeFetch();
    const service = _httpService(sdk, { settings: new SarvamHttpSTTService.Settings({ model }) });
    sdk.returnValue = _restResponse("hello");

    await _runStt(service);

    expect(sdk.lastCall.mode).toBe("transcribe");
  });
});

test("test_http_run_stt_yields_transcription_inline", async () => {
  // runStt() transcribes the buffer and yields the frame itself, unlike the
  // WebSocket services, whose runStt() yields nothing.
  const sdk = new _FakeFetch();
  const service = _httpService(sdk, {
    settings: new SarvamHttpSTTService.Settings({ model: "saaras:v3" }),
  });
  sdk.returnValue = _restResponse("मेरा ऑर्डर कहाँ है", "hi-IN");

  const frames = await _runStt(service, new TextEncoder().encode("RIFF-fake-wav"));

  expect(frames).toHaveLength(1);
  const frame = frames[0] as TranscriptionFrame;
  expect(frame).toBeInstanceOf(TranscriptionFrame);
  expect(frame.text).toBe("मेरा ऑर्डर कहाँ है");
  expect(frame.language).toBe(Language.HI_IN);

  const [filename, audio, contentType] = sdk.lastCall.file;
  expect(filename.endsWith(".wav")).toBe(true);
  expect(audio).toEqual(new TextEncoder().encode("RIFF-fake-wav"));
  expect(contentType).toBe("audio/wav");
  expect(sdk.lastCall.model).toBe("saaras:v3");
  expect(sdk.lastCall.mode).toBe("transcribe");
  // No language configured: auto-detect via Sarvam's "unknown".
  expect(sdk.lastCall.languageCode).toBe("unknown");
});

test("test_http_run_stt_sends_configured_language_and_mode_for_v4", async () => {
  const sdk = new _FakeFetch();
  const service = _httpService(sdk, {
    mode: "translate",
    settings: new SarvamHttpSTTService.Settings({ language: Language.EN_IN }),
  });
  sdk.returnValue = _restResponse("hello", "en-IN");

  const frames = await _runStt(service);

  expect(sdk.lastCall.model).toBe("saaras:v4");
  expect(sdk.lastCall.languageCode).toBe("en-IN");
  expect(sdk.lastCall.mode).toBe("translate");
  expect(sdk.lastCall.form.has("keyterms")).toBe(false); // no keyterms configured
  expect((frames[0] as TranscriptionFrame).language).toBe(Language.EN_IN);
});

test("test_http_run_stt_sends_odia_code_without_warning", async () => {
  // A configured language is sent as the Sarvam code the base class stored,
  // without resolving it again (Odia's Sarvam code differs from its Language).
  const sdk = new _FakeFetch();
  const service = _httpService(sdk, {
    settings: new SarvamHttpSTTService.Settings({ language: Language.OR_IN }),
  });
  sdk.returnValue = _restResponse("ନମସ୍କାର", "od-IN");

  let frames: Frame[] = [];
  const records = await _logged(async () => {
    frames = await _runStt(service);
  });

  expect(sdk.lastCall.languageCode).toBe("od-IN");
  expect((frames[0] as TranscriptionFrame).language).toBe(Language.OR_IN);
  expect(records).toEqual([]);
});

test("test_http_run_stt_sends_keyterms_as_json_form_field", async () => {
  const sdk = new _FakeFetch();
  const service = _httpService(sdk, { keyterms: ["Sarvam", "New Delhi"] });
  sdk.returnValue = _restResponse("hello");

  await _runStt(service);

  expect(JSON.parse(sdk.lastCall.keyterms as string)).toEqual(["Sarvam", "New Delhi"]);
});

test("test_http_run_stt_sends_short_segment_unchanged", async () => {
  const sdk = new _FakeFetch();
  const service = _httpService(sdk);
  sdk.returnValue = _restResponse("hello");
  const audio = _wav(30);

  await _runStt(service, audio);

  expect(sdk.calls).toHaveLength(1);
  expect(sdk.lastCall.file[1]).toEqual(audio);
});

test("test_http_run_stt_splits_segment_over_30_seconds", async () => {
  // The REST endpoint rejects audio over 30 seconds, so a longer segment is
  // sent in pieces and the transcripts are joined into one frame.
  const sdk = new _FakeFetch();
  const service = _httpService(sdk);
  sdk.sideEffect = [
    _restResponse("first part", "hi-IN"),
    _restResponse("second part", "hi-IN"),
    _restResponse("end"),
  ];

  const frames = await _runStt(service, _wav(65));

  const pieces = sdk.calls.map((call) => call.file[1]);
  expect(pieces.map(_wavSeconds)).toEqual([30, 30, 5]);
  expect(frames).toHaveLength(1);
  const frame = frames[0] as TranscriptionFrame;
  expect(frame.text).toBe("first part second part end");
  expect(frame.language).toBe(Language.HI_IN);
  expect(frame.result as unknown[]).toHaveLength(3);
});

test("test_http_run_stt_split_failure_yields_error_frame", async () => {
  const sdk = new _FakeFetch();
  const service = _httpService(sdk);
  sdk.sideEffect = [_restResponse("first part"), new Error("piece failed")];

  const frames = await _runStt(service, _wav(45));

  expect(frames).toHaveLength(1);
  expect(frames[0]).toBeInstanceOf(ErrorFrame);
  expect((frames[0] as ErrorFrame).error).toContain("piece failed");
});

test("test_http_run_stt_prefers_detected_language", async () => {
  // The language Sarvam detected wins over the configured one.
  const sdk = new _FakeFetch();
  const service = _httpService(sdk, {
    settings: new SarvamHttpSTTService.Settings({ language: Language.EN_IN }),
  });
  sdk.returnValue = _restResponse("नमस्ते", "hi-IN");

  const frames = await _runStt(service);

  expect((frames[0] as TranscriptionFrame).language).toBe(Language.HI_IN);
});

test("test_http_run_stt_leaves_language_unset_when_undetected", async () => {
  // With auto-detect configured and no code on the response, the frame
  // carries no language rather than a guessed one.
  const sdk = new _FakeFetch();
  const service = _httpService(sdk);
  sdk.returnValue = _restResponse("नमस्ते");

  const frames = await _runStt(service);

  expect((frames[0] as TranscriptionFrame).language).toBeNull();
});

test("test_http_run_stt_unrecognized_language_code_warns_once", async () => {
  // A code the shared table lacks leaves the language unset and is warned
  // about once per service, like the WebSocket sibling.
  const sdk = new _FakeFetch();
  const service = _httpService(sdk);
  sdk.returnValue = _restResponse("text", "xx-IN");

  let first: Frame[] = [];
  let second: Frame[] = [];
  const records = await _logged(async () => {
    first = await _runStt(service);
    second = await _runStt(service);
  });

  expect((first[0] as TranscriptionFrame).language).toBeNull();
  expect((second[0] as TranscriptionFrame).language).toBeNull();
  expect(records.filter((r) => r.message.includes("'xx-IN'"))).toHaveLength(1);
});

test("test_http_run_stt_skips_empty_transcript", async () => {
  const sdk = new _FakeFetch();
  const service = _httpService(sdk);
  sdk.returnValue = _restResponse("   ");

  const frames = await _runStt(service);

  expect(frames).toEqual([]);
});

test("test_http_run_stt_yields_error_frame_on_failure", async () => {
  const sdk = new _FakeFetch();
  const service = _httpService(sdk);
  sdk.sideEffect = [new Error("boom")];

  const frames = await _runStt(service);

  expect(frames).toHaveLength(1);
  expect(frames[0]).toBeInstanceOf(ErrorFrame);
  expect((frames[0] as ErrorFrame).error).toContain("boom");
});

test("test_http_update_settings_rejects_unsupported_model", async () => {
  const service = _httpService(new _FakeFetch());

  await _running(service, async () => {
    await expect(
      _send(service, _update(new STTSettings({ model: "saarika:v2.5" }))),
    ).rejects.toThrow("saaras:v3, saaras:v4");
  });

  // The store is untouched by the rejected delta.
  expect(_settings(service).model).toBe("saaras:v4");
});

test("test_http_update_settings_model_change_keeps_mode", async () => {
  const sdk = new _FakeFetch();
  const service = _httpService(sdk, {
    mode: "codemix",
    settings: new SarvamHttpSTTService.Settings({ model: "saaras:v3" }),
  });
  sdk.returnValue = _restResponse("hello");

  await _running(service, async () => {
    await _send(service, _update(new STTSettings({ model: "saaras:v4" })));
    await _runStt(service);
  });

  expect(sdk.lastCall.model).toBe("saaras:v4");
  expect(sdk.lastCall.mode).toBe("codemix");
});

test("test_http_segment_pipeline_emits_finalized_transcription", async () => {
  // Driven by VAD frames in a pipeline, a segment comes back as one
  // finalized TranscriptionFrame with usage metrics ahead of it.
  const sampleRate = 16000;
  const sdk = new _FakeFetch();
  const service = _httpService(sdk, { sampleRate });
  sdk.returnValue = _restResponse("chai aur samosa", "hi-IN");

  const pcm = new Uint8Array(sampleRate * 2); // 1s of 16-bit mono audio
  for (let i = 0; i < sampleRate; i++) {
    pcm[i * 2] = 1;
    pcm[i * 2 + 1] = 2;
  }
  const [receivedDown] = await runTest(service, {
    framesToSend: [
      new VADUserStartedSpeakingFrame(),
      new InputAudioRawFrame({ audio: pcm, sampleRate, numChannels: 1 }),
      new VADUserStoppedSpeakingFrame(),
    ],
    pipelineParams: new PipelineParams({ enableUsageMetrics: true }),
  });

  const transcripts = receivedDown.filter(
    (f): f is TranscriptionFrame => f instanceof TranscriptionFrame,
  );
  expect(transcripts).toHaveLength(1);
  expect(transcripts[0]?.text).toBe("chai aur samosa");
  expect(transcripts[0]?.finalized).toBe(true);

  const usageIndexes = receivedDown.flatMap((f, i) =>
    f instanceof MetricsFrame && f.data.some((d) => d instanceof STTUsageMetricsData) ? [i] : [],
  );
  expect(usageIndexes).toHaveLength(1);
  expect(usageIndexes[0]!).toBeLessThan(receivedDown.indexOf(transcripts[0] as TranscriptionFrame));
});
