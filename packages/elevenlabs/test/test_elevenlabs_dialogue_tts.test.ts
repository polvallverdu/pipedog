// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_elevenlabs_dialogue_tts.py

/**
 * Tests for the ElevenLabs Text-to-Dialogue TTS service.
 *
 * Porting notes:
 * - `patch("...websocket_service.websocket_connect", server.connect)` assigns the instance's
 *   `_websocketConnect`; the `fast_keepalive` fixture (a patch of `asyncio.sleep` for the
 *   10 s interval) wraps the instance's `_createKeepaliveTask`, which receives the interval.
 * - `frame_processor_setup` (tests/frame_processor_helpers.py) is ported locally.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { callLater, Queue, timeout } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  AggregatedTextFrame,
  type Frame,
  InterruptionFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
  TextType,
  TTSAudioRawFrame,
  TTSSpeakFrame,
  TTSStartedFrame,
  TTSStoppedFrame,
  TTSTextFrame,
  TTSUpdateSettingsFrame,
} from "@pipedog/core/frames/frames";
import { BaseObserver, type FramePushed } from "@pipedog/core/observers/base_observer";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import {
  TextAggregationMode,
  TTSService,
  type TTSServiceOptions,
} from "@pipedog/core/services/tts_service";
import { State } from "@pipedog/core/services/websocket_service";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { logger } from "@pipedog/core/utils/logger";
import { ElevenLabsDialogueTTSService } from "../src/dialogue/tts.ts";
import { ElevenLabsAudioTagExpressionAdapter } from "../src/elevenlabs_adapter.ts";
import { calculateWordTimes } from "../src/tts.ts";

// Tests reach into protected members.
type Any = any;
type Dict = Record<string, any>;

function frameProcessorSetup(taskManager: TaskManager): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    taskManager,
  });
}

/** The context the service registers at connect to keep the connection alive. */
const KEEPALIVE_CONTEXT_ID = "pipecat-keepalive";

/** One 24kHz PCM frame of silence, base64-encoded, as the server sends audio. */
const SILENCE_B64 = Buffer.from(new Uint8Array(480)).toString("base64");

/** Audio and its snake_case alignment for text, one character every 10ms by default. */
function _serverMessage(contextId: string, text: string, durationsMs?: number[]): Dict {
  const chars = Array.from(text);
  const durations = durationsMs?.length ? [...durationsMs] : chars.map(() => 10);
  const starts = chars.map((_, i) => durations.slice(0, i).reduce((a, b) => a + b, 0));
  return {
    context_id: contextId,
    audio: SILENCE_B64,
    alignment: {
      chars,
      char_start_times_ms: starts,
      char_durations_ms: durations,
    },
  };
}

/** One connection to the fake server, which the service reads messages from. */
class FakeDialogueSocket {
  state: State = State.OPEN;
  sent: Dict[] = [];
  #server: FakeDialogueServer;
  #incoming = new Queue<string | null>();
  #closed = new Queue<null>();
  #isClosed = false;

  constructor(server: FakeDialogueServer) {
    this.#server = server;
  }

  /** Send a server message to the service. */
  feed(message: Dict): void {
    this.#incoming.putNowait(JSON.stringify(message));
  }

  async send(data: string): Promise<void> {
    const message = JSON.parse(data) as Dict;
    this.sent.push(message);
    this.#server.sent.push(message);
    if (message.close_socket) {
      await this.close();
    } else {
      try {
        await this.#server.answer(this, message);
      } catch (e) {
        // A broken script fails the test, not only the service.
        this.#server.errors.push(e);
        throw e;
      }
    }
  }

  async ping(): Promise<void> {}

  async waitClosed(): Promise<void> {
    if (!this.#isClosed) await this.#closed.get();
  }

  async close(): Promise<void> {
    this.state = State.CLOSED;
    if (!this.#isClosed) {
      this.#isClosed = true;
      this.#closed.putNowait(null);
    }
    this.#incoming.putNowait(null);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<string> {
    for (;;) {
      const message = await this.#incoming.get();
      if (message === null) return;
      yield message;
    }
  }
}

type Answer = (socket: FakeDialogueSocket, message: Dict) => Promise<void> | void;

/**
 * Stands in for the Text-to-Dialogue endpoint and records what it's sent.
 *
 * By default it answers each input with its audio and alignment, and each
 * context close with the context's `is_final`. A test replaces `answer`
 * to script the server's side.
 */
class FakeDialogueServer {
  urls: string[] = [];
  sockets: FakeDialogueSocket[] = [];
  sent: Dict[] = [];
  errors: unknown[] = [];
  answer: Answer = answerInputsAndCloses;

  connect = async (url: string, _options?: unknown): Promise<FakeDialogueSocket> => {
    this.urls.push(url);
    const socket = new FakeDialogueSocket(this);
    this.sockets.push(socket);
    return socket;
  };

  /** The contexts registered with a voice, the keepalive context excluded. */
  contextIds(): string[] {
    return this.sent
      .filter((m) => "voices" in m && m.context_id !== KEEPALIVE_CONTEXT_ID)
      .map((m) => m.context_id);
  }

  /** The inputs sent, in order, each with its context. */
  inputs(): Dict[] {
    return this.sent
      .filter((m) => "inputs" in m)
      .map((m) => ({ context_id: m.context_id, ...m.inputs[0] }));
  }

  closes(contextId: string): Dict[] {
    return this.sent.filter(
      (m) => Object.keys(m).length === 2 && m.context_id === contextId && m.close_context === true,
    );
  }
}

async function answerInputsAndCloses(socket: FakeDialogueSocket, message: Dict): Promise<void> {
  await answerInputs(socket, message);
  if (message.close_context) {
    socket.feed({ context_id: message.context_id, is_final: true });
  }
}

async function answerInputs(socket: FakeDialogueSocket, message: Dict): Promise<void> {
  if ("inputs" in message) {
    socket.feed(_serverMessage(message.context_id, message.inputs[0].text));
  }
}

async function answerNothing(_socket: FakeDialogueSocket, _message: Dict): Promise<void> {}

// The `server` and `fast_keepalive` fixtures.
let server: FakeDialogueServer;
let fastKeepalive: { shortened: number[] } | null = null;

beforeEach(() => {
  server = new FakeDialogueServer();
  fastKeepalive = null;
});

afterEach(() => {
  expect(server.errors).toEqual([]);
  if (fastKeepalive) {
    expect(fastKeepalive.shortened.length > 0).toBe(true); // the keepalive interval is still 10 s
  }
});

/** Make the 10s keepalive interval last 10ms. */
function useFastKeepalive(): void {
  fastKeepalive = { shortened: [] };
}

/** Point a service at the fake server, as the `server` fixture's patch does. */
function _attach<T extends Any>(service: T): T {
  service._websocketConnect = server.connect;
  if (fastKeepalive) {
    const state = fastKeepalive;
    const createKeepaliveTask = service._createKeepaliveTask.bind(service);
    service._createKeepaliveTask = (interval: number) => {
      if (interval === 10) {
        state.shortened.push(interval);
        interval = 0.01;
      }
      createKeepaliveTask(interval);
    };
  }
  return service;
}

/** Runs a callback the first time a frame matching a predicate is pushed. */
class OnFirstPush extends BaseObserver {
  #predicate: (frame: Frame) => boolean;
  #callback: () => void;
  #called = false;

  constructor(predicate: (frame: Frame) => boolean, callback: () => void) {
    super({ observeEveryPush: false });
    this.#predicate = predicate;
    this.#callback = callback;
  }

  override async onPushFrame(data: FramePushed): Promise<void> {
    if (!this.#called && this.#predicate(data.frame)) {
      this.#called = true;
      this.#callback();
    }
  }
}

function _makeDialogueService(settingsKwargs: Dict = {}): Any {
  const settings = new ElevenLabsDialogueTTSService.Settings({
    voice: "test-voice",
    ...settingsKwargs,
  });
  return _attach(new ElevenLabsDialogueTTSService({ apiKey: "test-key", settings }) as Any);
}

function _makeService(kwargs: Dict = {}): Any {
  const settings = new ElevenLabsDialogueTTSService.Settings({ voice: "test-voice" });
  return _attach(
    new ElevenLabsDialogueTTSService({ apiKey: "test-key", settings, ...kwargs }) as Any,
  );
}

function _turn(...text: string[]): Frame[] {
  return [
    new LLMFullResponseStartFrame(),
    ...text.map((t) => new LLMTextFrame({ text: t })),
    new LLMFullResponseEndFrame(),
  ];
}

/** The words and sounds reported, with their presentation times. */
function _words(frames: readonly Frame[], contextId: string | null = null): [string, number][] {
  return frames
    .filter(
      (f): f is TTSTextFrame =>
        f instanceof TTSTextFrame && (contextId === null || f.contextId === contextId),
    )
    .map((f) => [f.text, f.pts as number]);
}

/** Each word's start, in seconds after the first word's. */
function _offsets(words: [string, number][]): Record<string, number> {
  const first = words[0]![1];
  const offsets: Record<string, number> = {};
  for (const [word, pts] of words) offsets[word] = (pts - first) / 1e9;
  return offsets;
}

/** `pytest.approx` for a dict of offsets. */
function expectOffsets(actual: Record<string, number>, expected: Record<string, number>): void {
  expect(Object.keys(actual)).toEqual(Object.keys(expected));
  for (const [word, value] of Object.entries(expected)) {
    expect(actual[word]).toBeCloseTo(value, 6);
  }
}

/** Set the service up, which connects it, outside a pipeline. */
async function _connected(service: Any, fn: () => Promise<void>): Promise<void> {
  const manager = new TaskManager();
  await service.setup(frameProcessorSetup(manager));
  try {
    await fn();
  } finally {
    await service.cleanup();
    for (const task of [...manager.currentTasks()]) {
      await manager.cancelTask(task);
    }
  }
}

test("test_dialogue_text_is_sent_as_inputs", async () => {
  // Text goes out as an inputs array tagged with the configured voice.
  await runTest(_makeDialogueService(), {
    framesToSend: [new TTSSpeakFrame({ text: "Hello there." })],
  });

  const [contextId] = server.contextIds();
  expect(server.contextIds().length).toBe(1);
  expect(server.sent).toContainEqual({ context_id: contextId, voices: ["test-voice"] });
  expect(server.inputs()).toEqual([
    {
      context_id: contextId,
      text: "Hello there. ",
      voice_id: "test-voice",
      new_turn: true,
    },
  ]);
});

test("test_dialogue_new_turn_only_on_first_input", async () => {
  // new_turn resets prosody once per context, not on every input.
  await runTest(_makeDialogueService(), {
    framesToSend: _turn("First sentence. Second sentence."),
  });

  expect(server.inputs().map((i) => i.new_turn)).toEqual([true, false]);
});

test("test_dialogue_flush_targets_registered_contexts_only", async () => {
  // The server rejects any message naming a context it has closed or never had.
  const service = _makeDialogueService();

  await _connected(service, async () => {
    for await (const _ of service.runTts("Hello there.", "ctx-1")) {
      // drain
    }
    await service.flushAudio("ctx-1");
    await service.flushAudio("ctx-unknown");
    await service.onAudioContextInterrupted("ctx-1");
    await service.flushAudio("ctx-1");
  });

  expect(server.sent.filter((m) => m.flush)).toEqual([{ context_id: "ctx-1", flush: true }]);
});

test("test_dialogue_closing_context_is_not_named_again", async () => {
  // A voice change closes the open context; later text mustn't name it (1008).
  server.answer = answerInputs;

  await runTest(_makeService({ stopFrameTimeoutS: 0.2 }), {
    framesToSend: [
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "First sentence. Second" }),
      new SleepFrame({ sleep: 0.1 }),
      new TTSUpdateSettingsFrame({
        delta: new ElevenLabsDialogueTTSService.Settings({ stability: 0.3 }),
      }),
      new LLMTextFrame({ text: " sentence. " }),
      new LLMFullResponseEndFrame(),
    ],
  });

  const ids = server.contextIds();
  expect(ids.length).toBe(1);
  const contextId = ids[0]!;
  const closeIndex = server.sent.findIndex(
    (m) => Object.keys(m).length === 2 && m.context_id === contextId && m.close_context === true,
  );
  expect(closeIndex).toBeGreaterThanOrEqual(0);
  const afterClose = server.sent.slice(closeIndex + 1);
  expect(afterClose.filter((m) => m.context_id === contextId)).toEqual([]);
});

test("test_dialogue_interruption_closes_context_without_reconnect", async () => {
  // Interruptions cancel via close_context on the open socket.
  server.answer = answerInputs;

  await runTest(_makeDialogueService(), {
    framesToSend: [
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Hello there. How" }),
      new SleepFrame({ sleep: 0.2 }),
      new InterruptionFrame(),
      new SleepFrame({ sleep: 0.1 }),
    ],
  });

  expect(server.contextIds().length).toBe(1);
  const contextId = server.contextIds()[0]!;
  expect(server.closes(contextId)).toEqual([{ context_id: contextId, close_context: true }]);
  expect(server.urls.length).toBe(1);
  expect(server.sent.filter((m) => m.close_socket)).toEqual([server.sent.at(-1)]);
});

test("test_dialogue_interruption_closes_without_waiting_for_audio", async () => {
  // Before generation starts, an immediate close is what cancels the text.
  server.answer = answerNothing;

  await runTest(_makeDialogueService(), {
    framesToSend: [
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Hello there. How" }),
      new SleepFrame({ sleep: 0.1 }),
      new InterruptionFrame(),
      new SleepFrame({ sleep: 0.1 }),
    ],
  });

  expect(server.contextIds().length).toBe(1);
  const contextId = server.contextIds()[0]!;
  expect(server.closes(contextId)).toEqual([{ context_id: contextId, close_context: true }]);
});

test("test_dialogue_close_context_is_idempotent", async () => {
  // A context already closed at the end of its turn isn't closed again on interruption.
  server.answer = answerInputs;

  await runTest(_makeDialogueService(), {
    framesToSend: [
      ..._turn("Hello there."),
      new SleepFrame({ sleep: 0.1 }),
      new InterruptionFrame(),
      new SleepFrame({ sleep: 0.1 }),
    ],
  });

  expect(server.contextIds().length).toBe(1);
  expect(server.closes(server.contextIds()[0]!).length).toBe(1);
});

test("test_dialogue_quiet_context_is_not_registered_again", async () => {
  // The reported 1008: runTts reopens the audio context, the server's stays.
  const service = _makeService({ stopFrameTimeoutS: 0.2 });

  await runTest(service, {
    framesToSend: [
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "First sentence. The" }),
      // The audio context reaches its idle timeout.
      new SleepFrame({ sleep: 0.5 }),
      new LLMTextFrame({ text: " rest of the turn." }),
      new LLMFullResponseEndFrame(),
    ],
  });

  expect(server.contextIds().length).toBe(1);
  const contextId = server.contextIds()[0]!;
  expect(server.inputs()).toEqual([
    {
      context_id: contextId,
      text: "First sentence. ",
      voice_id: "test-voice",
      new_turn: true,
    },
    {
      context_id: contextId,
      text: "The rest of the turn. ",
      voice_id: "test-voice",
      new_turn: false,
    },
  ]);
});

test("test_dialogue_new_connection_forgets_old_contexts", async () => {
  // A context belongs to the connection that registered it.
  server.answer = async (socket, message) => {
    await answerInputsAndCloses(socket, message);
    if ("inputs" in message) {
      // The connection closes without the service hearing of it, so the
      // next text reconnects in place.
      socket.state = State.CLOSED;
    }
  };

  await runTest(_makeService({ stopFrameTimeoutS: 0.2 }), {
    framesToSend: [
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "First sentence. Second" }),
      new SleepFrame({ sleep: 0.1 }),
      new LLMTextFrame({ text: " sentence." }),
      new LLMFullResponseEndFrame(),
    ],
  });

  expect(server.sockets.length).toBe(2);
  const [first, fresh] = server.sockets;
  expect(first!.sent[0]).toEqual({ context_id: KEEPALIVE_CONTEXT_ID, voices: ["test-voice"] });
  expect(fresh!.sent).toEqual([
    { context_id: KEEPALIVE_CONTEXT_ID, voices: ["test-voice"] },
    { close_socket: true },
  ]);
});

test("test_dialogue_keepalive_context_is_registered_on_connect", async () => {
  // The connection idles out in 20s without a context to keep alive.
  await runTest(_makeDialogueService(), { framesToSend: [] });

  expect(server.sent).toEqual([
    { context_id: KEEPALIVE_CONTEXT_ID, voices: ["test-voice"] },
    { close_socket: true },
  ]);
});

test("test_dialogue_keepalive_targets_its_own_context", async () => {
  // A keep_alive without a registered context_id is rejected with 1008.
  useFastKeepalive();
  await runTest(_makeDialogueService(), { framesToSend: [new SleepFrame({ sleep: 0.1 })] });

  const keepalives = server.sent.filter((m) => m.keep_alive);
  expect(keepalives.length > 0).toBe(true);
  expect(
    keepalives.every(
      (m) =>
        Object.keys(m).length === 2 &&
        m.context_id === KEEPALIVE_CONTEXT_ID &&
        m.keep_alive === true,
    ),
  ).toBe(true);
});

test("test_dialogue_keepalive_silent_before_registration", async () => {
  // Without a voice there's no keepalive context, so no keepalive to send.
  useFastKeepalive();
  const service = _attach(new ElevenLabsDialogueTTSService({ apiKey: "test-key" }) as Any);

  await runTest(service, { framesToSend: [new SleepFrame({ sleep: 0.1 })] });

  expect(server.sent).toEqual([{ close_socket: true }]);
});

test("test_dialogue_keepalive_context_messages_are_ignored", async () => {
  // Nothing the server says about the keepalive context ends it.
  useFastKeepalive();
  server.answer = async (socket, message) => {
    if (message.keep_alive) {
      socket.feed({ context_id: KEEPALIVE_CONTEXT_ID, is_final: true });
    }
  };

  const [down] = await runTest(_makeDialogueService(), {
    framesToSend: [new SleepFrame({ sleep: 0.2 })],
  });

  expect(server.sent.filter((m) => m.keep_alive).length).toBeGreaterThanOrEqual(3);
  expect(down.filter((f) => f instanceof TTSStartedFrame || f instanceof TTSStoppedFrame)).toEqual(
    [],
  );
});

test("test_dialogue_turn_end_closes_the_context", async () => {
  // Ending a turn sends the close, which is what generates the turn's tail.
  await runTest(_makeDialogueService(), { framesToSend: _turn("Sure.") });

  expect(server.contextIds().length).toBe(1);
  const contextId = server.contextIds()[0]!;
  expect(server.sent.slice(-3, -1)).toEqual([
    { context_id: contextId, flush: true },
    { context_id: contextId, close_context: true },
  ]);
});

test("test_dialogue_turn_end_closes_a_context_that_went_quiet", async () => {
  // A context still generating outlives the audio context that waits on it.
  const service = _makeService({ stopFrameTimeoutS: 0.2 });

  await runTest(service, {
    framesToSend: [
      new LLMFullResponseStartFrame(),
      new AggregatedTextFrame({ text: "Sure.", textType: TextType.SENTENCE }),
      // The audio context reaches its idle timeout.
      new SleepFrame({ sleep: 0.5 }),
      new LLMFullResponseEndFrame(),
    ],
  });

  expect(server.contextIds().length).toBe(1);
  const contextId = server.contextIds()[0]!;
  expect(server.closes(contextId)).toEqual([{ context_id: contextId, close_context: true }]);
});

test("test_dialogue_turn_final_does_not_end_the_audio_context", async () => {
  // Turn finals arrive per generation batch; only is_final ends a context.
  server.answer = async (socket, message) => {
    await answerInputsAndCloses(socket, message);
    if ("inputs" in message) {
      socket.feed({ context_id: message.context_id, is_final_audio_for_turn: true });
    }
  };

  const [down] = await runTest(_makeDialogueService(), {
    framesToSend: _turn("First sentence. Second sentence."),
  });

  const kinds = down
    .filter(
      (f) =>
        f instanceof TTSStartedFrame ||
        f instanceof TTSAudioRawFrame ||
        f instanceof TTSStoppedFrame,
    )
    .map((f) => f.constructor);
  expect(kinds).toEqual([TTSStartedFrame, TTSAudioRawFrame, TTSAudioRawFrame, TTSStoppedFrame]);
  expect(_words(down).map(([w]) => w)).toEqual(["First", "sentence.", "Second", "sentence."]);
});

describe("test_dialogue_context_registration_carries_voice_settings", () => {
  const cases: [string, Dict, Dict | null][] = [
    // The API validates the stability range itself; any value in it is passed through.
    ...[0.0, 0.25, 0.5, 0.7, 1.0].map((given): [string, Dict, Dict | null] => [
      `stability=${given}`,
      { stability: given },
      { stability: given },
    ]),
    // The v4 models read clone_strength; it shapes v4 PVCs.
    [
      "stability+clone_strength",
      { stability: 0.3, cloneStrength: 0.2 },
      { stability: 0.3, clone_strength: 0.2 },
    ],
    ["clone_strength", { cloneStrength: 0.2 }, { clone_strength: 0.2 }],
    // eleven_v3 reads stability alone.
    ["eleven_v3", { model: "eleven_v3", stability: 0.3, cloneStrength: 0.2 }, { stability: 0.3 }],
    // Text-to-Dialogue ignores the other voice settings entirely.
    ["none", {}, null],
  ];
  for (const [id, settings, voiceSettings] of cases) {
    test(`test_dialogue_context_registration_carries_voice_settings[${id}]`, async () => {
      await runTest(_makeDialogueService(settings), {
        framesToSend: [new TTSSpeakFrame({ text: "Hi." })],
      });

      expect(server.contextIds().length).toBe(1);
      const contextId = server.contextIds()[0]!;
      const registrations = server.sent.filter((m) => m.context_id === contextId && "voices" in m);
      expect(registrations.length).toBe(1);
      expect(registrations[0]!.voice_settings ?? null).toEqual(voiceSettings);
    });
  }
});

test("test_dialogue_clone_strength_change_does_not_require_reconnect", () => {
  // clone_strength rides in the per-context registration, not the URL.
  expect(ElevenLabsDialogueTTSService.Settings.URL_FIELDS.has("cloneStrength")).toBe(false);
  expect(ElevenLabsDialogueTTSService.Settings.VOICE_SETTINGS_FIELDS.has("cloneStrength")).toBe(
    true,
  );
});

test("test_dialogue_voice_change_does_not_require_reconnect", () => {
  // Voices are registered per context, so a voice change just needs a new one.
  expect(ElevenLabsDialogueTTSService.Settings.URL_FIELDS.has("voice")).toBe(false);
  expect(ElevenLabsDialogueTTSService.Settings.VOICE_SETTINGS_FIELDS.has("voice")).toBe(true);
});

describe("test_dialogue_text_normalization_is_sent_only_when_set", () => {
  for (const mode of [null, "auto", "on", "off"] as const) {
    test(`test_dialogue_text_normalization_is_sent_only_when_set[${mode}]`, async () => {
      await runTest(_makeDialogueService({ applyTextNormalization: mode }), {
        framesToSend: [],
      });

      const query = new URL(server.urls[0]!).searchParams;
      expect(query.get("apply_text_normalization")).toBe(mode);
    });
  }
});

test("test_dialogue_text_normalization_change_requires_reconnect", () => {
  // apply_text_normalization is a query parameter of the websocket URL.
  expect(ElevenLabsDialogueTTSService.Settings.URL_FIELDS.has("applyTextNormalization")).toBe(true);
});

test("test_dialogue_snake_case_alignment_gives_word_timestamps", async () => {
  // Text-to-Dialogue sends its alignment fields in snake_case.
  const [down] = await runTest(_makeDialogueService(), {
    framesToSend: [new TTSSpeakFrame({ text: "Hi there" })],
  });

  expectOffsets(_offsets(_words(down)), { Hi: 0.0, there: 0.03 });
});

test("test_dialogue_wordless_alignment_still_advances_the_clock", async () => {
  // Trailing punctuation arrives on its own; its span must not be dropped.
  server.answer = async (socket, message) => {
    if ("inputs" in message) {
      const contextId = message.context_id;
      // "Hi there": completes "Hi", carries "there".
      socket.feed(_serverMessage(contextId, "Hi there", [120, 120, 53, 54, 53, 53, 54, 53]));
      // "!" alone: completes no word, but occupies 320ms of audio.
      socket.feed(_serverMessage(contextId, "!", [320]));
      socket.feed(_serverMessage(contextId, " Bye. "));
    } else if (message.close_context) {
      socket.feed({ context_id: message.context_id, is_final: true });
    }
  };

  const [down] = await runTest(_makeDialogueService(), {
    framesToSend: [new TTSSpeakFrame({ text: "Hi there! Bye." })],
  });

  const offsets = _offsets(_words(down));
  expect(offsets["there!"]).toBeCloseTo(0.293, 6);
  // Later word timestamps would run early if the "!" chunk were dropped from the clock.
  expect(offsets["Bye."]).toBeCloseTo(0.56 + 0.32 + 0.01, 6);
});

describe("test_dialogue_always_aggregates_sentences", () => {
  for (const mode of [null, TextAggregationMode.TOKEN]) {
    test(`test_dialogue_always_aggregates_sentences[${mode}]`, async () => {
      // Inputs are concatenated verbatim, so each is a whole sentence with a trailing space.
      const service = _makeService({ textAggregationMode: mode });

      await runTest(service, { framesToSend: _turn("Hi", " there", "! How", " are", " you?") });

      expect(server.inputs().map((i) => i.text)).toEqual(["Hi there! ", "How are you? "]);
    });
  }
});

test("test_dialogue_defaults_to_eleven_v4_turbo", () => {
  const service = _makeDialogueService();

  expect(service.settings.model).toBe("eleven_v4_turbo");
});

test("test_dialogue_non_dialogue_model_warns_without_raising", () => {
  // The wrong-model warning names the service, so it needs a constructed one.
  const service = _makeDialogueService({ model: "eleven_flash_v2_5" });

  expect(service.settings.model).toBe("eleven_flash_v2_5");
});

describe("test_dialogue_pause_frame_processing_is_configurable", () => {
  for (const pauseFrameProcessing of [true, false]) {
    test(`test_dialogue_pause_frame_processing_is_configurable[${pauseFrameProcessing}]`, async () => {
      // Holding frames per turn is the default; turning it off lets contexts overlap.
      const events: string[] = [];
      const closed: string[] = [];
      const held: Dict[] = [];

      const final = (socket: FakeDialogueSocket, message: Dict): void => {
        events.push("final");
        socket.feed(message);
      };

      server.answer = async (socket, message) => {
        await answerInputs(socket, message);
        if ("voices" in message && message.context_id !== KEEPALIVE_CONTEXT_ID) {
          events.push("registered");
          if (held.length > 0) {
            final(socket, held.pop()!);
          }
        } else if (message.close_context) {
          closed.push(message.context_id);
          const finalMessage = { context_id: message.context_id, is_final: true };
          if (closed.length > 1) {
            final(socket, finalMessage);
          } else if (pauseFrameProcessing) {
            callLater(0.1, () => final(socket, finalMessage));
          } else {
            // Overlapping, the next context registers while this one is open.
            held.push(finalMessage);
          }
        }
      };
      const kwargs = pauseFrameProcessing ? {} : { pauseFrameProcessing: false };
      // A service that pauses when it shouldn't waits for the first context to
      // end, which the long stop frame timeout puts past the test's own.
      const service = _makeService({ stopFrameTimeoutS: 10, ...kwargs });

      await timeout(5, () =>
        runTest(service, {
          framesToSend: [
            new TTSSpeakFrame({ text: "First." }),
            new TTSSpeakFrame({ text: "Second." }),
          ],
        }),
      );

      if (pauseFrameProcessing) {
        expect(events.slice(0, 3)).toEqual(["registered", "final", "registered"]);
      } else {
        expect(events.slice(0, 3)).toEqual(["registered", "registered", "final"]);
      }
    });
  }
});

test("test_dialogue_interleaved_contexts_align_words_independently", async () => {
  // The server generates concurrent contexts together and interleaves their
  // alignment on one socket; a word split across one context's chunks must not
  // pick up another context's characters or clock.
  server.answer = async (socket, message) => {
    const contextIds = server.contextIds();
    if (
      contextIds.length === 2 &&
      Object.keys(message).length === 2 &&
      message.context_id === contextIds[1] &&
      message.close_context === true
    ) {
      const [first, second] = contextIds as [string, string];
      for (const [contextId, chunk] of [
        [first, "Hello wor"],
        [second, "Good mor"],
        [first, "ld again "],
        [second, "ning all "],
      ] as const) {
        socket.feed(_serverMessage(contextId, chunk));
      }
      socket.feed({ context_id: first, is_final: true });
      socket.feed({ context_id: second, is_final: true });
    }
  };
  const service = _makeService({ pauseFrameProcessing: false });

  const [down] = await runTest(service, {
    framesToSend: [
      new TTSSpeakFrame({ text: "Hello world again" }),
      new TTSSpeakFrame({ text: "Good morning all" }),
      new SleepFrame({ sleep: 0.2 }),
    ],
  });

  const [first, second] = server.contextIds() as [string, string];
  // Each context's times run on its own clock: "again" starts after the first
  // context's first chunk (90ms) plus "ld " (30ms), whatever the second sent
  // in between.
  expectOffsets(_offsets(_words(down, first)), {
    Hello: 0.0,
    world: 0.06,
    again: 0.09 + 0.03,
  });
  expectOffsets(_offsets(_words(down, second)), {
    Good: 0.0,
    morning: 0.05,
    all: 0.08 + 0.05,
  });
});

test("test_dialogue_drained_alignment_does_not_disturb_the_next_turn", async () => {
  // An interrupted context keeps streaming; its alignment belongs to nobody.
  server.answer = async (socket, message) => {
    const contextIds = server.contextIds();
    if ("inputs" in message && message.context_id === contextIds.at(-1)) {
      if (contextIds.length > 1) {
        // Late alignment from the interrupted context arrives first.
        socket.feed(_serverMessage(contextIds[0]!, "stale words "));
      }
      await answerInputs(socket, message);
    } else if (message.close_context && contextIds.length > 1) {
      socket.feed({ context_id: message.context_id, is_final: true });
    }
  };
  const service = _makeDialogueService();

  const [down] = await runTest(service, {
    framesToSend: [
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Hello there. How" }),
      new SleepFrame({ sleep: 0.1 }),
      new InterruptionFrame(),
      new SleepFrame({ sleep: 0.1 }),
      ..._turn("Next turn."),
    ],
  });

  expect(server.contextIds().length).toBe(2);
  const nextTurn = server.contextIds()[1]!;
  expect(_words(down).filter(([w]) => w === "stale" || w === "words")).toEqual([]);
  expectOffsets(_offsets(_words(down, nextTurn)), { Next: 0.0, "turn.": 0.05 });
  // Word clocks aren't public; late alignment re-creating one would leak it.
  expect(service._wordClocks.size).toBe(0); // late alignment re-created the word clock
});

test("test_dialogue_context_completion_resets_only_its_own_clock", async () => {
  // A context finishing while another is mid-word must not wipe that word.
  server.answer = async (socket, message) => {
    const contextIds = server.contextIds();
    if (
      contextIds.length === 2 &&
      Object.keys(message).length === 2 &&
      message.context_id === contextIds[1] &&
      message.close_context === true
    ) {
      const [first, second] = contextIds as [string, string];
      socket.feed(_serverMessage(first, "Done "));
      socket.feed(_serverMessage(second, "Kail"));
      socket.feed({ context_id: first, is_final: true });
    }
  };

  const finishSecondWord = (): void => {
    // The second context plays once the first has completed.
    const second = server.contextIds()[1]!;
    server.sockets.at(-1)!.feed(_serverMessage(second, "ash "));
    server.sockets.at(-1)!.feed({ context_id: second, is_final: true });
  };

  const service = _makeService({ pauseFrameProcessing: false });
  const secondPlays = new OnFirstPush(
    (f) =>
      f instanceof TTSStartedFrame &&
      server
        .contextIds()
        .slice(1)
        .includes(f.contextId as string),
    finishSecondWord,
  );

  const [down] = await runTest(service, {
    framesToSend: [
      new TTSSpeakFrame({ text: "Done" }),
      new TTSSpeakFrame({ text: "Kailash" }),
      new SleepFrame({ sleep: 0.3 }),
    ],
    observers: [secondPlays],
  });

  // Kailash is timed by its alignment, so it starts where Done ends.
  expectOffsets(_offsets(_words(down)), { Done: 0.0, Kailash: 0.05 });
});

/** Alignment for text, one character every 10ms. */
function _alignment(text: string, startMs = 0): Record<string, any> {
  const chars = Array.from(text);
  return {
    chars,
    charStartTimesMs: chars.map((_, i) => startMs + 10 * i),
    charDurationsMs: chars.map(() => 10),
  };
}

test("test_an_audio_tag_is_one_word", () => {
  const [wordTimes, partial] = calculateWordTimes(
    _alignment("10\u00a0000, [short pause] two"),
    0.0,
    undefined,
    undefined,
    { audioTags: true },
  );

  expect(wordTimes.map(([word]) => word)).toEqual(["10\u00a0000,", "[short pause]"]);
  expect(partial).toBe("two");
});

test("test_an_audio_tag_split_across_chunks_is_one_word", () => {
  const [first, partial1, start] = calculateWordTimes(
    _alignment("[clear th"),
    0.0,
    undefined,
    undefined,
    { audioTags: true },
  );
  const [second, partial] = calculateWordTimes(_alignment("roat] It's"), 0.0, partial1, start, {
    audioTags: true,
  });

  expect(first).toEqual([]);
  expect(second.map(([word]) => word)).toEqual(["[clear throat]"]);
  expect(partial).toBe("It's");
});

test("test_dialogue_word_timestamps_report_audio_tags_as_words", async () => {
  // A tag cut across alignment chunks is still one word.
  server.answer = async (socket, message) => {
    if ("inputs" in message) {
      const text: string = message.inputs[0].text;
      for (let i = 0; i < text.length; i += 7) {
        socket.feed(_serverMessage(message.context_id, text.slice(i, i + 7)));
      }
    } else if (message.close_context) {
      socket.feed({ context_id: message.context_id, is_final: true });
    }
  };

  const [down] = await runTest(_makeDialogueService(), {
    framesToSend: _turn("<<excited>> Good news [[clears throat]] it's back."),
    pipelineParams: new PipelineParams({ enableExpressiveConversation: true }),
  });

  expect(server.inputs().map((i) => i.text)).toEqual([
    "[excited] Good news [clears throat] it's back. ",
  ]);
  expectOffsets(_offsets(_words(down)), {
    Good: 0.0,
    news: 0.05,
    "clears throat": 0.1,
    "it's": 0.26,
    "back.": 0.31,
  });
});

describe("TestAudioTagExpressionAdapter", () => {
  test("test_capabilities", () => {
    const capabilities = new ElevenLabsAudioTagExpressionAdapter().capabilities();
    expect(capabilities.allowsFreeTextSounds).toBeTruthy();
    expect(capabilities.allowsFreeTextDelivery).toBeTruthy();
    expect(capabilities.emphasis).toBeTruthy();
    expect(capabilities.pauseRangeMs).toEqual([100, 3000]);
  });

  test("test_delivery_names_are_single_words", () => {
    // A delivery tag separates its names by spaces.
    const capabilities = new ElevenLabsAudioTagExpressionAdapter().capabilities();
    expect(
      capabilities.delivery.every(
        (term) => term.name.split(/\s+/).filter((w) => w.length > 0).length === 1,
      ),
    ).toBe(true);
  });

  test("test_tags_formatted_where_delivery_changes", () => {
    const adapter = new ElevenLabsAudioTagExpressionAdapter();
    expect(adapter.formatText("Hi.", ["excited"], null)).toBe("[excited] Hi.");
    expect(adapter.formatText("Hi.", ["excited"], ["excited"])).toBe("Hi.");
    expect(adapter.formatText("Hi.", ["sad", "whispers"], null)).toBe("[sad] [whispers] Hi.");
  });

  test("test_slow_and_fast_are_written_as_pace_tags", () => {
    const adapter = new ElevenLabsAudioTagExpressionAdapter();
    const names = new Set(adapter.capabilities().delivery.map((term) => term.name));
    expect(names.has("slow") && names.has("fast")).toBe(true);
    expect(adapter.formatText("Hi.", ["calm", "slow"], null)).toBe("[calm] [slowly] Hi.");
    expect(adapter.formatText("Hi.", ["fast"], ["calm"])).toBe("[quickly] Hi.");
  });

  test("test_return_to_baseline_formats_nothing", () => {
    const adapter = new ElevenLabsAudioTagExpressionAdapter();
    expect(adapter.formatText("Hi.", [], ["excited"])).toBe("Hi.");
  });

  test("test_emphasis_is_capitalized", () => {
    const adapter = new ElevenLabsAudioTagExpressionAdapter();
    expect(adapter.formatText("back up", ["emphasis"], null)).toBe("BACK UP");
    expect(adapter.formatText("back up", ["excited", "emphasis"], ["excited"])).toBe("BACK UP");
  });

  test("test_sounds", () => {
    expect(new ElevenLabsAudioTagExpressionAdapter().formatSound("laughs")).toBe(" [laughs] ");
  });

  test("test_pauses_are_short_or_long", () => {
    const adapter = new ElevenLabsAudioTagExpressionAdapter();
    expect(adapter.formatPause(500)).toBe(" [short pause] ");
    expect(adapter.formatPause(1500)).toBe(" [long pause] ");
  });
});

// ---------------------------------------------------------------------------
// _MockWordTimestampHttpTTSService from tests/test_tts_frame_ordering.py (a test
// module can't be imported here without registering its tests, so it is copied).
// ---------------------------------------------------------------------------

type WordTimes = [string, number][];

const _FAKE_AUDIO = (() => {
  // b"\x00\x01" * 320
  const a = new Uint8Array(640);
  for (let i = 1; i < a.length; i += 2) a[i] = 1;
  return a;
})();
const _SAMPLE_RATE = 16000;

interface MockWordTimestampTTSServiceOptions extends TTSServiceOptions {
  includesInterFrameSpaces?: boolean;
  preMergeTokens?: boolean;
  wordTimes?: WordTimes | null;
}

/** HTTP-style TTS: yields audio synchronously, calls addWordTimestamps first. */
class _MockWordTimestampHttpTTSService extends TTSService {
  protected _includesInterFrameSpaces: boolean;
  protected _preMergeTokens: boolean;
  protected _wordTimes: WordTimes | null;

  constructor(options: MockWordTimestampTTSServiceOptions = {}) {
    const { includesInterFrameSpaces, preMergeTokens, wordTimes, ...rest } = options;
    super({
      pushStartFrame: true,
      pushStopFrames: true,
      pushTextFrames: false,
      sampleRate: _SAMPLE_RATE,
      ...rest,
    });
    this._includesInterFrameSpaces = includesInterFrameSpaces ?? false;
    this._preMergeTokens = preMergeTokens ?? false;
    this._wordTimes = wordTimes ?? null;
  }

  override canGenerateMetrics(): boolean {
    return false;
  }

  override async *runTts(text: string, contextId: string): AsyncGenerator<Frame | null, void> {
    const wordTimes: WordTimes = this._wordTimes?.length
      ? this._wordTimes
      : text
          .split(/\s+/)
          .filter((w) => w.length > 0)
          .map((w, i) => [w, i * 0.1]);
    await this.addWordTimestamps(wordTimes, contextId, {
      includesInterFrameSpaces: this._includesInterFrameSpaces,
      preMergeTokens: this._preMergeTokens,
    });
    yield new TTSAudioRawFrame({
      audio: _FAKE_AUDIO,
      sampleRate: _SAMPLE_RATE,
      numChannels: 1,
      contextId,
    });
  }
}

/** Reports the words of what it's sent as ElevenLabs aligns them, audio tags whole. */
class _AlignedTTSService extends _MockWordTimestampHttpTTSService {
  static override expressionAdapterClass = ElevenLabsAudioTagExpressionAdapter;

  override async *runTts(text: string, contextId: string): AsyncGenerator<Frame | null, void> {
    const [wordTimes, partial, start] = calculateWordTimes(
      _alignment(text),
      0.0,
      undefined,
      undefined,
      { audioTags: true },
    );
    this._wordTimes = [...wordTimes, ...(partial ? ([[partial, start]] as WordTimes) : [])];
    yield* super.runTts(text, contextId);
  }
}

describe("test_every_word_around_a_tag_of_several_words_is_reported", () => {
  for (const tag of ["[[inhales deeply]]", "[[clears throat]]", "[[pause 400]]"]) {
    test(`test_every_word_around_a_tag_of_several_words_is_reported[${tag}]`, async () => {
      const warnings: string[] = [];
      const remove = logger.addSink((record) => {
        if (record.level === "WARNING" || record.level === "ERROR" || record.level === "CRITICAL") {
          warnings.push(record.message);
        }
      });
      let down: Frame[];
      try {
        [down] = await runTest(new _AlignedTTSService(), {
          framesToSend: [
            new LLMFullResponseStartFrame(),
            new LLMTextFrame({ text: `Here's a story. ${tag} Every night, a lighthouse blinked.` }),
            new LLMFullResponseEndFrame(),
          ],
          pipelineParams: new PipelineParams({ enableExpressiveConversation: true }),
        });
      } finally {
        remove();
      }

      const words = down
        .filter((f) => f instanceof TTSTextFrame && f.textType === TextType.WORD)
        .map((f) => (f as TTSTextFrame).text);
      expect(words).toEqual([
        "Here's",
        "a",
        "story.",
        "Every",
        "night,",
        "a",
        "lighthouse",
        "blinked.",
      ]);
      expect(warnings.filter((w) => w.includes("Dropping word"))).toEqual([]);
    });
  }
});
