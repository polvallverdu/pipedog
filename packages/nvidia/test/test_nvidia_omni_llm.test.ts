// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_nvidia_omni_llm.py

/**
 * Tests for the NVIDIA Nemotron Omni LLM service and adapter.
 *
 * Porting notes:
 * - The `start_omni` pytest fixture → `withOmni(fn)`, which hands the test a
 *   `start()` function and then releases every reply and cleans up the started
 *   services, as the fixture's teardown does.
 * - `patch.object(NvidiaOmniLLMService, "create_client", ...)` → the fake client
 *   is assigned to the service's `_client` after construction.
 * - `unittest.mock.AsyncMock` / `Mock` → `mock()` from `bun:test`; protected
 *   members are reached through an `any`-typed service, as Python reaches
 *   underscore members.
 * - `SimpleNamespace` chunks and clients → plain objects.
 * - `asyncio.timeout(2.0)` → a deadline loop (`_until`).
 * - `wave.open(...).readframes()` → `_wavFrames()`, which reads the `data`
 *   chunk of the RIFF file.
 * - The Python client takes `extra_body` as a keyword argument; the JS client
 *   receives the request body with `extra_body` already merged in (see
 *   `BaseOpenAILLMService._requestBody`), so its fields are read from the body.
 * - pydantic's `model_extra` → a field on the message object itself, which is
 *   where the JS SDK keeps unknown response fields.
 * - `pytest.mark.parametrize` → `test.each`, named with the upstream ids.
 */

import { describe, expect, mock, test } from "bun:test";
import { CancelledError, Event, sleep } from "@pipedog/asyncio";
import { LLMContextConversionError } from "@pipedog/core/adapters/llm/base_llm_adapter";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  CancelFrame,
  EndFrame,
  ErrorFrame,
  type Frame,
  InputAudioRawFrame,
  InterruptionFrame,
  LLMContextFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMRunFrame,
  LLMTextFrame,
  LLMThoughtEndFrame,
  LLMThoughtStartFrame,
  LLMThoughtTextFrame,
  StartFrame,
  TranscriptionFrame,
  UserStartedSpeakingFrame,
  UserStoppedSpeakingFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import {
  LLMContext,
  type LLMContextMessage,
  LLMSpecificMessage,
} from "@pipedog/core/processors/aggregators/llm_context";
import { FrameDirection, FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { base64ToBytes, bytesToBase64 } from "@pipedog/core/utils/base64";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { TIMEOUT_EXCEPTIONS } from "@pipedog/core/utils/http";
import { BadRequestError } from "openai";
import {
  DEFAULT_AUDIO_RESPONSE_INSTRUCTION,
  NvidiaOmniLLMService,
  type NvidiaOmniLLMSettingsOptions,
} from "../src/omni/llm.ts";

// Tests reach protected members, as upstream does.
type Any = any;

function _frameProcessorSetup(taskManager: TaskManager): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    taskManager,
  });
}

// 16 kHz mono 16-bit audio, as the frames these tests send.
const BYTES_PER_SECOND = 32000;

function _bytes(value: number, length: number): Uint8Array {
  return new Uint8Array(Math.trunc(length)).fill(value);
}

function _concat(...chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function _audioFrame(audio: Uint8Array): InputAudioRawFrame {
  return new InputAudioRawFrame({ audio, sampleRate: 16000, numChannels: 1 });
}

function _ctx(messages: unknown[]): LLMContext {
  return new LLMContext({ messages: messages as LLMContextMessage[] });
}

function _chunk(
  content: string | null = null,
  options: { toolCalls?: unknown; reasoningContent?: string | null } = {},
): Any {
  const delta = {
    content,
    tool_calls: options.toolCalls ?? null,
    reasoning_content: options.reasoningContent ?? null,
  };
  return { choices: [{ delta }], usage: null, model: null };
}

async function* _stream(...chunks: unknown[]): AsyncGenerator<Any> {
  for (const chunk of chunks) {
    yield chunk;
  }
}

/** A completion stream of a list of chunks, or of an async iterator of them. */
class _FakeStream {
  #chunks: unknown[] | AsyncIterator<Any>;

  constructor(chunks: unknown[] | AsyncIterator<Any>) {
    this.#chunks = chunks;
  }

  [Symbol.asyncIterator](): AsyncIterator<Any> {
    if (Array.isArray(this.#chunks)) {
      return _stream(...this.#chunks);
    }
    return this.#chunks;
  }

  async close(): Promise<void> {}
}

async function _until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("timed out");
    }
    await sleep(0.005);
  }
}

/**
 * An OpenAI client recording each request, whose replies the test can hold.
 *
 * While `hold` is set, a streamed reply waits for the test to release it
 * before streaming its chunks, after streaming `lead` if the test set it
 * for that request. A reply that reaches that wait is recorded in `held`,
 * one cancelled there in `cancelled`, and one that streams its whole reply
 * in `completed`. `errors` are raised by the next requests, in order.
 */
class _FakeClient {
  hold: boolean;
  lead: unknown[] = [];
  errors: unknown[] = [];
  onRequest: (() => Promise<void>) | null = null;
  requests: Record<string, Any>[] = [];
  held: number[] = [];
  cancelled: number[] = [];
  completed: number[] = [];
  #releases: Event[] = [];
  #replies: unknown[][] = [];
  chat: Any;

  constructor(
    options: {
      hold?: boolean;
      create?: (body: Record<string, Any>, options?: unknown) => Promise<unknown>;
    } = {},
  ) {
    this.hold = options.hold ?? false;
    this.chat = { completions: { create: options.create ?? ((body: Any) => this.#create(body)) } };
  }

  async close(): Promise<void> {}

  /** Let a held reply stream `chunks`, or a plain answer without them. */
  release(index: number, ...chunks: unknown[]): void {
    if (chunks.length > 0) {
      this.#replies[index] = [...chunks];
    }
    this.#releases[index]!.set();
  }

  releaseAll(): void {
    this.hold = false;
    for (const release of this.#releases) {
      release.set();
    }
  }

  async waitFor(count: number): Promise<void> {
    await _until(() => this.requests.length >= count);
  }

  async #create(kwargs: Record<string, Any>): Promise<unknown> {
    const index = this.requests.length;
    this.requests.push(kwargs);
    const release = new Event();
    if (!this.hold) {
      release.set();
    }
    this.#releases.push(release);
    this.#replies.push([_chunk("ok")]);
    if (this.onRequest) {
      await this.onRequest();
    }
    if (this.errors.length > 0) {
      throw this.errors.shift();
    }
    if (!kwargs.stream) {
      return { choices: [{ message: { content: "ok" } }] };
    }
    const lead = this.lead;
    this.lead = [];
    return new _FakeStream(this.#reply(index, lead, release));
  }

  async *#reply(index: number, lead: unknown[], release: Event): AsyncGenerator<Any> {
    for (const chunk of lead) {
      yield chunk;
    }
    this.held.push(index);
    try {
      await release.wait();
    } catch (e) {
      if (e instanceof CancelledError) {
        this.cancelled.push(index);
      }
      throw e;
    }
    for (const chunk of this.#replies[index]!) {
      yield chunk;
    }
    this.completed.push(index);
  }
}

function _service(
  options: {
    audioInput?: boolean;
    client?: unknown;
    context?: LLMContext | null;
  } & NvidiaOmniLLMSettingsOptions = {},
): Any {
  const { audioInput = true, client, context, ...settings } = options;
  const service: Any = new NvidiaOmniLLMService({
    baseUrl: "http://localhost:8000/v1",
    audioInput,
    context,
    settings: Object.keys(settings).length > 0 ? new NvidiaOmniLLMService.Settings(settings) : null,
  });
  service._client = client ?? new _FakeClient();
  return service;
}

function _badRequest(): BadRequestError {
  return new BadRequestError(400, undefined, "bad file", new Headers());
}

function _toolMessages(content = "sunny", toolCallId = "call_1"): Record<string, unknown>[] {
  return [
    { role: "user", content: "weather?" },
    {
      role: "assistant",
      tool_calls: [
        {
          id: toolCallId,
          type: "function",
          function: { name: "w", arguments: "{}" },
        },
      ],
    },
    { role: "tool", tool_call_id: toolCallId, content },
  ];
}

type FrameCtor = abstract new (...args: Any[]) => Frame;

/** A started service driven frame by frame, recording what it pushes. */
class _Omni {
  service: Any;
  client: _FakeClient;
  pushed: [Frame, FrameDirection][] = [];

  constructor(service: Any, client: _FakeClient) {
    this.service = service;
    this.client = client;
    service.pushFrame = async (
      frame: Frame,
      direction: FrameDirection = FrameDirection.DOWNSTREAM,
    ) => {
      this.pushed.push([frame, direction]);
    };
  }

  async send(...frames: Frame[]): Promise<void> {
    for (const frame of frames) {
      await this.service.processFrame(frame, FrameDirection.DOWNSTREAM);
    }
  }

  /** Release every reply and end the service once its turns finish. */
  async settle(): Promise<void> {
    this.client.releaseAll();
    await this.send(new EndFrame());
  }

  frames<T extends Frame = Frame>(
    types: FrameCtor | FrameCtor[],
    direction: FrameDirection = FrameDirection.DOWNSTREAM,
  ): T[] {
    const list = Array.isArray(types) ? types : [types];
    return this.pushed
      .filter(([f, d]) => d === direction && list.some((t) => f instanceof t))
      .map(([f]) => f as T);
  }

  spoken(): string {
    return this.frames<LLMTextFrame>(LLMTextFrame)
      .map((f) => f.text)
      .join("");
  }

  transcripts(): string[] {
    return this.frames<TranscriptionFrame>(TranscriptionFrame, FrameDirection.UPSTREAM).map(
      (f) => f.text,
    );
  }

  async waitUntil(predicate: () => boolean): Promise<void> {
    await _until(predicate);
  }

  async waitForResponses(count: number): Promise<void> {
    await this.waitUntil(() => this.frames(LLMFullResponseEndFrame).length >= count);
  }
}

type StartOmni = (
  options?: {
    hold?: boolean;
    audioInput?: boolean;
    context?: LLMContext | null;
  } & NvidiaOmniLLMSettingsOptions,
) => Promise<_Omni>;

/** The `start_omni` fixture. */
function withOmni(fn: (start: StartOmni) => Promise<void>): () => Promise<void> {
  return async () => {
    const started: { omni: _Omni; manager: TaskManager }[] = [];

    const start: StartOmni = async (options = {}) => {
      const { hold = true, ...rest } = options;
      const client = new _FakeClient({ hold });
      const service = _service({ client, ...rest });
      const omni = new _Omni(service, client);
      const manager = new TaskManager();
      await service.setup(_frameProcessorSetup(manager));
      await omni.send(new StartFrame());
      omni.pushed.length = 0;
      started.push({ omni, manager });
      return omni;
    };

    try {
      await fn(start);
    } finally {
      for (const { omni, manager } of started) {
        omni.client.releaseAll();
        await omni.service.cleanup();
        for (const task of [...manager.currentTasks()]) {
          await manager.cancelTask(task);
        }
      }
    }
  };
}

function _utterance(
  audio: Uint8Array,
  options: { startTurn?: boolean; interrupt?: boolean } = {},
): Frame[] {
  const { startTurn = true, interrupt = false } = options;
  // The frames of one utterance, as the user aggregator and VAD send them.
  const frames: Frame[] = [new VADUserStartedSpeakingFrame()];
  if (startTurn) {
    frames.push(new UserStartedSpeakingFrame());
  }
  if (interrupt) {
    frames.push(new InterruptionFrame());
  }
  frames.push(_audioFrame(audio), new VADUserStoppedSpeakingFrame());
  if (startTurn) {
    frames.push(new UserStoppedSpeakingFrame());
  }
  return frames;
}

async function _speak(
  omni: _Omni,
  audio: Uint8Array | null = null,
  options: { startTurn?: boolean } = {},
): Promise<void> {
  await omni.send(..._utterance(audio ?? _bytes(0, BYTES_PER_SECOND), options));
}

async function _speakOverTheBot(omni: _Omni, audio: Uint8Array): Promise<void> {
  await omni.send(..._utterance(audio, { interrupt: true }));
}

/** Speak, and have Omni transcribe the speech and answer it. */
async function _answerSpeech(omni: _Omni, transcript: string): Promise<void> {
  const index = omni.client.requests.length;
  const responses = omni.frames(LLMFullResponseEndFrame).length;
  await _speak(omni);
  await omni.client.waitFor(index + 1);
  omni.client.release(
    index,
    _chunk(`<transcript>${transcript}</transcript>`),
    _chunk("<response>ok</response>"),
  );
  await omni.waitForResponses(responses + 1);
}

/** The user message a turn adds to its request. */
function _turnMessage(request: Record<string, Any>): Any {
  return request.messages.at(-1);
}

function _wavFrames(wav: Uint8Array): Uint8Array {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const tag = (offset: number) => String.fromCharCode(...wav.subarray(offset, offset + 4));
  let offset = 12;
  while (offset + 8 <= wav.length) {
    const size = view.getUint32(offset + 4, true);
    if (tag(offset) === "data") {
      return wav.subarray(offset + 8, offset + 8 + size);
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error("no data chunk");
}

function _sentAudio(request: Record<string, Any>): Uint8Array {
  const url: string = _turnMessage(request).content[0].audio_url.url;
  return _wavFrames(base64ToBytes(url.slice("data:audio/wav;base64,".length)));
}

async function _assertQueuedBehindTheFirstTurn(client: _FakeClient): Promise<void> {
  await sleep(0.01);
  expect(client.requests.length).toBe(1);
  expect(client.cancelled).toEqual([]);

  client.release(0);
  await client.waitFor(2);
  expect(client.completed).toEqual([0]);
}

function _text(frames: Frame[]): string {
  return frames
    .filter((f) => f instanceof LLMTextFrame)
    .map((f) => (f as LLMTextFrame).text)
    .join("");
}

test(
  "test_speech_between_user_turn_frames_starts_an_audio_turn",
  withOmni(async (startOmni) => {
    const omni = await startOmni();

    await _speak(omni);

    await omni.client.waitFor(1);
    const content = _turnMessage(omni.client.requests[0]!).content;
    expect(content[0].type).toBe("audio_url");
    expect(content[1]).toEqual({ type: "text", text: DEFAULT_AUDIO_RESPONSE_INSTRUCTION });
  }),
);

test(
  "test_audio_turn_waits_for_the_turn_in_progress",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    await _speak(omni);
    await omni.client.waitFor(1);

    await _speak(omni);

    await _assertQueuedBehindTheFirstTurn(omni.client);
  }),
);

test(
  "test_text_turn_waits_for_the_turn_in_progress",
  withOmni(async (startOmni) => {
    const omni = await startOmni({ context: _ctx([{ role: "user", content: "hi" }]) });
    await omni.send(new LLMRunFrame());
    await omni.client.waitFor(1);

    await omni.send(new LLMRunFrame());

    await _assertQueuedBehindTheFirstTurn(omni.client);
  }),
);

test(
  "test_context_frame_during_an_audio_turn_is_answered_after_it",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    await _speak(omni);
    await omni.client.waitFor(1);

    await omni.send(
      new LLMContextFrame({
        context: _ctx([{ role: "developer", content: "Mention the opening hours." }]),
      }),
    );

    await _assertQueuedBehindTheFirstTurn(omni.client);
  }),
);

test(
  "test_interruption_cancels_every_queued_turn",
  withOmni(async (startOmni) => {
    const omni = await startOmni({ context: _ctx([{ role: "user", content: "hi" }]) });
    await omni.send(new LLMRunFrame());
    await omni.client.waitFor(1);
    await omni.send(new LLMContextFrame({ context: _ctx(_toolMessages()) }));

    await omni.send(new InterruptionFrame());
    await omni.settle();

    expect(omni.client.cancelled).toEqual([0]);
    expect(omni.client.requests.length).toBe(1);
  }),
);

test(
  "test_failed_turn_does_not_block_the_queue",
  withOmni(async (startOmni) => {
    const omni = await startOmni({ context: _ctx([{ role: "user", content: "hi" }]) });
    omni.client.errors.push(_badRequest());
    await omni.send(new LLMRunFrame());
    await omni.client.waitFor(1);

    await omni.send(new LLMRunFrame());

    await omni.client.waitFor(2);
  }),
);

test(
  "test_short_utterance_is_ignored",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    await _speak(omni);
    await omni.client.waitFor(1);

    await _speak(omni, _bytes(0, Math.floor(BYTES_PER_SECOND / 20)));
    await omni.settle();

    expect(omni.client.requests.length).toBe(1);
    expect(omni.client.cancelled).toEqual([]);
  }),
);

test(
  "test_utterance_before_any_context_is_answered_without_history",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    await _speak(omni);
    await omni.client.waitFor(1);

    expect(omni.client.requests[0]!.messages).toEqual([_turnMessage(omni.client.requests[0]!)]);
  }),
);

test(
  "test_typed_user_turn_is_completed_with_audio_input",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    await omni.send(new LLMContextFrame({ context: _ctx([{ role: "user", content: "hi" }]) }));
    await omni.client.waitFor(1);
  }),
);

test(
  "test_tool_result_is_completed_once_across_context_frames",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    const context = _ctx(_toolMessages());
    await omni.send(new LLMContextFrame({ context }));
    await omni.client.waitFor(1);
    omni.client.release(0);

    await omni.send(new LLMContextFrame({ context }));
    await omni.settle();

    expect(omni.client.requests.length).toBe(1);
  }),
);

test(
  "test_follow_up_waits_for_a_running_tool",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    const running = _toolMessages("IN_PROGRESS", "call_2")[2]!;
    await omni.send(new LLMContextFrame({ context: _ctx([..._toolMessages(), running]) }));
    await omni.send(
      new LLMContextFrame({
        context: _ctx([..._toolMessages(), { ...running, content: "rain" }]),
      }),
    );
    await omni.settle();

    expect(omni.client.requests.length).toBe(1);
    expect(omni.client.requests[0]!.messages.at(-1).content).toBe("rain");
  }),
);

test(
  "test_async_tool_result_replacing_its_started_message_is_completed",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    await omni.send(new LLMContextFrame({ context: _ctx(_toolMessages("started")) }));
    await omni.client.waitFor(1);
    omni.client.release(0);

    await omni.send(new LLMContextFrame({ context: _ctx(_toolMessages("sunny")) }));
    await omni.client.waitFor(2);
  }),
);

test(
  "test_developer_instruction_is_completed_with_audio_input",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    const context = _ctx([{ role: "developer", content: "Introduce yourself." }]);
    await omni.send(new LLMContextFrame({ context }));
    await omni.client.waitFor(1);
  }),
);

test(
  "test_answered_context_is_not_completed",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    const context = _ctx([
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ]);
    await omni.send(new LLMContextFrame({ context }));
    await omni.settle();

    expect(omni.client.requests).toEqual([]);
  }),
);

test(
  "test_context_frame_recording_a_spoken_turn_is_not_answered_again",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    await _answerSpeech(omni, "where is the tower?");

    await omni.send(
      new LLMContextFrame({ context: _ctx([{ role: "user", content: "where is the tower?" }]) }),
    );
    await omni.settle();

    expect(omni.client.requests.length).toBe(1);
  }),
);

test(
  "test_later_frame_repeating_the_spoken_turn_is_answered",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    await _answerSpeech(omni, "where is the tower?");
    const context = _ctx([{ role: "user", content: "where is the tower?" }]);
    await omni.send(new LLMContextFrame({ context }));

    await omni.send(new LLMContextFrame({ context }));
    await omni.client.waitFor(2);
  }),
);

test(
  "test_developer_message_after_a_spoken_turn_is_answered",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    await _answerSpeech(omni, "where is the tower?");
    const context = _ctx([
      { role: "user", content: "where is the tower?" },
      { role: "developer", content: "Mention the opening hours." },
    ]);
    await omni.send(new LLMContextFrame({ context }));
    await omni.client.waitFor(2);
  }),
);

test(
  "test_late_spoken_turn_frame_and_tool_result_frame_complete_the_result_once",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    await _answerSpeech(omni, "weather?");
    const context = _ctx(_toolMessages());
    await omni.send(new LLMContextFrame({ context }));
    await omni.client.waitFor(2);
    omni.client.release(1);

    await omni.send(new LLMContextFrame({ context }));
    await omni.settle();

    expect(omni.client.requests.length).toBe(2);
  }),
);

test(
  "test_tool_follow_up_carries_a_spoken_turn_missing_from_the_context",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    await _answerSpeech(omni, "what is the weather?");

    await omni.send(new LLMContextFrame({ context: _ctx(_toolMessages().slice(1)) }));
    await omni.client.waitFor(2);

    expect(_turnMessage(omni.client.requests[1]!)).toEqual({
      role: "user",
      content: [{ type: "text", text: "what is the weather?" }],
    });
  }),
);

test(
  "test_tool_follow_up_waits_for_the_turn_that_requested_it",
  withOmni(async (startOmni) => {
    const omni = await startOmni({ context: _ctx([{ role: "user", content: "hi" }]) });
    await omni.send(new LLMRunFrame());
    await omni.client.waitFor(1);

    await omni.send(new LLMContextFrame({ context: _ctx(_toolMessages()) }));

    await _assertQueuedBehindTheFirstTurn(omni.client);
  }),
);

test(
  "test_interruption_cancels_the_turn_and_drops_buffered_audio",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    const original = omni.service.stopAllMetrics.bind(omni.service);
    const stopAllMetrics = mock(async () => original());
    omni.service.stopAllMetrics = stopAllMetrics;
    await _speak(omni);
    await omni.client.waitFor(1);
    await omni.send(_audioFrame(_bytes(1, 320)));

    await omni.send(new InterruptionFrame());

    expect(omni.client.cancelled).toEqual([0]);
    expect(stopAllMetrics).toHaveBeenCalled();
    const second = _bytes(2, BYTES_PER_SECOND);
    await _speak(omni, second);
    await omni.client.waitFor(2);
    expect(_sentAudio(omni.client.requests[1]!)).toEqual(second);
  }),
);

test(
  "test_speech_interrupted_before_its_transcript_is_answered_with_the_next_utterance",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    const first = _bytes(1, BYTES_PER_SECOND);
    const second = _bytes(2, BYTES_PER_SECOND);
    await _speak(omni, first);
    await omni.client.waitFor(1);

    await _speakOverTheBot(omni, second);
    await omni.client.waitFor(2);

    expect(omni.client.cancelled).toEqual([0]);
    expect(_sentAudio(omni.client.requests[1]!)).toEqual(_concat(first, second));
  }),
);

test(
  "test_transcribed_speech_is_not_answered_again_after_an_interruption",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    omni.client.lead = [_chunk("<transcript>What's the weather?</transcript>")];
    const second = _bytes(2, BYTES_PER_SECOND);
    await _speak(omni);
    await omni.waitUntil(() => omni.transcripts().length > 0);

    await _speakOverTheBot(omni, second);
    await omni.client.waitFor(2);

    expect(omni.transcripts()).toEqual(["What's the weather?"]);
    expect(_sentAudio(omni.client.requests[1]!)).toEqual(second);
  }),
);

test(
  "test_speech_of_a_finished_turn_is_not_answered_again",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    const second = _bytes(2, BYTES_PER_SECOND);
    await _speak(omni);
    await omni.client.waitFor(1);
    omni.client.release(0);
    await omni.waitForResponses(1);

    await _speakOverTheBot(omni, second);
    await omni.client.waitFor(2);

    expect(_sentAudio(omni.client.requests[1]!)).toEqual(second);
  }),
);

test(
  "test_speech_that_starts_no_user_turn_is_dropped",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    await _speak(omni, _bytes(0, 2 * BYTES_PER_SECOND), { startTurn: false });
    await omni.send(new UserStoppedSpeakingFrame());

    await _speak(omni);
    await omni.client.waitFor(1);

    expect(_sentAudio(omni.client.requests[0]!).length).toBeLessThan(2 * BYTES_PER_SECOND);
  }),
);

test(
  "test_pre_speech_buffer_keeps_only_the_most_recent_audio",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    const chunks = Array.from({ length: 10 }, (_, i) => _bytes(i, BYTES_PER_SECOND / 10));
    for (const chunk of chunks) {
      await omni.send(_audioFrame(chunk));
    }
    const speech = _bytes(0xff, BYTES_PER_SECOND);

    await _speak(omni, speech);
    await omni.client.waitFor(1);

    // The default pre-speech buffer holds 0.2 s: the last two chunks.
    expect(_sentAudio(omni.client.requests[0]!)).toEqual(_concat(chunks[8]!, chunks[9]!, speech));
  }),
);

test(
  "test_run_frame_completes_an_answered_context",
  withOmni(async (startOmni) => {
    const omni = await startOmni({
      context: _ctx([
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
      ]),
    });
    await omni.send(new LLMRunFrame());
    await omni.client.waitFor(1);
  }),
);

test(
  "test_completion_before_any_context_is_ignored",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    await omni.send(new LLMRunFrame());
    await omni.settle();

    expect(omni.client.requests).toEqual([]);
  }),
);

test(
  "test_context_without_a_user_turn_is_not_completed",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    const context = _ctx([new LLMSpecificMessage({ llm: "other", message: { role: "user" } })]);
    await omni.send(new LLMContextFrame({ context }));
    await omni.settle();

    expect(omni.client.requests).toEqual([]);
  }),
);

test(
  "test_cancel_frame_cancels_the_turn_in_progress",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    await _speak(omni);
    await omni.client.waitFor(1);

    await omni.send(new CancelFrame());

    expect(omni.client.cancelled).toEqual([0]);
  }),
);

test(
  "test_custom_audio_response_instruction_is_sent",
  withOmni(async (startOmni) => {
    const omni = await startOmni({ audioResponseInstruction: "Answer in one word." });
    await _speak(omni);
    await omni.client.waitFor(1);

    const content = _turnMessage(omni.client.requests[0]!).content;
    expect(content[1]).toEqual({ type: "text", text: "Answer in one word." });
  }),
);

describe("TestTurnErrors", () => {
  const _fail = async (startOmni: StartOmni, error: unknown): Promise<[_Omni, Any]> => {
    const omni = await startOmni({ hold: false });
    omni.client.errors.push(error);
    const context: Any = _ctx([{ role: "user", content: "hi" }]);
    context.removeInvalidFileMessage = mock(() => true);
    await omni.send(new LLMContextFrame({ context }));
    await omni.waitForResponses(1);
    return [omni, context];
  };

  const _error = (omni: _Omni): ErrorFrame => {
    const errors = omni.frames<ErrorFrame>(ErrorFrame, FrameDirection.UPSTREAM);
    expect(errors.length).toBe(1);
    return errors[0]!;
  };

  test(
    "test_timeout_is_reported",
    withOmni(async (startOmni) => {
      const timeouts: unknown[] = [];
      const omni = await startOmni({ hold: false });

      omni.service.eventHandler("on_completion_timeout", async (service: unknown) => {
        timeouts.push(service);
      });

      omni.client.errors.push(new TIMEOUT_EXCEPTIONS[0]!("timed out"));
      await omni.send(new LLMContextFrame({ context: _ctx([{ role: "user", content: "hi" }]) }));
      await omni.waitForResponses(1);
      await omni.settle();

      expect(timeouts).toEqual([omni.service]);
      expect(_error(omni).error).toBe("LLM completion timeout");
      expect(
        omni.frames([LLMFullResponseStartFrame, LLMFullResponseEndFrame]).map((f) => f.constructor),
      ).toEqual([LLMFullResponseStartFrame, LLMFullResponseEndFrame]);
    }),
  );

  test(
    "test_unconvertible_context_drops_the_invalid_file",
    withOmni(async (startOmni) => {
      const [omni, context] = await _fail(startOmni, new LLMContextConversionError("bad media"));

      expect(context.removeInvalidFileMessage).toHaveBeenCalledTimes(1);
      expect(_error(omni).error.endsWith("bad media")).toBe(true);
    }),
  );

  test(
    "test_rejected_file_is_an_application_error",
    withOmni(async (startOmni) => {
      const [omni, context] = await _fail(startOmni, _badRequest());

      expect(context.removeInvalidFileMessage).toHaveBeenCalledTimes(1);
      expect(_error(omni).category).toBe(ErrorCategory.APPLICATION);
    }),
  );

  test(
    "test_audio_turn_forgets_the_previous_transcript",
    withOmni(async (startOmni) => {
      const omni = await startOmni();
      await _answerSpeech(omni, "an earlier question");
      omni.client.errors.push(_badRequest());
      await _speak(omni);
      await omni.waitForResponses(2);

      await omni.send(new LLMContextFrame({ context: _ctx(_toolMessages().slice(1)) }));
      await omni.settle();

      expect(_turnMessage(omni.client.requests[2]!).role).toBe("tool");
    }),
  );
});

describe("TestStreamHandling", () => {
  const _answer = async (startOmni: StartOmni, ...chunks: unknown[]): Promise<_Omni> => {
    const omni = await startOmni();
    await _speak(omni);
    await omni.client.waitFor(1);
    omni.client.release(0, ...chunks);
    await omni.waitForResponses(1);
    return omni;
  };

  const _contentFrames = (omni: _Omni): Frame[] =>
    omni.frames([LLMThoughtStartFrame, LLMThoughtTextFrame, LLMThoughtEndFrame, LLMTextFrame]);

  test(
    "test_transcript_is_split_from_the_spoken_reply",
    withOmni(async (startOmni) => {
      const omni = await _answer(
        startOmni,
        _chunk("<transcript>Where is the "),
        _chunk("Eiffel Tower?</transcript>"),
        _chunk("<response>It is in Paris."),
        _chunk("</response>"),
      );

      expect(omni.transcripts()).toEqual(["Where is the Eiffel Tower?"]);
      expect(omni.spoken()).toBe("It is in Paris.");
    }),
  );

  test(
    "test_untagged_reply_still_reaches_tts",
    withOmni(async (startOmni) => {
      const omni = await _answer(startOmni, _chunk("It is in Paris."));

      expect(omni.transcripts()).toEqual([]);
      expect(omni.spoken()).toBe("It is in Paris.");
    }),
  );

  test(
    "test_reply_held_back_at_stream_end_is_flushed",
    withOmni(async (startOmni) => {
      const omni = await _answer(
        startOmni,
        _chunk("<transcript>Hi</transcript><response>Hello the"),
        _chunk("re."),
      );

      expect(omni.spoken()).toBe("Hello there.");
    }),
  );

  test(
    "test_think_tags_and_transcript_compose",
    withOmni(async (startOmni) => {
      const omni = await _answer(
        startOmni,
        _chunk("<think>They asked for a city.</think>"),
        _chunk("<transcript>Where is it?</transcript>"),
        _chunk("<response>In Paris.</response>"),
      );

      const frames = _contentFrames(omni);
      const thought = frames
        .filter((f) => f instanceof LLMThoughtTextFrame)
        .map((f) => (f as LLMThoughtTextFrame).text)
        .join("");
      expect(thought).toBe("They asked for a city.");
      expect(frames[0]).toBeInstanceOf(LLMThoughtStartFrame);
      expect(frames.some((f) => f instanceof LLMThoughtEndFrame)).toBe(true);
      expect(omni.transcripts()).toEqual(["Where is it?"]);
      expect(omni.spoken()).toBe("In Paris.");
    }),
  );

  test(
    "test_reasoning_content_stays_out_of_the_transcript",
    withOmni(async (startOmni) => {
      const omni = await _answer(
        startOmni,
        _chunk(null, { reasoningContent: "Thinking hard." }),
        _chunk("<transcript>Hi</transcript><response>Hello.</response>"),
      );

      const frames = _contentFrames(omni);
      expect(frames[0]).toBeInstanceOf(LLMThoughtStartFrame);
      expect((frames[1] as LLMThoughtTextFrame).text).toBe("Thinking hard.");
      expect(omni.transcripts()).toEqual(["Hi"]);
      expect(omni.spoken()).toBe("Hello.");
    }),
  );

  test(
    "test_transcript_cut_off_by_an_interruption_is_not_reported",
    withOmni(async (startOmni) => {
      const omni = await startOmni();
      omni.client.lead = [_chunk("<transcript>Where is the")];
      await _speak(omni);
      await omni.waitUntil(() => omni.client.held.length === 1 && omni.client.held[0] === 0);

      await omni.send(new InterruptionFrame());

      expect(omni.client.cancelled).toEqual([0]);
      expect(omni.transcripts()).toEqual([]);
    }),
  );

  test(
    "test_plain_text_is_not_rewritten",
    withOmni(async (startOmni) => {
      const omni = await startOmni();
      await omni.send(new LLMContextFrame({ context: _ctx([{ role: "user", content: "hi" }]) }));
      await omni.client.waitFor(1);
      omni.client.release(0, _chunk("Hello"), _chunk(" there."));
      await omni.waitForResponses(1);

      expect(omni.frames<LLMTextFrame>(LLMTextFrame).map((f) => f.text)).toEqual([
        "Hello",
        " there.",
      ]);
    }),
  );

  test.each(["", "<", "</trans", "</transcript"])(
    "test_unclosed_transcript_is_reported_at_stream_end[%p]",
    (tail) =>
      withOmni(async (startOmni) => {
        const chunks = [_chunk("<transcript>Where is the tower"), ...(tail ? [_chunk(tail)] : [])];
        const omni = await _answer(startOmni, ...chunks);

        expect(omni.transcripts()).toEqual(["Where is the tower"]);
        expect(omni.spoken()).toBe("");
      })(),
  );

  test(
    "test_angle_bracket_in_an_unclosed_transcript_is_kept",
    withOmni(async (startOmni) => {
      const omni = await _answer(startOmni, _chunk("<transcript>Is 3 < 5"));

      expect(omni.transcripts()).toEqual(["Is 3 < 5"]);
    }),
  );

  test(
    "test_tags_split_across_chunks_and_whitespace",
    withOmni(async (startOmni) => {
      const chunks = [
        "  ",
        "<trans",
        "cript>Hi</transcript>",
        "\n",
        "<resp",
        "onse>Hello.</response>",
        "x",
      ];
      const omni = await _answer(startOmni, ...chunks.map((c) => _chunk(c)));

      expect(omni.transcripts()).toEqual(["Hi"]);
      expect(omni.spoken()).toBe("Hello.");
    }),
  );

  test(
    "test_untagged_text_after_the_transcript_is_the_response",
    withOmni(async (startOmni) => {
      const omni = await _answer(startOmni, _chunk("<transcript>Hi</transcript> Hello there."));

      expect(omni.transcripts()).toEqual(["Hi"]);
      expect(omni.spoken()).toBe("Hello there.");
    }),
  );
});

test("test_spoken_turn_is_transcribed_and_answered_in_a_pipeline", async () => {
  const create = mock(
    async (_body: Record<string, Any>, _options?: unknown) =>
      new _FakeStream([
        _chunk("<transcript>Where is the tower?</transcript>"),
        _chunk("<response>In Paris.</response>"),
      ]),
  );
  const service = _service({ client: new _FakeClient({ create }) });
  const audio = _bytes(0, BYTES_PER_SECOND);

  const [downFrames, upFrames] = await runTest(service, {
    framesToSend: [
      new VADUserStartedSpeakingFrame(),
      new UserStartedSpeakingFrame(),
      _audioFrame(audio),
      // The user aggregator ends the turn after VAD stops, and
      // LLMService tracks VAD speaking state separately from Omni.
      new VADUserStoppedSpeakingFrame(),
      new UserStoppedSpeakingFrame(),
      new SleepFrame({ sleep: 0.2 }),
    ],
  });

  expect(_text(downFrames)).toBe("In Paris.");
  expect(downFrames.some((f) => f instanceof LLMFullResponseStartFrame)).toBe(true);
  expect(downFrames.some((f) => f instanceof LLMFullResponseEndFrame)).toBe(true);
  expect(
    upFrames.filter((f) => f instanceof TranscriptionFrame).map((f) => (f as Any).text),
  ).toEqual(["Where is the tower?"]);
  const requestParts = create.mock.calls.at(-1)![0].messages.at(-1).content;
  expect(requestParts[0].type).toBe("audio_url");
});

test(
  "test_transcript_is_pushed_upstream_and_not_written_to_the_context",
  withOmni(async (startOmni) => {
    const context = _ctx([{ role: "assistant", content: "How can I help?" }]);
    const omni = await startOmni({ context });

    await _answerSpeech(omni, "where is the tower?");

    expect(context.getMessages().map((m: Any) => m.role)).toEqual(["assistant"]);
    const [frame, direction] = omni.pushed.find(([f]) => f instanceof TranscriptionFrame)!;
    expect((frame as TranscriptionFrame).text).toBe("where is the tower?");
    expect(direction).toBe(FrameDirection.UPSTREAM);
  }),
);

test("test_audio_input_announces_a_realtime_service", () => {
  expect(_service().serviceMetadataFrame().isRealtimeService).toBeTruthy();
  expect(_service({ audioInput: false }).serviceMetadataFrame().isRealtimeService).toBeFalsy();
});

test(
  "test_text_llm_ignores_user_audio",
  withOmni(async (startOmni) => {
    const omni = await startOmni({ audioInput: false });
    await _speak(omni);
    await omni.settle();

    expect(omni.client.requests).toEqual([]);
  }),
);

class _SlowStream {
  [Symbol.asyncIterator](): AsyncIterator<Any> {
    return (async function* () {
      await sleep(0.2);
      yield _chunk("Goodbye!");
    })();
  }

  async close(): Promise<void> {}
}

test.each([true, false])(
  "test_reply_requested_before_the_end_frame_is_completed[%p]",
  async (audioInput) => {
    const client = new _FakeClient({ create: mock(async () => new _SlowStream()) });
    const service = _service({ audioInput, client });

    const [downFrames] = await runTest(service, {
      framesToSend: [
        new LLMContextFrame({
          context: _ctx([{ role: "developer", content: "Say goodbye." }]),
        }),
      ],
    });

    expect(_text(downFrames)).toBe("Goodbye!");
  },
);

test(
  "test_current_turn_has_user_audio_only_during_an_audio_turn",
  withOmni(async (startOmni) => {
    const omni = await startOmni({ hold: false, context: _ctx([{ role: "user", content: "hi" }]) });
    const duringTurns: boolean[] = [];

    omni.client.onRequest = async () => {
      duringTurns.push(omni.service.currentTurnHasUserAudio());
    };

    await _speak(omni);
    await omni.send(new LLMRunFrame());
    await omni.settle();

    expect(duringTurns).toEqual([true, false]);
    expect(omni.service.currentTurnHasUserAudio()).toBe(false);
  }),
);

test(
  "test_audio_turn_is_appended_without_changing_the_context",
  withOmni(async (startOmni) => {
    const context = _ctx([{ role: "user", content: "hi" }]);
    const omni = await startOmni({ context });

    await _speak(omni);
    await omni.client.waitFor(1);

    const messages = omni.client.requests[0]!.messages;
    expect(messages[0]).toEqual({ role: "user", content: "hi" });
    expect(messages.at(-1).content[0].type).toBe("audio_url");
    expect(context.getMessages()).toEqual([{ role: "user", content: "hi" }]);
  }),
);

test("test_unset_token_limits_are_not_sent", () => {
  const params = _service().buildChatCompletionParams({ messages: [] });
  expect("max_tokens" in params).toBe(false);
  expect("max_completion_tokens" in params).toBe(false);
});

function _captureRequests(): [Record<string, Any>, _FakeClient] {
  const sent: Record<string, Any> = {};

  const create = async (body: Record<string, Any>) => {
    Object.assign(sent, body);
    return { choices: [{ message: { content: "ok" } }] };
  };

  return [sent, new _FakeClient({ create })];
}

test(
  "test_run_inference_sends_one_token_limit_and_no_audio_turn",
  withOmni(async (startOmni) => {
    const omni = await startOmni({ maxTokens: 8192 });
    const inferenceRequests: Record<string, Any>[] = [];
    const hasUserAudioAfter: boolean[] = [];

    omni.client.onRequest = async () => {
      if (omni.client.requests.length > 1) {
        return;
      }
      await omni.service.runInference(_ctx([{ role: "user", content: "hi" }]), {
        maxTokens: 2048,
      });
      inferenceRequests.push(omni.client.requests.at(-1)!);
      hasUserAudioAfter.push(omni.service.currentTurnHasUserAudio());
    };
    await _speak(omni);
    await omni.settle();

    expect(inferenceRequests.length).toBe(1);
    const sent = inferenceRequests[0]!;
    expect(sent.max_tokens).toBe(2048);
    expect("max_completion_tokens" in sent).toBe(false);
    expect(sent.messages).toEqual([{ role: "user", content: "hi" }]);
    expect(hasUserAudioAfter).toEqual([true]);
  }),
);

test("test_developer_messages_are_sent_as_user_messages", async () => {
  const [sent, client] = _captureRequests();
  const service = _service({ client });

  await service.runInference(_ctx([{ role: "developer", content: "Introduce yourself." }]));

  expect(sent.messages).toEqual([{ role: "user", content: "Introduce yourself." }]);
});

test(
  "test_turn_parts_are_only_sent_by_the_task_running_the_turn",
  withOmni(async (startOmni) => {
    const omni = await startOmni();
    await _speak(omni);
    await omni.client.waitFor(1);

    const concurrent = omni.service.buildChatCompletionParams({ messages: [] }).messages;

    expect(concurrent).toEqual([]);
    expect(_turnMessage(omni.client.requests[0]!).content[0].type).toBe("audio_url");
  }),
);

test("test_multimodal_inference_returns_text_and_reasoning", async () => {
  const sent: Record<string, Any> = {};

  const create = async (body: Record<string, Any>) => {
    Object.assign(sent, body);
    const message = { content: " Berlin. ", reasoning_content: "Capital of Germany." };
    return { choices: [{ message, finish_reason: "stop" }] };
  };

  const service = _service({ client: new _FakeClient({ create }), maxTokens: 8192 });

  const result = await service.runMultimodalInference(
    _ctx([{ role: "user", content: "Capital?" }]),
    { maxTokens: 256, reasoningBudget: 64 },
  );

  expect(result.text).toBe("Berlin.");
  expect(result.reasoning).toBe("Capital of Germany.");
  expect(result.finishReason).toBe("stop");
  expect(sent.max_tokens).toBe(256);
  // `extra_body` is merged into the request body (see the porting notes).
  expect(sent.reasoning_budget).toBe(64);
  expect(sent.stream).toBe(false);
});

test("test_multimodal_inference_reads_content_parts_and_extra_reasoning", async () => {
  // pydantic's `model_extra` is the message object itself in the JS SDK.
  const message = {
    content: [{ type: "text", text: "Berlin." }, { type: "image_url" }],
    reasoning: "Capital of Germany.",
  };

  const create = async () => ({ choices: [{ message, finish_reason: "stop" }] });

  const service = _service({ client: new _FakeClient({ create }) });

  const result = await service.runMultimodalInference(
    _ctx([{ role: "user", content: "Capital?" }]),
  );

  expect([result.text, result.reasoning]).toEqual(["Berlin.", "Capital of Germany."]);
});

test("test_streamed_multimodal_inference_reports_deltas", async () => {
  const chunk = (
    content: string | null = null,
    reasoning: string | null = null,
    finishReason: string | null = null,
  ) => {
    const delta = { content, reasoning_content: reasoning };
    return { choices: [{ delta, finish_reason: finishReason }] };
  };

  const create = mock(async (_body: Record<string, Any>, _options?: unknown) =>
    _stream({ choices: [] }, chunk(null, "Hmm."), chunk("Ber"), chunk("lin.", null, "stop")),
  );
  const service = _service({ client: new _FakeClient({ create }) });
  const textDeltas: string[] = [];
  const reasoningDeltas: string[] = [];

  const onText = async (delta: string) => {
    textDeltas.push(delta);
  };

  const onReasoning = async (delta: string) => {
    reasoningDeltas.push(delta);
  };

  const result = await service.runMultimodalInference(
    _ctx([{ role: "user", content: "Capital?" }]),
    {
      temperature: 0.2,
      stream: true,
      onTextDelta: onText,
      onReasoningDelta: onReasoning,
    },
  );

  expect(create.mock.calls.at(-1)![0].temperature).toBe(0.2);
  expect([result.text, result.reasoning, result.finishReason]).toEqual(["Berlin.", "Hmm.", "stop"]);
  expect(textDeltas).toEqual(["Ber", "lin."]);
  expect(reasoningDeltas).toEqual(["Hmm."]);
});

test("test_text_only_service_works_as_a_plain_llm_in_a_pipeline", async () => {
  const create = mock(
    async (_body: Record<string, Any>, _options?: unknown) =>
      new _FakeStream([_chunk("Hello there.")]),
  );
  const service = _service({ audioInput: false, client: new _FakeClient({ create }) });
  const audio = _bytes(0, BYTES_PER_SECOND);

  const [downFrames, upFrames] = await runTest(service, {
    framesToSend: [
      new UserStartedSpeakingFrame(),
      _audioFrame(audio),
      new UserStoppedSpeakingFrame(),
      new LLMContextFrame({ context: _ctx([{ role: "user", content: "hi" }]) }),
      new SleepFrame({ sleep: 0.2 }),
    ],
  });

  expect(_text(downFrames)).toBe("Hello there.");
  expect(upFrames.some((f) => f instanceof TranscriptionFrame)).toBe(false);
  expect(create.mock.calls.length).toBe(1);
  expect(create.mock.calls.at(-1)![0].messages).toEqual([{ role: "user", content: "hi" }]);
});

test("test_subclass_can_report_transcripts_it_parses_itself", async () => {
  const reported: string[] = [];

  class Subclass extends NvidiaOmniLLMService {
    protected override async _emitUserTranscript(transcript: string): Promise<void> {
      reported.push(transcript);
      await super._emitUserTranscript(transcript);
    }
  }

  const client = new _FakeClient({ hold: true });
  const service: Any = new Subclass({ baseUrl: "http://localhost:8000/v1" });
  service._client = client;
  const omni = new _Omni(service, client);
  const manager = new TaskManager();
  await service.setup(_frameProcessorSetup(manager));
  try {
    await omni.send(new StartFrame());
    await _answerSpeech(omni, "hello");
  } finally {
    client.releaseAll();
    await service.cleanup();
    for (const task of [...manager.currentTasks()]) {
      await manager.cancelTask(task);
    }
  }

  expect(reported).toEqual(["hello"]);
  expect(omni.transcripts()).toEqual(["hello"]);
});

describe("TestAdapter", () => {
  const _convertedPart = async (message: LLMContextMessage): Promise<Any> => {
    const params: Any = await _service()
      .getLlmAdapter()
      .getLlmInvocationParams(_ctx([message]), { convertDeveloperToUser: false });
    return params.messages[0].content.at(-1);
  };

  test("test_input_audio_becomes_an_audio_url", async () => {
    const audio = _audioFrame(new Uint8Array(2));
    const message: Any = await LLMContext.createAudioMessage({ audioFrames: [audio] });

    const part = await _convertedPart(message);

    expect(part.type).toBe("audio_url");
    expect(part.audio_url.url.startsWith("data:audio/wav;base64,")).toBe(true);
    expect(message.content.at(-1).type).toBe("input_audio");
  });

  test.each([
    ["audio/mpeg", "audio_url"],
    ["video/mp4", "video_url"],
    ["image/png", "image_url"],
  ])("test_media_files_use_the_part_omni_reads[%s-%s]", async (mimeType, partType) => {
    const dataUrl = `data:${mimeType};base64,${bytesToBase64(new TextEncoder().encode("media"))}`;
    const message = await LLMContext.createFileMessage({
      type: "bytes",
      format: mimeType,
      file: dataUrl,
      text: "Describe this.",
    });

    const part = await _convertedPart(message);

    expect(part).toEqual({ type: partType, [partType]: { url: dataUrl } });
  });
});
