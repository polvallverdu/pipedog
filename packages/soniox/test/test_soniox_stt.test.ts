// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_soniox_stt.py

/**
 * Tests for the Soniox STT service.
 *
 * Porting notes:
 * - `monkeypatch.setattr("pipecat.services.websocket_service.websocket_connect", ...)`
 *   becomes replacing the service instance's `_websocketConnect` (after the
 *   connect checks and before the failure bookkeeping it wraps).
 * - `monkeypatch.setattr(asyncio, "wait_for", ...)` becomes `mock.module` on
 *   `@pipedog/asyncio`, replacing `waitFor` (the module namespace is restored
 *   after each use).
 * - `transport.abort()` on the fake connection is `abort()`.
 * - `frame_processor_setup` (tests/frame_processor_helpers.py) is ported locally.
 * - `pytest.mark.parametrize` becomes loops over the cases.
 */

import { afterEach, expect, mock, test } from "bun:test";
import * as asyncio from "@pipedog/asyncio";
import { Queue, sleep, TimeoutError } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  BotStartedSpeakingFrame,
  BotStoppedSpeakingFrame,
  CancelFrame,
  EndFrame,
  ErrorFrame,
  type Frame,
  InputAudioRawFrame,
  InterimTranscriptionFrame,
  InterruptionFrame,
  LLMContextAssistantTurnFrame,
  MetricsFrame,
  ProposedUserStartedSpeakingFrame,
  ProposedUserStoppedSpeakingFrame,
  STTUpdateSettingsFrame,
  StartFrame,
  TranscriptionFrame,
  TranscriptionSpeaker,
  TTSStartedFrame,
  TTSTextFrame,
  UserAudioRawFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import { STTUsageMetricsData } from "@pipedog/core/metrics/metrics";
import { FramePushed } from "@pipedog/core/observers/base_observer";
import { BotSpeechObserver } from "@pipedog/core/observers/bot_speech_observer";
import { IdentityFilter } from "@pipedog/core/processors/filters/identity_filter";
import {
  FrameDirection,
  FrameProcessor,
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import { STTSettings } from "@pipedog/core/services/settings";
import {
  ConnectionClosedError,
  ConnectionClosedOK,
  State,
} from "@pipedog/core/services/websocket_service";
import { Language } from "@pipedog/core/transcriptions/language";
import { BaseOutputTransport } from "@pipedog/core/transports/base_output";
import { TransportParams } from "@pipedog/core/transports/base_transport";
import { ExternalUserTurnStrategies } from "@pipedog/core/turns/user_turn_strategies";
import { type BaseTaskManager, TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { logger } from "@pipedog/core/utils/logger";
import { TextType } from "@pipedog/core/utils/text/base_text_aggregator";
import { timeNowIso8601 } from "@pipedog/core/utils/time";
import {
  DEFAULT_AGENT_TEXT_LEAD_MS,
  END_TOKEN,
  FINALIZED_TOKEN,
  languageToSonioxLanguage,
  SonioxSTTService,
} from "../src/stt.ts";

type Dict = Record<string, any>;

const SONIOX_URL = "wss://stt-rt.soniox.com/transcribe-websocket";

const SAMPLE_RATE = 16000;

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

// Turn and transcript frames, the ones a turn detection test follows.
const TURN_FRAMES: (abstract new (...args: any[]) => Frame)[] = [
  ProposedUserStartedSpeakingFrame,
  ProposedUserStoppedSpeakingFrame,
  InterimTranscriptionFrame,
  TranscriptionFrame,
  InterruptionFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
];

const isTurnFrame = (frame: Frame): boolean => TURN_FRAMES.some((cls) => frame instanceof cls);

async function waitUntil(condition: () => unknown, timeout = 2.0): Promise<void> {
  const deadline = Date.now() + timeout * 1000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new TimeoutError("waitUntil timed out");
    }
    await sleep(0.005);
  }
}

const DROPPED = Symbol("dropped");

/** One connection to the fake Soniox server, whose replies the test writes. */
class FakeConnection {
  url: string;
  state: State = State.OPEN;
  sent: (string | Uint8Array)[] = [];
  sendError: Error | null = null;
  closed = false;
  abort = mock(() => {});
  #incoming = new Queue<string | Error | typeof DROPPED>();

  constructor(url: string) {
    this.url = url;
  }

  get config(): Dict {
    expect(typeof this.sent[0]).toBe("string");
    return JSON.parse(this.sent[0] as string);
  }

  get agentText(): Dict[] {
    const messages = this.sent
      .slice(1)
      .filter((m): m is string => typeof m === "string" && m !== "")
      .map((m) => JSON.parse(m));
    return messages.filter((m) => m.type === "agent_text");
  }

  get agentWords(): string[] {
    return this.agentText.map((message) => message.text);
  }

  reply(content: Dict): void {
    this.#incoming.putNowait(JSON.stringify(content));
  }

  tokens(...tokens: Dict[]): void {
    this.reply({ tokens });
  }

  drop(): void {
    this.#incoming.putNowait(new ConnectionClosedError(null, ""));
  }

  async send(message: string | Uint8Array): Promise<void> {
    if (this.sendError) {
      throw this.sendError;
    }
    this.sent.push(message);
  }

  async recv(): Promise<string | Uint8Array> {
    const item = await this.#incoming.get();
    if (item instanceof Error) {
      this.state = State.CLOSED;
      throw item;
    }
    return item as string;
  }

  async ping(): Promise<void> {}

  async waitClosed(): Promise<void> {}

  async close(): Promise<void> {
    this.closed = true;
    this.state = State.CLOSED;
    this.#incoming.putNowait(new ConnectionClosedOK(1000, ""));
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<string | Uint8Array, void, unknown> {
    while (true) {
      try {
        yield await this.recv();
      } catch (e) {
        if (e instanceof ConnectionClosedOK) {
          return;
        }
        throw e;
      }
    }
  }
}

/** The Soniox server: records each handshake and hands out the connections. */
class FakeSoniox {
  connections: FakeConnection[] = [];
  handshakes: Dict[] = [];
  refuse: Error | null = null;
  sendError: Error | null = null;

  get connection(): FakeConnection {
    return this.connections[this.connections.length - 1] as FakeConnection;
  }

  async connect(url: string, kwargs: Dict = {}): Promise<FakeConnection> {
    this.handshakes.push(kwargs);
    if (this.refuse) {
      throw this.refuse;
    }
    const connection = new FakeConnection(url);
    connection.sendError = this.sendError;
    this.connections.push(connection);
    return connection;
  }

  /** End the current stream and wait for the service to open the next one. */
  async finish(): Promise<void> {
    const count = this.connections.length;
    this.connection.reply({ tokens: [], finished: true });
    await waitUntil(() => this.connections.length > count);
  }
}

/** Records the frames that reach it in one direction, then passes them on. */
class Capture extends FrameProcessor {
  #log: [FrameDirection, Frame][];
  #direction: FrameDirection;

  constructor(log: [FrameDirection, Frame][], direction: FrameDirection) {
    super({ enableDirectMode: true });
    this.#log = log;
    this.#direction = direction;
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (direction === this.#direction) {
      this.#log.push([direction, frame]);
    }
    await this.pushFrame(frame, direction);
  }
}

type FrameClass<T extends Frame> = abstract new (...args: any[]) => T;

/** A running service, with the frames it pushed and the worker it was given. */
class Run {
  service: SonioxSTTService;
  worker: { addObserver: ReturnType<typeof mock>; removeObserver: ReturnType<typeof mock> };
  manager: TaskManager;
  log: [FrameDirection, Frame][] = [];
  leftoverTasks: string[] = [];

  constructor(service: SonioxSTTService, worker: Run["worker"], manager: TaskManager) {
    this.service = service;
    this.worker = worker;
    this.manager = manager;
  }

  get down(): Frame[] {
    return this.log.filter(([d]) => d === FrameDirection.DOWNSTREAM).map(([, f]) => f);
  }

  get errors(): ErrorFrame[] {
    return this.log.map(([, f]) => f).filter((f): f is ErrorFrame => f instanceof ErrorFrame);
  }

  get observer(): BotSpeechObserver {
    return this.worker.addObserver.mock.calls[0]?.[0] as BotSpeechObserver;
  }

  of<T extends Frame>(frameType: FrameClass<T>): T[] {
    return this.down.filter((f): f is T => f instanceof frameType);
  }

  turnFrames(): unknown[] {
    return this.down.filter(isTurnFrame).map((f) => f.constructor);
  }

  tasks(name: string): asyncio.Task<unknown>[] {
    return this.manager.currentTasks().filter((t) => t.getName().endsWith(`::${name}`)) as any;
  }

  async send(...frames: Frame[]): Promise<void> {
    for (const frame of frames) {
      await this.service.processFrame(frame, FrameDirection.DOWNSTREAM);
    }
  }

  async waitFor<T extends Frame>(frameType: FrameClass<T>, count = 1): Promise<T[]> {
    await waitUntil(() => this.of(frameType).length >= count);
    return this.of(frameType);
  }
}

function makeService(options: Dict = {}): SonioxSTTService {
  return new SonioxSTTService({ apiKey: "test-key", sampleRate: SAMPLE_RATE, ...options });
}

/** Set the service up and start it between two capturing processors. */
async function running(
  soniox: FakeSoniox,
  service: SonioxSTTService,
  body: (run: Run) => Promise<void>,
  options: { usageMetrics?: boolean } = {},
): Promise<Run> {
  const svc = service as any;
  svc._websocketConnect = async (uri: string, kwargs: Dict = {}) => {
    svc._checkConnectAllowed();
    let websocket: FakeConnection;
    try {
      websocket = await soniox.connect(uri, kwargs);
    } catch (e) {
      await svc._recordConnectFailure(e);
      throw e;
    }
    svc._handshakeFailures = 0;
    svc._handshakeNotBefore = 0.0;
    return websocket;
  };

  const worker = { addObserver: mock(() => {}), removeObserver: mock(async () => {}) };
  const manager = new TaskManager();
  const setup = frameProcessorSetup(manager, {
    pipelineWorker: worker as any,
    enableUsageMetrics: options.usageMetrics ?? false,
  });
  const run = new Run(service, worker, manager);
  const before = new Capture(run.log, FrameDirection.UPSTREAM);
  const after = new Capture(run.log, FrameDirection.DOWNSTREAM);
  before.link(service);
  service.link(after);
  const processors = [before, service, after];
  for (const processor of processors) {
    await processor.setup(setup);
  }
  await run.send(new StartFrame());
  await run.waitFor(StartFrame);
  try {
    await body(run);
  } finally {
    for (const processor of processors) {
      await processor.cleanup();
    }
    run.leftoverTasks = manager.currentTasks().map((task) => task.getName());
    for (const task of [...manager.currentTasks()]) {
      await manager.cancelTask(task);
    }
  }
  return run;
}

test("test_connect_sends_api_key_on_the_handshake", async () => {
  const soniox = new FakeSoniox();
  await running(soniox, makeService(), async () => {});

  expect(soniox.handshakes[0]?.additionalHeaders).toEqual({ Authorization: "Bearer test-key" });
  // The handshake is the only place the key is sent.
  expect(soniox.connections[0]?.config).not.toHaveProperty("api_key");
});

test("test_connect_failure_reports_an_error_without_raising", async () => {
  const soniox = new FakeSoniox();
  soniox.refuse = new Error("connection failed");

  const run = await running(soniox, makeService(), async (run) => {
    await waitUntil(() => run.errors.length);
  });

  expect(run.errors[0]?.error).toContain("Unable to connect to Soniox: connection failed");
});

const final = (text: string, fields: Dict = {}): Dict => ({ text, is_final: true, ...fields });

const LANGUAGE_CASES: [string, Dict[], Language | null][] = [
  [
    "single-language",
    [final("Hello", { language: "en" }), final(" world", { language: "en" })],
    Language.EN,
  ],
  [
    "most-common-language",
    [
      final("Ik", { language: "nl" }),
      final(" zoek", { language: "nl" }),
      final(" computer", { language: "en" }),
    ],
    Language.NL,
  ],
  [
    "unknown-language-skipped",
    [final("Hello", { language: "en" }), final("!", { language: "klingon" })],
    Language.EN,
  ],
  ["missing-language-skipped", [final("Hello", { language: "en" }), final(" wereld")], Language.EN],
  [
    "no-recognized-language",
    [final("Hello", { language: "klingon" }), final(" world"), final("!")],
    null,
  ],
  [
    "first-language-on-tie",
    [final("Hello", { language: "en" }), final(" wereld", { language: "nl" })],
    Language.EN,
  ],
];

for (const [id, tokens, language] of LANGUAGE_CASES) {
  test(`test_final_transcript_language_comes_from_the_tokens[${id}]`, async () => {
    const soniox = new FakeSoniox();
    let frame: TranscriptionFrame | undefined;
    await running(soniox, makeService(), async (run) => {
      soniox.connection.tokens(...tokens, final(END_TOKEN));
      [frame] = await run.waitFor(TranscriptionFrame);
    });

    expect(frame?.language ?? null).toBe(language);
  });
}

test("test_final_transcription_carries_its_language_and_tokens", async () => {
  const soniox = new FakeSoniox();
  const tokens = [
    final("Ik", { language: "nl" }),
    final(" zoek", { language: "nl" }),
    final(" computer", { language: "en" }),
  ];

  const run = await running(soniox, makeService(), async () => {
    soniox.connection.tokens(...tokens, final(END_TOKEN));
    await soniox.finish();
  });

  const frames = run.of(TranscriptionFrame);
  expect(frames).toHaveLength(1);
  const frame = frames[0] as TranscriptionFrame;
  expect(frame.text).toBe("Ik zoek computer");
  expect(frame.language).toBe(Language.NL);
  expect(frame.finalized).toBe(true);
  expect(frame.result).toEqual(tokens);
});

async function finalFramesFor(
  service: SonioxSTTService,
  soniox: FakeSoniox,
  tokens: Dict[],
  ...audio: Frame[]
): Promise<TranscriptionFrame[]> {
  const run = await running(soniox, service, async (run) => {
    await run.send(...audio);
    soniox.connection.tokens(...tokens, final(END_TOKEN));
    await soniox.finish();
  });
  return run.of(TranscriptionFrame);
}

test("test_diarized_transcript_emits_one_frame_per_speaker_run", async () => {
  const soniox = new FakeSoniox();
  const service = makeService({
    settings: new SonioxSTTService.Settings({
      enableSpeakerDiarization: true,
      speakerFormat: "{speaker}: {text}",
    }),
  });
  const tokens = [
    final("Hel", { speaker: "1" }),
    final("lo.", { speaker: "1" }),
    final(" Hi", { speaker: "2" }),
    final(" there.", { speaker: "2" }),
  ];
  const audio = new UserAudioRawFrame({
    userId: "session-user",
    audio: new Uint8Array(320).map((_, i) => (i % 2 === 0 ? 1 : 0)),
    sampleRate: SAMPLE_RATE,
    numChannels: 1,
  });

  const frames = await finalFramesFor(service, soniox, tokens, audio);

  expect(frames.map((f) => [f.speaker, f.text, f.finalized])).toEqual([
    [new TranscriptionSpeaker({ label: "1", number: 1 }), "1: Hello.", false],
    [new TranscriptionSpeaker({ label: "2", number: 2 }), "2: Hi there.", true],
  ]);
  expect(frames.every((f) => f.userId === "session-user")).toBe(true);
});

test("test_transcript_is_not_split_without_diarization", async () => {
  const soniox = new FakeSoniox();
  const tokens = [final("Hello.", { speaker: "1" }), final(" Hi.", { speaker: "2" })];

  const frames = await finalFramesFor(makeService(), soniox, tokens);

  expect(frames.map((f) => [f.speaker ?? null, f.text])).toEqual([[null, "Hello. Hi."]]);
});

function settingsOf(service: SonioxSTTService): InstanceType<typeof SonioxSTTService.Settings> {
  const settings = service.settings;
  expect(settings).toBeInstanceOf(SonioxSTTService.Settings);
  return settings as InstanceType<typeof SonioxSTTService.Settings>;
}

function update(fields: Dict): STTUpdateSettingsFrame {
  return new STTUpdateSettingsFrame({ delta: new SonioxSTTService.Settings(fields) });
}

test("test_speaker_format_update_does_not_reconnect", async () => {
  const soniox = new FakeSoniox();
  const run = await running(soniox, makeService(), async (run) => {
    await run.send(update({ speakerFormat: "{speaker}: {text}" }));
  });

  expect(soniox.connections).toHaveLength(1);
  expect(settingsOf(run.service).speakerFormat).toBe("{speaker}: {text}");
});

test("test_service_metadata_recommends_external_turn_strategies_in_soniox_mode", () => {
  const service = makeService({ vadForceTurnEndpoint: false });
  const frame = service.serviceMetadataFrame();
  expect(frame.userTurnStrategies).toBeInstanceOf(ExternalUserTurnStrategies);
});

test("test_service_metadata_leaves_turn_strategies_unset_in_pipecat_mode", () => {
  const service = makeService();
  const frame = service.serviceMetadataFrame();
  expect(frame.userTurnStrategies ?? null).toBeNull();
});

test("test_soniox_turn_detection_emits_turn_frames", async () => {
  const soniox = new FakeSoniox();
  const run = await running(soniox, makeService({ vadForceTurnEndpoint: false }), async () => {
    soniox.connection.tokens({ text: "Hel", is_final: false });
    soniox.connection.tokens(final("Hello."), final(END_TOKEN));
    await soniox.finish();
  });

  expect(run.turnFrames()).toEqual([
    // Turn opens on the first token, before any transcription frames.
    ProposedUserStartedSpeakingFrame,
    InterimTranscriptionFrame,
    // Endpoint: finalized transcript first, then the turn closes.
    TranscriptionFrame,
    ProposedUserStoppedSpeakingFrame,
  ]);
});

test("test_soniox_turn_detection_never_interrupts_directly", async () => {
  // The service proposes turns; the strategies own the interruption.
  const soniox = new FakeSoniox();
  const run = await running(soniox, makeService({ vadForceTurnEndpoint: false }), async () => {
    soniox.connection.tokens({ text: "Hel", is_final: false });
    await soniox.finish();
  });

  expect(run.turnFrames()).toContain(ProposedUserStartedSpeakingFrame);
  expect(run.log.filter(([, frame]) => frame instanceof InterruptionFrame)).toEqual([]);
});

test("test_soniox_should_interrupt_rides_on_recommended_strategies", () => {
  // shouldInterrupt configures the strategies the service recommends via its
  // metadata frame.
  for (const shouldInterrupt of [true, false]) {
    const service = makeService({ vadForceTurnEndpoint: false, shouldInterrupt });
    const strategies = service.serviceMetadataFrame().userTurnStrategies;
    expect(strategies).toBeInstanceOf(ExternalUserTurnStrategies);
    expect((strategies as ExternalUserTurnStrategies).enableInterruptions).toBe(shouldInterrupt);
  }
});

test("test_soniox_pipecat_mode_recommends_no_strategies", () => {
  // In the default Pipecat mode Soniox proposes no turns, so the defaults stand.
  const service = makeService({ vadForceTurnEndpoint: true });
  expect(service.serviceMetadataFrame().userTurnStrategies ?? null).toBeNull();
});

test("test_soniox_turn_detection_reopens_turn_after_end_token", async () => {
  const soniox = new FakeSoniox();
  const run = await running(soniox, makeService({ vadForceTurnEndpoint: false }), async () => {
    // A single message can close one turn and start the next.
    soniox.connection.tokens(final("Hello."), final(END_TOKEN), { text: "And", is_final: false });
    await soniox.finish();
  });

  expect(run.turnFrames()).toEqual([
    ProposedUserStartedSpeakingFrame,
    TranscriptionFrame,
    ProposedUserStoppedSpeakingFrame,
    // Tokens after the endpoint open a new turn.
    ProposedUserStartedSpeakingFrame,
    InterimTranscriptionFrame,
    // The finished message closes the still-open turn.
    ProposedUserStoppedSpeakingFrame,
  ]);
});

test("test_soniox_turn_detection_no_duplicate_started_across_messages", async () => {
  const soniox = new FakeSoniox();
  const run = await running(soniox, makeService({ vadForceTurnEndpoint: false }), async () => {
    soniox.connection.tokens({ text: "Hel", is_final: false });
    soniox.connection.tokens(final("Hello"));
    await soniox.finish();
  });

  expect(run.turnFrames().filter((c) => c === ProposedUserStartedSpeakingFrame)).toHaveLength(1);
});

test("test_pipecat_mode_emits_no_turn_frames", async () => {
  const soniox = new FakeSoniox();
  const run = await running(soniox, makeService(), async () => {
    soniox.connection.tokens({ text: "Hel", is_final: false });
    soniox.connection.tokens(final("Hello."), final(END_TOKEN));
    await soniox.finish();
  });

  expect(run.turnFrames()).toEqual([InterimTranscriptionFrame, TranscriptionFrame]);
});

for (const vadForceTurnEndpoint of [true, false]) {
  test(`test_connect_enables_endpoint_detection_in_both_modes[${vadForceTurnEndpoint}]`, async () => {
    // Endpoint detection ends the transcript of speech the local VAD misses.
    const soniox = new FakeSoniox();
    await running(soniox, makeService({ vadForceTurnEndpoint }), async () => {});

    expect(soniox.connections[0]?.config.enable_endpoint_detection).toBe(true);
  });
}

const ENDPOINT_ANSWERS: [string, Dict[][]][] = [
  // Soniox answers a finalize with the endpoint and <fin> together...
  ["end-and-fin-together", [[final("Bye bye."), final(END_TOKEN), final(FINALIZED_TOKEN)]]],
  // ...or with <fin> alone when its endpoint came first.
  ["end-then-fin", [[final("Bye bye."), final(END_TOKEN)], [final(FINALIZED_TOKEN)]]],
];

for (const [id, answer] of ENDPOINT_ANSWERS) {
  test(`test_pipecat_mode_endpoint_and_finalize_push_one_transcription[${id}]`, async () => {
    const soniox = new FakeSoniox();
    const run = await running(soniox, makeService(), async () => {
      soniox.connection.tokens({ text: "Bye", is_final: false });
      for (const tokens of answer) {
        soniox.connection.tokens(...tokens);
      }
      await soniox.finish();
    });

    expect(run.turnFrames()).toEqual([InterimTranscriptionFrame, TranscriptionFrame]);
  });
}

test("test_vad_start_opens_turn_before_tokens", async () => {
  const soniox = new FakeSoniox();
  const run = await running(soniox, makeService({ vadForceTurnEndpoint: false }), async (run) => {
    // The local VAD signal is the fast path: the turn opens before any token.
    await run.send(new VADUserStartedSpeakingFrame());

    expect(run.turnFrames()).toEqual([
      VADUserStartedSpeakingFrame, // passed on by the base STTService
      ProposedUserStartedSpeakingFrame,
    ]);

    // Tokens arriving later must not open a second turn.
    soniox.connection.tokens(final("Hello."), final(END_TOKEN));
    await soniox.finish();
  });

  expect(run.turnFrames().filter((c) => c === ProposedUserStartedSpeakingFrame)).toHaveLength(1);
  expect(run.turnFrames().slice(-2)).toEqual([
    TranscriptionFrame,
    ProposedUserStoppedSpeakingFrame,
  ]);
});

test("test_vad_stop_does_not_close_turn", async () => {
  const soniox = new FakeSoniox();
  const run = await running(soniox, makeService({ vadForceTurnEndpoint: false }), async (run) => {
    // The Soniox endpoint owns the turn close: a VAD stop (e.g. a mid-turn
    // pause) must not close it.
    await run.send(new VADUserStartedSpeakingFrame(), new VADUserStoppedSpeakingFrame());
    expect(run.turnFrames()).not.toContain(ProposedUserStoppedSpeakingFrame);

    // The turn is still open, so the endpoint closes it.
    soniox.connection.tokens(final("Hello."), final(END_TOKEN));
    await run.waitFor(ProposedUserStoppedSpeakingFrame);
  });

  expect(run.turnFrames()).toEqual([
    VADUserStartedSpeakingFrame,
    ProposedUserStartedSpeakingFrame,
    VADUserStoppedSpeakingFrame,
    TranscriptionFrame,
    ProposedUserStoppedSpeakingFrame,
  ]);
});

test("test_pipecat_mode_vad_frames_emit_no_turn_frames", async () => {
  const soniox = new FakeSoniox();
  const run = await running(soniox, makeService(), async (run) => {
    await run.send(new VADUserStartedSpeakingFrame(), new VADUserStoppedSpeakingFrame());
  });

  expect(run.turnFrames()).toEqual([VADUserStartedSpeakingFrame, VADUserStoppedSpeakingFrame]);
});

test("test_soniox_turn_detection_error_closes_open_turn", async () => {
  const soniox = new FakeSoniox();
  const run = await running(soniox, makeService({ vadForceTurnEndpoint: false }), async (run) => {
    soniox.connection.tokens({ text: "Hel", is_final: false });
    soniox.connection.reply({ tokens: [], error_code: 500, error_message: "boom" });
    await waitUntil(() => run.errors.length);
  });

  const events = run.log
    .filter(
      ([direction, frame]) =>
        frame instanceof ErrorFrame ||
        (direction === FrameDirection.DOWNSTREAM && isTurnFrame(frame)),
    )
    .map(([, frame]) => frame.constructor);
  expect(events).toEqual([
    ProposedUserStartedSpeakingFrame,
    InterimTranscriptionFrame,
    ProposedUserStoppedSpeakingFrame,
    ErrorFrame,
  ]);
});

function audio(seconds: number): InputAudioRawFrame {
  return new InputAudioRawFrame({
    audio: new Uint8Array(2 * Math.trunc(SAMPLE_RATE * seconds)),
    sampleRate: SAMPLE_RATE,
    numChannels: 1,
  });
}

function usageSeconds(frames: Frame[]): number[] {
  const seconds: number[] = [];
  for (const frame of frames) {
    if (frame instanceof MetricsFrame) {
      for (const data of frame.data) {
        if (data instanceof STTUsageMetricsData) {
          seconds.push(data.value.audioSeconds);
        }
      }
    }
  }
  return seconds;
}

test("test_endpoint_transcript_emits_usage_before_transcription_frame", async () => {
  const soniox = new FakeSoniox();
  const run = await running(
    soniox,
    makeService(),
    async (run) => {
      await run.send(audio(2.5));
      soniox.connection.tokens(final("Hello."), final(END_TOKEN));
      await run.waitFor(TranscriptionFrame);
      // Nothing is left for the flush at stop to report.
      await run.send(new EndFrame());
    },
    { usageMetrics: true },
  );

  const frames = run.down.filter(
    (f) => f instanceof MetricsFrame || f instanceof TranscriptionFrame,
  );
  // Usage must precede the transcript so tracing can attach it to the span
  // the finalized TranscriptionFrame closes.
  expect(frames.map((f) => f.constructor)).toEqual([MetricsFrame, TranscriptionFrame]);
  expect(usageSeconds(frames)).toEqual([2.5]);
});

test("test_final_transcription_without_language", async () => {
  const soniox = new FakeSoniox();
  const run = await running(soniox, makeService(), async () => {
    soniox.connection.tokens(
      final("Tell"),
      final(" me"),
      final(" a"),
      final(" joke."),
      final(END_TOKEN),
    );
    await soniox.finish();
  });

  const frames = run.of(TranscriptionFrame);
  expect(frames).toHaveLength(1);
  const frame = frames[0] as TranscriptionFrame;
  expect(frame.text).toBe("Tell me a joke.");
  expect(frame.language ?? null).toBeNull();
  expect(frame.finalized).toBe(true);
});

test("test_stop_sends_end_of_audio_while_the_socket_is_open", async () => {
  const soniox = new FakeSoniox();
  await running(soniox, makeService(), async (run) => {
    await run.send(new EndFrame());
    const connection = soniox.connection;
    expect(connection.sent.slice(1)).toEqual([""]);
    expect(connection.closed).toBe(true);
  });
});

test("test_stop_disconnects_once", async () => {
  const soniox = new FakeSoniox();
  const disconnects: unknown[] = [];
  const service = makeService();

  service.eventHandler("on_disconnected", async (service: unknown) => {
    disconnects.push(service);
  });

  await running(soniox, service, async (run) => {
    await run.send(new EndFrame());
    await run.waitFor(EndFrame);
    await sleep(0.05);
    expect(disconnects).toHaveLength(1);
  });
});

test("test_cancel_does_not_send_end_of_audio", async () => {
  const soniox = new FakeSoniox();
  await running(soniox, makeService(), async (run) => {
    await run.send(new CancelFrame());
    const connection = soniox.connection;
    expect(connection.sent.slice(1)).toEqual([]);
    expect(connection.closed).toBe(true);
  });
});

test("test_stop_completes_teardown_when_the_end_of_audio_send_fails", async () => {
  const soniox = new FakeSoniox();
  await running(
    soniox,
    makeService(),
    async (run) => {
      await run.send(audio(0.5));
      const connection = soniox.connection;
      connection.sendError = new Error("transient send failure");

      await run.send(new EndFrame());

      // The send is best-effort: everything after it still has to run. The
      // trailing audio is reported, and the connection closes for good.
      expect(usageSeconds(run.down)).toEqual([0.5]);
      expect(connection.closed).toBe(true);
      await sleep(0.05);
      expect(soniox.connections).toHaveLength(1);
    },
    { usageMetrics: true },
  );
});

test("test_language_update_reconnects_with_that_language_as_the_hint", async () => {
  const soniox = new FakeSoniox();
  const service = makeService({
    settings: new SonioxSTTService.Settings({ languageHints: [Language.FI] }),
  });

  await running(soniox, service, async (run) => {
    await run.send(
      new STTUpdateSettingsFrame({ delta: new STTSettings({ language: Language.SV }) }),
    );
  });

  expect(soniox.connections.map((c) => c.config.language_hints)).toEqual([["fi"], ["sv"]]);
});

test("test_language_update_leaves_the_callers_delta_unchanged", async () => {
  const soniox = new FakeSoniox();
  const service = makeService({
    settings: new SonioxSTTService.Settings({ languageHints: [Language.FI] }),
  });
  const delta = new STTSettings({ language: Language.SV });

  await running(soniox, service, async (run) => {
    await run.send(new STTUpdateSettingsFrame({ delta }));
  });

  expect(delta.language).toBe(Language.SV);
  expect("languageHints" in delta).toBe(false);
});

test("test_constructor_language_connects_with_that_language_as_the_hint", async () => {
  const soniox = new FakeSoniox();
  const service = makeService({
    settings: new SonioxSTTService.Settings({ language: Language.SV }),
  });

  await running(soniox, service, async () => {});

  expect(soniox.connections[0]?.config.language_hints).toEqual(["sv"]);
});

test("test_language_update_outside_the_language_enum_does_not_raise", async () => {
  const soniox = new FakeSoniox();
  const service = makeService({
    settings: new SonioxSTTService.Settings({ languageHints: [Language.FI] }),
  });

  await running(soniox, service, async (run) => {
    await run.send(new STTUpdateSettingsFrame({ delta: new STTSettings({ language: "zh-Hant" }) }));
  });

  expect(settingsOf(service).languageHints).toEqual([Language.FI]);
});

test("test_language_hints_given_with_a_language_are_kept", () => {
  const service = makeService({
    settings: new SonioxSTTService.Settings({
      language: Language.FI,
      languageHints: [Language.FI, Language.SV],
    }),
  });

  expect(settingsOf(service).languageHints).toEqual([Language.FI, Language.SV]);
});

test("test_soniox_error_code_sets_category", async () => {
  const soniox = new FakeSoniox();
  const run = await running(soniox, makeService(), async (run) => {
    soniox.connection.reply({ tokens: [], error_code: 402, error_message: "balance exhausted" });
    soniox.connection.reply({ tokens: [], error_code: 401, error_message: "invalid key" });
    soniox.connection.reply({ tokens: [], error_message: "no code" });
    await waitUntil(() => run.errors.length === 3);
  });

  expect(run.errors.map((error) => error.category)).toEqual([
    ErrorCategory.QUOTA,
    ErrorCategory.AUTHENTICATION,
    ErrorCategory.UNKNOWN,
  ]);
});

for (const language of [Language.NB, Language.NB_NO]) {
  test(`test_norwegian_bokmal_maps_to_soniox_norwegian[${language}]`, () => {
    expect(languageToSonioxLanguage(language)).toBe("no");
  });
}

/** Connect a service to the fake server and return the config it sent. */
async function connectConfig(soniox: FakeSoniox, options: Dict = {}): Promise<Dict> {
  await running(soniox, makeService(options), async () => {});
  return (soniox.connections[0] as FakeConnection).config;
}

test("test_connect_config_requests_agent_text_input_by_default", async () => {
  const config = await connectConfig(new FakeSoniox());

  expect(config.model).toBe("stt-rt-v6");
  expect(config.enable_agent_text_input).toBe(true);
});

test("test_connect_config_requests_agent_text_input_for_echo_cancellation", async () => {
  const settings = new SonioxSTTService.Settings({
    enableAgentTextInput: false,
    enableEchoCancellation: true,
  });
  const config = await connectConfig(new FakeSoniox(), { settings });

  expect(config.enable_agent_text_input).toBe(true);
});

const DISABLED_OR_UNSUPPORTED: [string, () => InstanceType<typeof SonioxSTTService.Settings>][] = [
  ["disabled", () => new SonioxSTTService.Settings({ enableAgentTextInput: false })],
  ["v5", () => new SonioxSTTService.Settings({ model: "stt-rt-v5" })],
  [
    "v5-enabled",
    () => new SonioxSTTService.Settings({ model: "stt-rt-v5", enableAgentTextInput: true }),
  ],
  [
    "v5-echo-cancellation",
    () => new SonioxSTTService.Settings({ model: "stt-rt-v5", enableEchoCancellation: true }),
  ],
];

for (const [id, makeSettings] of DISABLED_OR_UNSUPPORTED) {
  test(`test_connect_config_leaves_out_agent_text_input_when_disabled_or_unsupported[${id}]`, async () => {
    const config = await connectConfig(new FakeSoniox(), { settings: makeSettings() });

    expect(config).not.toHaveProperty("enable_agent_text_input");
  });
}

function assistantTurn(text: string): LLMContextAssistantTurnFrame {
  return new LLMContextAssistantTurnFrame({ text, timestamp: timeNowIso8601() });
}

const ASSISTANT_TURN_CASES: [boolean, Dict[]][] = [
  [false, [{ type: "agent_text", text: "Lekadol is in stock.", end_of_segment: true }]],
  [true, []],
];

for (const [streamsWhileItPlays, sent] of ASSISTANT_TURN_CASES) {
  test(`test_assistant_turn_is_sent_as_agent_text_unless_it_was_sent_while_playing[${streamsWhileItPlays}]`, async () => {
    const soniox = new FakeSoniox();
    const service = makeService({
      settings: new SonioxSTTService.Settings({
        enableAgentTextInput: true,
        enableEchoCancellation: streamsWhileItPlays,
      }),
    });

    await running(soniox, service, async (run) => {
      await run.send(assistantTurn("Lekadol is in stock."));
    });

    expect(soniox.connection.agentText).toEqual(sent);
  });
}

test("test_settings_update_starts_and_stops_observing_the_bots_speech", async () => {
  const soniox = new FakeSoniox();
  await running(soniox, makeService(), async (run) => {
    const worker = run.worker;
    expect(worker.addObserver).not.toHaveBeenCalled();

    await run.send(update({ enableEchoCancellation: true }));
    const observer = run.observer;
    expect(observer).toBeInstanceOf(BotSpeechObserver);
    expect(worker.addObserver).toHaveBeenCalledTimes(1);
    expect(worker.addObserver).toHaveBeenCalledWith(observer);

    await run.send(update({ enableEchoCancellation: false }));
    expect(worker.removeObserver).toHaveBeenCalledTimes(1);
    expect(worker.removeObserver).toHaveBeenCalledWith(observer);
  });
});

test("test_assistant_turn_is_sent_as_agent_text_when_the_turn_ends", async () => {
  const soniox = new FakeSoniox();
  await running(soniox, makeService(), async (run) => {
    await run.send(assistantTurn("Lekadol is in stock."));
  });

  // The framework reports the turn, and the whole reply goes out as one segment.
  expect(soniox.connection.agentText).toEqual([
    { type: "agent_text", text: "Lekadol is in stock.", end_of_segment: true },
  ]);
});

const UNSUPPORTED_SETTINGS: [string, () => InstanceType<typeof SonioxSTTService.Settings>][] = [
  ["disabled", () => new SonioxSTTService.Settings({ enableAgentTextInput: false })],
  ["v5", () => new SonioxSTTService.Settings({ model: "stt-rt-v5" })],
];

for (const [id, makeSettings] of UNSUPPORTED_SETTINGS) {
  test(`test_assistant_turn_is_not_sent_when_disabled_or_unsupported[${id}]`, async () => {
    const soniox = new FakeSoniox();
    await running(soniox, makeService({ settings: makeSettings() }), async (run) => {
      await run.send(assistantTurn("Lekadol is in stock."));
    });

    expect(soniox.connection.sent.slice(1)).toEqual([]);
  });
}

/** A service observing the bot's speech, as echo cancellation sets it up. */
function agentTextService(leadMs = 0): SonioxSTTService {
  return makeService({
    settings: new SonioxSTTService.Settings({
      enableEchoCancellation: true,
      agentTextLeadMs: leadMs,
    }),
  });
}

function pushed(
  frame: Frame,
  options: { source?: FrameProcessor; direction?: FrameDirection; firstPush?: boolean } = {},
): FramePushed {
  return new FramePushed({
    // The TTS service, unless a test says otherwise.
    source: options.source ?? new IdentityFilter(),
    destination: new IdentityFilter(),
    frame,
    direction: options.direction ?? FrameDirection.DOWNSTREAM,
    timestamp: 0,
    firstPush: options.firstPush ?? true,
  });
}

function word(
  text: string,
  { pts = 1, textType = TextType.WORD, interruptible = true } = {} as {
    pts?: number | null;
    textType?: TextType;
    interruptible?: boolean;
  },
): TTSTextFrame {
  // A pts of 0 is how the rest of the framework says "untimed", so a timed
  // word in a test needs a real one.
  const frame = new TTSTextFrame({ text, textType });
  frame.pts = pts;
  frame.interruptible = interruptible;
  return frame;
}

function transport(): BaseOutputTransport {
  return new BaseOutputTransport(new TransportParams());
}

async function say(run: Run, ...frames: Frame[]): Promise<void> {
  for (const frame of frames) {
    await run.observer.onPushFrame(pushed(frame));
  }
}

/** Wait until the connection received `count` pieces of agent text. */
async function sentCount(connection: FakeConnection, count: number): Promise<void> {
  await waitUntil(() => connection.agentText.length >= count);
}

// A word played far enough ahead that it is only ever sent if it is not dropped.
const FAR = 10_000_000_000;

test("test_agent_text_sends_the_bots_words_and_closes_the_segment_when_it_stops", async () => {
  const soniox = new FakeSoniox();
  let connection!: FakeConnection;
  await running(soniox, agentTextService(), async (run) => {
    connection = soniox.connection;
    await say(run, word("Hello"), word("there."));
    await sentCount(connection, 2);
    await say(run, new BotStoppedSpeakingFrame(), word("Again"));
    await sentCount(connection, 4);
  });

  expect(connection.agentText).toEqual([
    { type: "agent_text", text: "Hello", end_of_segment: false },
    { type: "agent_text", text: " there.", end_of_segment: false },
    { type: "agent_text", text: "", end_of_segment: true },
    { type: "agent_text", text: "Again", end_of_segment: false },
  ]);
});

const originalAsyncio = { ...asyncio };

/** Replace `waitFor` so it records its timeout and times out at once. */
function recordWaitFor(waited: number[]): () => void {
  mock.module("@pipedog/asyncio", () => ({
    ...originalAsyncio,
    waitFor: async (_awaitable: unknown, timeout: number) => {
      waited.push(timeout);
      throw new TimeoutError("timed out");
    },
  }));
  return () => {
    mock.module("@pipedog/asyncio", () => originalAsyncio);
  };
}

const restores: (() => void)[] = [];

afterEach(() => {
  while (restores.length) {
    restores.pop()?.();
  }
});

test("test_agent_text_is_sent_ahead_of_the_word_being_played", async () => {
  const soniox = new FakeSoniox();
  const waited: number[] = [];

  await running(soniox, agentTextService(700), async (run) => {
    const restore = recordWaitFor(waited);
    restores.push(restore);
    try {
      await say(run, word("Hello", { pts: 1_000_000_000 }));
      await sentCount(soniox.connection, 1);
    } finally {
      restore();
    }
  });

  expect(waited).toHaveLength(1);
  expect(waited[0]).toBeCloseTo(0.3, 6);
  expect(soniox.connection.agentWords).toEqual(["Hello"]);
});

test("test_agent_text_drops_the_words_the_caller_never_heard", async () => {
  const soniox = new FakeSoniox();
  let connection!: FakeConnection;
  await running(soniox, agentTextService(), async (run) => {
    connection = soniox.connection;
    await say(run, word("Hello"));
    await sentCount(connection, 1);
    await say(run, word("there.", { pts: FAR }), new InterruptionFrame());
    // The next reply's word is sent only once the word ahead of it is settled.
    await say(run, new TTSStartedFrame(), word("Again"));
    await sentCount(connection, 3);
  });

  // The caller heard "Hello" and cut in, so the turn closes there: the word
  // still waiting is dropped, because the transport drops its audio too.
  expect(connection.agentText).toEqual([
    { type: "agent_text", text: "Hello", end_of_segment: false },
    { type: "agent_text", text: "", end_of_segment: true },
    { type: "agent_text", text: "Again", end_of_segment: false },
  ]);
});

test("test_agent_text_still_sends_speech_the_interruption_cannot_stop", async () => {
  const soniox = new FakeSoniox();
  await running(soniox, agentTextService(), async (run) => {
    await say(
      run,
      word("Transferring you now.", { pts: 200_000_000, interruptible: false }),
      new InterruptionFrame(),
    );
    await sentCount(soniox.connection, 1);
  });

  // Uninterruptible audio keeps playing, so the caller hears these words.
  expect(soniox.connection.agentWords).toEqual(["Transferring you now."]);
});

test("test_agent_text_closes_the_turn_on_an_interruption", async () => {
  const soniox = new FakeSoniox();
  let connection!: FakeConnection;
  await running(soniox, agentTextService(), async (run) => {
    connection = soniox.connection;
    await say(run, word("Hello"));
    await sentCount(connection, 1);
    await say(run, new InterruptionFrame());
    // The transport pushes no BotStoppedSpeakingFrame when it had not started,
    // and closing twice would open a segment nothing ever closes.
    await say(run, new BotStoppedSpeakingFrame());
  });

  expect(connection.agentText).toEqual([
    { type: "agent_text", text: "Hello", end_of_segment: false },
    { type: "agent_text", text: "", end_of_segment: true },
  ]);
});

test("test_agent_text_scheduled_words_are_dropped_at_teardown", async () => {
  const soniox = new FakeSoniox();
  const run = await running(soniox, agentTextService(), async (run) => {
    await say(run, word("Hello", { pts: FAR }));
    expect(run.tasks("soniox-agent-text").length).toBeGreaterThan(0);
  });

  expect(run.leftoverTasks.filter((name) => name.endsWith("::soniox-agent-text"))).toEqual([]);
  expect(soniox.connection.agentText).toEqual([]);
});

test("test_agent_text_starts_a_new_sender_when_the_old_one_is_over", async () => {
  const soniox = new FakeSoniox();
  let connection!: FakeConnection;
  await running(soniox, agentTextService(), async (run) => {
    connection = soniox.connection;
    await say(run, word("Hello"));
    await sentCount(connection, 1);
    const senders = run.tasks("soniox-agent-text");
    expect(senders).toHaveLength(1);
    await run.manager.cancelTask(senders[0] as asyncio.Task<unknown>);

    await say(run, word("there."));
    await sentCount(connection, 2);
  });

  expect(connection.agentWords).toEqual(["Hello", " there."]);
});

/** Reconnect, as any setting Soniox reads on connect does. */
async function reconnect(run: Run): Promise<void> {
  await run.send(update({ clientReferenceId: "reconnect" }));
}

test("test_agent_text_drops_the_words_timed_against_the_previous_connection", async () => {
  const soniox = new FakeSoniox();
  await running(soniox, agentTextService(), async (run) => {
    await say(run, word("Hello", { pts: FAR }));
    await reconnect(run);
    await say(run, word("Again"));
    await sentCount(soniox.connection, 1);
  });

  const [first, second] = soniox.connections as [FakeConnection, FakeConnection];
  expect(first.agentText).toEqual([]);
  expect(second.agentWords).toEqual(["Again"]);
});

test("test_agent_text_drops_even_uninterruptible_words_on_a_reconnect", async () => {
  const soniox = new FakeSoniox();
  await running(soniox, agentTextService(), async (run) => {
    // Uninterruptible speech ignores the turn ending, so only dropping the
    // queue keeps it off a connection that never carried the audio it was
    // timed for. The word ahead of it holds it in the queue.
    await say(
      run,
      word("Hello", { pts: FAR }),
      word("Transferring you now.", { pts: FAR, interruptible: false }),
    );
    await reconnect(run);
    await say(run, word("Again"));
    await sentCount(soniox.connection, 1);
  });

  const [first, second] = soniox.connections as [FakeConnection, FakeConnection];
  expect(first.agentText).toEqual([]);
  expect(second.agentWords).toEqual(["Again"]);
});

test("test_agent_text_still_sends_text_from_a_tts_without_word_timestamps", async () => {
  const soniox = new FakeSoniox();
  const warnings: string[] = [];
  const remove = logger.addSink((record) => {
    if (record.level === "WARNING" || record.level === "ERROR") warnings.push(record.message);
  });
  let connection!: FakeConnection;
  try {
    await running(soniox, agentTextService(), async (run) => {
      connection = soniox.connection;
      const sentence = word("A whole sentence.", { pts: null });
      // Sent as the TTS service pushes it, not again as it passes the transport.
      await say(run, sentence);
      expect(connection.agentText).toHaveLength(1);
      await run.observer.onPushFrame(
        pushed(new BotStartedSpeakingFrame(), { source: transport() }),
      );
      await run.observer.onPushFrame(pushed(sentence, { source: transport(), firstPush: false }));
      await say(run, word("And another.", { pts: null }));
    });
  } finally {
    remove();
  }

  expect(connection.agentWords).toEqual(["A whole sentence.", " And another."]);
  expect(warnings.filter((w) => w.includes("does not report word timestamps"))).toHaveLength(1);
});

test("test_agent_text_keeps_the_order_the_words_arrived_in", async () => {
  const soniox = new FakeSoniox();
  await running(soniox, agentTextService(), async (run) => {
    // The same timestamp twice, then an earlier one.
    for (const [text, pts] of [
      ["help", 5],
      ["you", 5],
      ["with", 5],
      ["today?", 4],
    ] as [string, number][]) {
      await say(run, word(text, { pts }));
    }
    await sentCount(soniox.connection, 4);
  });

  expect(soniox.connection.agentWords).toEqual(["help", " you", " with", " today?"]);
});

test("test_blank_assistant_turn_is_not_sent", async () => {
  const soniox = new FakeSoniox();
  await running(soniox, makeService(), async (run) => {
    await run.send(assistantTurn("  "));
  });

  expect(soniox.connection.sent.slice(1)).toEqual([]);
});

test("test_agent_text_starts_a_new_segment_after_a_reconnect", async () => {
  const soniox = new FakeSoniox();
  await running(soniox, agentTextService(), async (run) => {
    await say(run, word("Hello"));
    await sentCount(soniox.connection, 1);
    await reconnect(run);
    await say(run, word("there."));
    await sentCount(soniox.connection, 1);
  });

  expect((soniox.connections[1] as FakeConnection).agentWords).toEqual(["there."]);
});

const SPACING_CASES: [string[], boolean, string[]][] = [
  [["こんにちは", "世界"], true, ["こんにちは", "世界"]],
  [["你", "好"], true, ["你", "好"]],
  [["สวัสดีครับ", "ยินดีต้อนรับ"], false, ["สวัสดีครับ", " ยินดีต้อนรับ"]],
];

for (const [words, includesSpaces, sent] of SPACING_CASES) {
  test(`test_agent_text_follows_the_tts_spacing_for_scripts_without_spaces[${words.join(",")}-${includesSpaces}]`, async () => {
    const soniox = new FakeSoniox();
    await running(soniox, agentTextService(), async (run) => {
      let count = 1;
      for (const text of words) {
        const frame = word(text);
        frame.includesInterFrameSpaces = includesSpaces;
        await say(run, frame);
        await sentCount(soniox.connection, count);
        count += 1;
      }
    });

    expect(soniox.connection.agentWords).toEqual(sent);
  });
}

test("test_agent_text_lead_follows_a_runtime_change", async () => {
  const soniox = new FakeSoniox();
  const waited: number[] = [];

  await running(soniox, agentTextService(700), async (run) => {
    await run.send(update({ agentTextLeadMs: 250 }));
    const restore = recordWaitFor(waited);
    restores.push(restore);
    try {
      await say(run, word("Hello", { pts: 1_000_000_000 }));
      await sentCount(soniox.connection, 1);
    } finally {
      restore();
    }
  });

  expect(waited).toHaveLength(1);
  expect(waited[0]).toBeCloseTo(0.75, 6);
  expect(settingsOf(makeService()).agentTextLeadMs).toBe(DEFAULT_AGENT_TEXT_LEAD_MS);
});

for (const enabled of [false, true]) {
  test(`test_setup_observes_the_pipeline_only_when_echo_cancellation_is_enabled[${enabled}]`, async () => {
    const soniox = new FakeSoniox();
    const service = makeService({
      settings: new SonioxSTTService.Settings({ enableEchoCancellation: enabled }),
    });

    const run = await running(soniox, service, async () => {});

    expect(run.worker.addObserver.mock.calls.length > 0).toBe(enabled);
    expect(run.worker.removeObserver.mock.calls.length).toBe(Number(enabled));
  });
}

test("test_setup_does_not_observe_the_pipeline_for_a_model_without_agent_text_input", async () => {
  const soniox = new FakeSoniox();
  const service = makeService({
    settings: new SonioxSTTService.Settings({
      model: "stt-rt-v5",
      enableEchoCancellation: true,
    }),
  });

  const run = await running(soniox, service, async () => {});

  expect(run.worker.addObserver).not.toHaveBeenCalled();
});

function reconnectService(enabled: boolean): SonioxSTTService {
  return makeService({ settings: new SonioxSTTService.Settings({ enableReconnect: enabled }) });
}

for (const enabled of [false, true]) {
  test(`test_connect_requests_reconnect_only_when_enabled[${enabled}]`, async () => {
    const soniox = new FakeSoniox();
    await running(soniox, reconnectService(enabled), async () => {});

    expect(soniox.connections[0]?.config.enable_reconnect).toBe(enabled ? true : undefined);
  });
}

for (const enabled of [false, true]) {
  test(`test_a_dropped_stream_resumes_only_when_reconnect_is_enabled[${enabled}]`, async () => {
    const soniox = new FakeSoniox();
    await running(soniox, reconnectService(enabled), async () => {
      const first = soniox.connection;
      first.reply({ type: "reconnect", reconnect_url: "wss://soniox/r", reconnect_token: "t1" });
      first.drop();
      await waitUntil(() => soniox.connections.length === 2 && soniox.connection.sent.length);
    });

    const second = soniox.connection;
    if (enabled) {
      // The stream picks up where it left off on the URL Soniox gave for it.
      expect(second.url).toBe("wss://soniox/r");
      expect(JSON.parse(second.sent[0] as string).type).toBe("reconnect");
    } else {
      // A new stream, configured from scratch.
      expect(second.url).toBe(SONIOX_URL);
      expect(second.config.model).toBe("stt-rt-v6");
    }
  });
}

test("test_audio_after_the_config_is_sent_through_the_reconnecting_connection", async () => {
  const soniox = new FakeSoniox();
  await running(soniox, reconnectService(true), async (run) => {
    await run.send(
      new InputAudioRawFrame({
        audio: new TextEncoder().encode("au"),
        sampleRate: SAMPLE_RATE,
        numChannels: 1,
      }),
    );
  });

  expect(soniox.connection.sent.slice(1, 2)).toEqual([new TextEncoder().encode("au")]);
});

test("test_disconnecting_closes_the_reconnecting_connection", async () => {
  const soniox = new FakeSoniox();
  await running(soniox, reconnectService(true), async (run) => {
    await run.send(new CancelFrame());

    // A close, with status 1000, ends the Soniox stream.
    expect(soniox.connection.closed).toBe(true);
    expect(soniox.connection.abort).not.toHaveBeenCalled();
  });
});

test("test_a_failed_config_send_aborts_the_connection", async () => {
  const soniox = new FakeSoniox();
  soniox.sendError = new Error("send failed");

  const run = await running(soniox, reconnectService(true), async (run) => {
    await waitUntil(() => run.errors.length);
  });

  expect(run.errors[0]?.error).toContain("Unable to connect to Soniox: send failed");
  expect(soniox.connections[0]?.abort).toHaveBeenCalled();
});
