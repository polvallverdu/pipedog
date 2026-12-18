// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_zoom_ai_realtime.py

/**
 * Tests for ZoomAIRealtimeLLMService and its session models.
 *
 * The service runs between two capturing processors, connected to a fake Voice
 * Agent: the fake records the events the service sends and feeds it server events.
 *
 * Porting notes:
 * - `monkeypatch.setattr("pipecat.services.zoom_ai.realtime.llm.websocket_connect", ...)`
 *   → `mock.module` of core's websocket service before the service modules are
 *   loaded (they are imported dynamically below), delegating to the running test's
 *   fake Voice Agent. The service modules are imported by relative path because
 *   `@pipedog/zoom-ai` is not a dependency of this package.
 * - `patch("asyncio.sleep", ...)` → `mock.module` of `@pipedog/asyncio` replacing `sleep`;
 *   the test's own waits keep the real one.
 * - `websockets.exceptions.InvalidStatus` → a stand-in error carrying the handshake
 *   `response` (status and body), which the service's `describeRefusal()` reads.
 * - `frame_processor_setup` (tests/frame_processor_helpers.py) is ported locally.
 * - `pytest.mark.parametrize` → one test per case, named with pytest's ids.
 * - DIVERGENCE: `test_bursty_16khz_audio_is_resampled_without_losing_any` patches the
 *   sinc stream resampler's clock (`time.time`) to open gaps over 0.2 s. The TypeScript
 *   resampler has no inactivity clearing (`clear_after_secs` is not ported), so there is no
 *   clock to patch; the test keeps its audio, chunking and assertions.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as asyncio from "@pipedog/asyncio";
import { createStreamResampler } from "@pipedog/core/audio/utils";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  type ErrorFrame,
  type Frame,
  type FrameType,
  FunctionCallInProgressFrame,
  InputAudioRawFrame,
  LLMContextFrame,
  LLMFullResponseEndFrame,
  LLMMessagesAppendFrame,
  LLMUpdateSettingsFrame,
  StartFrame,
  TTSAudioRawFrame,
} from "@pipedog/core/frames/frames";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import {
  FrameDirection,
  FrameProcessor,
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import type { FunctionCallParams } from "@pipedog/core/services/llm_service";
import * as websocketService from "@pipedog/core/services/websocket_service";
import { type BaseTaskManager, TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { base64ToBytes, bytesToBase64 } from "@pipedog/core/utils/base64";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";
import * as openaiEvents from "../src/realtime/events.ts";

type Dict = Record<string, any>;

// The test's own waits keep real time while a test shortens the reconnect backoff.
const _sleep = asyncio.sleep;

let websocketConnectImpl: (...args: any[]) => Promise<unknown> = websocketService.websocketConnect;
mock.module("@pipedog/core/services/websocket_service", () => ({
  ...websocketService,
  websocketConnect: (...args: any[]) => websocketConnectImpl(...args),
}));

let sleepImpl: (...args: any[]) => Promise<any> = _sleep;
mock.module("@pipedog/asyncio", () => ({
  ...asyncio,
  sleep: (...args: any[]) => sleepImpl(...args),
}));

// Loaded after the mocks are installed.
const events = await import("../../zoom-ai/src/realtime/events.ts");
const { ZoomAIRealtimeLLMService } = await import("../../zoom-ai/src/realtime/llm.ts");
const { OpenAIRealtimeLLMService } = await import("../src/realtime/llm.ts");

type ZoomService = InstanceType<typeof ZoomAIRealtimeLLMService>;

/** Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`. */
function frameProcessorSetup(
  taskManager: BaseTaskManager | null = null,
  options: Partial<FrameProcessorSetupOptions> = {},
): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    ...options,
    taskManager: taskManager as BaseTaskManager,
  });
}

const SESSION_CREATED = { type: "session.created", session: { listen: {}, think: {}, speak: {} } };
const SESSION_UPDATED = { type: "session.updated", session: {} };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function _waitUntil(predicate: () => unknown, timeout = 3.0): Promise<void> {
  const deadline = performance.now() / 1000 + timeout;
  while (!predicate()) {
    if (performance.now() / 1000 > deadline) {
      throw new Error("timed out waiting for the condition");
    }
    await _sleep(0.005);
  }
}

/** One Voice Agent connection: records what the service sends, feeds it server events. */
class FakeConnection {
  sent: Dict[] = [];
  closed = false;
  _waiting = false;
  readonly #queue: (string | null)[] = [];
  #waiter: (() => void) | null = null;

  async send(message: string): Promise<void> {
    this.sent.push(pyJsonLoads(message) as Dict);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.#put(null);
  }

  // Like asyncio.Queue: a message stays queued until the waiting getter runs, so
  // `incomingEmpty` is false between `feed()` and the service picking it up.
  #put(message: string | null): void {
    this.#queue.push(message);
    if (this.#waiter) {
      const waiter = this.#waiter;
      this.#waiter = null;
      waiter();
    }
  }

  async #get(): Promise<string | null> {
    while (this.#queue.length === 0) {
      await new Promise<void>((resolve) => {
        this.#waiter = resolve;
      });
    }
    return this.#queue.shift() as string | null;
  }

  get incomingEmpty(): boolean {
    return this.#queue.length === 0;
  }

  [Symbol.asyncIterator](): AsyncGenerator<string, void, unknown> {
    return this.#messages();
  }

  async *#messages(): AsyncGenerator<string, void, unknown> {
    while (true) {
      this._waiting = true;
      const message = await this.#get();
      this._waiting = false;
      if (message === null) {
        return;
      }
      yield message;
    }
  }

  feed(...serverEvents: Dict[]): void {
    for (const event of serverEvents) {
      this.#put(JSON.stringify(event));
    }
  }

  hangUp(): void {
    this.#put(null);
  }

  /** Feed server events and wait until the service has handled them all. */
  async receive(...serverEvents: Dict[]): Promise<void> {
    this.feed(...serverEvents);
    await _waitUntil(() => this._waiting && this.incomingEmpty);
  }

  of(kind: string): Dict[] {
    return this.sent.filter((event) => event.type === kind);
  }

  get sessionUpdates(): Dict[] {
    return this.of("session.update").map((event) => event.session);
  }

  get appendedAudio(): Uint8Array[] {
    return this.of("input_audio_buffer.append").map((e) => base64ToBytes(e.audio));
  }
}

/** Accepts the service's connections, or refuses them with the exceptions in `refusals`. */
class FakeVoiceAgent {
  connections: FakeConnection[] = [];
  handshakes: Dict[] = [];
  refusals: Error[] = [];

  connect = async (uri: string, options: Dict = {}): Promise<FakeConnection> => {
    this.handshakes.push({ uri, ...options });
    const refusal = this.refusals.shift();
    if (refusal) {
      throw refusal;
    }
    const connection = new FakeConnection();
    this.connections.push(connection);
    return connection;
  };

  get connection(): FakeConnection {
    return this.connections[this.connections.length - 1] as FakeConnection;
  }
}

let voiceAgent: FakeVoiceAgent;

beforeEach(() => {
  voiceAgent = new FakeVoiceAgent();
  websocketConnectImpl = voiceAgent.connect;
});

afterEach(() => {
  websocketConnectImpl = websocketService.websocketConnect;
  sleepImpl = _sleep;
});

/** Records the frames that reach it in one direction, then passes them on. */
class _Capture extends FrameProcessor {
  readonly #log: Frame[];
  readonly #direction: FrameDirection;

  constructor(log: Frame[], direction: FrameDirection) {
    super({ enableDirectMode: true });
    this.#log = log;
    this.#direction = direction;
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (direction === this.#direction) {
      this.#log.push(frame);
    }
    await this.pushFrame(frame, direction);
  }
}

/** A running service and the frames it pushed each way. */
class _Run {
  readonly service: ZoomService;
  down: Frame[] = [];
  up: Frame[] = [];

  constructor(service: ZoomService) {
    this.service = service;
  }

  get errors(): ErrorFrame[] {
    return this.up.filter((frame) => frame.constructor.name === "ErrorFrame") as ErrorFrame[];
  }

  /** The pushed errors, without the session's tracking id. */
  get errorMessages(): string[] {
    return this.errors.map((e) => e.error.replace(/ \(tracking_id=[^)]*\)$/, ""));
  }

  of<T extends Frame>(frameType: FrameType): T[] {
    return this.down.filter((frame) => frame instanceof frameType) as T[];
  }

  async send(
    frames: Frame | Frame[],
    direction: FrameDirection = FrameDirection.DOWNSTREAM,
  ): Promise<void> {
    for (const frame of Array.isArray(frames) ? frames : [frames]) {
      await this.service.processFrame(frame, direction);
    }
  }
}

/** Set the service up (it connects) and start it between two capturing processors. */
async function _running<T>(
  service: ZoomService,
  body: (run: _Run) => Promise<T>,
  setupOptions: Partial<FrameProcessorSetupOptions> = {},
): Promise<T> {
  const manager = new TaskManager();
  const run = new _Run(service);
  const before = new _Capture(run.up, FrameDirection.UPSTREAM);
  const after = new _Capture(run.down, FrameDirection.DOWNSTREAM);
  before.link(service);
  service.link(after);
  const processors = [before, service, after];
  // Function calls hand the worker's app resources to their handlers.
  const worker = { appResources: null, workerRunner: null } as any;
  for (const processor of processors) {
    await processor.setup(
      frameProcessorSetup(manager, { pipelineWorker: worker, ...setupOptions }),
    );
  }
  await run.send(new StartFrame());
  try {
    return await body(run);
  } finally {
    for (const processor of processors) {
      await processor.cleanup();
    }
    for (const task of [...manager.currentTasks()]) {
      await manager.cancelTask(task);
    }
  }
}

function _service(settings: Dict = {}): ZoomService {
  return new ZoomAIRealtimeLLMService({
    apiKey: "test-key",
    settings:
      Object.keys(settings).length > 0
        ? new ZoomAIRealtimeLLMService.Settings(settings)
        : undefined,
  });
}

/** The session update the service sends once the session is created. */
async function _firstSessionUpdate(
  service: ZoomService,
  setupOptions: Partial<FrameProcessorSetupOptions> = {},
): Promise<Dict> {
  return _running(
    service,
    async () => {
      await voiceAgent.connection.receive(SESSION_CREATED);
      const sessions = voiceAgent.connection.sessionUpdates;
      expect(sessions.length).toBe(1);
      return sessions[0] as Dict;
    },
    setupOptions,
  );
}

/** The session update a settings change sends once the session is configured. */
async function _laterSessionUpdate(service: ZoomService, delta?: any): Promise<Dict> {
  const settingsDelta =
    delta ?? new ZoomAIRealtimeLLMService.Settings({ systemInstruction: "Be brief." });
  return _running(service, async (run) => {
    await voiceAgent.connection.receive(SESSION_CREATED, SESSION_UPDATED);
    await run.send(new LLMUpdateSettingsFrame({ delta: settingsDelta }));
    const updates = voiceAgent.connection.sessionUpdates;
    expect(updates.length).toBe(2);
    return updates[1] as Dict;
  });
}

/** Give the service a context and a ready session, so it asks for a reply; its event id. */
async function _startAResponse(run: _Run, connection: FakeConnection): Promise<string> {
  const context = new LLMContext({ messages: [{ role: "user", content: "Hello." }] });
  await run.send(new LLMContextFrame({ context }));
  await connection.receive(SESSION_CREATED, SESSION_UPDATED);
  const creates = connection.of("response.create");
  expect(creates.length).toBe(1);
  return (creates[0] as Dict).event_id;
}

function _audioDelta(pcm: Uint8Array, itemId = "i1"): Dict {
  return {
    type: "response.output_audio.delta",
    response_id: "r1",
    item_id: itemId,
    output_index: 0,
    content_index: 0,
    delta: bytesToBase64(pcm),
  };
}

function _concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function _agentAudio(run: _Run): Uint8Array {
  return _concat(run.of<TTSAudioRawFrame>(TTSAudioRawFrame).map((frame) => frame.audio));
}

/** Repeat a byte pair `count` times, as Python's `bytes([a, b]) * count`. */
function _repeat(pair: number[], count: number): Uint8Array {
  const out = new Uint8Array(pair.length * count);
  for (let i = 0; i < count; i++) out.set(pair, i * pair.length);
  return out;
}

function _int16(bytes: Uint8Array): Int16Array {
  return new Int16Array(bytes.slice().buffer);
}

/** Shorten the reconnect backoff, recording each wait. */
async function _recordedBackoff<T>(body: (delays: number[]) => Promise<T>): Promise<T> {
  const delays: number[] = [];
  sleepImpl = async (delay: number) => {
    delays.push(delay);
    await _sleep(0);
  };
  try {
    return await body(delays);
  } finally {
    sleepImpl = _sleep;
  }
}

function expectCloseTo(actual: number, expected: number, rel: number): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(Math.abs(expected) * rel);
}

// ---------------------------------------------------------------------------
// Session models
// ---------------------------------------------------------------------------

describe("session models", () => {
  test("test_unset_fields_are_omitted_and_type_is_always_sent", () => {
    const update = new events.SessionUpdateEvent({
      session: new events.SessionProperties({
        listen: new events.Listen({
          transcription: new events.Transcription({ language: "en" }),
        }),
        speak: new events.Speak({ voice: "jenna" }),
      }),
    });
    expect(update.toWire()).toEqual({
      type: "session.update",
      session: {
        listen: { transcription: { language: "en" } },
        speak: { voice: "jenna" },
      },
    });
  });

  test("test_speak_set_to_none_is_sent_as_null", () => {
    const session = new events.SessionProperties({ speak: null });
    expect(new events.SessionUpdateEvent({ session }).toWire().session).toEqual({ speak: null });
  });

  test("test_provider_carries_headers_and_metadata", () => {
    const provider = new events.Provider({
      type: "openai",
      model: "gpt-5",
      headers: { "X-Api-Key": "k" },
      metadata: { context_window: 1000000 },
    });
    expect(provider.modelDump({ excludeUnset: true })).toEqual({
      type: "openai",
      model: "gpt-5",
      headers: { "X-Api-Key": "k" },
      metadata: { context_window: 1000000 },
    });
  });
});

// ---------------------------------------------------------------------------
// Service configuration and session updates
// ---------------------------------------------------------------------------

describe("service configuration and session updates", () => {
  test("test_defaults", () => {
    const service = _service();
    // No ?model= query: the model is in the session.
    expect(service.baseUrl).toBe("wss://api.zoom.us/v2/ws/aiservices/voice-agent/live");
    expect(service.settings.model).toBe("gemma-4");
  });

  test("test_session_update_carries_listen_think_and_speak", async () => {
    const service = _service({
      systemInstruction: "Be brief.",
      listen: new events.Listen({
        transcription: new events.Transcription({
          language: "en",
          vocabulary: new events.Vocabulary({ phrases: ["Pipecat"] }),
        }),
      }),
      speak: new events.Speak({ voice: "ariel" }),
    });
    const session = await _firstSessionUpdate(service, { audioInSampleRate: 8000 });
    expect(session.listen).toEqual({
      format: { type: "pcm16", rate: 8000 },
      transcription: { language: "en", vocabulary: { phrases: ["Pipecat"] } },
    });
    expect(session.think.provider).toEqual({ type: "zoom", model: "gemma-4" });
    expect(session.think.instructions).toBe("Be brief.");
    expect(session.speak).toEqual({ format: { type: "pcm16", rate: 16000 }, voice: "ariel" });
  });

  test("test_listen_is_left_out_once_the_session_is_configured", async () => {
    const service = _service({
      listen: new events.Listen({ transcription: new events.Transcription({ language: "en" }) }),
    });
    const session = await _laterSessionUpdate(service);
    expect("listen" in session).toBe(false);
    expect("think" in session).toBe(true);
    expect("speak" in session).toBe(false); // nothing about speaking changed
  });

  test("test_voice_from_openai_audio_settings_is_used_when_speak_names_none", async () => {
    const service = _service({
      sessionProperties: new openaiEvents.SessionProperties({
        audio: new openaiEvents.AudioConfiguration({
          output: new openaiEvents.AudioOutput({ voice: "tony", speed: 0.9 }),
        }),
      }),
    });
    const session = await _firstSessionUpdate(service);
    expect(session.speak.voice).toBe("tony");
    expect("speed" in session.speak).toBe(false); // not a Voice Agent setting
  });

  test("test_text_only_sessions_send_speak_as_null", async () => {
    const service = _service({
      sessionProperties: new openaiEvents.SessionProperties({ outputModalities: ["text"] }),
    });
    const session = await _firstSessionUpdate(service);
    expect(session.speak).toBeNull();
  });

  test("test_think_carries_tool_choice_token_limit_and_reasoning", async () => {
    const service = _service({
      sessionProperties: new openaiEvents.SessionProperties({
        toolChoice: "required",
        maxOutputTokens: 200,
        reasoning: new openaiEvents.Reasoning({ effort: "low" }),
      }),
    });
    const session = await _firstSessionUpdate(service);
    const think = session.think;
    expect(think.tool_choice).toBe("required");
    expect(think.response_token_limit).toBe(200);
    expect(think.reasoning).toEqual({ effort: "low" });
  });

  test("test_turn_detection_is_always_the_servers", () => {
    const sessionProperties = new openaiEvents.SessionProperties({
      audio: new openaiEvents.AudioConfiguration({
        input: new openaiEvents.AudioInput({ turnDetection: false }),
      }),
    });
    const openai = new OpenAIRealtimeLLMService({
      apiKey: "test-key",
      settings: new OpenAIRealtimeLLMService.Settings({ sessionProperties }),
    });
    expect((openai.serviceMetadataFrame() as any).userTurnStrategies).toBeNull();
    // The Voice Agent detects turns whatever the settings say.
    const service = _service({ sessionProperties });
    expect((service.serviceMetadataFrame() as any).userTurnStrategies).not.toBeNull();
  });

  test("test_a_speak_update_sends_a_session_update", async () => {
    const delta = new ZoomAIRealtimeLLMService.Settings({
      speak: new events.Speak({ voice: "alex" }),
    });
    const session = await _laterSessionUpdate(_service(), delta);
    expect(session.speak.voice).toBe("alex");
  });

  test("test_audio_waits_for_the_session_to_be_configured", async () => {
    await _running(_service(), async (run) => {
      const connection = voiceAgent.connection;
      const frame = new InputAudioRawFrame({
        audio: _repeat([1, 0], 160),
        sampleRate: 16000,
        numChannels: 1,
      });
      await run.send(frame);
      await connection.receive(SESSION_CREATED);
      expect(connection.appendedAudio).toEqual([]); // held until the session is ready
      await connection.receive(SESSION_UPDATED);
      expect(connection.appendedAudio).toEqual([frame.audio]);
      await run.send(frame);
      expect(connection.appendedAudio).toEqual([frame.audio, frame.audio]);
    });
  });

  test("test_held_audio_is_sent_once_the_session_is_ready", async () => {
    await _running(_service(), async (run) => {
      const connection = voiceAgent.connection;
      for (let n = 0; n < 5; n++) {
        // five seconds while connecting; only the latest three are kept
        await run.send(
          new InputAudioRawFrame({
            audio: _repeat([n, 0], 16000),
            sampleRate: 16000,
            numChannels: 1,
          }),
        );
      }
      await connection.receive(SESSION_CREATED, SESSION_UPDATED);
      const held = _concat(connection.appendedAudio);
      expect(held).toEqual(
        _concat([_repeat([2, 0], 16000), _repeat([3, 0], 16000), _repeat([4, 0], 16000)]),
      );
    });
  });

  test("test_input_audio_is_resampled_and_sent_in_small_messages", async () => {
    await _running(_service(), async (run) => {
      const connection = voiceAgent.connection;
      await connection.receive(SESSION_CREATED, SESSION_UPDATED);
      const oneSecond48k = _repeat([1, 0], 48000);
      await run.send(
        new InputAudioRawFrame({ audio: oneSecond48k, sampleRate: 48000, numChannels: 1 }),
      );
      const appends = connection.of("input_audio_buffer.append");
      expect(appends.length).toBeGreaterThan(1);
      expect(appends.every((e) => pyJsonDumps(e).length < 32 * 1024)).toBe(true);
      expectCloseTo(
        connection.appendedAudio.reduce((n, c) => n + c.length, 0),
        32000,
        0.1,
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Server events
// ---------------------------------------------------------------------------

describe("server events", () => {
  test("test_item_created_is_delivered_as_item_added", async () => {
    const service = _service();
    const items: string[] = [];

    service.eventHandler("on_conversation_item_created", async (_service: any, itemId: string) => {
      items.push(itemId);
    });

    await _running(service, async () => {
      await voiceAgent.connection.receive({
        type: "conversation.item.created",
        event_id: "e1",
        item: { id: "i1", type: "message", role: "user", content: [] },
      });
      await _waitUntil(() => items.length === 1 && items[0] === "i1");
    });
  });

  test("test_response_events_get_the_fields_the_event_models_require", async () => {
    await _running(_service(), async (run) => {
      await voiceAgent.connection.receive(
        {
          type: "response.created",
          response: {
            id: "r1",
            status: "in_progress",
            // the Voice Agent's audio settings, not the OpenAI shape
            audio: { output: { format: { type: "audio/pcm", rate: 16000 } } },
          },
        },
        {
          type: "response.done",
          response: {
            id: "r1",
            status: "cancelled",
            usage: { input_tokens: 3, output_tokens: 0, total_tokens: 3 },
          },
        },
        { type: "response.done", response: { id: "r2", status: "failed" } },
      );
      expect(run.of(LLMFullResponseEndFrame).length).toBe(2);
      expect(run.errorMessages).toEqual(["Zoom Voice Agent response failed"]);
    });
  });

  test("test_unknown_events_are_ignored", async () => {
    await _running(_service(), async (run) => {
      const connection = voiceAgent.connection;
      await connection.receive({ type: "input_audio_buffer.timeout_triggered" }, SESSION_CREATED);
      expect(connection.sessionUpdates.length).toBe(1);
      expect(run.errors).toEqual([]);
    });
  });

  test("test_non_fatal_errors_are_reported_without_ending_the_session", async () => {
    await _running(_service(), async (run) => {
      const connection = voiceAgent.connection;
      await connection.receive(SESSION_CREATED, SESSION_UPDATED, {
        type: "error",
        error: { type: "invalid_request_error", message: "bad voice" },
      });
      expect(run.errorMessages).toEqual(["Zoom Voice Agent error: bad voice"]);
      expect(run.service.isUsable).toBe(true);
      connection.feed({
        type: "error",
        error: { code: "idle_timeout", message: "idle", fatal: true },
      });
      await _waitUntil(() => run.errors.length === 2);
      expect(run.errorMessages[run.errorMessages.length - 1]).toBe(
        "Zoom Voice Agent session ended: idle",
      );
      expect(run.service.isUsable).toBe(false);
      expect(voiceAgent.connections.length).toBe(1);
    });
  });

  test("test_expected_errors_are_not_pushed_as_error_frames", async () => {
    await _running(_service(), async (run) => {
      await voiceAgent.connection.receive(
        ...[
          "No active response to cancel",
          "Conversation already has an active response in progress",
          "speech synthesis failed",
        ].map((message) => ({ type: "error", error: { type: "server_error", message } })),
      );
      expect(run.errorMessages).toEqual(["Zoom Voice Agent error: speech synthesis failed"]);
    });
  });

  test("test_agent_audio_at_another_rate_is_resampled_to_24khz", async () => {
    const pcm16k = _repeat([0x10, 0x00], 1600); // 100 ms at 16 kHz
    await _running(_service(), async (run) => {
      await voiceAgent.connection.receive(
        { type: "session.updated", session: { speak: { format: { rate: 16000 } } } },
        ...Array.from({ length: 5 }, () => _audioDelta(pcm16k)),
      );
      expect(new Set(run.of<TTSAudioRawFrame>(TTSAudioRawFrame).map((f) => f.sampleRate))).toEqual(
        new Set([24000]),
      );
      expectCloseTo(_agentAudio(run).length, pcm16k.length * 5 * 1.5, 0.1);
    });
  });

  test("test_audio_deltas_that_end_mid_sample_are_joined", async () => {
    const pcm = _repeat([0x10, 0x00], 8001); // 500 ms at 16 kHz, split below mid-sample
    await _running(_service(), async (run) => {
      await voiceAgent.connection.receive(
        { type: "session.updated", session: { speak: { format: { rate: 16000 } } } },
        _audioDelta(pcm.slice(0, 5001)),
        _audioDelta(pcm.slice(5001)),
      );
      const chunks = run.of<TTSAudioRawFrame>(TTSAudioRawFrame).map((frame) => frame.audio);
      expect(chunks.every((c) => c.length % 2 === 0)).toBe(true);
      expectCloseTo(
        chunks.reduce((n, c) => n + c.length, 0),
        pcm.length * 1.5,
        0.1,
      );
    });
  });

  test("test_16khz_agent_audio_is_resampled_by_default", async () => {
    // Without a session.updated naming the rate, agent audio is taken as 16 kHz.
    const pcm = _repeat([1, 0], 1600); // 100 ms at 16 kHz
    await _running(_service(), async (run) => {
      await voiceAgent.connection.receive(
        { type: "response.created", response: { id: "r1", status: "in_progress" } },
        _audioDelta(pcm),
      );
      expect(_agentAudio(run).length).toBeGreaterThan(pcm.length); // upsampled towards 24 kHz
    });
  });

  test("test_bursty_16khz_audio_is_resampled_without_losing_any", async () => {
    // Deltas arrive in bursts with gaps over 0.2 s; none of the audio may be dropped.
    const tone = new Int16Array(16000 * 2);
    for (let i = 0; i < tone.length; i++) {
      tone[i] = Math.trunc(Math.sin((i * 2 * Math.PI * 220) / 16000) * 8000);
    }
    const pcm = new Uint8Array(tone.buffer);
    const cuts = [0];
    for (let c = 4001; c < pcm.length; c += 4000) cuts.push(c); // ~125 ms each, cut mid-sample
    cuts.push(pcm.length);
    const chunks = cuts.slice(0, -1).map((a, i) => pcm.slice(a, cuts[i + 1]));

    const ids = { response_id: "r", item_id: "i", output_index: 0, content_index: 0 };
    const messages = [
      { type: "session.updated", session: { speak: { format: { rate: 16000 } } } },
      { type: "response.created", response: { id: "r" } },
      ...chunks.map((c) => _audioDelta(c, "i")),
      { type: "response.output_audio.done", ...ids },
    ];
    const audio = await _running(_service(), async (run) => {
      for (const message of messages) {
        await voiceAgent.connection.receive(message);
      }
      return _agentAudio(run);
    });

    // The whole tone resampled in one go, its tail flushed.
    const resampler = createStreamResampler();
    const whole = _concat([await resampler.resample(pcm, 16000, 24000), await resampler.flush()]);
    const want = _int16(whole);
    const got = _int16(audio);
    expect(got.length).toBe(want.length); // nothing dropped at the gaps, the tail flushed at the end
    let maxDiff = 0;
    for (let i = 0; i < got.length; i++) {
      maxDiff = Math.max(maxDiff, Math.abs((got[i] as number) - (want[i] as number)));
    }
    expect(maxDiff).toBeLessThanOrEqual(1);
  });

  test("test_events_reach_the_openai_realtime_handlers", async () => {
    const service = _service();
    const items: string[] = [];

    service.eventHandler("on_conversation_item_created", async (_service: any, itemId: string) => {
      items.push(itemId);
    });

    await _running(service, async (run) => {
      const connection = voiceAgent.connection;
      await connection.receive(
        SESSION_CREATED,
        { type: "error", error: { message: "rejected" } },
        {
          type: "conversation.item.created",
          item: { id: "i1", type: "message", role: "user", content: [] },
        },
      );
      expect(connection.sessionUpdates.length).toBe(1);
      expect(run.errorMessages).toEqual(["Zoom Voice Agent error: rejected"]);
      await _waitUntil(() => items.length === 1 && items[0] === "i1");
    });
  });

  test("test_enveloped_events_are_unwrapped", async () => {
    await _running(_service(), async () => {
      const connection = voiceAgent.connection;
      await connection.receive({ type: "session.created", payload: SESSION_CREATED });
      expect(connection.sessionUpdates.length).toBe(1);
    });
  });
});

// ---------------------------------------------------------------------------
// Function calls
// ---------------------------------------------------------------------------

describe("function calls", () => {
  test("test_a_tool_result_is_created_right_after_its_call", async () => {
    const service = _service();

    const f = async (params: FunctionCallParams) => {
      await params.resultCallback({ ok: true });
    };

    service.registerFunction("f", f);
    await _running(service, async (run) => {
      const connection = voiceAgent.connection;
      await run.send(new LLMContextFrame({ context: new LLMContext() }));
      await connection.receive(
        {
          type: "conversation.item.created",
          previous_item_id: "user_1",
          item: {
            id: "fc_1",
            type: "function_call",
            call_id: "call_1",
            name: "f",
            arguments: "{}",
          },
        },
        {
          type: "response.function_call_arguments.done",
          response_id: "r1",
          item_id: "fc_1",
          output_index: 0,
          call_id: "call_1",
          arguments: "{}",
        },
      );
      await _waitUntil(() => connection.of("conversation.item.create").length > 0);
      const creates = connection.of("conversation.item.create");
      expect(creates.length).toBe(1);
      const event = creates[0] as Dict;
      expect(event.previous_item_id).toBe("fc_1");
      expect(event.item.type).toBe("function_call_output");
      expect(event.item.call_id).toBe("call_1");
      expect(pyJsonLoads(event.item.output)).toEqual({ ok: true });
    });
  });

  test("test_a_call_with_empty_arguments_still_runs", async () => {
    const service = _service();
    const calls: Dict[] = [];

    const getTime = async (params: FunctionCallParams) => {
      calls.push({ ...params.arguments });
      await params.resultCallback("noon");
    };

    service.registerFunction("get_time", getTime);
    await _running(service, async (run) => {
      await run.send(new LLMContextFrame({ context: new LLMContext() }));
      await voiceAgent.connection.receive(
        {
          type: "conversation.item.created",
          item: {
            id: "fc_1",
            type: "function_call",
            call_id: "call_1",
            name: "get_time",
            arguments: "",
          },
        },
        {
          type: "response.function_call_arguments.done",
          response_id: "r1",
          item_id: "fc_1",
          output_index: 0,
          call_id: "call_1",
          arguments: "",
        },
      );
      await _waitUntil(() => calls.length === 1 && Object.keys(calls[0] as Dict).length === 0);
      const inProgress = run.of<FunctionCallInProgressFrame>(FunctionCallInProgressFrame);
      expect(inProgress.length).toBe(1);
      expect((inProgress[0] as FunctionCallInProgressFrame).functionName).toBe("get_time");
    });
  });
});

// ---------------------------------------------------------------------------
// Responses and errors
// ---------------------------------------------------------------------------

describe("responses and errors", () => {
  test("test_a_rejected_response_create_does_not_leave_a_response_active", async () => {
    await _running(_service(), async (run) => {
      const connection = voiceAgent.connection;
      const eventId = await _startAResponse(run, connection);
      // no response object: the Voice Agent refuses one
      expect(connection.of("response.create")).toEqual([
        { type: "response.create", event_id: eventId },
      ]);
      await connection.receive({
        type: "error",
        error: { type: "invalid_request_error", message: "bad tools", event_id: eventId },
      });
      expect(run.errorMessages).toEqual(["Zoom Voice Agent error: bad tools"]);
      expect(run.of(LLMFullResponseEndFrame).length).toBe(1);

      // No response is running, so the next one is asked for right away.
      await run.send(
        new LLMMessagesAppendFrame({ messages: [{ role: "user", content: "Again." }] }),
      );
      await run.send(new LLMContextFrame({ context: new LLMContext() }), FrameDirection.UPSTREAM);
      expect(connection.of("response.create").length).toBe(2);
    });
  });

  test("test_a_response_create_refused_for_a_running_response_keeps_it_active", async () => {
    await _running(_service(), async (run) => {
      const connection = voiceAgent.connection;
      const eventId = await _startAResponse(run, connection);
      await connection.receive({
        type: "error",
        error: { message: "Conversation already has an active response", event_id: eventId },
      });
      expect(run.errors).toEqual([]);
      expect(run.of(LLMFullResponseEndFrame)).toEqual([]); // that response's response.done ends it

      // Something new to answer arrives; the reply is asked for again once that one is done.
      await run.send(
        new LLMMessagesAppendFrame({ messages: [{ role: "user", content: "Again." }] }),
      );
      expect(connection.of("response.create").length).toBe(1);
      await connection.receive({
        type: "response.done",
        response: { id: "r1", status: "completed" },
      });
      expect(connection.of("response.create").length).toBe(2);
    });
  });

  const errorEvents: [string, (eventId: string) => Dict][] = [
    ["in-the-event", (eventId) => ({ type: "error", event_id: eventId, error: { message: "x" } })],
    ["in-the-error", (eventId) => ({ type: "error", error: { message: "x", event_id: eventId } })],
  ];
  for (const [id, errorEvent] of errorEvents) {
    test(`test_an_error_names_its_client_event_in_the_error_or_the_event[${id}]`, async () => {
      await _running(_service(), async (run) => {
        const connection = voiceAgent.connection;
        const eventId = await _startAResponse(run, connection);
        await connection.receive(errorEvent(eventId));
        // Taken as the refusal of that response.create: the response is over.
        expect(run.of(LLMFullResponseEndFrame).length).toBe(1);
        expect(run.errorMessages).toEqual(["Zoom Voice Agent error: x"]);
      });
    });
  }

  test("test_an_uncorrelated_refusal_of_a_response_is_recognized", async () => {
    // The dev server's errors don't name the client event they answer.
    await _running(_service(), async (run) => {
      const connection = voiceAgent.connection;
      await _startAResponse(run, connection);
      await connection.receive({
        type: "error",
        error: {
          message: "invalid client event: response.output_modalities.0: bad",
          event_id: "event_x",
        },
      });
      expect(run.of(LLMFullResponseEndFrame).length).toBe(1);
    });
  });

  test("test_a_failed_item_retrieve_is_passed_on", async () => {
    await _running(_service(), async (run) => {
      const connection = voiceAgent.connection;
      const retrieve = run.service.retrieveConversationItem("item_1");
      const settled = retrieve.then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error }),
      );
      await _waitUntil(() => connection.of("conversation.item.retrieve").length > 0);
      await connection.receive({
        type: "error",
        error: { message: "no such item", event_id: "rci_item_1" },
      });
      const result = await Promise.race([
        settled,
        _sleep(3.0).then(() => {
          throw new Error("timed out");
        }),
      ]);
      expect(result.ok).toBe(false);
      expect(String((result as any).error?.message)).toMatch(/no such item/);
      expect(run.errors).toEqual([]);
    });
  });

  test("test_rejected_session_settings_are_a_permanent_invalid_request", async () => {
    const message = "invalid client event: session.audio.output.voice: Input should be 'alex'";
    const service = _service({ speak: new events.Speak({ voice: "nosuchvoice" }) });
    const delays = await _recordedBackoff(async (delays) => {
      await _running(service, async (run) => {
        const connection = voiceAgent.connection;
        connection.feed(
          SESSION_CREATED, // the first update of the connection
          { type: "error", error: { type: "invalid_request_error", message } },
        );
        await _waitUntil(() => connection.closed);
        expect(run.errorMessages).toEqual([
          `Zoom Voice Agent rejected the session settings: ${message}`,
        ]);
        expect((run.errors[run.errors.length - 1] as ErrorFrame).category).toBe(
          ErrorCategory.INVALID_REQUEST,
        );
        expect(run.service.isUsable).toBe(false);
      });
      return delays;
    });

    // The same settings would be refused again: no wait to reconnect, and no
    // new session, by the time the service has stopped.
    expect(delays).toEqual([]);
    expect(voiceAgent.handshakes.length).toBe(1);
  });

  test("test_a_rejected_update_leaves_a_configured_session_running", async () => {
    const message = "invalid client event: session.audio.output.voice: Input should be 'alex'";
    await _running(_service(), async (run) => {
      const connection = voiceAgent.connection;
      await connection.receive(SESSION_CREATED, SESSION_UPDATED, {
        type: "error",
        error: { type: "invalid_request_error", message },
      });
      expect(run.errorMessages).toEqual([`Zoom Voice Agent error: ${message}`]);
      expect((run.errors[run.errors.length - 1] as ErrorFrame).category).toBe(
        ErrorCategory.UNKNOWN,
      );
      expect(run.service.isUsable).toBe(true);
      expect(connection.closed).toBe(false);
    });
  });

  test("test_later_updates_leave_out_the_model_and_audio_formats", async () => {
    // Only think and speak's voice and speed may change once the session is configured.
    const session = await _laterSessionUpdate(
      _service({ speak: new events.Speak({ voice: "jenna" }) }),
    );
    expect("provider" in session.think).toBe(false);
    expect(session.speak).toEqual({ voice: "jenna" });
  });

  test("test_listen_and_speak_settings_can_be_dicts", () => {
    const service = _service({
      listen: { transcription: { language: "en", vocabulary: { phrases: ["Zoom"] } } },
      speak: { voice: "jenna" },
    });
    const settings = service.settings;
    expect(settings).toBeInstanceOf(ZoomAIRealtimeLLMService.Settings);
    expect(settings.listen).toBeInstanceOf(events.Listen);
    expect((settings.listen as any).transcription).toBeTruthy();
    expect((settings.listen as any).transcription.vocabulary).toBeTruthy();
    expect((settings.listen as any).transcription.vocabulary.phrases).toEqual(["Zoom"]);
    expect(settings.speak).toBeInstanceOf(events.Speak);
  });

  test("test_later_updates_leave_out_a_speak_format_and_text_only_speak", async () => {
    const service = _service({
      speak: new events.Speak({ voice: "jenna", format: new events.AudioFormat({ rate: 16000 }) }),
    });
    let session = await _laterSessionUpdate(service);
    expect(session.speak).toEqual({ voice: "jenna" });
    voiceAgent = new FakeVoiceAgent();
    websocketConnectImpl = voiceAgent.connect;
    const textOnly = _service({
      sessionProperties: new openaiEvents.SessionProperties({ outputModalities: ["text"] }),
    });
    session = await _laterSessionUpdate(textOnly);
    expect("speak" in session).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Session ends and reconnects
// ---------------------------------------------------------------------------

describe("session ends and reconnects", () => {
  test("test_a_terminal_error_ends_the_session_with_one_error", async () => {
    await _running(_service(), async (run) => {
      voiceAgent.connection.feed({
        type: "error",
        error: { code: "session_expired", fatal: true },
      });
      await _waitUntil(() => run.errors.length > 0);
      expect(run.errorMessages).toEqual(["Zoom Voice Agent session ended: session_expired"]);
      expect(voiceAgent.connection.closed).toBe(true);
      expect(voiceAgent.handshakes.length).toBe(1);
    });
  });

  test("test_a_retryable_end_reconnects_and_restores_the_conversation", async () => {
    await _recordedBackoff(async () => {
      await _running(_service(), async (run) => {
        const first = voiceAgent.connection;
        const context = new LLMContext({ messages: [{ role: "user", content: "My mug broke." }] });
        await run.send(new LLMContextFrame({ context }));
        await first.receive(SESSION_CREATED, SESSION_UPDATED);
        expect(first.of("response.create").length).toBe(1);
        first.feed({
          type: "error",
          error: { code: "idle_timeout", fatal: true, retryable: true },
        });
        await _waitUntil(() => voiceAgent.connections.length === 2);
        expect(run.errors).toEqual([]);
        // The reply the session ended in is over.
        expect(run.of(LLMFullResponseEndFrame).length).toBe(1);

        // In the new session, the conversation so far is created again, and the
        // reply the session ended in is asked for again.
        const second = voiceAgent.connection;
        await second.receive(SESSION_CREATED, SESSION_UPDATED);
        const items = second.of("conversation.item.create").map((e) => e.item);
        expect(items.map((i) => [i.role, i.content[0].text])).toEqual([["user", "My mug broke."]]);
        expect("listen" in (second.sessionUpdates[0] as Dict)).toBe(true);
        expect(second.of("response.create").length).toBe(1);
      });
    });
  });

  test("test_a_session_ending_between_replies_restores_the_conversation_only", async () => {
    await _recordedBackoff(async () => {
      await _running(_service(), async (run) => {
        const first = voiceAgent.connection;
        const context = new LLMContext({ messages: [{ role: "user", content: "My mug broke." }] });
        await run.send(new LLMContextFrame({ context }));
        await first.receive(SESSION_CREATED, SESSION_UPDATED, {
          type: "response.done",
          response: { id: "r1", status: "completed" },
        });
        first.hangUp();
        await _waitUntil(() => voiceAgent.connections.length === 2);

        const second = voiceAgent.connection;
        await second.receive(SESSION_CREATED, SESSION_UPDATED);
        const items = second.of("conversation.item.create").map((e) => e.item);
        expect(items.map((i) => [i.role, i.content[0].text])).toEqual([["user", "My mug broke."]]);
        expect(second.of("response.create")).toEqual([]); // no reply was cut short
        expect(run.errors).toEqual([]);
      });
    });
  });

  test("test_reconnecting_gives_up_with_a_permanent_error", async () => {
    await _recordedBackoff(async (delays) => {
      await _running(_service(), async (run) => {
        voiceAgent.refusals = Array.from({ length: 3 }, () => new Error("refused"));
        voiceAgent.connection.hangUp();
        await _waitUntil(() => run.errorMessages.some((m) => m.includes("session ended")));
        expect(voiceAgent.handshakes.length).toBe(4);
        expect(run.errorMessages[run.errorMessages.length - 1]).toBe(
          "Zoom Voice Agent session ended: connection closed; reconnecting failed",
        );
        expect(run.service.isUsable).toBe(false);
        expect(delays).toEqual([0.5, 1.0, 2.0]);
      });
    });
  });

  test("test_a_completed_reply_restarts_the_reconnect_count", async () => {
    await _recordedBackoff(async (delays) => {
      await _running(_service(), async (run) => {
        // The first session ends; the first reconnect attempt fails and the second works.
        voiceAgent.refusals = [new Error("refused")];
        voiceAgent.connection.hangUp();
        await _waitUntil(() => voiceAgent.connections.length === 2);

        // A reply completes in the new session, which then ends too: all three
        // attempts are available again, and the third works.
        await voiceAgent.connection.receive({
          type: "response.done",
          response: { id: "r", status: "completed" },
        });
        voiceAgent.refusals = Array.from({ length: 2 }, () => new Error("refused"));
        voiceAgent.connection.hangUp();
        await _waitUntil(() => voiceAgent.connections.length === 3);
        expect(run.errorMessages.some((m) => m.includes("session ended"))).toBe(false);
        expect(delays).toEqual([0.5, 1.0, 0.5, 1.0, 2.0]);
      });
    });
  });

  test("test_a_rejected_provider_key_ends_the_session_without_reconnecting", async () => {
    await _running(_service(), async (run) => {
      voiceAgent.connection.feed({
        type: "error",
        error: {
          type: "invalid_connection_credentials",
          message: "Provider rejected the BYOK credentials at setup",
        },
      });
      await _waitUntil(() => run.errors.length > 0);
      expect(run.errorMessages).toEqual([
        "Zoom Voice Agent session ended: Provider rejected the BYOK credentials at setup",
      ]);
      expect((run.errors[run.errors.length - 1] as ErrorFrame).category).toBe(
        ErrorCategory.AUTHENTICATION,
      );
      expect(voiceAgent.handshakes.length).toBe(1);
    });
  });
});

// ---------------------------------------------------------------------------
// Pass-through settings and the connection
// ---------------------------------------------------------------------------

describe("pass-through settings and the connection", () => {
  test("test_extra_is_merged_into_the_session_update", async () => {
    const service = _service({
      extra: {
        think: {
          provider: { type: "openai", model: "gpt-5", headers: { "X-Api-Key": "k" } },
        },
        listen: { transcription: { language: "en" } },
      },
    });
    const session = await _firstSessionUpdate(service);
    expect(session.think.provider).toEqual({
      type: "openai",
      model: "gpt-5",
      headers: { "X-Api-Key": "k" },
    });
    expect(session.listen.transcription).toEqual({ language: "en" });
    expect(session.listen.format).toEqual({ type: "pcm16", rate: 16000 });
  });

  test("test_extra_listen_fields_are_left_out_once_the_session_is_configured", async () => {
    const service = _service({ extra: { listen: { transcription: { language: "en" } } } });
    const session = await _laterSessionUpdate(service);
    expect("listen" in session).toBe(false);
  });

  test("test_your_own_provider_is_sent_with_the_model_in_the_first_update_only", async () => {
    const service = _service({
      model: "gpt-4.1-mini",
      provider: new events.Provider({ type: "openai", headers: { "X-Api-Key": "k" } }),
    });
    const [first, later] = await _running(service, async (run) => {
      const connection = voiceAgent.connection;
      await connection.receive(SESSION_CREATED, SESSION_UPDATED);
      await run.send(
        new LLMUpdateSettingsFrame({
          delta: new ZoomAIRealtimeLLMService.Settings({ systemInstruction: "Be brief." }),
        }),
      );
      const updates = connection.sessionUpdates;
      expect(updates.length).toBe(2);
      return updates as [Dict, Dict];
    });
    expect(first.think.provider).toEqual({
      type: "openai",
      model: "gpt-4.1-mini",
      headers: { "X-Api-Key": "k" },
    });
    expect("provider" in later.think).toBe(false);
  });

  test("test_a_providers_own_model_is_kept_and_a_dict_is_accepted", async () => {
    const service = _service({
      provider: { type: "anthropic", model: "claude-x", headers: { "X-Api-Key": "k" } },
    });
    const session = await _firstSessionUpdate(service);
    expect(session.think.provider).toEqual({
      type: "anthropic",
      model: "claude-x",
      headers: { "X-Api-Key": "k" },
    });
  });

  test("test_provider_keys_are_left_out_of_reprs", () => {
    const provider = new events.Provider({
      type: "openai",
      headers: { "X-Api-Key": "secret-key" },
    });
    expect(String(provider)).not.toContain("secret-key");
    expect(String(new ZoomAIRealtimeLLMService.Settings({ provider }))).not.toContain("secret-key");
  });

  test("test_connect_sends_auth_tracking_id_and_subprotocol", async () => {
    await _running(_service(), async () => {});
    expect(voiceAgent.handshakes.length).toBe(1);
    const handshake = voiceAgent.handshakes[0] as Dict;
    expect(handshake.uri).toBe("wss://api.zoom.us/v2/ws/aiservices/voice-agent/live");
    expect(handshake.subprotocols).toEqual(["voice-agent.zoom.v2"]);
    const headers = handshake.additionalHeaders;
    expect(headers.Authorization).toBe("Bearer test-key");
    expect(headers["x-zm-trackingid"].startsWith("zoom_ai_community_pipecat_")).toBe(true);
    expect(headers["User-Agent"].startsWith("pipecat/")).toBe(true);
  });

  test("test_a_refused_handshake_reports_zooms_reason", async () => {
    // Stand-in for `websockets.exceptions.InvalidStatus` with its `Response`.
    const refusal = Object.assign(new Error("server rejected WebSocket connection: HTTP 401"), {
      name: "InvalidStatus",
      response: {
        status_code: 401,
        reason_phrase: "Unauthorized",
        body: new TextEncoder().encode('{"message":"Invalid key"}'),
      },
    });
    voiceAgent.refusals = [refusal];
    await _running(_service(), async (run) => {
      expect(run.errorMessages).toEqual(["Zoom refused the connection (HTTP 401): Invalid key"]);
      expect(
        /^.* \(tracking_id=zoom_ai_community_pipecat_[0-9a-f-]{36}\)$/.test(
          (run.errors[0] as ErrorFrame).error,
        ),
      ).toBe(true);
      expect(voiceAgent.connections).toEqual([]);
    });
  });
});
