// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_zoom_ai_stt.py

/**
 * Tests for the Zoom Scribe Live and Fast STT services.
 *
 * Porting notes:
 * - `monkeypatch.setattr("pipecat.services.websocket_service.websocket_connect", ...)`
 *   (the `connect` fixture) is a spy on the service's `_websocketConnect`, the only caller of
 *   `websocketConnect()`. Python's `uri` / `**kwargs` become the URI and the options
 *   object (`additional_headers` is `additionalHeaders`). Each test calls `makeConnect()`
 *   where upstream asks for the fixture.
 * - `monkeypatch.setattr(zoom_ai_stt, "INPUT_GAP_SECS" | "SESSION_CLOSE_TIMEOUT_SECS", x)`
 *   sets the service's `_inputGapSecs` / `_sessionCloseTimeoutSecs` fields (an ES module
 *   export is read-only; see the DIVERGENCE note in `src/stt.ts`).
 * - `async with running(service)` is `await running(service, async (before, after) => ...)`;
 *   the body runs between setup and cleanup, as in Python.
 * - `frame_processor_setup` (tests/frame_processor_helpers.py) is ported locally.
 * - `websockets.exceptions.InvalidStatus` is a stand-in error carrying the handshake
 *   `response` (status and body), which `describeRefusal()` reads.
 * - `pytest.mark.parametrize` is one test per case, named with pytest's ids.
 */

import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { callLater, Event, Queue, sleep, timeout } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  CancelFrame,
  EndFrame,
  ErrorFrame,
  type Frame,
  InputAudioRawFrame,
  MetricsFrame,
  ProposedUserStartedSpeakingFrame,
  ProposedUserStoppedSpeakingFrame,
  STTUpdateSettingsFrame,
  StartFrame,
  TranscriptionFinalizedFrame,
  TranscriptionFrame,
  UserAudioRawFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import { ProcessingMetricsData, STTUsageMetricsData } from "@pipedog/core/metrics/metrics";
import {
  FrameDirection,
  FrameProcessor,
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import { ZOOM_AI_TTFS_P99 } from "@pipedog/core/services/stt_latency";
import { State, type WebsocketConnectOptions } from "@pipedog/core/services/websocket_service";
import { Language } from "@pipedog/core/transcriptions/language";
import { ExternalUserTurnStrategies } from "@pipedog/core/turns/user_turn_strategies";
import { type BaseTaskManager, TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps } from "@pipedog/core/utils/py_json";

import { ZoomAISTTService, type ZoomAISTTServiceOptions } from "../src/stt.ts";

afterEach(() => {
  mock.restore();
});

type Dict = Record<string, any>;
type Message = string | Uint8Array;
// Test access to protected members, as the Python tests do.
type Internals = any;

function internals(service: ZoomAISTTService): Internals {
  return service as unknown as Internals;
}

const TIMEOUT = 2;

const TURN_FRAMES = [
  ProposedUserStartedSpeakingFrame,
  TranscriptionFrame,
  ProposedUserStoppedSpeakingFrame,
];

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

/**
 * A Scribe Live connection: records what is sent, and the test plays the server.
 *
 * Scribe answers `session.close` with `closingEvents` (by default
 * `session.closed`) after `closingDelay` seconds, then closes the connection.
 */
class FakeScribe {
  state: State = State.OPEN;
  sent: Message[] = [];
  closingEvents: Dict[] = [{ type: "session.closed", reason: "client" }];
  closingDelay = 0.0;
  incoming = new Queue<string | null>();
  idle = new Event();

  get messages(): Dict[] {
    return this.sent.filter((m): m is string => typeof m === "string").map((m) => JSON.parse(m));
  }

  get audio(): Uint8Array[] {
    return this.sent.filter((m): m is Uint8Array => m instanceof Uint8Array);
  }

  async send(payload: Message): Promise<void> {
    this.sent.push(payload);
    if (typeof payload === "string" && JSON.parse(payload).type === "session.close") {
      callLater(this.closingDelay, () => this.#answerClose());
    }
  }

  #answerClose(): void {
    for (const event of this.closingEvents) {
      this.incoming.putNowait(pyJsonDumps(event));
    }
    this.incoming.putNowait(null);
  }

  async ping(): Promise<void> {
    return undefined;
  }

  async close(): Promise<void> {
    this.state = State.CLOSED;
    this.incoming.putNowait(null);
  }

  /** Close the connection from Scribe's side. */
  drop(): void {
    this.incoming.putNowait(null);
  }

  /** Send events to the service and wait until it has handled them. */
  async deliver(...events: Dict[]): Promise<void> {
    this.idle.clear();
    for (const event of events) {
      this.incoming.putNowait(pyJsonDumps(event));
    }
    await timeout(TIMEOUT, async () => {
      await this.idle.wait();
    });
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<string, void, unknown> {
    while (true) {
      if (this.incoming.empty()) {
        this.idle.set();
      }
      const message = await this.incoming.get();
      this.idle.clear();
      if (message === null) {
        this.state = State.CLOSED;
        return;
      }
      yield message;
    }
  }
}

type ConnectCall = { uri: string; kwargs: WebsocketConnectOptions };

/** Stands in for `websocket_connect`, opening a new `FakeScribe` each time. */
class FakeConnect {
  calls: ConnectCall[] = [];
  sockets: FakeScribe[] = [];
  failures: unknown[];

  constructor(failures: unknown[] = []) {
    this.failures = [...failures];
  }

  async call(uri: string, kwargs: WebsocketConnectOptions = {}): Promise<FakeScribe> {
    this.calls.push({ uri, kwargs });
    if (this.failures.length > 0) {
      throw this.failures.shift();
    }
    const websocket = new FakeScribe();
    this.sockets.push(websocket);
    return websocket;
  }

  get scribe(): FakeScribe {
    return this.sockets[this.sockets.length - 1]!;
  }

  get sessionUpdate(): Dict {
    return this.scribe.messages[0]!;
  }

  get trackingId(): string {
    return this.calls[this.calls.length - 1]!.kwargs.additionalHeaders!["x-zm-trackingid"]!;
  }
}

class Capture extends FrameProcessor {
  frames: Frame[] = [];

  constructor() {
    super({ enableDirectMode: true });
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    this.frames.push(frame);
    await this.pushFrame(frame, direction);
  }

  of<T extends Frame = Frame>(...types: (abstract new (...args: any[]) => Frame)[]): T[] {
    return this.frames.filter((f) => types.some((type) => f instanceof type)) as T[];
  }

  get usageSeconds(): number[] {
    return this.of<MetricsFrame>(MetricsFrame).flatMap((frame) =>
      frame.data
        .filter((data): data is STTUsageMetricsData => data instanceof STTUsageMetricsData)
        .map((data) => data.value.audioSeconds),
    );
  }
}

async function waitUntil(predicate: () => unknown): Promise<void> {
  await timeout(TIMEOUT, async () => {
    while (!predicate()) {
      await sleep(0.001);
    }
  });
}

/** The `connect` fixture: patch the websocket connection with a `FakeConnect`. */
function makeConnect(failures: unknown[] = []): FakeConnect {
  const connector = new FakeConnect(failures);
  spyOn(ZoomAISTTService.prototype as Internals, "_websocketConnect").mockImplementation(
    (uri: string, options: WebsocketConnectOptions = {}) => connector.call(uri, options),
  );
  return connector;
}

/** Run the service between two capturing processors: `(upstream, downstream)`. */
async function running<T = void>(
  service: ZoomAISTTService,
  body: (before: Capture, after: Capture) => Promise<T>,
): Promise<T> {
  const manager = new TaskManager();
  const setup = frameProcessorSetup(manager, { enableMetrics: true, enableUsageMetrics: true });
  const before = new Capture();
  const after = new Capture();
  before.link(service);
  service.link(after);
  const processors = [before, service, after];
  for (const processor of processors) {
    await processor.setup(setup);
  }
  await before.processFrame(new StartFrame(), FrameDirection.DOWNSTREAM);
  await waitUntil(() => after.of(StartFrame).length > 0);
  try {
    return await body(before, after);
  } finally {
    for (const processor of processors) {
      await processor.cleanup();
    }
    for (const task of [...manager.currentTasks()]) {
      await manager.cancelTask(task);
    }
  }
}

async function end(before: Capture, after: Capture): Promise<void> {
  await before.processFrame(new EndFrame(), FrameDirection.DOWNSTREAM);
  await waitUntil(() => after.of(EndFrame).length > 0);
}

async function send(service: ZoomAISTTService, ...frames: Frame[]): Promise<void> {
  for (const frame of frames) {
    await service.processFrame(frame, FrameDirection.DOWNSTREAM);
  }
}

function _live(options: Partial<ZoomAISTTServiceOptions> = {}): ZoomAISTTService {
  return new ZoomAISTTService({ apiKey: "test-key", ...options });
}

function _event(kind: string, fields: Dict = {}): Dict {
  return { type: kind, ...fields };
}

function _turn(after: Capture): unknown[] {
  return after.of(...TURN_FRAMES).map((f) => (f instanceof TranscriptionFrame ? f : f.constructor));
}

async function _sessionUpdate(
  connect: FakeConnect,
  options: Partial<ZoomAISTTServiceOptions> = {},
): Promise<Dict> {
  return await running(_live(options), async () => connect.sessionUpdate);
}

async function _transcripts(
  connect: FakeConnect,
  events: Dict[],
  options: Partial<ZoomAISTTServiceOptions> = {},
): Promise<TranscriptionFrame[]> {
  return await running(_live(options), async (_before, after) => {
    await connect.scribe.deliver(...events);
    return after.of<TranscriptionFrame>(TranscriptionFrame);
  });
}

function expectApprox(actual: number[], expected: number[]): void {
  expect(actual).toHaveLength(expected.length);
  expected.forEach((value, i) => {
    expect(actual[i]).toBeCloseTo(value, 6);
  });
}

function zeros(n: number): Uint8Array {
  return new Uint8Array(n);
}

function fill(n: number, value: number): Uint8Array {
  return new Uint8Array(n).fill(value);
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of chunks) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** Stand-in for `websockets.exceptions.InvalidStatus` with its `Response`. */
class InvalidStatus extends Error {
  response: { status_code: number; reason_phrase: string; body: Uint8Array };

  constructor(response: { status_code: number; reason_phrase: string; body: Uint8Array }) {
    super(`server rejected WebSocket connection: HTTP ${response.status_code}`);
    this.name = "InvalidStatus";
    this.response = response;
  }
}

class ConnectionError extends Error {
  override name = "ConnectionError";
}

const Settings = ZoomAISTTService.Settings;

// Scribe Live

test("test_connect_sends_the_session_update", async () => {
  const connect = makeConnect();
  const update = await _sessionUpdate(connect);

  expect(connect.calls).toHaveLength(1);
  const call = connect.calls[0]!;
  expect(call.uri).toEqual("wss://api.zoom.us/v2/aiservices/scribe/live");
  expect(call.kwargs.subprotocols).toEqual(["live-asr"]);
  const headers = call.kwargs.additionalHeaders!;
  expect(headers.Authorization).toEqual("Bearer test-key");
  expect(headers["User-Agent"]!.startsWith("pipecat/")).toBe(true);
  expect(headers["x-zm-trackingid"]!.startsWith("zoom_ai_community_pipecat_")).toBe(true);
  expect(update).toEqual({
    type: "session.update",
    language: "en-US",
    audio: { format: "pcm16" },
    turn_detection: { silence_duration_ms: 350 },
  });
});

for (const [id, silenceDurationMs, expected] of [
  ["500-expected0", 500, { silence_duration_ms: 500 }],
  // Scribe's server default: exactly the documented session.update
  ["None-None", null, undefined],
] as const) {
  test(`test_silence_duration_setting[${id}]`, async () => {
    const connect = makeConnect();
    const update = await _sessionUpdate(connect, {
      settings: new Settings({ silenceDurationMs }),
    });

    // dict.get() returns None for a missing key.
    expect(update.turn_detection).toEqual(expected);
  });
}

test("test_language_setting_maps_to_a_scribe_locale", async () => {
  const connect = makeConnect();
  const update = await _sessionUpdate(connect, {
    settings: new Settings({ language: Language.DE_DE }),
  });

  expect(update.language).toEqual("de-DE");
});

for (const turnOpen of [true, false]) {
  /** Input stopping mid-turn (e.g. a mute) gets enough silence for Scribe to end the turn. */
  test(`test_input_gap_mid_turn_sends_silence_to_end_it[${turnOpen ? "True" : "False"}]`, async () => {
    const connect = makeConnect();
    const service = _live();
    internals(service)._inputGapSecs = 0.02;
    const scribe = await running(service, async (before, after) => {
      if (turnOpen) {
        await connect.scribe.deliver(_event("input_audio_buffer.speech_started"));
      }
      await sleep(0.1);
      await end(before, after);
      return { usage: after.usageSeconds };
    });

    // silence_duration_ms (350) plus 100 ms, once per gap; nothing without an open turn
    expect(connect.scribe.audio).toEqual(
      turnOpen ? [zeros(Math.floor((16000 * 2 * 450) / 1000))] : [],
    );
    expectApprox(scribe.usage, turnOpen ? [0.45] : []);
  });
}

test("test_input_gap_silence_is_sent_and_counted_at_16_khz", async () => {
  const connect = makeConnect();
  const service = _live({ sampleRate: 8000 });
  internals(service)._inputGapSecs = 0.02;
  const usage = await running(service, async (before, after) => {
    await connect.scribe.deliver(_event("input_audio_buffer.speech_started"));
    await sleep(0.1);
    await end(before, after);
    return after.usageSeconds;
  });

  expect(concat(connect.scribe.audio).length).toEqual(Math.floor((16000 * 2 * 450) / 1000));
  expectApprox(usage, [0.45]);
});

/** Sends keepalive silence as soon as the connection is idle, checking every 100 ms. */
class QuickKeepaliveZoomAISTTService extends ZoomAISTTService {
  constructor(options: ZoomAISTTServiceOptions) {
    super(options);
    this._keepaliveTimeout = 0.001;
    this._keepaliveInterval = 0.1;
  }
}

test("test_keepalive_silence_is_sent_and_counted", async () => {
  const connect = makeConnect();
  const service = new QuickKeepaliveZoomAISTTService({ apiKey: "test-key", sampleRate: 24000 });
  const usage = await running(service, async (before, after) => {
    await waitUntil(() => connect.scribe.audio.length > 0);
    await end(before, after);
    return after.usageSeconds;
  });

  // 100 ms at 16 kHz, Scribe's rate, whatever the input rate.
  expect(connect.scribe.audio).toEqual([zeros(Math.floor((16000 * 2) / 10))]);
  expectApprox(usage, [0.1]);
});

test("test_plaintext_urls_warn_except_for_localhost", () => {
  const warnings: string[] = [];
  spyOn(logger, "warning").mockImplementation(((msg: string) => {
    warnings.push(msg);
  }) as typeof logger.warning);
  new ZoomAISTTService({ apiKey: "test-key", url: "ws://scribe.example.com/live" });
  expect(warnings.length === 1 && warnings[0]!.includes("not encrypted")).toBe(true);
  warnings.length = 0;
  new ZoomAISTTService({ apiKey: "test-key", url: "ws://localhost:8080/live" });
  new ZoomAISTTService({ apiKey: "test-key" });
  expect(warnings).toEqual([]);
});

test("test_audio_is_sent_as_it_arrives", async () => {
  const connect = makeConnect();
  const service = _live();
  await running(service, async () => {
    await send(
      service,
      new InputAudioRawFrame({ audio: fill(640, 1), sampleRate: 16000, numChannels: 1 }),
      new InputAudioRawFrame({ audio: fill(640, 2), sampleRate: 16000, numChannels: 1 }),
    );

    expect(connect.scribe.audio).toEqual([fill(640, 1), fill(640, 2)]);
  });
});

test("test_off_rate_audio_is_resampled_to_16_khz", async () => {
  const connect = makeConnect();
  const service = _live({ sampleRate: 8000 });
  const audioSent = await running(service, async () => {
    for (let i = 0; i < 10; i++) {
      await send(
        service,
        new InputAudioRawFrame({ audio: zeros(1600), sampleRate: 8000, numChannels: 1 }),
      );
    }

    return concat(connect.scribe.audio);
  });
  // 8 kHz in, 16 kHz out: twice the bytes, less what the resampler still holds.
  const ratio = audioSent.length / (2 * 10 * 1600);
  expect(ratio).toBeGreaterThan(0.9);
  expect(ratio).toBeLessThanOrEqual(1.0);
});

test("test_scribe_turn_brackets_the_final_transcript", async () => {
  const connect = makeConnect();
  const after = await running(_live(), async (_before, after) => {
    await connect.scribe.deliver(
      _event("session.updated"),
      _event("input_audio_buffer.speech_started", { item_id: "item_1", audio_start_ms: 100 }),
      _event("input_audio_buffer.speech_stopped", { item_id: "item_1", audio_end_ms: 900 }),
      _event("transcription.completed", {
        item_id: "item_1",
        transcript: "[Speaker 1] What is the capital of France?",
        audio_start_ms: 100,
        audio_end_ms: 900,
      }),
    );
    return after;
  });

  const [started, transcript, stopped] = _turn(after) as [unknown, TranscriptionFrame, unknown];
  expect([started, stopped]).toEqual([
    ProposedUserStartedSpeakingFrame,
    ProposedUserStoppedSpeakingFrame,
  ]);
  expect(transcript.text).toEqual("What is the capital of France?");
  expect(transcript.finalized).toBeTruthy();
  expect(transcript.language).toBe(Language.EN_US);
});

test("test_repeated_speech_start_opens_one_turn", async () => {
  const connect = makeConnect();
  await running(_live(), async (_before, after) => {
    await connect.scribe.deliver(
      _event("input_audio_buffer.speech_started"),
      _event("input_audio_buffer.speech_started"),
    );

    expect(_turn(after)).toEqual([ProposedUserStartedSpeakingFrame]);
  });
});

test("test_usage_is_reported_before_the_transcription_frame", async () => {
  const connect = makeConnect();
  const service = _live();
  const after = await running(service, async (_before, after) => {
    await send(
      service,
      new InputAudioRawFrame({ audio: zeros(640), sampleRate: 16000, numChannels: 1 }),
    );
    await connect.scribe.deliver(
      _event("input_audio_buffer.speech_started", { item_id: "item_1" }),
      _event("transcription.completed", { item_id: "item_1", transcript: "Berlin." }),
    );
    return after;
  });

  const reported = after
    .of(MetricsFrame, TranscriptionFrame)
    .filter(
      (f) =>
        f instanceof TranscriptionFrame ||
        (f as MetricsFrame).data.some((data) => data instanceof STTUsageMetricsData),
    )
    .map((f) => (f instanceof MetricsFrame ? "usage" : "transcription"));
  expect(reported).toEqual(["usage", "transcription"]);
  expectApprox(after.usageSeconds, [0.02]);
});

test("test_disconnect_closes_an_open_turn", async () => {
  const connect = makeConnect();
  const after = await running(_live(), async (before, after) => {
    await connect.scribe.deliver(_event("input_audio_buffer.speech_started"));
    await end(before, after);
    return after;
  });

  expect(_turn(after)).toEqual([
    ProposedUserStartedSpeakingFrame,
    ProposedUserStoppedSpeakingFrame,
  ]);
});

test("test_rejected_session_settings_are_a_permanent_error", async () => {
  const connect = makeConnect();
  const before = await running(_live(), async (before) => {
    await connect.scribe.deliver(
      _event("session.created"),
      _event("error", {
        error: { code: "invalid_config", message: "no polishing", fatal: false },
      }),
      _event("error", {
        error: { code: "missing_config", message: "send config", fatal: true },
      }),
    );
    return before;
  });

  const trackingId = connect.trackingId;
  const [nonFatal, fatal] = before.of<ErrorFrame>(ErrorFrame) as [ErrorFrame, ErrorFrame];
  expect(nonFatal.error).toEqual(
    `Zoom Scribe Live error invalid_config: no polishing (tracking_id=${trackingId})`,
  );
  expect(nonFatal.category).not.toBe(ErrorCategory.INVALID_REQUEST);
  expect(fatal.error).toEqual(
    `Zoom Scribe Live error missing_config: send config (tracking_id=${trackingId})`,
  );
  expect(fatal.category).toBe(ErrorCategory.INVALID_REQUEST);
});

for (const fatal of [true, false]) {
  test(`test_errors_after_the_session_starts_are_reported[${fatal ? "True" : "False"}]`, async () => {
    const connect = makeConnect();
    const before = await running(_live(), async (before) => {
      await connect.scribe.deliver(
        _event("session.updated"),
        _event("error", { error: { code: "internal", message: "bad things", fatal } }),
      );
      return before;
    });

    const errors = before.of<ErrorFrame>(ErrorFrame);
    expect(errors).toHaveLength(1);
    const error = errors[0]!;
    expect(error.error).toEqual(
      `Zoom Scribe Live error internal: bad things (tracking_id=${connect.trackingId})`,
    );
    expect(error.category).not.toBe(ErrorCategory.INVALID_REQUEST);
  });
}

test("test_settings_change_reconnects", async () => {
  const connect = makeConnect();
  const service = _live();
  await running(service, async () => {
    await send(
      service,
      new STTUpdateSettingsFrame({ delta: new Settings({ language: Language.JA_JP }) }),
    );

    expect(service.settings.language).toEqual("ja-JP");
    expect(connect.sockets).toHaveLength(2);
    expect(connect.sessionUpdate.language).toEqual("ja-JP");
  });
});

test("test_live_diarization_is_requested_only_when_on", async () => {
  const connect = makeConnect();
  const update = await _sessionUpdate(connect, { settings: new Settings({ diarization: true }) });

  expect(update).toEqual({
    type: "session.update",
    language: "en-US",
    audio: { format: "pcm16" },
    config: { diarization: true },
    turn_detection: { silence_duration_ms: 350 },
  });
});

test("test_live_recognition_options_are_requested_only_when_set", async () => {
  const connect = makeConnect();
  const update = await _sessionUpdate(connect, {
    settings: new Settings({
      model: "zoom-scribe-multilingual",
      languageDetection: "continuous",
      vocabulary: ["Pipecat", "LiveKit"],
      textPolishing: true,
      extra: { config: { profanity_filter: true } },
    }),
  });

  expect(update.config).toEqual({
    model: "zoom-scribe-multilingual",
    language_detection: { mode: "continuous" },
    profanity_filter: true,
    vocabulary: { phrases: ["Pipecat", "LiveKit"] },
  });
  expect(update.outputs).toEqual({
    text_polishing: { enabled: true, include_transcript: true },
  });
});

test("test_live_extra_is_merged_into_the_session_update", async () => {
  const connect = makeConnect();
  const extra = {
    config: { vocabulary_id: "acct_vocab_1", diarization: false },
    turn_detection: { max_segment_duration_ms: 15000 },
    outputs: { future_output: { enabled: true } },
    audio: { format: "opus" }, // the service sends PCM16, so this is kept
  };

  const update = await _sessionUpdate(connect, {
    settings: new Settings({ diarization: true, extra }),
  });

  expect(update.config).toEqual({ diarization: false, vocabulary_id: "acct_vocab_1" });
  expect(update.turn_detection).toEqual({
    silence_duration_ms: 350,
    max_segment_duration_ms: 15000,
  });
  expect(update.outputs).toEqual({ future_output: { enabled: true } });
  expect(update.audio).toEqual({ format: "pcm16" });
  expect(extra.audio).toEqual({ format: "opus" }); // the caller's dict isn't modified
});

test("test_live_acts_on_settings_given_through_extra", async () => {
  const connect = makeConnect();
  const service = _live({
    settings: new Settings({ extra: { outputs: { text_polishing: { enabled: true } } } }),
  });
  const after = await running(service, async (_before, after) => {
    // The transcript is the fallback when polishing fails, so it is always requested.
    expect(connect.sessionUpdate.outputs).toEqual({
      text_polishing: { enabled: true, include_transcript: true },
    });
    await connect.scribe.deliver(
      _event("transcription.completed", {
        item_id: "item_1",
        transcript: "Um, hello hello there.",
        outputs: { text_polishing: { text: "Hello there." } },
      }),
    );
    return after;
  });

  const frames = after.of<TranscriptionFrame>(TranscriptionFrame);
  expect(frames).toHaveLength(1);
  expect(frames[0]!.text).toEqual("Hello there.");
});

test("test_live_frame_language_is_none_when_detection_reports_none", async () => {
  const connect = makeConnect();
  const frames = await _transcripts(
    connect,
    [_event("transcription.completed", { item_id: "item_1", transcript: "Hola." })],
    { settings: new Settings({ languageDetection: "continuous" }) },
  );

  expect(frames).toHaveLength(1);
  expect(frames[0]!.language).toBeNull();
});

test("test_live_frames_carry_the_detected_language", async () => {
  const connect = makeConnect();
  const frames = await _transcripts(
    connect,
    [
      _event("transcription.completed", {
        item_id: "item_1",
        transcript: "Buenos días.",
        language: "es",
      }),
    ],
    { settings: new Settings({ languageDetection: "continuous" }) },
  );

  expect(frames).toHaveLength(1);
  expect(frames[0]!.language).toBe(Language.ES);
});

for (const [id, polished, expected] of [
  // falls back to the transcript
  [
    "[polishing_failed: timeout]-Um, hello hello there.",
    "[polishing_failed: timeout]",
    "Um, hello hello there.",
  ],
  // speaker tags removed
  ["[Speaker 1] Hello there.-Hello there.", "[Speaker 1] Hello there.", "Hello there."],
] as const) {
  test(`test_live_polished_text_edge_cases[${id}]`, async () => {
    const connect = makeConnect();
    const frames = await _transcripts(
      connect,
      [
        _event("transcription.completed", {
          item_id: "item_1",
          transcript: "Um, hello hello there.",
          outputs: { text_polishing: { text: polished } },
        }),
      ],
      { settings: new Settings({ textPolishing: true }) },
    );

    expect(frames).toHaveLength(1);
    expect(frames[0]!.text).toEqual(expected);
  });
}

test("test_live_text_polishing_pushes_the_polished_text", async () => {
  const connect = makeConnect();
  const frames = await _transcripts(
    connect,
    [
      _event("transcription.completed", {
        item_id: "item_1",
        transcript: "Um, hello hello there.",
        outputs: { text_polishing: { text: "Hello there." } },
      }),
    ],
    { settings: new Settings({ textPolishing: true }) },
  );

  expect(frames).toHaveLength(1);
  expect(frames[0]!.text).toEqual("Hello there.");
  expect((frames[0]!.result as Dict).transcript).toEqual("Um, hello hello there.");
});

test("test_live_transcripts_carry_scribes_speaker", async () => {
  const connect = makeConnect();
  const frames = await _transcripts(
    connect,
    [
      _event("transcription.completed", {
        item_id: "item_1",
        transcript: "My favorite fruit is the mango.",
        speaker: "Speaker 1",
      }),
      _event("transcription.completed", {
        item_id: "item_2",
        transcript: "Mine is the banana.",
        speaker: "Speaker 2",
      }),
    ],
    {
      settings: new Settings({
        diarization: true,
        speakerFormat: "[Speaker {speaker_number}] {text}",
      }),
    },
  );

  expect(frames).toHaveLength(2);
  const [first, second] = frames as [TranscriptionFrame, TranscriptionFrame];
  expect([first.speaker!.label, first.speaker!.number]).toEqual(["Speaker 1", 1]);
  expect(first.text).toEqual("[Speaker 1] My favorite fruit is the mango.");
  expect([second.speaker!.label, second.speaker!.number]).toEqual(["Speaker 2", 2]);
  expect(second.text).toEqual("[Speaker 2] Mine is the banana.");
  expect(first.finalized && second.finalized).toBeTruthy();
});

test("test_live_transcript_with_several_speakers_is_split_by_speaker", async () => {
  const connect = makeConnect();
  const spans = [
    // sent only when the speaker changed mid-utterance
    { speaker: "Speaker 1", transcript: "Hi", audio_start_ms: 0, audio_end_ms: 500 },
    { speaker: "Speaker 2", transcript: "fine", audio_start_ms: 500, audio_end_ms: 900 },
  ];
  const runs = await _transcripts(
    connect,
    [
      _event("transcription.completed", {
        item_id: "item_1",
        transcript: "[Speaker 1] Hi [Speaker 2] fine",
        speaker: "Speaker 1",
        speaker_segments: spans,
      }),
    ],
    { settings: new Settings({ diarization: true }) },
  );

  expect(runs.map((f) => [f.speaker!.label, f.text, f.finalized])).toEqual([
    ["Speaker 1", "Hi", false],
    ["Speaker 2", "fine", true],
  ]);
  for (const f of runs) {
    expect((f.result as Dict).speaker_segments).toEqual(spans);
  }
});

test("test_live_transcripts_have_no_speaker_without_diarization", async () => {
  const connect = makeConnect();
  const frames = await _transcripts(
    connect,
    [
      _event("transcription.completed", {
        item_id: "item_1",
        transcript: "Hi",
        speaker: "Speaker 1",
      }),
    ],
    { settings: new Settings({ speakerFormat: "{speaker}: {text}" }) },
  );

  expect(frames).toHaveLength(1);
  expect(frames[0]!.speaker).toBeNull();
  expect(frames[0]!.text).toEqual("Hi");
});

test("test_pipecat_mode_finalizes_only_the_last_speaker_run", async () => {
  const connect = makeConnect();
  const service = _live({
    vadForceTurnEndpoint: true,
    settings: new Settings({ diarization: true }),
  });
  const spans = [
    { speaker: "Speaker 1", transcript: "Hi" },
    { speaker: "Speaker 2", transcript: "fine" },
  ];
  const after = await running(service, async (_before, after) => {
    await send(service, new VADUserStartedSpeakingFrame(), new VADUserStoppedSpeakingFrame());
    await connect.scribe.deliver(
      _event("transcription.completed", {
        item_id: "item_1",
        transcript: "Hi fine",
        speaker: "Speaker 1",
        speaker_segments: spans,
      }),
    );
    return after;
  });

  expect(
    after.of<TranscriptionFrame>(TranscriptionFrame).map((f) => [f.speaker!.label, f.finalized]),
  ).toEqual([
    ["Speaker 1", false],
    ["Speaker 2", true],
  ]);
});

test("test_speaker_format_change_does_not_reconnect", async () => {
  const connect = makeConnect();
  const service = _live();
  await running(service, async () => {
    await send(
      service,
      new STTUpdateSettingsFrame({ delta: new Settings({ speakerFormat: "{speaker}: {text}" }) }),
    );

    expect((service.settings as Dict).speakerFormat).toEqual("{speaker}: {text}");
    expect(connect.sockets).toHaveLength(1);

    // A later reconnect doesn't send it to Scribe either.
    await send(
      service,
      new STTUpdateSettingsFrame({ delta: new Settings({ language: Language.FR }) }),
    );
    expect(connect.sockets).toHaveLength(2);
    expect(pyJsonDumps(connect.sessionUpdate)).not.toContain("speaker_format");
  });
});

for (const [id, diarization, diarizationEnabled, warned] of [
  ["True-False-True", true, false, true],
  ["True-True-False", true, true, false],
  ["True-None-False", true, null, false],
  ["False-False-False", false, false, false],
] as const) {
  test(`test_live_warns_when_scribe_cannot_diarize[${id}]`, async () => {
    const connect = makeConnect();
    const warnings: string[] = [];
    spyOn(logger, "warning").mockImplementation(((msg: string) => {
      warnings.push(msg);
    }) as typeof logger.warning);
    const fields = diarizationEnabled === null ? {} : { diarization_enabled: diarizationEnabled };
    await running(_live({ settings: new Settings({ diarization }) }), async () => {
      await connect.scribe.deliver(_event("session.updated", fields));
    });

    expect(warnings.some((w) => w.includes("can't label speakers"))).toBe(warned);
  });
}

for (const shouldInterrupt of [true, false]) {
  test(`test_metadata_recommends_external_turn_strategies[${shouldInterrupt ? "True" : "False"}]`, () => {
    const service = _live({ shouldInterrupt });

    const strategies = service.serviceMetadataFrame().userTurnStrategies;

    expect(strategies).toBeInstanceOf(ExternalUserTurnStrategies);
    expect((strategies as ExternalUserTurnStrategies).enableInterruptions).toBe(shouldInterrupt);
    expect(service.supportsTtfs).toBe(false);
  });
}

for (const [id, language, locale] of [
  ["Language.EN-en-US", Language.EN, "en-US"],
  ["Language.PT-pt-BR", Language.PT, "pt-BR"],
  ["Language.PT_PT-pt-PT", Language.PT_PT, "pt-PT"],
  ["Language.KO-ko-KR", Language.KO, "ko-KR"],
  ["Language.NL_NL-nl-NL", Language.NL_NL, "nl-NL"],
] as const) {
  test(`test_base_languages_map_to_a_scribe_locale[${id}]`, async () => {
    const connect = makeConnect();
    const update = await _sessionUpdate(connect, { settings: new Settings({ language }) });

    expect(update.language).toEqual(locale);
  });
}

for (const [id, language, locale] of [
  ["Language.EN_GB-en-US", Language.EN_GB, "en-US"],
  ["Language.ES_MX-es-ES", Language.ES_MX, "es-ES"],
  ["en-GB-en-US", "en-GB", "en-US"],
  ["Language.XH-xh", Language.XH, "xh"],
] as const) {
  test(`test_unlisted_languages_resolve_through_their_base_language[${id}]`, () => {
    const service = _live({ settings: new Settings({ language: language as Language }) });

    expect(service.settings.language).toEqual(locale);
  });
}

test("test_stop_closes_the_session", async () => {
  const connect = makeConnect();
  await running(_live(), async (before, after) => {
    await end(before, after);
  });

  const messages = connect.scribe.messages;
  expect(messages[messages.length - 1]).toEqual({ type: "session.close" });
  // Scribe closing the socket after session.closed is the shutdown, not a drop.
  expect(connect.sockets).toHaveLength(1);
});

test("test_stop_waits_for_the_last_transcript", async () => {
  const connect = makeConnect();
  const after = await running(_live(), async (before, after) => {
    // Scribe sends the pending final, then session.closed, after session.close.
    connect.scribe.closingEvents.unshift(
      _event("transcription.completed", { transcript: "Last words." }),
    );
    connect.scribe.closingDelay = 0.05;
    await end(before, after);
    return after;
  });

  const messages = connect.scribe.messages;
  expect(messages[messages.length - 1]).toEqual({ type: "session.close" });
  const transcripts = after.of<TranscriptionFrame>(TranscriptionFrame);
  expect(transcripts.map((f) => f.text)).toEqual(["Last words."]);
  expect(after.frames.indexOf(transcripts[0]!)).toBeLessThan(
    after.frames.indexOf(after.of(EndFrame)[0]!),
  );
});

test("test_stop_gives_up_waiting_after_the_timeout", async () => {
  const connect = makeConnect();
  const service = _live();
  internals(service)._sessionCloseTimeoutSecs = 0.05;
  await running(service, async (before, after) => {
    connect.scribe.closingEvents.length = 0; // Scribe never confirms
    await before.processFrame(new EndFrame(), FrameDirection.DOWNSTREAM);
    await timeout(1, async () => {
      while (after.of(EndFrame).length === 0) {
        await sleep(0.001);
      }
    });
  });
});

test("test_transcript_without_speech_started_opens_its_own_turn", async () => {
  const connect = makeConnect();
  const after = await running(_live(), async (_before, after) => {
    await connect.scribe.deliver(
      _event("transcription.completed", { item_id: "item_1", transcript: "Hello." }),
    );
    return after;
  });

  const [started, transcript, stopped] = _turn(after) as [unknown, TranscriptionFrame, unknown];
  expect(started).toBe(ProposedUserStartedSpeakingFrame);
  expect(transcript.text).toEqual("Hello.");
  expect(stopped).toBe(ProposedUserStoppedSpeakingFrame);
});

test("test_empty_transcript_ends_the_turn_without_a_transcription", async () => {
  const connect = makeConnect();
  await running(_live(), async (_before, after) => {
    await connect.scribe.deliver(
      _event("input_audio_buffer.speech_started", { item_id: "item_1" }),
      _event("transcription.completed", { item_id: "item_1", transcript: "" }),
    );

    expect(_turn(after)).toEqual([
      ProposedUserStartedSpeakingFrame,
      ProposedUserStoppedSpeakingFrame,
    ]);
  });
});

test("test_live_reports_no_processing_metrics", async () => {
  const connect = makeConnect();
  const after = await running(_live(), async (_before, after) => {
    await connect.scribe.deliver(
      _event("input_audio_buffer.speech_started", { item_id: "item_1" }),
      _event("input_audio_buffer.speech_stopped", { item_id: "item_1" }),
      _event("transcription.completed", { item_id: "item_1", transcript: "Hi." }),
    );
    return after;
  });

  expect(after.of(TranscriptionFrame).length).toBeGreaterThan(0);
  expect(
    after
      .of<MetricsFrame>(MetricsFrame)
      .flatMap((frame) => frame.data)
      .filter((data) => data instanceof ProcessingMetricsData),
  ).toEqual([]);
});

test("test_settings_change_waits_for_the_scribe_turn_to_end", async () => {
  const connect = makeConnect();
  const service = _live();
  await running(service, async () => {
    // Scribe heard speech; no local VAD in this pipeline.
    await connect.scribe.deliver(
      _event("input_audio_buffer.speech_started", { item_id: "item_1" }),
    );
    await send(
      service,
      new STTUpdateSettingsFrame({ delta: new Settings({ language: Language.JA_JP }) }),
    );

    expect(connect.sockets).toHaveLength(1);
  });
});

test("test_held_settings_change_applies_when_the_scribe_turn_ends", async () => {
  // No user aggregator, and the turn ends with an empty transcript: the change must
  // still be applied once Scribe's turn is over.
  const connect = makeConnect();
  const service = _live();
  await running(service, async () => {
    await connect.scribe.deliver(
      _event("input_audio_buffer.speech_started", { item_id: "item_1" }),
    );
    await send(
      service,
      new STTUpdateSettingsFrame({ delta: new Settings({ silenceDurationMs: 500 }) }),
    );
    expect(connect.sockets).toHaveLength(1);

    await connect.scribe.deliver(_event("transcription.completed", { transcript: "" }));
    await waitUntil(() => connect.sockets.length === 2);
    expect(connect.sessionUpdate.turn_detection).toEqual({ silence_duration_ms: 500 });

    // Once a turn with no change held is over, the next change reconnects right away.
    await connect.scribe.deliver(
      _event("input_audio_buffer.speech_started", { item_id: "item_2" }),
      _event("transcription.completed", { item_id: "item_2", transcript: "Hi." }),
    );
    await send(
      service,
      new STTUpdateSettingsFrame({ delta: new Settings({ silenceDurationMs: 600 }) }),
    );
    expect(connect.sockets).toHaveLength(3);
  });
});

test("test_settings_change_reconnects_with_the_new_config", async () => {
  const connect = makeConnect();
  const service = _live();
  const after = await running(service, async (before, after) => {
    await connect.scribe.deliver(_event("session.closed", { reason: "server" }));
    await send(
      service,
      new STTUpdateSettingsFrame({
        delta: new Settings({ silenceDurationMs: 500, diarization: true }),
      }),
    );
    const update = connect.sessionUpdate;
    expect(update.config).toEqual({ diarization: true });
    expect(update.turn_detection).toEqual({ silence_duration_ms: 500 });

    // stop() waits for the new session to close, not the old one.
    connect.scribe.closingEvents.unshift(
      _event("transcription.completed", { transcript: "Last words." }),
    );
    connect.scribe.closingDelay = 0.05;
    await end(before, after);
    return after;
  });

  expect(after.of<TranscriptionFrame>(TranscriptionFrame).map((f) => f.text)).toEqual([
    "Last words.",
  ]);
});

test("test_cancel_does_not_close_the_session_gracefully", async () => {
  const connect = makeConnect();
  await running(_live(), async (before, after) => {
    await before.processFrame(new CancelFrame(), FrameDirection.DOWNSTREAM);
    await waitUntil(() => after.of(CancelFrame).length > 0);
  });

  expect(connect.scribe.messages).not.toContainEqual({ type: "session.close" });
});

test("test_disconnect_reports_once", async () => {
  makeConnect();
  const service = _live();
  const disconnects: unknown[] = [];

  service.eventHandler("on_disconnected", async (svc: unknown) => {
    disconnects.push(svc);
  });

  await running(service, async (before, after) => {
    await end(before, after); // disconnects; the cleanup that follows disconnects again
  });
  await sleep(0.01);

  expect(disconnects).toHaveLength(1);
});

test("test_failed_first_connect_still_starts_the_receive_loop", async () => {
  // The receive loop owns reconnecting, so it must run even without a socket.
  const connect = makeConnect([new ConnectionError("network down")]);
  await running(_live(), async (before, after) => {
    await waitUntil(() => connect.sockets.length > 0);
    await connect.scribe.deliver(_event("input_audio_buffer.speech_started"));

    expect(connect.calls).toHaveLength(2);
    expect(before.of<ErrorFrame>(ErrorFrame)[0]!.error).toContain("network down");
    expect(_turn(after)).toEqual([ProposedUserStartedSpeakingFrame]);
  });
});

test("test_dropped_connection_after_a_reconnect_reconnects", async () => {
  const connect = makeConnect();
  const service = _live();
  await running(service, async () => {
    await send(
      service,
      new STTUpdateSettingsFrame({ delta: new Settings({ language: Language.FR }) }),
    );
    expect(connect.sockets).toHaveLength(2);

    connect.scribe.drop();
    await waitUntil(() => connect.sockets.length === 3);
  });
});

for (const [id, body, expected] of [
  [
    "body0-Zoom refused the connection (HTTP 401): Invalid Access token",
    new TextEncoder().encode('{"code":124, "message":"Invalid Access token"}'),
    "Zoom refused the connection (HTTP 401): Invalid Access token",
  ],
  [
    "-Unable to connect to Zoom Scribe Live: server rejected WebSocket connection: HTTP 401",
    new Uint8Array(0),
    "Unable to connect to Zoom Scribe Live: server rejected WebSocket connection: HTTP 401",
  ],
] as const) {
  test(`test_refused_handshake_reports_zoom_reason[${id}]`, async () => {
    const refusal = new InvalidStatus({
      status_code: 401,
      reason_phrase: "Unauthorized",
      body: body as Uint8Array,
    });
    makeConnect([refusal]);
    const service = _live();
    const connectionErrors: unknown[] = [];

    service.eventHandler("on_connection_error", async (_svc: unknown, error: unknown) => {
      connectionErrors.push(error);
    });

    await running(service, async (before) => {
      await waitUntil(() => connectionErrors.length > 0 && before.of(ErrorFrame).length > 0);

      const error = before.of<ErrorFrame>(ErrorFrame)[0]!;
      expect(error.error).toEqual(expected);
      expect(error.exception).toBe(refusal);
      expect(connectionErrors[0]).toEqual(
        expected.replace(/^Unable to connect to Zoom Scribe Live: /, ""),
      );
    });
  });
}

// Pipecat turn detection (vad_force_turn_endpoint=True)

test("test_pipecat_mode_turns_off_scribe_vad", async () => {
  const connect = makeConnect();
  const update = await _sessionUpdate(connect, {
    vadForceTurnEndpoint: true,
    // Neither the silence length nor `extra` can turn Scribe's VAD back on.
    settings: new Settings({
      silenceDurationMs: 500,
      extra: { turn_detection: { silence_duration_ms: 600 } },
    }),
  });

  expect(update.turn_detection).toEqual({ type: "none" });
});

for (const vadForceTurnEndpoint of [true, false]) {
  test(`test_vad_stop_commits_only_in_pipecat_mode[${vadForceTurnEndpoint ? "True" : "False"}]`, async () => {
    const connect = makeConnect();
    const service = _live({ vadForceTurnEndpoint });
    const sent = await running(service, async () => {
      await send(service, new VADUserStartedSpeakingFrame(), new VADUserStoppedSpeakingFrame());

      return connect.scribe.messages.slice(1); // after the session.update
    });
    expect(JSON.stringify(sent) === JSON.stringify([{ type: "input_audio_buffer.commit" }])).toBe(
      vadForceTurnEndpoint,
    );
  });
}

test("test_pipecat_mode_pushes_the_committed_final_without_turn_frames", async () => {
  const connect = makeConnect();
  const service = _live({ vadForceTurnEndpoint: true });
  await running(service, async (_before, after) => {
    await send(service, new VADUserStoppedSpeakingFrame());
    await connect.scribe.deliver(
      _event("session.updated"),
      _event("input_audio_buffer.speech_started", { item_id: "item_1", audio_start_ms: 0 }),
      _event("input_audio_buffer.committed", { item_id: "item_1" }),
      _event("transcription.completed", {
        item_id: "item_1",
        transcript: "What is the capital of France?",
        audio_start_ms: 0,
        audio_end_ms: 900,
      }),
      // Scribe opens its next turn right after the commit.
      _event("input_audio_buffer.speech_started", { item_id: "item_2", audio_start_ms: 900 }),
    );

    const turn = _turn(after);
    expect(turn).toHaveLength(1);
    const frame = turn[0] as TranscriptionFrame;
    expect(frame.text).toEqual("What is the capital of France?");
    expect(frame.finalized).toBeTruthy();

    // Scribe's turn events don't hold settings-change reconnects.
    await send(
      service,
      new STTUpdateSettingsFrame({ delta: new Settings({ language: Language.FR }) }),
    );
    expect(connect.sockets).toHaveLength(2);
  });
});

test("test_pipecat_mode_skips_an_empty_final", async () => {
  const connect = makeConnect();
  const after = await running(_live({ vadForceTurnEndpoint: true }), async (_before, after) => {
    await connect.scribe.deliver(_event("transcription.completed", { transcript: "" }));
    return after;
  });

  expect(after.of(TranscriptionFrame, TranscriptionFinalizedFrame)).toEqual([]);
});

test("test_pipecat_mode_empty_final_for_a_commit_confirms_the_finalization", async () => {
  /**
   * A commit whose audio held no words still answers the VAD stop's finalize.
   *
   * Without the confirmation the user turn stop strategies wait out the STT
   * p99 timeout before ending the turn on the transcripts already pushed.
   */
  const connect = makeConnect();
  const service = _live({ vadForceTurnEndpoint: true });
  await running(service, async (_before, after) => {
    await send(
      service,
      new UserAudioRawFrame({
        audio: zeros(640),
        sampleRate: 16000,
        numChannels: 1,
        userId: "session-user",
      }),
      new VADUserStartedSpeakingFrame(),
      new VADUserStoppedSpeakingFrame(),
    );
    await connect.scribe.deliver(_event("transcription.completed", { transcript: "" }));

    const confirmations = after.of<TranscriptionFinalizedFrame>(TranscriptionFinalizedFrame);
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0]!.userId).toEqual("session-user");
    expect(after.of(TranscriptionFrame)).toEqual([]);
  });
});

test("test_pipecat_mode_reports_ttfs_and_keeps_default_turn_strategies", () => {
  const service = _live({ vadForceTurnEndpoint: true });

  const frame = service.serviceMetadataFrame();

  expect(frame.userTurnStrategies).toBeNull();
  expect(service.supportsTtfs).toBe(true);
  expect(frame.ttfsP99Latency).toEqual(ZOOM_AI_TTFS_P99);
});
