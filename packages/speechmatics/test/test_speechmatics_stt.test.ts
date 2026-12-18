// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_speechmatics_stt.py

/**
 * Unit tests for the Speechmatics STT service.
 *
 * These run fully offline: the SDK's `AgentSttClient` is replaced by a fake that
 * records what the service configures and sends, and lets a test deliver server
 * messages. They cover model reconciliation, settings precedence, turn-mode
 * gating, the segment to frame mapping, the `sendMessage` contract, connection
 * errors and the reconnect loop.
 *
 * Porting notes:
 * - Tests of deprecated upstream behavior (`operating_point`, `InputParams`,
 *   the legacy constructor keyword arguments, `speaker_active_format`) are
 *   skipped: those APIs are not ported.
 * - Upstream monkeypatches the SDK client class and `exponential_backoff_time`;
 *   here the service's `_createClient` seam is replaced on the instance and the
 *   `exponentialBackoffTime` import is mocked.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Event, sleep, timeout } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  CancelFrame,
  DataFrame,
  ErrorFrame,
  type Frame,
  InterimTranscriptionFrame,
  STTUpdateSettingsFrame,
  StartFrame,
  TranscriptionFrame,
  UserAudioRawFrame,
} from "@pipedog/core/frames/frames";
import {
  FrameDirection,
  FrameProcessor,
  FrameProcessorSetup,
} from "@pipedog/core/processors/frame_processor";
import { Language } from "@pipedog/core/transcriptions/language";
import { ExternalUserTurnStrategies } from "@pipedog/core/turns/user_turn_strategies";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import * as network from "@pipedog/core/utils/network";

import {
  TurnDetectionMode as AgentTurnDetectionMode,
  AuthenticationError,
  Model,
  ServerMessageType,
} from "../src/agent_stt.ts";

// Make the reconnect backoff controllable: the mock stands in for the module the
// service imports `exponentialBackoffTime` from, and delegates to `backoffImpl`.
let backoffImpl: (attempt: number) => number = network.exponentialBackoffTime;
mock.module("@pipedog/core/utils/network", () => ({
  ...network,
  exponentialBackoffTime: (attempt: number) => backoffImpl(attempt),
}));

const stt = await import("../src/stt.ts");
const { SpeechmaticsSTTService, TurnDetectionMode } = stt;
type SpeechmaticsSTTService = InstanceType<typeof stt.SpeechmaticsSTTService>;

type Any = any;

// Keep credential resolution deterministic: `apiKey` is the only source.
beforeEach(() => {
  delete process.env.SPEECHMATICS_API_KEY;
  delete process.env.SPEECHMATICS_RT_URL;
});

function _service(options: Record<string, unknown> = {}): SpeechmaticsSTTService {
  const service = new SpeechmaticsSTTService({
    apiKey: "test-key",
    sampleRate: 16000,
    ...options,
  });
  // Stands in for upstream's monkeypatch of the SDK client class.
  (service as Any)._createClient = (kwargs: Any) => clients.create(kwargs);
  return service;
}

function _settings(
  options: Record<string, unknown> = {},
): InstanceType<typeof SpeechmaticsSTTService.Settings> {
  return new SpeechmaticsSTTService.Settings(options);
}

// ---------------------------------------------------------------------------
// Fake SDK client and a harness that runs the service between two captures
// ---------------------------------------------------------------------------

type Handler = (message: Any) => void;

/** Stands in for one `AgentSttClient`: records its use, delivers messages. */
class FakeAgentClient {
  outcome: unknown;
  kwargs: Any;
  handlers = new Map<string, Handler[]>();
  sent: Any[] = [];
  audio: Uint8Array[] = [];
  sendError: Error | null = null;
  disconnected = false;
  isReadyForAudio = true;
  sessionError: string | null = null;
  sessionInfo: Any = null;

  constructor(outcome: unknown, kwargs: Any) {
    this.outcome = outcome;
    this.kwargs = kwargs;
  }

  on(event: string, handler: Handler): void {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
  }

  async connect(): Promise<void> {
    if (this.outcome instanceof Event) {
      await this.outcome.wait();
    } else if (this.outcome instanceof Error) {
      throw this.outcome;
    }
  }

  async sendMessage(payload: Any): Promise<void> {
    if (this.sendError) throw this.sendError;
    this.sent.push(payload);
  }

  async sendAudio(audio: Uint8Array): Promise<void> {
    this.audio.push(audio);
  }

  finalize(): void {}

  async disconnect(): Promise<void> {
    this.disconnected = true;
  }

  /** Deliver a server message to the handlers the service registered for it. */
  emit(message: Any): void {
    for (const handler of this.handlers.get(message.message) ?? []) handler(message);
  }
}

/**
 * Replaces the `AgentSttClient` class; each connect takes the next outcome.
 *
 * An outcome is null to connect, an Error to raise, or an `Event` to wait on before
 * connecting. Once the outcomes run out, every connect succeeds.
 */
class FakeAgentClients {
  clients: FakeAgentClient[] = [];
  outcomes: unknown[] = [];

  create(kwargs: Any): FakeAgentClient {
    const outcome = this.outcomes.length > 0 ? this.outcomes.shift() : null;
    const client = new FakeAgentClient(outcome, kwargs);
    this.clients.push(client);
    return client;
  }

  get last(): FakeAgentClient {
    return this.clients[this.clients.length - 1] as FakeAgentClient;
  }
}

let clients: FakeAgentClients;
/** The attempt each reconnect backoff follows. */
let backoffs: number[];

beforeEach(() => {
  clients = new FakeAgentClients();
  backoffs = [];
  // Make the reconnect backoff immediate and record the attempt each sleep follows.
  backoffImpl = (attempt) => {
    backoffs.push(attempt);
    return 0;
  };
});

afterEach(() => {
  backoffImpl = network.exponentialBackoffTime;
});

/** Sent after other frames; once it is out, the service has handled them. */
class SyncFrame extends DataFrame {}

/** Records every frame it sees, optionally holding one transcript until released. */
class Capture extends FrameProcessor {
  frames: Frame[] = [];
  changed = new Event();
  hold: string | null;
  released = new Event();

  constructor(options: { hold?: string | null } = {}) {
    super({ enableDirectMode: true });
    this.hold = options.hold ?? null;
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    this.frames.push(frame);
    this.changed.set();
    if (frame instanceof TranscriptionFrame && frame.text === this.hold) {
      await this.released.wait();
    }
    await this.pushFrame(frame, direction);
  }

  of<T extends Frame>(cls: abstract new (...args: Any[]) => T): T[] {
    return this.frames.filter((f): f is T => f instanceof cls);
  }

  async waitFor<T extends Frame>(cls: abstract new (...args: Any[]) => T, count = 1): Promise<T[]> {
    return await timeout(2, async () => {
      while (this.of(cls).length < count) {
        this.changed.clear();
        await this.changed.wait();
      }
      return this.of(cls);
    });
  }
}

/** Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`. */
function frameProcessorSetup(taskManager: TaskManager): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    taskManager,
  });
}

/** Run the service between two captures; the body gets (upstream, downstream) captures. */
async function started<T>(
  service: SpeechmaticsSTTService,
  body: (before: Capture, after: Capture) => Promise<T>,
  afterCapture?: Capture,
): Promise<T> {
  const manager = new TaskManager();
  const before = new Capture();
  const after = afterCapture ?? new Capture();
  before.link(service);
  service.link(after);
  const processors = [before, service, after];
  for (const processor of processors) {
    await processor.setup(frameProcessorSetup(manager));
  }
  await before.processFrame(new StartFrame(), FrameDirection.DOWNSTREAM);
  await after.waitFor(StartFrame);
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

/** Send frames through the service and wait until it has handled them. */
async function send(before: Capture, after: Capture, ...frames: Frame[]): Promise<void> {
  const count = after.of(SyncFrame).length + 1;
  for (const frame of [...frames, new SyncFrame()]) {
    await before.processFrame(frame, FrameDirection.DOWNSTREAM);
  }
  await after.waitFor(SyncFrame, count);
}

async function until(predicate: () => unknown): Promise<void> {
  await timeout(2, async () => {
    while (!predicate()) {
      await sleep(0.01);
    }
  });
}

/** Give background work a chance to do anything it shouldn't. */
async function settle(): Promise<void> {
  await sleep(0.05);
}

function segment(text: string, speaker: string | null = null, final = true): Any {
  const message = final ? ServerMessageType.ADD_SEGMENT : ServerMessageType.ADD_PARTIAL_SEGMENT;
  const body: Any = { transcript: text };
  if (speaker) body.speaker = speaker;
  return { message, segment: body, metadata: {} };
}

/** Start a service and return the transcription config its client was built with. */
async function configFor(options: Record<string, unknown> = {}): Promise<Any> {
  return await started(_service(options), async () => clients.last.kwargs.transcriptionConfig);
}

// ---------------------------------------------------------------------------
// Model / operating_point reconciliation
// ---------------------------------------------------------------------------

describe("model_reconciliation", () => {
  test("test_model_is_used_when_operating_point_is_unset", () => {
    // `model` is the canonical field; it must win when `operating_point` is unset.
    const service = _service({ settings: _settings({ model: "linden-2" }) });
    expect((service.settings as Any).model).toBe("linden-2");
  });

  test.skip("test_conflicting_model_and_operating_point_raise", () => {
    // DIVERGENCE: `operating_point` is deprecated upstream (1.10.0) and not ported,
    // so there are no two values to conflict.
  });

  test.skip("test_operating_point_alone_warns_and_is_resolved_into_model", () => {
    // DIVERGENCE: `operating_point` is deprecated upstream (1.10.0) and not ported.
  });

  test("test_model_defaults_when_neither_given", () => {
    // With nothing specified the SDK default model is chosen, never null.
    expect((_service().settings as Any).model).toBe(Model.LINDEN_1);
  });

  test("test_model_enum_is_reduced_to_its_wire_string", () => {
    // A `Model` member is reduced to its wire string, which the config is built from.
    const service = _service({ settings: _settings({ model: Model.LINDEN_1 }) });
    expect((service.settings as Any).model).toBe("linden-1");
    expect(typeof (service.settings as Any).model).toBe("string");
  });
});

// ---------------------------------------------------------------------------
// Deprecated InputParams and constructor kwargs
// ---------------------------------------------------------------------------

describe("deprecated_params_and_kwargs", () => {
  test.skip("test_legacy_params_copy_shared_fields", () => {
    // DIVERGENCE: `InputParams` and the `params` argument are deprecated upstream and not ported.
  });

  test.skip("test_legacy_params_encoding_reaches_the_client_not_the_settings", () => {
    // DIVERGENCE: `InputParams` and the `params` argument are deprecated upstream and not ported.
  });

  test.skip("test_legacy_params_speaker_format_is_copied_as_is", () => {
    // DIVERGENCE: `InputParams` and the `params` argument are deprecated upstream and not ported.
  });

  test.skip("test_renamed_deprecated_kwarg_migrates", () => {
    // DIVERGENCE: the legacy constructor keyword arguments are deprecated upstream and not ported.
  });

  test.skip("test_deprecated_kwarg_is_consumed_before_the_base_class", () => {
    // DIVERGENCE: the legacy constructor keyword arguments are deprecated upstream and not ported.
  });

  test.skip("test_deprecated_kwarg_without_replacement_warns_and_is_dropped", () => {
    // DIVERGENCE: the legacy constructor keyword arguments are deprecated upstream and not ported.
  });

  test("test_unknown_kwargs_are_forwarded_to_the_parent", () => {
    // Kwargs that aren't deprecated ones reach the base classes.
    expect(_service({ name: "custom-stt" }).name).toBe("custom-stt");
  });
});

// ---------------------------------------------------------------------------
// Construction: validation, defaults, precedence
// ---------------------------------------------------------------------------

describe("construction", () => {
  test("test_missing_api_key_raises", () => {
    // No key (and none in the environment) fails at construction.
    expect(() => new SpeechmaticsSTTService({ apiKey: null, sampleRate: 16000 })).toThrow();
  });

  test("test_default_turn_detection_mode", () => {
    // The default drives turn-frame emission and endpointing behavior downstream.
    expect((_service().settings as Any).turnDetectionMode).toBe(TurnDetectionMode.EXTERNAL);
  });

  test.skip("test_settings_take_precedence_over_deprecated_params", () => {
    // DIVERGENCE: the deprecated `params` argument is not ported.
  });
});

// ---------------------------------------------------------------------------
// The transcription config sent to the client
// ---------------------------------------------------------------------------

describe("transcription_config", () => {
  test("test_diarization_config_built_when_enabled", async () => {
    // Enabling diarization with a knob sends a diarization config carrying it.
    const config = await configFor({
      settings: _settings({ enableDiarization: true, maxSpeakers: 2 }),
    });
    expect(config.diarization).toBe("speaker");
    expect(config.speakerDiarizationConfig.maxSpeakers).toBe(2);
  });

  test("test_no_diarization_leaves_config_empty", async () => {
    // With diarization off, neither the flag nor a speaker config is sent.
    const config = await configFor();
    expect(config.diarization).toBeNull();
    expect(config.speakerDiarizationConfig).toBeNull();
  });

  test("test_punctuation_overrides_reach_the_wire_config", async () => {
    // A configured punctuation_overrides value is sent.
    const overrides = { permitted_marks: [".", ","] };
    const config = await configFor({ settings: _settings({ punctuationOverrides: overrides }) });
    expect(config.punctuationOverrides).toEqual(overrides);
    expect((await configFor()).punctuationOverrides).toBeNull();
  });

  test("test_emit_sentences_reaches_the_wire_config_only_when_set", async () => {
    // Unset means the service default (turn-level segments), so the key stays off.
    expect("emit_sentences" in (await configFor()).toDict()).toBe(false);

    const config = await configFor({ settings: _settings({ emitSentences: true }) });
    expect(config.toDict().emit_sentences).toBe(true);
  });

  test("test_regional_variant_sets_the_output_locale", async () => {
    // A regional English variant maps to its Speechmatics output locale.
    const config = await configFor({ settings: _settings({ language: Language.EN_GB }) });
    expect(config.language).toBe("en");
    expect(config.outputLocale).toBe("en-GB");
  });

  test("test_base_language_sends_no_output_locale", async () => {
    // A base language yields no output locale, so the engine gets none.
    const config = await configFor({ settings: _settings({ language: Language.EN }) });
    expect(config.outputLocale).toBeNull();
  });

  test("test_unsupported_regional_variant_constructs_and_falls_back", async () => {
    // An English variant with no output locale is built at construction, before the
    // processor has a name, and falls back to the base language.
    const config = await configFor({ settings: _settings({ language: Language.EN_IN }) });
    expect(config.language).toBe("en");
    expect(config.outputLocale).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Turn-mode gating
// ---------------------------------------------------------------------------

describe("turn_mode_gating", () => {
  test("test_vad_mode_subscribes_to_service_turn_events", async () => {
    // VAD mode means the service endpoints, so it listens for its turn events.
    const service = _service({ settings: _settings({ turnDetectionMode: TurnDetectionMode.VAD }) });
    await started(service, async () => {
      const client = clients.last;
      expect(client.kwargs.turnConfig.turnDetectionMode).toBe(AgentTurnDetectionMode.VAD);
      expect(client.handlers.has(ServerMessageType.START_OF_TURN)).toBe(true);
      expect(client.handlers.has(ServerMessageType.END_OF_TURN)).toBe(true);
    });
  });

  test("test_external_mode_does_not_subscribe_to_service_turn_events", async () => {
    // EXTERNAL mode hands endpointing to the pipeline, so turn events stay off.
    const service = _service({
      settings: _settings({ turnDetectionMode: TurnDetectionMode.EXTERNAL }),
    });
    await started(service, async () => {
      const client = clients.last;
      expect(client.kwargs.turnConfig.turnDetectionMode).toBe(AgentTurnDetectionMode.EXTERNAL);
      expect(client.handlers.has(ServerMessageType.START_OF_TURN)).toBe(false);
      expect(client.handlers.has(ServerMessageType.END_OF_TURN)).toBe(false);
    });
  });

  test("test_metadata_frame_routes_should_interrupt_to_external_strategies", () => {
    // When the service closes turns, the strategies it recommends own the interruption.
    const frame = _service({
      shouldInterrupt: false,
      settings: _settings({ turnDetectionMode: TurnDetectionMode.VAD }),
    }).serviceMetadataFrame();
    expect(frame.userTurnStrategies).toBeInstanceOf(ExternalUserTurnStrategies);
    expect((frame.userTurnStrategies as ExternalUserTurnStrategies).enableInterruptions).toBe(
      false,
    );
  });

  test("test_metadata_frame_recommends_no_strategies_in_external_mode", () => {
    // In EXTERNAL mode Pipecat owns endpointing, so no strategies are recommended.
    const frame = _service({
      settings: _settings({ turnDetectionMode: TurnDetectionMode.EXTERNAL }),
    }).serviceMetadataFrame();
    expect(frame.userTurnStrategies).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// sendMessage contract
// ---------------------------------------------------------------------------

describe("send_message", () => {
  test("test_send_message_without_connection_raises", async () => {
    // Sending with no live session raises instead of silently doing nothing.
    await expect(_service().sendMessage("SomeMessage")).rejects.toThrow("not connected");
  });

  test("test_send_message_sends_the_payload", async () => {
    const service = _service();
    await started(service, async () => {
      await service.sendMessage("GetSpeakers", { final: true });

      expect(clients.last.sent).toEqual([{ message: "GetSpeakers", final: true }]);
    });
  });

  test("test_send_message_propagates_send_failure", async () => {
    // A failure from the live client reaches the caller instead of being swallowed.
    const service = _service();
    await started(service, async () => {
      clients.last.sendError = new Error("bad payload");

      await expect(service.sendMessage("SomeMessage")).rejects.toThrow();
    });
  });
});

// ---------------------------------------------------------------------------
// Segments to transcription frames
// ---------------------------------------------------------------------------

describe("segments_to_frames", () => {
  test("test_final_and_partial_segments_map_to_frame_types", async () => {
    // Final and interim transcripts are told apart by frame type downstream.
    await started(_service(), async (_before, after) => {
      clients.last.emit(segment("hello", "S1", false));
      clients.last.emit(segment("hello", "S1"));

      const [interim] = await after.waitFor(InterimTranscriptionFrame);
      const [final] = await after.waitFor(TranscriptionFrame);
      expect(after.of(InterimTranscriptionFrame)).toHaveLength(1);
      expect(after.of(TranscriptionFrame)).toHaveLength(1);
      expect((interim as InterimTranscriptionFrame).text).toBe("hello");
      expect((final as TranscriptionFrame).text).toBe("hello");
    });
  });

  test("test_segment_carries_speaker_and_keeps_user_id", async () => {
    // The speaker goes in speaker; user_id stays the transport participant.
    const service = _service({ settings: _settings({ enableDiarization: true }) });
    const frame = await started(service, async (before, after) => {
      const audio = new UserAudioRawFrame({
        audio: new Uint8Array(320),
        sampleRate: 16000,
        numChannels: 1,
        userId: "session-user",
      });
      await send(before, after, audio);
      clients.last.emit(segment("hi", "S1"));

      return (await after.waitFor(TranscriptionFrame))[0] as TranscriptionFrame;
    });

    expect(frame.text).toBe("hi");
    expect(frame.speaker?.label).toBe("S1");
    expect(frame.userId).toBe("session-user");
  });

  test("test_segment_without_speaker_has_no_label", async () => {
    const service = _service({ settings: _settings({ speakerFormat: "{speaker}: {text}" }) });
    const frame = await started(service, async (_before, after) => {
      clients.last.emit(segment("hi", null, false));

      return (await after.waitFor(InterimTranscriptionFrame))[0] as InterimTranscriptionFrame;
    });

    expect(frame.text).toBe("hi");
    expect(frame.speaker).toBeNull();
  });

  test("test_segment_applies_speaker_format", async () => {
    const service = _service({ settings: _settings({ speakerFormat: "{speaker}: {text}" }) });
    const frame = await started(service, async (_before, after) => {
      clients.last.emit(segment("hi", "S1"));

      return (await after.waitFor(TranscriptionFrame))[0] as TranscriptionFrame;
    });

    expect(frame.text).toBe("S1: hi");
  });

  test.skip("test_deprecated_speaker_active_format_still_formats_and_warns", () => {
    // DIVERGENCE: `speaker_active_format` is deprecated upstream and not ported.
  });

  test("test_update_speaker_format_applies_without_reconnect", async () => {
    const service = _service();
    await started(service, async (before, after) => {
      await send(
        before,
        after,
        new STTUpdateSettingsFrame({ delta: _settings({ speakerFormat: "{speaker}: {text}" }) }),
      );
      clients.last.emit(segment("hi", "S1"));

      const [frame] = await after.waitFor(TranscriptionFrame);

      expect((frame as TranscriptionFrame).text).toBe("S1: hi");
      expect(clients.clients).toHaveLength(1);
      expect(clients.last.disconnected).toBe(false);
    });
  });

  test.skip("test_update_deprecated_speaker_active_format_warns_without_reconnect", () => {
    // DIVERGENCE: `speaker_active_format` is deprecated upstream and not ported.
  });
});

// ---------------------------------------------------------------------------
// Connect, reconnect and server errors. The reconnect runs inside
// STTService's reconnect cycle, which buffers and replays audio for the whole call.
// ---------------------------------------------------------------------------

function _errorTexts(before: Capture): string[] {
  return before.of(ErrorFrame).map((frame) => frame.error);
}

describe("connect_reconnect_and_errors", () => {
  test("test_reconnect_retries_until_success", async () => {
    // A transient drop is retried, so one failure doesn't deafen the session.
    const drop = new Error("WebSocket connection error: timed out");
    clients.outcomes = [drop, drop, drop, null];
    const service = _service();

    await started(service, async (before) => {
      await until(() => clients.clients.length === 4);
      await settle();

      expect(clients.clients).toHaveLength(4);
      expect(service.isUsable).toBe(true);
      expect(before.of(ErrorFrame)).toHaveLength(1); // only the initial connect is reported
    });
  });

  test("test_reconnect_reports_a_permanent_error_once_attempts_are_exhausted", async () => {
    // Exhausting the bounded retries is reported as permanent, leaving the service
    // unusable instead of silently dropping audio into no client.
    const drop = new Error("WebSocket connection error: timed out");
    clients.outcomes = new Array(1 + SpeechmaticsSTTService.RECONNECT_MAX_ATTEMPTS).fill(drop);
    const service = _service();

    await started(service, async (before) => {
      await before.waitFor(ErrorFrame, 2);
      await settle();

      expect(clients.clients).toHaveLength(1 + SpeechmaticsSTTService.RECONNECT_MAX_ATTEMPTS);
      expect(_errorTexts(before).at(-1)).toContain("failed to reconnect");
      expect(service.isUsable).toBe(false);
    });
  });

  test("test_reconnect_does_not_back_off_after_the_final_attempt", async () => {
    // The backoff sleeps between attempts, never after the last one.
    const drop = new Error("WebSocket connection error: timed out");
    clients.outcomes = new Array(1 + SpeechmaticsSTTService.RECONNECT_MAX_ATTEMPTS).fill(drop);

    await started(_service(), async (before) => {
      await before.waitFor(ErrorFrame, 2);

      const expected = Array.from(
        { length: SpeechmaticsSTTService.RECONNECT_MAX_ATTEMPTS - 1 },
        (_, i) => i + 1,
      );
      expect(backoffs).toEqual(expected);
    });
  });

  test("test_reconnect_stops_when_the_session_is_rejected", async () => {
    // A rejected session won't clear on retry, so the loop stops at once.
    clients.outcomes = [null, new AuthenticationError("bad key")];
    const service = _service();

    await started(service, async (before) => {
      clients.last.emit({ message: "Error", type: "session_timeout" });
      await until(() => _errorTexts(before).some((t) => t.includes("rejected the session")));
      await settle();

      expect(clients.clients).toHaveLength(2);
      expect(service.isUsable).toBe(false);
    });
  });

  test("test_cancel_during_the_reconnect_backoff_stops_reconnecting", async () => {
    // A cancel that lands while a reconnect waits out its backoff leaves the service
    // closed: no session is opened after it.
    const slowBackoffs: number[] = [];
    backoffImpl = (attempt) => {
      slowBackoffs.push(attempt);
      return 0.2;
    };
    clients.outcomes = [null, new Error("timed out")];

    await started(_service(), async (before) => {
      clients.last.emit({ message: "Error", type: "session_timeout" });
      await until(() => slowBackoffs.length > 0);
      await before.processFrame(new CancelFrame(), FrameDirection.DOWNSTREAM);
      // Past the backoff, when the next attempt would have connected.
      await sleep(0.3);

      expect(clients.clients).toHaveLength(2);
    });
  });

  test("test_initial_rejection_is_not_retried", async () => {
    // A rejected session on the initial connect is permanent: no reconnect cycle runs,
    // so the session isn't torn down for one either.
    clients.outcomes = [new AuthenticationError("bad key")];
    const service = _service();
    const disconnects: unknown[] = [];

    service.addEventHandler("on_disconnected", async (svc: unknown) => {
      disconnects.push(svc);
    });

    await started(service, async (before) => {
      await settle();

      expect(clients.clients).toHaveLength(1);
      expect(disconnects).toEqual([]);
      expect(_errorTexts(before)[0]).toContain("rejected the session");
      expect(service.isUsable).toBe(false);
    });
  });

  test("test_initial_transient_failure_retries_in_the_background", async () => {
    // A transient failure on the initial connect retries without holding up the start:
    // the StartFrame gets through while the retry is still connecting.
    const retryConnecting = new Event();
    clients.outcomes = [new Error("timed out"), retryConnecting];

    await started(_service(), async () => {
      await until(() => clients.clients.length === 2);
    });
  });

  test("test_server_error_rejecting_the_request_is_permanent", async () => {
    // A server Error that rejects the request would fail a fresh session the same way,
    // so it is reported as permanent and not reconnected.
    const service = _service();
    await started(service, async (before) => {
      clients.last.emit({ message: "Error", type: "not_authorised", reason: "no" });
      await before.waitFor(ErrorFrame);
      await settle();

      expect(_errorTexts(before)[0]).toContain("not_authorised");
      expect(service.isUsable).toBe(false);
      expect(clients.clients).toHaveLength(1);
    });
  });

  test("test_server_error_ending_the_session_reconnects", async () => {
    // A server Error that only ends the session is recoverable: it is reported and a
    // new session is opened in the background.
    const service = _service();
    await started(service, async (before) => {
      const first = clients.last;
      first.emit({ message: "Error", type: "session_timeout" });
      await before.waitFor(ErrorFrame);
      await until(() => clients.clients.length === 2);

      expect(first.disconnected).toBe(true);
      expect(service.isUsable).toBe(true);
    });
  });

  test("test_reconnect_drops_messages_left_from_the_old_session", async () => {
    // Messages the old session's consumer never handled aren't replayed into the next
    // session by the consumer the reconnect starts.
    const heldAfter = new Capture({ hold: "held" });
    await started(
      _service(),
      async (before, after) => {
        const old = clients.last;
        old.emit(segment("held"));
        await after.waitFor(TranscriptionFrame);
        old.emit(segment("stale 1"));
        old.emit(segment("stale 2"));

        await send(
          before,
          after,
          new STTUpdateSettingsFrame({ delta: _settings({ domain: "finance" }) }),
        );
        after.released.set();
        await settle();

        expect(clients.clients).toHaveLength(2);
        expect(after.of(TranscriptionFrame).map((frame) => frame.text)).toEqual(["held"]);
      },
      heldAfter,
    );
  });
});

// ---------------------------------------------------------------------------
// Connection errors: a rejected credential is permanent, a drop is retried.
// ---------------------------------------------------------------------------

class _FakeResponse {
  status_code: number;
  constructor(statusCode: number) {
    this.status_code = statusCode;
  }
}

/**
 * Shape of websockets>=13 InvalidStatus: status on `.response.status_code`.
 *
 * The status is left out of the message, so only the attribute can reveal it.
 */
class _NewStyleInvalidStatus extends Error {
  response: _FakeResponse;
  constructor(statusCode: number) {
    super("server rejected WebSocket connection");
    this.response = new _FakeResponse(statusCode);
  }
}

/** Shape of legacy websockets InvalidStatusCode: status on `.status_code`. */
class _LegacyInvalidStatusCode extends Error {
  status_code: number;
  constructor(statusCode: number) {
    super("server rejected WebSocket connection");
    this.status_code = statusCode;
  }
}

/** A connection error wrapping a handshake rejection, the way the SDK raises it. */
function _connectionErrorWithStatus(status: number): Error {
  return new Error("WebSocket connection error", { cause: new _NewStyleInvalidStatus(status) });
}

describe("connection_errors", () => {
  const authCases: [string, () => Error][] = [
    ["new-401", () => new _NewStyleInvalidStatus(401)],
    ["new-403", () => new _NewStyleInvalidStatus(403)],
    ["legacy-401", () => new _LegacyInvalidStatusCode(401)],
    ["legacy-403", () => new _LegacyInvalidStatusCode(403)],
    ["chained", () => _connectionErrorWithStatus(401)],
    [
      "message",
      () => new Error("WebSocket connection error: server rejected connection: HTTP 403"),
    ],
  ];
  for (const [id, makeError] of authCases) {
    test(`test_auth_rejection_is_permanent[${id}]`, async () => {
      // A 401/403 handshake rejection, found on the error, its chain or its message,
      // stops the session instead of reconnecting forever.
      clients.outcomes = [makeError()];
      const service = _service();

      await started(service, async (before) => {
        await before.waitFor(ErrorFrame);
        await settle();

        const rejections = before.of(ErrorFrame);
        expect(rejections).toHaveLength(1);
        const rejection = rejections[0] as ErrorFrame;
        expect(rejection.error).toContain("rejected the credentials");
        // `fatal` is deprecated upstream and not ported; permanence is `isUsable`.
        expect((rejection as Any).fatal).toBeFalsy();
        expect(service.isUsable).toBe(false);
        expect(clients.clients).toHaveLength(1);
      });
    });
  }

  const retryableCases: [string, () => Error][] = [
    ["drop", () => new Error("WebSocket connection error: timed out")],
    ["http-500", () => new _NewStyleInvalidStatus(500)],
  ];
  for (const [id, makeError] of retryableCases) {
    test(`test_connection_failure_without_auth_status_stays_retryable[${id}]`, async () => {
      // A drop or a non-auth handshake status is reported but retried.
      clients.outcomes = [makeError()];
      const service = _service();

      await started(service, async (before) => {
        await until(() => clients.clients.length === 2);

        const failures = before.of(ErrorFrame);
        expect(failures).toHaveLength(1);
        expect((failures[0] as ErrorFrame).error).toContain("Error connecting");
        expect(service.isUsable).toBe(true);
      });
    });
  }

  test("test_unsupported_sample_rate_is_permanent", async () => {
    // A rate the service doesn't accept fails every attempt the same way, so it stops
    // the session with a permanent error before a client is built.
    const service = _service({ sampleRate: 24000 });

    await started(service, async (before) => {
      await before.waitFor(ErrorFrame);

      expect(clients.clients).toEqual([]);
      expect(_errorTexts(before)[0]).toContain("24000");
      expect(service.isUsable).toBe(false);
    });
  });

  for (const rate of [8000, 16000]) {
    test(`test_supported_sample_rate_reaches_the_audio_format[${rate}]`, async () => {
      // Both rates the service accepts reach the client's AudioFormat unchanged.
      await started(_service({ sampleRate: rate }), async () => {
        expect(clients.last.kwargs.audioFormat.sampleRate).toBe(rate);
      });
    });
  }
});

// ---------------------------------------------------------------------------
// Runtime settings updates: model / operating_point re-resolution
//
// A runtime update must fold `operating_point` (and `model`) back into `model`, or
// the reconnect it triggers rebuilds the same config.
// ---------------------------------------------------------------------------

/** Start the service, apply a settings update and return the latest client. */
async function _update(service: SpeechmaticsSTTService, delta: Any): Promise<FakeAgentClient> {
  return await started(service, async (before, after) => {
    await send(before, after, new STTUpdateSettingsFrame({ delta }));
    return clients.last;
  });
}

describe("update_settings", () => {
  test.skip("test_update_operating_point_reresolves_into_model", () => {
    // DIVERGENCE: `operating_point` is deprecated upstream (1.10.0) and not ported.
  });

  test.skip("test_update_operating_point_does_not_clash_with_resolved_model", () => {
    // DIVERGENCE: `operating_point` is deprecated upstream (1.10.0) and not ported.
  });

  test("test_update_model_reresolves_into_model", async () => {
    // A runtime `model` change takes effect in the config reconnected with.
    const service = _service();

    const client = await _update(service, _settings({ model: "linden-2" }));

    expect((service.settings as Any).model).toBe("linden-2");
    expect(client.kwargs.transcriptionConfig.model).toBe("linden-2");
  });

  test("test_update_reopens_a_rejected_service", async () => {
    // A settings update that needs a reconnect gives a rejected service another chance.
    clients.outcomes = [new AuthenticationError("bad key")];
    const service = _service();

    await started(service, async (before, after) => {
      await before.waitFor(ErrorFrame);
      expect(service.isUsable).toBe(false);

      await send(
        before,
        after,
        new STTUpdateSettingsFrame({ delta: _settings({ language: Language.ES }) }),
      );

      expect(clients.clients).toHaveLength(2);
      expect(clients.last.kwargs.transcriptionConfig.language).toBe("es");
      expect(service.isUsable).toBe(true);
    });
  });

  test("test_update_unrelated_field_leaves_model_untouched", async () => {
    // An update touching neither `model` nor `operating_point` doesn't re-resolve.
    const service = _service();

    await _update(service, _settings({ domain: "finance" }));

    expect((service.settings as Any).model).toBe("linden-1");
    expect((service.settings as Any).domain).toBe("finance");
  });
});
