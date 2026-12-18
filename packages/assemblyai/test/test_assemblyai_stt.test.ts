// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_assemblyai_stt.py

/**
 * Tests for the AssemblyAI streaming STT service.
 *
 * Porting notes:
 * - `patch("pipecat.services.websocket_service.websocket_connect", ...)` becomes
 *   `mock.module("@pipedog/core/services/websocket_service", ...)`, as in the
 *   Cartesia STT tests.
 * - `asyncio.run(...)` becomes `await`, so every test that connects is async.
 * - `frame_processor_setup` (tests/frame_processor_helpers.py) is ported locally.
 * - loguru's `logger.add(sink, level="WARNING")` becomes `captureWarnings`.
 * - `test_deprecated_connection_params_*` and
 *   `test_deprecated_speaker_format_arg_moves_to_settings` exercise
 *   `AssemblyAIConnectionParams` / the `speaker_format` argument, deprecated
 *   upstream and not ported: skipped.
 * - The fake server sends bytes as `Uint8Array`, so `bytes` comparisons are
 *   `Uint8Array` comparisons.
 */

import { afterEach, describe, expect, mock, test } from "bun:test";
import { Event, Queue } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  DataFrame,
  ErrorFrame,
  type Frame,
  InputAudioRawFrame,
  InterimTranscriptionFrame,
  InterruptionFrame,
  LLMContextAssistantTurnFrame,
  ProposedUserStartedSpeakingFrame,
  STTUpdateSettingsFrame,
  TranscriptionFinalizedFrame,
  TranscriptionFrame,
  TranscriptionSpeaker,
  UserAudioRawFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import { Pipeline } from "@pipedog/core/pipeline/pipeline";
import {
  type FrameDirection,
  FrameProcessor,
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import * as websocketServiceModule from "@pipedog/core/services/websocket_service";
import {
  State,
  type WebsocketClientConnection,
  type WebsocketConnectOptions,
} from "@pipedog/core/services/websocket_service";
import { runTest } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import { ExternalUserTurnStrategies } from "@pipedog/core/turns/user_turn_strategies";
import { type BaseTaskManager, TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { LOG_LEVELS, type LogLevel, logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps } from "@pipedog/core/utils/py_json";
import { AssemblyAISTTService, isU3ProModel } from "../src/stt.ts";

type Dict = Record<string, any>;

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

// Snapshot before any test mocks the module: mock.module also changes the namespace object.
const originalWebsocketServiceModule = { ...websocketServiceModule };

afterEach(() => {
  mock.module("@pipedog/core/services/websocket_service", () => originalWebsocketServiceModule);
});

const FORCE_ENDPOINT = pyJsonDumps({ type: "ForceEndpoint" });
const TERMINATE = pyJsonDumps({ type: "Terminate" });

/** One websocket connection to the fake AssemblyAI server. */
class FakeAssemblyAIConnection {
  server: FakeAssemblyAI;
  url: string;
  state: State = State.OPEN;
  #messages = new Queue<string | null>();
  closed = new Event();

  constructor(server: FakeAssemblyAI, url: string) {
    this.server = server;
    this.url = url;
  }

  async send(message: string | Uint8Array): Promise<void> {
    if (this.state !== State.OPEN) throw new Error("connection closed");
    this.server.sent.push(message);
    if (message === TERMINATE) {
      this.receive({
        type: "Termination",
        audio_duration_seconds: 1,
        session_duration_seconds: 1,
      });
    } else if (message === FORCE_ENDPOINT && this.server.forceEndpointReply) {
      this.receive(this.server.forceEndpointReply);
    }
  }

  /** Queue a message for the service to receive. */
  receive(message: Dict): void {
    this.#messages.putNowait(JSON.stringify(message));
  }

  async ping(): Promise<void> {}

  async close(): Promise<void> {
    this.state = State.CLOSED;
    this.#messages.putNowait(null);
    this.closed.set();
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: async () => {
        const message = await this.#messages.get();
        if (message === null) return { done: true, value: undefined };
        return { done: false, value: message };
      },
    };
  }
}

/**
 * A fake AssemblyAI streaming server, reached through the service's websocket connect.
 *
 * It records every connection and everything the service sends, answers a
 * Terminate with a Termination, and answers a ForceEndpoint with
 * `forceEndpointReply` when one is given.
 */
class FakeAssemblyAI {
  forceEndpointReply: Dict | null;
  connections: FakeAssemblyAIConnection[] = [];
  sent: (string | Uint8Array)[] = [];

  constructor(forceEndpointReply: Dict | null = null) {
    this.forceEndpointReply = forceEndpointReply;
  }

  connect = async (url: string, _options: WebsocketConnectOptions = {}): Promise<unknown> => {
    const connection = new FakeAssemblyAIConnection(this, url);
    this.connections.push(connection);
    return connection as unknown as WebsocketClientConnection;
  };

  /** The query parameters of the latest connection. */
  get query(): Record<string, string[]> {
    const result: Record<string, string[]> = {};
    for (const [key, value] of new URL(this.connections[this.connections.length - 1]!.url)
      .searchParams) {
      const values = result[key] ?? [];
      values.push(value);
      result[key] = values;
    }
    return result;
  }

  get reconnects(): number {
    return this.connections.length - 1;
  }

  /** The fields of every UpdateConfiguration message sent. */
  get configurationUpdates(): Dict[] {
    const updates: Dict[] = [];
    for (const message of this.sent) {
      if (typeof message === "string" && message.startsWith("{")) {
        const fields = JSON.parse(message);
        const type = fields.type;
        delete fields.type;
        if (type === "UpdateConfiguration") updates.push(fields);
      }
    }
    return updates;
  }

  async serving<T>(fn: () => Promise<T>): Promise<T> {
    mock.module("@pipedog/core/services/websocket_service", () => ({
      ...originalWebsocketServiceModule,
      websocketConnect: this.connect,
    }));
    try {
      return await fn();
    } finally {
      mock.module("@pipedog/core/services/websocket_service", () => originalWebsocketServiceModule);
    }
  }
}

/** A message for the fake AssemblyAI server to send to the service. */
class ServerMessageFrame extends DataFrame {
  message: Dict;

  constructor(message: Dict) {
    super();
    this.message = message;
  }
}

/**
 * Has the server send each ServerMessageFrame's message once the service passes it on.
 *
 * Placed after the service, so the service has handled every earlier frame
 * by then.
 */
class ServerMessageSender extends FrameProcessor {
  server: FakeAssemblyAI;

  constructor(server: FakeAssemblyAI) {
    super({ enableDirectMode: true });
    this.server = server;
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (frame instanceof ServerMessageFrame) {
      this.server.connections[this.server.connections.length - 1]!.receive(frame.message);
    } else {
      await this.pushFrame(frame, direction);
    }
  }
}

/** Set the service up against a fake server, run an action, and clean it up. */
async function _whileConnected(
  service: AssemblyAISTTService,
  action: (() => Promise<unknown>) | null = null,
  options: { sampleRate?: number } = {},
): Promise<FakeAssemblyAI> {
  const server = new FakeAssemblyAI();
  const sampleRate = options.sampleRate ?? 16000;

  await server.serving(async () => {
    await service.setup(frameProcessorSetup(new TaskManager(), { audioInSampleRate: sampleRate }));
    if (action) await action();
    await service.cleanup();
  });
  return server;
}

/** Connect the service and return the query parameters of its websocket URL. */
async function _query(
  service: AssemblyAISTTService,
  options: { sampleRate?: number } = {},
): Promise<Record<string, string[]>> {
  return (await _whileConnected(service, null, options)).query;
}

/**
 * Run frames through the service, connected to a fake server.
 *
 * Returns the server and the frames that came out downstream and upstream.
 */
async function _run(
  service: AssemblyAISTTService,
  frames: Frame[],
  options: { forceEndpointReply?: Dict | null } = {},
): Promise<[FakeAssemblyAI, Frame[], Frame[]]> {
  const server = new FakeAssemblyAI(options.forceEndpointReply ?? null);

  const [down, up] = await server.serving(() =>
    runTest(new Pipeline([service, new ServerMessageSender(server)]), { framesToSend: frames }),
  );
  return [server, [...down], [...up]];
}

function _settings(
  service: AssemblyAISTTService,
): InstanceType<typeof AssemblyAISTTService.Settings> {
  return service.settings as InstanceType<typeof AssemblyAISTTService.Settings>;
}

function _update(fields: Dict): STTUpdateSettingsFrame {
  return new STTUpdateSettingsFrame({ delta: new AssemblyAISTTService.Settings(fields) });
}

/** Collect the warnings logged while `fn` runs. */
async function captureWarnings(fn: () => unknown): Promise<string> {
  const previous = (Object.keys(LOG_LEVELS) as LogLevel[])
    .sort((a, b) => LOG_LEVELS[a] - LOG_LEVELS[b])
    .find((l) => logger.isEnabledFor(l));
  logger.setLevel("TRACE");
  let out = "";
  const remove = logger.addSink((record) => {
    if (LOG_LEVELS[record.level] >= LOG_LEVELS.WARNING) out += `${record.message}\n`;
  });
  try {
    await fn();
  } finally {
    remove();
    if (previous) logger.setLevel(previous);
  }
  return out;
}

/** 16-bit mono audio at 16 kHz. */
function _pcm(ms: number, sample: number[] = [1, 0]): Uint8Array {
  const out = new Uint8Array(32 * ms);
  for (let i = 0; i < out.length; i++) out[i] = sample[i % sample.length]!;
  return out;
}

function _concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function _audio(ms: number, sample: number[] = [1, 0]): InputAudioRawFrame {
  return new InputAudioRawFrame({ audio: _pcm(ms, sample), sampleRate: 16000, numChannels: 1 });
}

function _vadStop(): VADUserStoppedSpeakingFrame {
  // stop_secs=0 skips the TTFB measurement.
  return new VADUserStoppedSpeakingFrame({ stopSecs: 0.0 });
}

const Settings = AssemblyAISTTService.Settings;

test("test_sample_rate_inherits_setup_when_omitted", async () => {
  const service = new AssemblyAISTTService({ apiKey: "test-key" });

  const query = await _query(service, { sampleRate: 8000 });

  expect(service.sampleRate).toBe(8000);
  expect(query.sample_rate).toEqual(["8000"]);
});

test("test_explicit_sample_rate_overrides_setup", async () => {
  const service = new AssemblyAISTTService({ apiKey: "test-key", sampleRate: 16000 });

  const query = await _query(service, { sampleRate: 8000 });

  expect(service.sampleRate).toBe(16000);
  expect(query.sample_rate).toEqual(["16000"]);
});

test("test_default_model_is_assemblyai_stt_3_7_realtime_agent", async () => {
  // assemblyai-stt-3-7-realtime-agent is the default model sent to AssemblyAI.
  const service = new AssemblyAISTTService({ apiKey: "test-key" });
  expect((await _query(service)).speech_model).toEqual(["assemblyai-stt-3-7-realtime-agent"]);
});

test.skip("test_deprecated_connection_params_default_to_assemblyai_stt_3_7_realtime_agent", () => {
  // Skipped: tests `AssemblyAIConnectionParams` / `connection_params`, deprecated upstream
  // (since 0.0.105) and not ported.
});

test("test_continuous_partials_defaults_to_true_for_u3_pro", async () => {
  // assemblyai-stt-3-7-realtime-agent is the default U3 Pro model; continuous_partials
  // should be on by default.
  const service = new AssemblyAISTTService({ apiKey: "test-key" });
  expect((await _query(service)).continuous_partials).toEqual(["true"]);
});

test("test_continuous_partials_can_be_disabled", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ continuousPartials: false }),
  });
  expect((await _query(service)).continuous_partials).toEqual(["false"]);
});

test("test_continuous_partials_omitted_for_universal_streaming", async () => {
  // continuous_partials is a U3Pro-only parameter and must not be sent otherwise.
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ model: "universal-streaming-english" }),
  });
  expect("continuous_partials" in (await _query(service))).toBe(false);
});

test("test_interruption_delay_omitted_by_default", async () => {
  // Unset means "use the server default": the param should not be sent.
  const service = new AssemblyAISTTService({ apiKey: "test-key" });
  expect("interruption_delay" in (await _query(service))).toBe(false);
});

test("test_interruption_delay_sent_for_u3_rt_pro", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ interruptionDelay: 300 }),
  });
  expect((await _query(service)).interruption_delay).toEqual(["300"]);
});

test("test_interruption_delay_omitted_for_universal_streaming", async () => {
  // interruption_delay is a U3Pro-only parameter.
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ model: "universal-streaming-english", interruptionDelay: 300 }),
  });
  expect("interruption_delay" in (await _query(service))).toBe(false);
});

describe("test_interruption_delay_boundaries_allowed", () => {
  for (const value of [0, 1000]) {
    test(`[${value}]`, async () => {
      const service = new AssemblyAISTTService({
        apiKey: "test-key",
        settings: new Settings({ interruptionDelay: value }),
      });
      expect((await _query(service)).interruption_delay).toEqual([String(value)]);
    });
  }
});

describe("test_interruption_delay_out_of_range_raises", () => {
  for (const value of [-1, 1001]) {
    test(`[${value}]`, async () => {
      expect(
        () =>
          new AssemblyAISTTService({
            apiKey: "test-key",
            settings: new Settings({ interruptionDelay: value }),
          }),
      ).toThrow();
    });
  }
});

// --- u3-rt-pro family detection ---

describe("test_is_u3_pro_model", () => {
  const cases: [string | null, boolean][] = [
    ["u3-rt-pro", true],
    ["u3-rt-pro-beta-1", true],
    ["universal-3-5-pro", true],
    ["universal-3-6-pro", true],
    ["assemblyai-stt-3-7-realtime-agent", true],
    // Not intended for voice-agent use cases.
    ["assemblyai-stt-3-7-realtime", false],
    // The Sync/async name is not a streaming model.
    ["assemblyai-stt-3-7", false],
    ["universal-streaming-english", false],
    ["universal-streaming-multilingual", false],
    [null, false],
  ];
  for (const [model, expected] of cases) {
    test(`[${model}-${expected}]`, async () => {
      expect(isU3ProModel(model)).toBe(expected);
    });
  }
});

test("test_u3_pro_features_sent_for_beta_variant", async () => {
  // The u3-rt-pro-beta-1 variant gets the same U3 Pro-only params as u3-rt-pro.
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({
      model: "u3-rt-pro-beta-1",
      agentContext: "May I take your order?",
      previousContextNTurns: 5,
      interruptionDelay: 300,
    }),
  });
  const q = await _query(service);
  expect(q.speech_model).toEqual(["u3-rt-pro-beta-1"]);
  expect(q.agent_context).toEqual(["May I take your order?"]);
  expect(q.previous_context_n_turns).toEqual(["5"]);
  expect(q.interruption_delay).toEqual(["300"]);
  expect(q.continuous_partials).toEqual(["true"]);
});

test("test_beta_variant_allows_assemblyai_turn_detection_mode", async () => {
  // vadForceTurnEndpoint=false requires a u3-rt-pro family model; beta-1 qualifies.
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ model: "u3-rt-pro-beta-1" }),
    vadForceTurnEndpoint: false,
  });
  expect(isU3ProModel(_settings(service).model)).toBe(true);
});

test("test_update_agent_context_works_for_beta_variant", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ model: "u3-rt-pro-beta-1" }),
  });
  const server = await _whileConnected(service, () => service.updateAgentContext("hello"));

  expect(server.configurationUpdates).toEqual([{ agent_context: "hello" }]);
});

// --- universal-3-5-pro (U3 Pro family) ---

test("test_u3_pro_features_sent_for_universal_3_5_pro", async () => {
  // universal-3-5-pro supports every u3-rt-pro param.
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({
      model: "universal-3-5-pro",
      agentContext: "May I take your order?",
      previousContextNTurns: 5,
      interruptionDelay: 300,
    }),
  });
  const q = await _query(service);
  expect(q.speech_model).toEqual(["universal-3-5-pro"]);
  expect(q.agent_context).toEqual(["May I take your order?"]);
  expect(q.previous_context_n_turns).toEqual(["5"]);
  expect(q.interruption_delay).toEqual(["300"]);
  expect(q.continuous_partials).toEqual(["true"]);
});

test("test_universal_3_5_pro_allows_assemblyai_turn_detection_mode", async () => {
  // vadForceTurnEndpoint=false requires a U3 Pro family model; u3.5 qualifies.
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ model: "universal-3-5-pro" }),
    vadForceTurnEndpoint: false,
  });
  expect(isU3ProModel(_settings(service).model)).toBe(true);
});

test("test_update_agent_context_works_for_universal_3_5_pro", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ model: "universal-3-5-pro" }),
  });
  const server = await _whileConnected(service, () => service.updateAgentContext("hello"));

  expect(server.configurationUpdates).toEqual([{ agent_context: "hello" }]);
});

// --- universal-3-6-pro (U3 Pro family; universal-3-5-pro upgraded) ---

test("test_u3_pro_features_sent_for_universal_3_6_pro", async () => {
  // universal-3-6-pro is universal-3-5-pro upgraded and supports every u3-rt-pro param.
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({
      model: "universal-3-6-pro",
      agentContext: "May I take your order?",
      previousContextNTurns: 5,
      interruptionDelay: 300,
    }),
  });
  const q = await _query(service);
  expect(q.speech_model).toEqual(["universal-3-6-pro"]);
  expect(q.agent_context).toEqual(["May I take your order?"]);
  expect(q.previous_context_n_turns).toEqual(["5"]);
  expect(q.interruption_delay).toEqual(["300"]);
  expect(q.continuous_partials).toEqual(["true"]);
});

test("test_universal_3_6_pro_allows_assemblyai_turn_detection_mode", async () => {
  // vadForceTurnEndpoint=false requires a U3 Pro family model; u3.6 qualifies.
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ model: "universal-3-6-pro" }),
    vadForceTurnEndpoint: false,
  });
  expect(isU3ProModel(_settings(service).model)).toBe(true);
});

test("test_update_agent_context_works_for_universal_3_6_pro", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ model: "universal-3-6-pro" }),
  });
  const server = await _whileConnected(service, () => service.updateAgentContext("hello"));

  expect(server.configurationUpdates).toEqual([{ agent_context: "hello" }]);
});

// --- assemblyai-stt-3-7-realtime-agent (U3 Pro family; Universal-3.7 voice agents) ---

test("test_u3_pro_features_sent_for_assemblyai_stt_3_7_realtime_agent", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({
      model: "assemblyai-stt-3-7-realtime-agent",
      prompt: "Outbound call to a health insurance payer.",
      agentContext: "May I take your order?",
      previousContextNTurns: 5,
      interruptionDelay: 300,
      languageCodes: [Language.EN],
    }),
  });
  const q = await _query(service);
  expect(q.speech_model).toEqual(["assemblyai-stt-3-7-realtime-agent"]);
  expect(q.prompt).toEqual(["Outbound call to a health insurance payer."]);
  expect(q.agent_context).toEqual(["May I take your order?"]);
  expect(q.previous_context_n_turns).toEqual(["5"]);
  expect(q.interruption_delay).toEqual(["300"]);
  expect(q.continuous_partials).toEqual(["true"]);
  expect(q.language_codes).toEqual([pyJsonDumps(["en"])]);
});

test("test_assemblyai_stt_3_7_realtime_agent_allows_assemblyai_turn_detection_mode", () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ model: "assemblyai-stt-3-7-realtime-agent" }),
    vadForceTurnEndpoint: false,
  });
  expect(isU3ProModel(_settings(service).model)).toBe(true);
});

test("test_update_agent_context_works_for_assemblyai_stt_3_7_realtime_agent", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ model: "assemblyai-stt-3-7-realtime-agent" }),
  });

  const server = await _whileConnected(service, () => service.updateAgentContext("hello"));

  expect(server.configurationUpdates).toEqual([{ agent_context: "hello" }]);
});

test.skip("test_deprecated_connection_params_accept_assemblyai_stt_3_7_realtime_agent", () => {
  // Skipped: tests `AssemblyAIConnectionParams` / `connection_params`, deprecated upstream
  // (since 0.0.105) and not ported.
});

test("test_assemblyai_stt_3_7_realtime_is_not_a_voice_agent_model", () => {
  // Not intended for voice-agent use cases, so AssemblyAI's built-in turn
  // detection is rejected for it.
  expect(
    () =>
      new AssemblyAISTTService({
        apiKey: "test-key",
        settings: new Settings({ model: "assemblyai-stt-3-7-realtime" }),
        vadForceTurnEndpoint: false,
      }),
  ).toThrow(/requires a U3 Pro model/);
});

// --- agent_context (context carryover) connection parameter ---

test("test_agent_context_omitted_by_default", async () => {
  const service = new AssemblyAISTTService({ apiKey: "test-key" });
  expect("agent_context" in (await _query(service))).toBe(false);
});

test("test_agent_context_sent_for_u3_rt_pro", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ agentContext: "May I take your order?" }),
  });
  expect((await _query(service)).agent_context).toEqual(["May I take your order?"]);
});

test("test_agent_context_omitted_for_universal_streaming", async () => {
  // agent_context (context carryover) is a u3-rt-pro-only parameter.
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({
      model: "universal-streaming-english",
      agentContext: "May I take your order?",
    }),
  });
  expect("agent_context" in (await _query(service))).toBe(false);
});

test("test_agent_context_clipped_in_url", async () => {
  // Values longer than the limit are clipped to the last 1500 characters.
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ agentContext: "a".repeat(2000) }),
  });
  expect((await _query(service)).agent_context).toEqual(["a".repeat(1500)]);
});

// --- previous_context_n_turns (context carryover window) ---

test("test_previous_context_n_turns_omitted_by_default", async () => {
  // Unset means "use the server default": the param should not be sent.
  const service = new AssemblyAISTTService({ apiKey: "test-key" });
  expect("previous_context_n_turns" in (await _query(service))).toBe(false);
});

test("test_previous_context_n_turns_sent_for_u3_rt_pro", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ previousContextNTurns: 5 }),
  });
  expect((await _query(service)).previous_context_n_turns).toEqual(["5"]);
});

test("test_previous_context_n_turns_zero_disables_carryover", async () => {
  // 0 disables carryover entirely and must be sent (not treated as "unset").
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ previousContextNTurns: 0 }),
  });
  expect((await _query(service)).previous_context_n_turns).toEqual(["0"]);
});

test("test_previous_context_n_turns_omitted_for_universal_streaming", async () => {
  // Context carryover is a u3-rt-pro-only feature.
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ model: "universal-streaming-english", previousContextNTurns: 5 }),
  });
  expect("previous_context_n_turns" in (await _query(service))).toBe(false);
});

describe("test_previous_context_n_turns_boundaries_allowed", () => {
  for (const value of [0, 100]) {
    test(`[${value}]`, async () => {
      const service = new AssemblyAISTTService({
        apiKey: "test-key",
        settings: new Settings({ previousContextNTurns: value }),
      });
      expect((await _query(service)).previous_context_n_turns).toEqual([String(value)]);
    });
  }
});

describe("test_previous_context_n_turns_out_of_range_raises", () => {
  for (const value of [-1, 101]) {
    test(`[${value}]`, async () => {
      expect(
        () =>
          new AssemblyAISTTService({
            apiKey: "test-key",
            settings: new Settings({ previousContextNTurns: value }),
          }),
      ).toThrow();
    });
  }
});

// --- voice_focus / voice_focus_threshold ---

test("test_voice_focus_omitted_by_default", async () => {
  const service = new AssemblyAISTTService({ apiKey: "test-key" });
  const q = await _query(service);
  expect("voice_focus" in q).toBe(false);
  expect("voice_focus_threshold" in q).toBe(false);
});

test("test_voice_focus_sent_for_u3_rt_pro", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ voiceFocus: "near-field", voiceFocusThreshold: 0.5 }),
  });
  const q = await _query(service);
  expect(q.voice_focus).toEqual(["near-field"]);
  expect(q.voice_focus_threshold).toEqual(["0.5"]);
});

test("test_voice_focus_sent_for_universal_3_5_pro", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ model: "universal-3-5-pro", voiceFocus: "far-field" }),
  });
  expect((await _query(service)).voice_focus).toEqual(["far-field"]);
});

test("test_voice_focus_omitted_for_universal_streaming", async () => {
  // voice_focus is a U3 Pro-only parameter.
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({
      model: "universal-streaming-english",
      voiceFocus: "far-field",
      voiceFocusThreshold: 0.5,
    }),
  });
  const q = await _query(service);
  expect("voice_focus" in q).toBe(false);
  expect("voice_focus_threshold" in q).toBe(false);
});

describe("test_voice_focus_threshold_boundaries_allowed", () => {
  // Python's str(0.0) / str(1.0).
  for (const [value, text] of [
    [0.0, "0.0"],
    [1.0, "1.0"],
  ] as const) {
    test(`[${text}]`, async () => {
      const service = new AssemblyAISTTService({
        apiKey: "test-key",
        settings: new Settings({ voiceFocus: "near-field", voiceFocusThreshold: value }),
      });
      expect((await _query(service)).voice_focus_threshold).toEqual([text]);
    });
  }
});

describe("test_voice_focus_threshold_out_of_range_raises", () => {
  for (const value of [-0.1, 1.1]) {
    test(`[${value}]`, async () => {
      expect(
        () =>
          new AssemblyAISTTService({
            apiKey: "test-key",
            settings: new Settings({ voiceFocus: "near-field", voiceFocusThreshold: value }),
          }),
      ).toThrow();
    });
  }
});

// --- mode (latency/accuracy preset) ---

test("test_mode_omitted_by_default_in_assemblyai_turn_detection_mode", async () => {
  const service = new AssemblyAISTTService({ apiKey: "test-key", vadForceTurnEndpoint: false });
  expect("mode" in (await _query(service))).toBe(false);
});

test("test_mode_sent_for_u3_rt_pro", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ mode: "max_accuracy" }),
  });
  expect((await _query(service)).mode).toEqual(["max_accuracy"]);
});

test("test_mode_sent_for_universal_3_5_pro", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ model: "universal-3-5-pro", mode: "min_latency" }),
  });
  expect((await _query(service)).mode).toEqual(["min_latency"]);
});

test("test_mode_omitted_for_universal_streaming", async () => {
  // mode is a U3 Pro-only parameter.
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ model: "universal-streaming-english", mode: "max_accuracy" }),
  });
  expect("mode" in (await _query(service))).toBe(false);
});

describe("test_mode_values_accepted", () => {
  for (const value of ["min_latency", "balanced", "max_accuracy"] as const) {
    test(`[${value}]`, async () => {
      const service = new AssemblyAISTTService({
        apiKey: "test-key",
        settings: new Settings({ mode: value }),
      });
      expect((await _query(service)).mode).toEqual([value]);
    });
  }
});

// --- language_code ---

test("test_language_code_omitted_by_default", async () => {
  // Unset means "not sent": no steering, current behavior preserved.
  const service = new AssemblyAISTTService({ apiKey: "test-key" });
  expect("language_code" in (await _query(service))).toBe(false);
});

test("test_language_code_sent_when_set", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ languageCode: "es" }),
  });
  expect((await _query(service)).language_code).toEqual(["es"]);
});

test("test_language_code_sent_for_universal_streaming", async () => {
  // language_code is not U3 Pro-only; it is forwarded for any model.
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ model: "universal-streaming-english", languageCode: "en" }),
  });
  expect((await _query(service)).language_code).toEqual(["en"]);
});

test("test_language_code_with_language_detection_warns", async () => {
  // Declaring a language and detecting one are independent server-side; setting
  // both warns about which is in effect and forwards both.
  let service!: AssemblyAISTTService;
  const log = await captureWarnings(() => {
    service = new AssemblyAISTTService({
      apiKey: "test-key",
      settings: new Settings({ languageCode: "es", languageDetection: true }),
    });
  });
  expect((await _query(service)).language_code).toEqual(["es"]);
  expect((await _query(service)).language_detection).toEqual(["true"]);
  expect(log).toContain("independent");
});

// --- language_codes ---

// One past AssemblyAI's 10-language cap, all resolving to distinct base codes.
const OVER_LIMIT_LANGUAGES = [
  Language.EN,
  Language.ES,
  Language.DE,
  Language.FR,
  Language.IT,
  Language.PT,
  Language.TR,
  Language.NL,
  Language.SV,
  Language.NO,
  Language.DA,
];

test("test_language_codes_omitted_by_default", async () => {
  // Unset means "not sent": no steering.
  const service = new AssemblyAISTTService({ apiKey: "test-key" });
  expect("language_codes" in (await _query(service))).toBe(false);
});

describe("test_language_codes_sent_json_encoded", () => {
  const cases: [Language[], string[]][] = [
    [[Language.ES], ["es"]],
    [
      [Language.EN, Language.ES],
      ["en", "es"],
    ],
    [
      [Language.EN, Language.ES, Language.FR],
      ["en", "es", "fr"],
    ],
  ];
  for (const [languages, expected] of cases) {
    test(`[${expected.join(",")}]`, async () => {
      const service = new AssemblyAISTTService({
        apiKey: "test-key",
        settings: new Settings({ languageCodes: languages }),
      });
      expect((await _query(service)).language_codes).toEqual([pyJsonDumps(expected)]);
    });
  }
});

describe("test_language_codes_covers_universal_3_6_pro_additions", () => {
  // universal-3-6-pro inherits universal-3-5-pro's full T1+T2+T3 language set;
  // these are verified-map entries, not the unlisted-language fallback.
  const cases: [Language, string][] = [
    [Language.UR, "ur"],
    [Language.RU, "ru"],
    [Language.KO, "ko"],
    [Language.CA, "ca"],
    [Language.GL, "gl"],
    [Language.RO, "ro"],
    [Language.ET, "et"],
    [Language.FA, "fa"],
    [Language.YUE, "yue"],
    [Language.AF, "af"],
    [Language.MR, "mr"],
    [Language.ZU, "zu"],
    [Language.XH, "xh"],
    [Language.NN, "nn"],
  ];
  for (const [language, expected] of cases) {
    test(`[${language}-${expected}]`, async () => {
      let service!: AssemblyAISTTService;
      const log = await captureWarnings(() => {
        service = new AssemblyAISTTService({
          apiKey: "test-key",
          settings: new Settings({ languageCodes: [language] }),
        });
      });
      const query = await _query(service);

      expect(query.language_codes).toEqual([pyJsonDumps([expected])]);
      expect(log).not.toContain("not verified");
    });
  }
});

describe("test_language_codes_sent_for_u3_pro_models_only", () => {
  // Steering is prompt-based, so only the U3 Pro family accepts it.
  for (const model of ["universal-streaming-multilingual", "u3-rt-pro-beta-1"]) {
    test(`[${model}]`, async () => {
      let service!: AssemblyAISTTService;
      const log = await captureWarnings(() => {
        service = new AssemblyAISTTService({
          apiKey: "test-key",
          settings: new Settings({ model, languageCodes: [Language.EN, Language.ES] }),
        });
      });

      if (isU3ProModel(model)) {
        expect((await _query(service)).language_codes).toEqual([pyJsonDumps(["en", "es"])]);
        expect(log).not.toContain("language_codes is only supported");
      } else {
        expect("language_codes" in (await _query(service))).toBe(false);
        expect(log).toContain("language_codes is only supported by U3 Pro models");
      }
    });
  }
});

test("test_language_codes_with_language_detection_warns", async () => {
  // Declaring languages and detecting one are independent server-side; setting
  // both warns about which is in effect and forwards both.
  let service!: AssemblyAISTTService;
  const log = await captureWarnings(() => {
    service = new AssemblyAISTTService({
      apiKey: "test-key",
      settings: new Settings({ languageCodes: [Language.ES], languageDetection: true }),
    });
  });
  expect((await _query(service)).language_codes).toEqual([pyJsonDumps(["es"])]);
  expect((await _query(service)).language_detection).toEqual(["true"]);
  expect(log).toContain("independent");
});

test("test_language_code_and_language_codes_together_warns", async () => {
  // The two names are aliases for one server parameter, which binds
  // language_codes and ignores language_code. Both are still forwarded.
  let service!: AssemblyAISTTService;
  const log = await captureWarnings(() => {
    service = new AssemblyAISTTService({
      apiKey: "test-key",
      settings: new Settings({
        languageCode: "es",
        languageCodes: [Language.EN, Language.ES],
      }),
    });
  });
  const query = await _query(service);
  expect(query.language_code).toEqual(["es"]);
  expect(query.language_codes).toEqual([pyJsonDumps(["en", "es"])]);
  expect(log).toContain("ignoring language_code");
});

test("test_language_codes_over_limit_raises", async () => {
  // AssemblyAI rejects an over-long list at connect time; fail where it was set.
  expect(
    () =>
      new AssemblyAISTTService({
        apiKey: "test-key",
        settings: new Settings({ languageCodes: OVER_LIMIT_LANGUAGES }),
      }),
  ).toThrow(/at most 10 languages/);
});

test("test_language_codes_regional_variants_resolve_to_base_codes", async () => {
  // AssemblyAI declares base ISO codes, so variants of one language collapse
  // to a single code while declaration order is preserved.
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({
      languageCodes: [Language.ES_MX, Language.EN_US, Language.EN_GB],
    }),
  });
  expect((await _query(service)).language_codes).toEqual([pyJsonDumps(["es", "en"])]);
});

test("test_language_codes_unlisted_language_forwarded", async () => {
  // Which languages are supported is the server's call, so one outside the
  // verified map is forwarded as its base code rather than rejected here.
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ languageCodes: [Language.PL] }),
  });
  expect((await _query(service)).language_codes).toEqual([pyJsonDumps(["pl"])]);
});

test("test_language_codes_at_limit_allowed", async () => {
  const languages = [
    Language.EN,
    Language.ES,
    Language.DE,
    Language.FR,
    Language.IT,
    Language.PT,
    Language.TR,
    Language.NL,
    Language.SV,
    Language.NO,
  ];
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ languageCodes: languages }),
  });
  const expected = ["en", "es", "de", "fr", "it", "pt", "tr", "nl", "sv", "no"];
  expect((await _query(service)).language_codes).toEqual([pyJsonDumps(expected)]);
});

// --- prompt + keyterms_prompt ---

test("test_prompt_and_keyterms_sent_together_for_universal_3_5_pro", async () => {
  // U3 Pro models accept both parameters in the same session; the server
  // is the authority on their compatibility.
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({
      model: "universal-3-5-pro",
      prompt: "Some context for the session.",
      keytermsPrompt: ["alpha", "beta"],
    }),
  });
  const query = await _query(service);
  expect(query.prompt).toEqual(["Some context for the session."]);
  expect(query.keyterms_prompt).toEqual([pyJsonDumps(["alpha", "beta"])]);
});

test("test_prompt_and_keyterms_sent_together_for_u3_rt_pro", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({
      model: "u3-rt-pro",
      prompt: "Some context for the session.",
      keytermsPrompt: ["alpha", "beta"],
    }),
  });
  const query = await _query(service);
  expect(query.prompt).toEqual(["Some context for the session."]);
  expect(query.keyterms_prompt).toEqual([pyJsonDumps(["alpha", "beta"])]);
});

test("test_prompt_and_keyterms_raise_for_universal_streaming", async () => {
  expect(
    () =>
      new AssemblyAISTTService({
        apiKey: "test-key",
        settings: new Settings({
          model: "universal-streaming-english",
          prompt: "Some context for the session.",
          keytermsPrompt: ["alpha", "beta"],
        }),
      }),
  ).toThrow(/only supported by U3 Pro models/);
});

test("test_prompt_alone_raises_for_universal_streaming", async () => {
  expect(
    () =>
      new AssemblyAISTTService({
        apiKey: "test-key",
        settings: new Settings({
          model: "universal-streaming-english",
          prompt: "Some context for the session.",
        }),
      }),
  ).toThrow(/only supported by U3 Pro models/);
});

// --- update_agent_context() ---

test("test_update_agent_context_clips_and_sends", async () => {
  const service = new AssemblyAISTTService({ apiKey: "test-key" });

  const server = await _whileConnected(service, () => service.updateAgentContext("a".repeat(2000)));

  // Stored (so a reconnect re-seeds it) and sent via UpdateConfiguration, clipped.
  expect(_settings(service).agentContext).toBe("a".repeat(1500));
  expect(server.configurationUpdates).toEqual([{ agent_context: "a".repeat(1500) }]);
});

test("test_update_agent_context_noop_for_non_u3", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ model: "universal-streaming-english" }),
  });

  const server = await _whileConnected(service, () => service.updateAgentContext("hello"));

  expect(server.configurationUpdates).toEqual([]);
  expect(_settings(service).agentContext).toBeNull();
});

test("test_update_agent_context_ignores_empty_text", async () => {
  const service = new AssemblyAISTTService({ apiKey: "test-key" });

  const server = await _whileConnected(service, () => service.updateAgentContext(""));

  expect(server.configurationUpdates).toEqual([]);
});

// --- Settings updates for hot-updatable fields ---

test("test_update_settings_agent_context_only_sends_without_reconnect", async () => {
  const service = new AssemblyAISTTService({ apiKey: "test-key" });

  const [server] = await _run(service, [_update({ agentContext: "a".repeat(2000) })]);

  // Hot update: clipped UpdateConfiguration, no reconnect.
  expect(server.configurationUpdates).toEqual([{ agent_context: "a".repeat(1500) }]);
  expect(server.reconnects).toBe(0);
});

test("test_update_settings_agent_context_not_sent_for_non_u3", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ model: "universal-streaming-english" }),
  });

  const [server] = await _run(service, [_update({ agentContext: "hello" })]);

  // agent_context is u3-rt-pro-only; nothing goes to the server.
  expect(server.configurationUpdates).toEqual([]);
  expect(server.reconnects).toBe(0);
});

test("test_update_settings_language_codes_only_sends_without_reconnect", async () => {
  const service = new AssemblyAISTTService({ apiKey: "test-key" });

  const [server] = await _run(service, [_update({ languageCodes: [Language.EN, Language.ES] })]);

  // Hot update: UpdateConfiguration carries the resolved codes, no reconnect.
  expect(server.configurationUpdates).toEqual([{ language_codes: ["en", "es"] }]);
  expect(server.reconnects).toBe(0);
});

test("test_update_settings_language_codes_empty_list_clears_steering", async () => {
  const service = new AssemblyAISTTService({ apiKey: "test-key" });

  const [server] = await _run(service, [_update({ languageCodes: [] })]);

  // An empty list is the server's "clear steering back to the model default".
  expect(server.configurationUpdates).toEqual([{ language_codes: [] }]);
  expect(server.reconnects).toBe(0);
});

describe("test_update_settings_language_codes_not_sent_for_non_u3", () => {
  for (const model of ["universal-streaming-english", "universal-streaming-multilingual"]) {
    test(`[${model}]`, async () => {
      const service = new AssemblyAISTTService({
        apiKey: "test-key",
        settings: new Settings({ model }),
      });

      let server!: FakeAssemblyAI;
      const log = await captureWarnings(async () => {
        [server] = await _run(service, [_update({ languageCodes: [Language.ES] })]);
      });

      // Steering is U3 Pro-only; the server would discard this, so don't send it,
      // and don't reconnect either, since those models aren't steered at all.
      expect(server.configurationUpdates).toEqual([]);
      expect(server.reconnects).toBe(0);
      expect(log).toContain("only supported by U3 Pro models");
    });
  }
});

test("test_update_settings_language_codes_non_u3_warns_once", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ model: "universal-streaming-english" }),
  });

  const log = await captureWarnings(async () => {
    await _run(service, [
      _update({ languageCodes: [Language.ES] }),
      _update({ languageCodes: [Language.FR] }),
    ]);
  });

  // A language-switching bot would otherwise warn on every attempt.
  expect(log.split("only supported by U3 Pro models").length - 1).toBe(1);
});

test("test_update_settings_language_codes_with_agent_context_sends_both", async () => {
  const service = new AssemblyAISTTService({ apiKey: "test-key" });

  const [server] = await _run(service, [
    _update({ agentContext: "Hello.", languageCodes: [Language.ES] }),
  ]);

  // Both fields are hot-updatable, so neither triggers a reconnect.
  expect(server.configurationUpdates).toEqual([
    { agent_context: "Hello." },
    { language_codes: ["es"] },
  ]);
  expect(server.reconnects).toBe(0);
});

test("test_update_settings_language_codes_over_limit_ignored", async () => {
  const service = new AssemblyAISTTService({ apiKey: "test-key" });

  let server!: FakeAssemblyAI;
  const log = await captureWarnings(async () => {
    [server] = await _run(service, [_update({ languageCodes: OVER_LIMIT_LANGUAGES })]);
  });

  // AssemblyAI closes the session on an over-long list, so it is never sent.
  expect(server.configurationUpdates).toEqual([]);
  expect(server.reconnects).toBe(0);
  expect(log).toContain("at most 10 languages");
});

test("test_update_settings_language_codes_over_limit_leaves_settings_intact", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ languageCodes: [Language.ES] }),
  });

  // A connect-time change afterwards reconnects with the URL built from the settings.
  const [server] = await _run(service, [
    _update({ languageCodes: OVER_LIMIT_LANGUAGES }),
    _update({ vadThreshold: 0.5 }),
  ]);

  // A rejected list must not reach the settings, which a reconnect rebuilds from.
  expect(server.reconnects).toBe(1);
  expect(server.query.language_codes).toEqual([pyJsonDumps(["es"])]);
});

test("test_update_settings_over_limit_language_codes_still_reconnects_for_other_fields", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ languageCodes: [Language.ES] }),
  });

  const [server] = await _run(service, [
    _update({ model: "u3-rt-pro", languageCodes: OVER_LIMIT_LANGUAGES }),
  ]);

  // Dropping language_codes leaves the connect-time model change to reconnect,
  // and the rebuilt URL carries the previous steering.
  expect(server.reconnects).toBe(1);
  expect(server.configurationUpdates).toEqual([]);
  expect(server.query.speech_model).toEqual(["u3-rt-pro"]);
  expect(server.query.language_codes).toEqual([pyJsonDumps(["es"])]);
});

test("test_update_settings_mixed_delta_reconnects_without_update_configuration", async () => {
  const service = new AssemblyAISTTService({ apiKey: "test-key" });

  const [server] = await _run(service, [_update({ agentContext: "hello", vadThreshold: 0.5 })]);

  // Connect-time field changed, so it reconnects; the new connection's URL
  // re-seeds agent_context, so no separate UpdateConfiguration is sent.
  expect(server.configurationUpdates).toEqual([]);
  expect(server.reconnects).toBe(1);
  expect(server.query.agent_context).toEqual(["hello"]);
});

// --- Assistant turns (context carryover) ---

function _assistantTurn(text: string): LLMContextAssistantTurnFrame {
  return new LLMContextAssistantTurnFrame({ text, timestamp: "2026-01-01T00:00:00Z" });
}

test("test_assistant_turn_updates_agent_context", async () => {
  const service = new AssemblyAISTTService({ apiKey: "test-key" });

  const [server] = await _run(service, [_assistantTurn("Hello there.")]);

  expect(server.configurationUpdates).toEqual([{ agent_context: "Hello there." }]);
  expect(_settings(service).agentContext).toBe("Hello there.");
});

test("test_assistant_turn_noop_for_non_u3", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ model: "universal-streaming-english" }),
  });

  const [server] = await _run(service, [_assistantTurn("Hello.")]);

  expect(server.configurationUpdates).toEqual([]);
});

test("test_assistant_turn_noop_when_carryover_disabled", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ previousContextNTurns: 0 }),
  });

  const [server] = await _run(service, [_assistantTurn("Hello.")]);

  expect(server.configurationUpdates).toEqual([]);
});

test("test_speech_started_proposes_turn_without_interrupting", async () => {
  // The service proposes the turn; the user turn strategies decide it and own
  // the interruption, so nothing is interrupted from here.
  const service = new AssemblyAISTTService({ apiKey: "test-key", vadForceTurnEndpoint: false });

  const [, down, up] = await _run(service, [
    new ServerMessageFrame({ type: "SpeechStarted", timestamp: 0 }),
  ]);

  expect(down.some((f) => f instanceof ProposedUserStartedSpeakingFrame)).toBe(true);
  expect(up.some((f) => f instanceof ProposedUserStartedSpeakingFrame)).toBe(true);
  expect([...down, ...up].some((f) => f instanceof InterruptionFrame)).toBe(false);
});

test("test_termination_acknowledges_without_ending_pipeline", async () => {
  // The server sends Termination in reply to our Terminate, including on a
  // settings-triggered reconnect, so it must not end the pipeline.
  const service = new AssemblyAISTTService({ apiKey: "test-key" });
  const termination = {
    type: "Termination",
    audio_duration_seconds: 1,
    session_duration_seconds: 2,
  };

  const [, down, up] = await _run(service, [
    new ServerMessageFrame(termination),
    new ServerMessageFrame(_turn("Hello", { endOfTurn: true })),
  ]);

  // The session goes on: a later turn is still transcribed, and nothing else is pushed.
  expect(
    down.filter((f) => f instanceof TranscriptionFrame).map((f) => (f as TranscriptionFrame).text),
  ).toEqual(["Hello"]);
  expect(up.map((f) => f.constructor.name)).toEqual(["STTMetadataFrame"]);
});

test("test_should_interrupt_rides_on_recommended_strategies", () => {
  // should_interrupt configures the strategies the service recommends via its
  // metadata frame.
  for (const shouldInterrupt of [true, false]) {
    const service = new AssemblyAISTTService({
      apiKey: "test-key",
      vadForceTurnEndpoint: false,
      shouldInterrupt,
    });
    const strategies = service.serviceMetadataFrame().userTurnStrategies;
    expect(strategies).toBeInstanceOf(ExternalUserTurnStrategies);
    expect((strategies as ExternalUserTurnStrategies).enableInterruptions).toBe(shouldInterrupt);
  }
});

// --- Speaker diarization ---

/** A Turn message as AssemblyAI sends it. */
function _turn(
  transcript: string,
  options: {
    endOfTurn: boolean;
    speaker?: string | null;
    words?: [string, string | null][] | null;
  },
): Dict {
  const message: Dict = {
    type: "Turn",
    turn_order: 0,
    turn_is_formatted: options.endOfTurn,
    end_of_turn: options.endOfTurn,
    transcript,
    end_of_turn_confidence: 1.0,
    words: (options.words ?? []).map(([text, label]) => ({
      start: 0,
      end: 1,
      text,
      confidence: 1.0,
      word_is_final: true,
      speaker: label,
    })),
  };
  if (options.speaker !== undefined && options.speaker !== null) {
    message.speaker_label = options.speaker;
  }
  return message;
}

/** Run frames through the service and return the transcriptions it pushed. */
async function _transcriptionFrames(
  service: AssemblyAISTTService,
  frames: Frame[],
): Promise<(TranscriptionFrame | InterimTranscriptionFrame)[]> {
  const [, down] = await _run(service, frames);
  return down.filter(
    (f): f is TranscriptionFrame | InterimTranscriptionFrame =>
      f instanceof TranscriptionFrame || f instanceof InterimTranscriptionFrame,
  );
}

describe("test_final_turn_carries_speaker_and_keeps_user_id", () => {
  for (const vadForceTurnEndpoint of [true, false]) {
    test(`[${vadForceTurnEndpoint}]`, async () => {
      const service = new AssemblyAISTTService({
        apiKey: "test-key",
        vadForceTurnEndpoint,
        settings: new Settings({ speakerLabels: true }),
      });
      const userAudio = new UserAudioRawFrame({
        audio: _pcm(10),
        sampleRate: 16000,
        numChannels: 1,
        userId: "session-user",
      });

      const frames = await _transcriptionFrames(service, [
        userAudio,
        new ServerMessageFrame(_turn("Hello", { endOfTurn: true, speaker: "A" })),
      ]);

      expect(frames.length).toBe(1);
      expect(frames[0]).toBeInstanceOf(TranscriptionFrame);
      expect(frames[0]!.text).toBe("Hello");
      expect(frames[0]!.speaker!.label).toBe("A");
      expect(frames[0]!.userId).toBe("session-user");
    });
  }
});

test("test_interim_turn_without_speaker_has_no_label", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ speakerLabels: true, speakerFormat: "{speaker}: {text}" }),
  });

  const frames = await _transcriptionFrames(service, [
    new ServerMessageFrame(_turn("Hel", { endOfTurn: false })),
  ]);

  expect(frames[0]).toBeInstanceOf(InterimTranscriptionFrame);
  expect(frames[0]!.text).toBe("Hel");
  expect(frames[0]!.speaker).toBeNull();
});

test("test_speaker_format_setting_labels_text", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ speakerLabels: true, speakerFormat: "{speaker}: {text}" }),
  });

  const frames = await _transcriptionFrames(service, [
    new ServerMessageFrame(_turn("Hello", { endOfTurn: true, speaker: "B" })),
  ]);

  expect(frames[0]!.text).toBe("B: Hello");
  expect(frames[0]!.speaker!.label).toBe("B");
});

test.skip("test_deprecated_speaker_format_arg_moves_to_settings", () => {
  // Skipped: tests the deprecated `speaker_format` constructor argument, which is not ported.
});

test("test_speaker_format_not_sent_to_assemblyai", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ speakerFormat: "{speaker}: {text}" }),
  });

  expect("speaker_format" in (await _query(service))).toBe(false);
});

test("test_update_settings_speaker_format_does_not_reconnect", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ speakerLabels: true }),
  });

  const [server, down] = await _run(service, [
    _update({ speakerFormat: "{speaker}: {text}" }),
    new ServerMessageFrame(_turn("Hello", { endOfTurn: true, speaker: "B" })),
  ]);

  expect(
    down.filter((f) => f instanceof TranscriptionFrame).map((f) => (f as TranscriptionFrame).text),
  ).toEqual(["B: Hello"]);
  expect(server.configurationUpdates).toEqual([]);
  expect(server.reconnects).toBe(0);
});

describe("test_unassigned_speaker_is_not_a_label", () => {
  for (const placeholder of ["PENDING", "UNKNOWN"]) {
    test(`[${placeholder}]`, async () => {
      const service = new AssemblyAISTTService({
        apiKey: "test-key",
        settings: new Settings({ speakerLabels: true, speakerFormat: "{speaker}: {text}" }),
      });

      const frames = await _transcriptionFrames(service, [
        new ServerMessageFrame(_turn("Hello", { endOfTurn: true, speaker: placeholder })),
      ]);

      expect(frames[0]!.speaker).toBeNull();
      expect(frames[0]!.text).toBe("Hello");
    });
  }
});

test("test_speaker_revision_is_not_an_error", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ speakerLabels: true }),
  });
  const message = {
    type: "SpeakerRevision",
    revisions: [{ turn_order: 0, speaker_label: "B", words: [] }],
  };

  const [, , up] = await _run(service, [new ServerMessageFrame(message)]);

  expect(up.some((f) => f instanceof ErrorFrame)).toBe(false);
});

test("test_final_turn_is_split_by_word_speakers", async () => {
  // A turn holding two speakers becomes one frame per speaker run.
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    vadForceTurnEndpoint: false,
    settings: new Settings({ speakerLabels: true, speakerFormat: "{speaker}: {text}" }),
  });
  const message = _turn("Mine is the banana. I take the train.", {
    endOfTurn: true,
    speaker: "B",
    words: [
      ["Mine", "B"],
      ["is", "B"],
      ["the", "B"],
      ["banana.", "B"],
      ["I", "A"],
      ["take", "A"],
      ["the", "A"],
      ["train.", "A"],
    ],
  });

  const frames = await _transcriptionFrames(service, [new ServerMessageFrame(message)]);

  expect(frames.map((f) => [f.speaker, f.text, f.finalized])).toEqual([
    [new TranscriptionSpeaker({ label: "B", number: 1 }), "B: Mine is the banana.", false],
    [new TranscriptionSpeaker({ label: "A", number: 2 }), "A: I take the train.", true],
  ]);
});

test("test_unassigned_word_takes_the_turn_speaker", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ speakerLabels: true }),
  });
  const message = _turn("Yeah. Different.", {
    endOfTurn: true,
    speaker: "A",
    words: [
      ["Yeah.", "PENDING"],
      ["Different.", "A"],
    ],
  });

  const frames = await _transcriptionFrames(service, [new ServerMessageFrame(message)]);

  expect(frames.map((f) => [f.speaker, f.text])).toEqual([
    [new TranscriptionSpeaker({ label: "A", number: 1 }), "Yeah. Different."],
  ]);
});

test("test_turn_speaker_is_used_when_words_do_not_match_the_transcript", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ speakerLabels: true }),
  });
  const message = _turn("It takes 40 minutes.", {
    endOfTurn: true,
    speaker: "A",
    words: [
      ["It", "A"],
      ["takes", "A"],
      ["forty", "B"],
      ["minutes.", "B"],
    ],
  });

  const frames = await _transcriptionFrames(service, [new ServerMessageFrame(message)]);

  expect(frames.map((f) => [f.speaker, f.text])).toEqual([
    [new TranscriptionSpeaker({ label: "A", number: 1 }), "It takes 40 minutes."],
  ]);
});

test("test_disconnect_terminates_an_open_session_before_closing", async () => {
  const service = new AssemblyAISTTService({ apiKey: "test-key" });

  let result!: [FakeAssemblyAI, Frame[], Frame[]];
  const log = await captureWarnings(async () => {
    result = await _run(service, [_audio(30)]);
  });
  const [server, , up] = result;

  // The buffered 30 ms tail goes out, then a Terminate. The connection is
  // closed only once the server's Termination reply has arrived.
  expect(server.sent).toEqual([_pcm(30), TERMINATE]);
  expect(server.connections[server.connections.length - 1]!.state).toBe(State.CLOSED);
  expect(log).not.toContain("timed out waiting for termination");
  expect(up.some((f) => f instanceof ErrorFrame)).toBe(false);
});

// --- mode="manual" ---
//
// Manual mode turns AssemblyAI's turn detection off so Pipecat ends every turn:
// each VAD stop sends the buffered audio and a ForceEndpoint, which AssemblyAI
// answers with exactly one final (empty if nothing was said). Only
// assemblyai-stt-3-7-realtime-agent supports it; the server rejects other
// models with error 3006.

const MANUAL_MODEL = "assemblyai-stt-3-7-realtime-agent";

function _manualService(settings: Dict = {}): AssemblyAISTTService {
  return new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ model: MANUAL_MODEL, mode: "manual", ...settings }),
  });
}

test("test_mode_manual_sent_with_turn_silence_left_to_the_server", async () => {
  // No 100 ms defaults: max_turn_silence is manual mode's fallback turn end
  // (10000 ms by default), and 100 ms would end turns on every short pause.
  const query = await _query(_manualService());

  expect(query.mode).toEqual(["manual"]);
  expect("min_turn_silence" in query).toBe(false);
  expect("max_turn_silence" in query).toBe(false);
});

test("test_mode_manual_does_not_copy_min_turn_silence_into_max", async () => {
  const query = await _query(_manualService({ minTurnSilence: 400 }));

  expect(query.min_turn_silence).toEqual(["400"]);
  expect("max_turn_silence" in query).toBe(false);
});

test("test_mode_manual_sends_explicit_max_turn_silence", async () => {
  const query = await _query(_manualService({ maxTurnSilence: 5000 }));

  expect(query.max_turn_silence).toEqual(["5000"]);
});

describe("test_mode_manual_rejected_on_other_models", () => {
  for (const model of [
    "u3-rt-pro",
    "universal-3-5-pro",
    "universal-3-6-pro",
    "universal-streaming-english",
    "universal-streaming-multilingual",
  ]) {
    test(`[${model}]`, () => {
      expect(
        () =>
          new AssemblyAISTTService({
            apiKey: "test-key",
            settings: new Settings({ model, mode: "manual" }),
          }),
      ).toThrow(/manual/);
    });
  }
});

test("test_mode_manual_requires_vad_force_turn_endpoint", () => {
  // With AssemblyAI's turn detection mode nothing sends ForceEndpoint, so turns
  // would only end after max_turn_silence.
  expect(
    () =>
      new AssemblyAISTTService({
        apiKey: "test-key",
        vadForceTurnEndpoint: false,
        settings: new Settings({ model: MANUAL_MODEL, mode: "manual" }),
      }),
  ).toThrow(/vadForceTurnEndpoint/);
});

test("test_mode_manual_rejects_speaker_labels", () => {
  // With speaker labels on, the server uses its speaker-label turn defaults
  // instead of manual mode and would end turns Pipecat hasn't ended.
  expect(() => _manualService({ speakerLabels: true })).toThrow(/speaker_labels/);
});

test("test_speaker_labels_still_allowed_outside_manual_mode", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ mode: "balanced", speakerLabels: true }),
  });

  expect((await _query(service)).speaker_labels).toEqual(["true"]);
});

describe("test_other_modes_keep_pipecat_turn_silence", () => {
  for (const mode of ["min_latency", "balanced", "max_accuracy"]) {
    test(`[${mode}]`, async () => {
      const service = new AssemblyAISTTService({
        apiKey: "test-key",
        settings: new Settings({ mode }),
      });

      const query = await _query(service);
      expect(query.mode).toEqual([mode]);
      expect(query.min_turn_silence).toEqual(["100"]);
      expect(query.max_turn_silence).toEqual(["100"]);
    });
  }
});

// With mode unset, Pipecat mode picks manual mode on a model that supports it.

test("test_pipecat_mode_uses_manual_mode_by_default", async () => {
  const query = await _query(new AssemblyAISTTService({ apiKey: "test-key" }));

  expect(query.speech_model).toEqual([MANUAL_MODEL]);
  expect(query.mode).toEqual(["manual"]);
  expect("min_turn_silence" in query).toBe(false);
  expect("max_turn_silence" in query).toBe(false);
});

test("test_pipecat_mode_default_manual_mode_keeps_explicit_turn_silence", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ maxTurnSilence: 5000 }),
  });

  const query = await _query(service);
  expect(query.mode).toEqual(["manual"]);
  expect(query.max_turn_silence).toEqual(["5000"]);
});

describe("test_pipecat_mode_keeps_turn_silence_on_models_without_manual_mode", () => {
  for (const model of ["u3-rt-pro", "universal-3-5-pro", "universal-3-6-pro"]) {
    test(`[${model}]`, async () => {
      const service = new AssemblyAISTTService({
        apiKey: "test-key",
        settings: new Settings({ model }),
      });

      const query = await _query(service);
      expect("mode" in query).toBe(false);
      expect(query.min_turn_silence).toEqual(["100"]);
      expect(query.max_turn_silence).toEqual(["100"]);
    });
  }
});

test("test_pipecat_mode_skips_manual_mode_with_speaker_labels", async () => {
  // The server keeps its own turn detection with speaker labels on.
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ speakerLabels: true }),
  });

  const query = await _query(service);
  expect("mode" in query).toBe(false);
  expect(query.min_turn_silence).toEqual(["100"]);
  expect(query.max_turn_silence).toEqual(["100"]);
});

test("test_assemblyai_turn_detection_mode_does_not_use_manual_mode", async () => {
  const query = await _query(
    new AssemblyAISTTService({ apiKey: "test-key", vadForceTurnEndpoint: false }),
  );

  expect("mode" in query).toBe(false);
  expect("min_turn_silence" in query).toBe(false);
  expect("max_turn_silence" in query).toBe(false);
});

test("test_update_settings_ignores_switching_into_manual_mode", async () => {
  // Pipecat mode sent 100 ms turn silences at construction; manual mode with
  // those would end turns on every short pause.
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ mode: "balanced" }),
  });

  const [server] = await _run(service, [_update({ mode: "manual" })]);

  expect(_settings(service).mode).toBe("balanced");
  expect(server.reconnects).toBe(0);
});

test("test_update_settings_does_not_enter_manual_mode_on_a_model_change", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ model: "universal-3-6-pro" }),
  });

  const [server] = await _run(service, [_update({ model: MANUAL_MODEL })]);

  const query = server.query;
  expect(query.speech_model).toEqual([MANUAL_MODEL]);
  expect("mode" in query).toBe(false);
  expect(query.max_turn_silence).toEqual(["100"]);
  expect(server.reconnects).toBe(1);
});

describe("test_update_settings_leaves_manual_mode_for_a_preset", () => {
  const factories: [string, () => AssemblyAISTTService][] = [
    ["default", () => new AssemblyAISTTService({ apiKey: "test-key" })],
    ["manual", _manualService],
  ];
  for (const [name, serviceFactory] of factories) {
    test(`[${name}]`, async () => {
      const service = serviceFactory();

      const [server] = await _run(service, [_update({ mode: "balanced" })]);

      const query = server.query;
      expect(query.mode).toEqual(["balanced"]);
      expect(query.min_turn_silence).toEqual(["100"]);
      expect(query.max_turn_silence).toEqual(["100"]);
      expect(server.reconnects).toBe(1);
    });
  }
});

test("test_update_settings_default_manual_mode_left_for_a_model_without_it", async () => {
  const service = new AssemblyAISTTService({ apiKey: "test-key" });

  const [server] = await _run(service, [_update({ model: "universal-3-6-pro" })]);

  const query = server.query;
  expect(query.speech_model).toEqual(["universal-3-6-pro"]);
  expect("mode" in query).toBe(false);
  expect(query.min_turn_silence).toEqual(["100"]);
  expect(query.max_turn_silence).toEqual(["100"]);
  expect(server.reconnects).toBe(1);
});

test("test_update_settings_default_manual_mode_left_for_speaker_labels", async () => {
  const service = new AssemblyAISTTService({ apiKey: "test-key" });

  const [server] = await _run(service, [_update({ speakerLabels: true })]);

  const query = server.query;
  expect(query.speaker_labels).toEqual(["true"]);
  expect("mode" in query).toBe(false);
  expect(query.max_turn_silence).toEqual(["100"]);
  expect(server.reconnects).toBe(1);
});

test("test_update_settings_ignores_a_model_without_explicit_manual_mode", async () => {
  // The server would reject the reconnect with mode=manual on that model.
  const service = _manualService();

  const [server] = await _run(service, [_update({ model: "universal-3-6-pro" })]);

  expect(_settings(service).model).toBe(MANUAL_MODEL);
  expect(server.query.mode).toEqual(["manual"]);
  expect(server.reconnects).toBe(0);
});

test("test_update_settings_still_switches_between_other_modes", async () => {
  const service = new AssemblyAISTTService({
    apiKey: "test-key",
    settings: new Settings({ mode: "balanced" }),
  });

  const [server] = await _run(service, [_update({ mode: "max_accuracy" })]);

  expect(_settings(service).mode).toBe("max_accuracy");
  expect(server.query.mode).toEqual(["max_accuracy"]);
  expect(server.reconnects).toBe(1);
});

test("test_update_settings_ignores_speaker_labels_in_manual_mode", async () => {
  const service = _manualService();

  const [server] = await _run(service, [_update({ speakerLabels: true })]);

  expect(_settings(service).speakerLabels).toBeNull();
  expect(server.reconnects).toBe(0);
});

describe("test_vad_stop_sends_force_endpoint_after_the_buffered_audio", () => {
  // The tail of the turn reaches AssemblyAI before the ForceEndpoint, so the
  // final covers all of it.
  for (const manual of [true, false]) {
    test(`[${manual}]`, async () => {
      const service = manual ? _manualService() : new AssemblyAISTTService({ apiKey: "test-key" });

      const [server, down] = await _run(
        service,
        [
          _audio(130), // two full 50 ms chunks and a 30 ms tail
          _vadStop(),
        ],
        { forceEndpointReply: _turn("Hello", { endOfTurn: true }) },
      );

      expect(server.sent.slice(0, 3).map((m) => (m as Uint8Array).length / 32)).toEqual([
        50, 50, 30,
      ]);
      expect(server.sent[3]).toBe(FORCE_ENDPOINT);
      // The ForceEndpoint's final is marked finalized.
      const transcriptions = down.filter((f) => f instanceof TranscriptionFrame);
      expect(transcriptions.map((f) => [(f as TranscriptionFrame).text, f.finalized])).toEqual([
        ["Hello", true],
      ]);
    });
  }
});

test("test_vad_stop_sends_force_endpoint_when_no_audio_is_left", async () => {
  const service = _manualService();

  const [server] = await _run(service, [_audio(100), _vadStop()]);

  expect(server.sent.slice(0, 2).map((m) => (m as Uint8Array).length / 32)).toEqual([50, 50]);
  expect(server.sent.slice(2)).toEqual([FORCE_ENDPOINT, TERMINATE]);
});

test("test_vad_stop_holds_a_tail_under_20ms_for_the_next_chunk", async () => {
  // AssemblyAI rejects audio chunks under 20 ms (error 3007), and a VAD stop can
  // leave a shorter tail. It goes out at the start of the next chunk: padding it
  // would insert audio and shift every later word timestamp.
  const service = _manualService();

  const [server] = await _run(service, [_audio(10, [1, 0]), _vadStop(), _audio(40, [2, 0])]);

  // One full chunk: the held 10 ms, then the next 40 ms, with nothing inserted.
  expect(server.sent).toEqual([
    FORCE_ENDPOINT,
    _concat(_pcm(10, [1, 0]), _pcm(40, [2, 0])),
    TERMINATE,
  ]);
});

test("test_disconnect_pads_a_tail_under_20ms", async () => {
  // No audio follows the last tail, so it's padded with silence instead.
  const service = _manualService();

  const [server] = await _run(service, [_audio(10)]);

  expect(server.sent).toEqual([_concat(_pcm(10), new Uint8Array(320)), TERMINATE]); // 10 ms, padded to 20 ms
});

function _emptyFinal(): Dict {
  return _turn("", { endOfTurn: true });
}

test("test_empty_final_after_force_endpoint_finalizes_the_turn", async () => {
  // A ForceEndpoint with nothing to end gets an empty final. It still confirms
  // the finalize, so the user turn doesn't wait out the STT timeout.
  const service = _manualService();

  const [, down] = await _run(service, [_vadStop()], { forceEndpointReply: _emptyFinal() });

  expect(down.filter((f) => f instanceof DataFrame).map((f) => f.constructor)).toEqual([
    TranscriptionFinalizedFrame,
  ]);
});

test("test_empty_final_without_force_endpoint_pushes_nothing", async () => {
  const service = _manualService();

  const [, down] = await _run(service, [new ServerMessageFrame(_emptyFinal())]);

  expect(down.filter((f) => f instanceof DataFrame)).toEqual([]);
});

test("test_empty_final_in_assemblyai_turn_detection_mode_pushes_nothing", async () => {
  const service = new AssemblyAISTTService({ apiKey: "test-key", vadForceTurnEndpoint: false });
  service.requestFinalize();

  const [, down] = await _run(service, [new ServerMessageFrame(_emptyFinal())]);

  expect(down.filter((f) => f instanceof DataFrame)).toEqual([]);
});

/** Have the server send a message and return the errors the service pushed. */
async function _errors(service: AssemblyAISTTService, message: Dict): Promise<ErrorFrame[]> {
  const [, , up] = await _run(service, [new ServerMessageFrame(message)]);
  return up.filter((f): f is ErrorFrame => f instanceof ErrorFrame);
}

test("test_error_message_handling", async () => {
  const service = new AssemblyAISTTService({ apiKey: "test-key" });

  const errors = await _errors(service, {
    type: "Error",
    error_code: 3005,
    error: "Session duration exceeded",
  });

  expect(errors.length).toBe(1);
  expect(errors[0]!.error.endsWith("AssemblyAI STT error [3005]: Session duration exceeded")).toBe(
    true,
  );
  expect(errors[0]!.category).toBe(ErrorCategory.UNKNOWN);
});

describe("test_error_message_category", () => {
  const cases: [number, ErrorCategory][] = [
    [1008, ErrorCategory.AUTHENTICATION],
    [3006, ErrorCategory.INVALID_REQUEST],
    [3007, ErrorCategory.INVALID_REQUEST],
    [3009, ErrorCategory.RATE_LIMIT],
  ];
  for (const [code, category] of cases) {
    test(`[${code}-${category.value}]`, async () => {
      const service = new AssemblyAISTTService({ apiKey: "test-key" });

      const errors = await _errors(service, { type: "Error", error_code: code, error: "x" });

      expect(errors.length).toBe(1);
      expect(errors[0]!.error.endsWith(`AssemblyAI STT error [${code}]: x`)).toBe(true);
      expect(errors[0]!.category).toBe(category);
    });
  }
});

test("test_error_message_without_error_code", async () => {
  const service = new AssemblyAISTTService({ apiKey: "test-key" });

  const errors = await _errors(service, { type: "Error", error: "Generic connection problem" });

  expect(errors.length).toBe(1);
  expect(errors[0]!.error.endsWith("AssemblyAI STT error: Generic connection problem")).toBe(true);
  expect(errors[0]!.category).toBe(ErrorCategory.UNKNOWN);
});
