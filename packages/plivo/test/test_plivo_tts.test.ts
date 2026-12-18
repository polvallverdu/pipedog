// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_plivo_tts.py

/**
 * Tests for PlivoTTSService and PlivoHttpTTSService.
 *
 * Porting notes:
 * - `monkeypatch.setattr("...websocket_connect", ...)` is `mock.module` over the websocket
 *   service module, as in `test_cartesia_tts`.
 * - `aiohttp_session=` is the `fetch` option; `_FakeHttpSession` is a recording `fetch`.
 * - A refused handshake is `InvalidStatus` from `@pipedog/core/services/websocket_service`,
 *   with the body of the response as `response.body`, as the `websockets` library has it.
 * - `aiohttp.ClientPayloadError` has no counterpart: an `Error` of the same message stands in.
 */

import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  createTask,
  Event,
  Queue,
  type Task,
  TimeoutError,
  timeout,
  waitFor,
} from "@pipedog/asyncio";
import {
  DataFrame,
  ErrorFrame,
  type Frame,
  InterruptionFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
  TextFrame,
  TTSAudioRawFrame,
  TTSSpeakFrame,
  TTSStartedFrame,
  TTSStoppedFrame,
  TTSTextFrame,
  TTSUpdateSettingsFrame,
} from "@pipedog/core/frames/frames";
import { Pipeline } from "@pipedog/core/pipeline/pipeline";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { type FrameDirection, FrameProcessor } from "@pipedog/core/processors/frame_processor";
import { TextAggregationMode } from "@pipedog/core/services/tts_service";
import * as websocketServiceModule from "@pipedog/core/services/websocket_service";
import {
  ConnectionClosedError,
  InvalidStatus,
  State,
} from "@pipedog/core/services/websocket_service";
import { runTest } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import { bytesToBase64 } from "@pipedog/core/utils/base64";
import { logger } from "@pipedog/core/utils/logger";
import { languageToPlivoLanguage, PlivoHttpTTSService, PlivoTTSService } from "../src/tts.ts";

type Dict = Record<string, any>;

// Snapshot before any test mocks the module: mock.module also changes the namespace object.
const originalWebsocketServiceModule = { ...websocketServiceModule };

const sinks: (() => void)[] = [];

afterEach(() => {
  mock.module("@pipedog/core/services/websocket_service", () => originalWebsocketServiceModule);
  for (const remove of sinks.splice(0)) remove();
});

// Several of these tests wait on the real clock (idle timeouts, reconnects).
const TEST_TIMEOUT = 30_000;

const AUDIO = new Uint8Array(480 * 2).map((_, i) => (i % 2 === 0 ? 1 : 0));
const MAX_TEXT = 20000; // the API's limit for the text of one context
const UNKNOWN_VOICE = "unknown-voice";
const PLIVO_LANGUAGES = new Set("bn en-AU en-GB en-IN en-US gu hi kn mr ta te".split(" "));
// The fields that the API accepts in the text that opens a context.
const PLIVO_FIELDS = new Set(
  (
    "type context_id text finish timestamps model_id voice_id language pace volume " +
    "pronunciation_dictionary_id seed continuation text_normalization " +
    "use_normalized_timestamps output_format"
  ).split(" "),
);
const _TTS_FRAMES = [
  TTSStartedFrame,
  TTSAudioRawFrame,
  TTSTextFrame,
  TTSStoppedFrame,
  LLMFullResponseEndFrame,
];

const encoder = new TextEncoder();

class EOFError extends Error {
  override name = "EOFError";
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

type Answer = Uint8Array | Dict;

/**
 * A fake Realtime API: audio and done for a finish or a cancel, an error for a refusal.
 *
 * As the API, it drops with a warning the text that takes a context past 20,000 characters.
 *
 * - `spoken`: the text of each context that got its finish, without the text dropped.
 * - `beforeDone`: events sent between a context's audio and its done.
 * - `answerAfter`: for a context's whole text, an event that its answer waits for.
 * - `beforeSend`: awaited with each message, before the fake takes it.
 * - `afterSend`: awaited with each message, once the service has read its answers.
 * - `dropAt`: drops the connection at the first message it returns true for.
 * - `refusals`: exceptions, each raised by one connect.
 * - `handshake`: each connect waits until it is set.
 * - `connecting`: set when a connect starts to wait for `handshake`.
 */
class _FakePlivo {
  close = mock(async () => {});
  ping = mock(async () => {});
  state: State = State.OPEN;
  sent: Dict[] = [];
  spoken: string[] = [];
  connects: [string, Dict][] = [];
  events = new Queue<string | Uint8Array | null>();
  beforeDone: Dict[] = [];
  answerAfter = new Map<string, Event>();
  beforeSend: ((message: Dict) => Promise<void>) | null = null;
  afterSend: ((message: Dict) => Promise<void>) | null = null;
  dropAt: ((message: Dict) => boolean) | null = null;
  refusals: Iterator<Error> = [][Symbol.iterator]();
  handshake = new Event();
  connecting = new Event();
  apiId = "";
  response: { headers: Headers } | null = null;
  #openTexts = new Map<string, string>();
  #textChars = new Map<string, number>(); // each context's text so far, by the API's count
  #held = new Map<string, Task<void>>();
  #cancelled: string[] = [];
  #ended = new Set<string>();

  constructor() {
    this.handshake.set();
    mock.module("@pipedog/core/services/websocket_service", () => ({
      ...originalWebsocketServiceModule,
      websocketConnect: this.connect,
    }));
  }

  /** Stand in for `websocketConnect`. */
  connect = async (uri: string, options: Dict = {}): Promise<_FakePlivo> => {
    const headers: Dict = options.additionalHeaders;
    this.connects.push([uri, headers]);
    const refusal = this.refusals.next();
    if (!refusal.done) throw refusal.value;
    this.connecting.set();
    await waitFor(() => this.handshake.wait(), 5);
    // As the API: every answer names its API ID, which starts with the client-ref.
    this.apiId = `${headers["client-ref"] ?? "plivo"}-api-1`;
    this.response = { headers: new Headers({ "api-id": this.apiId }) };
    this.state = State.OPEN;
    this.#openTexts.clear();
    this.#textChars.clear();
    this.#cancelled.length = 0;
    this.#ended.clear();
    return this;
  };

  drop(): void {
    this.state = State.CLOSED;
    this.events.putNowait(null);
  }

  async send(data: string): Promise<void> {
    const message: Dict = JSON.parse(data);
    if (this.beforeSend) await this.beforeSend(message);
    if (this.dropAt?.(message)) {
      this.dropAt = null;
      this.drop();
    }
    if (this.state === State.CLOSED) throw new ConnectionClosedError(null, "");
    this.sent.push(message);
    for (const cancelled of this.#cancelled) {
      this.end(cancelled, AUDIO, { type: "done", reason: "cancelled" });
    }
    this.#cancelled.length = 0;
    const contextId: string = message.context_id;

    if (message.type === "cancel" && this.#openTexts.has(contextId)) {
      const held = this.#held.get(contextId);
      if (held) {
        this.#held.delete(contextId);
        held.cancel();
      }
      this.#cancelled.push(contextId);
      // An ended context's ID is used up on its connection: a message for it gets no answer.
    } else if (message.type === "text" && !this.#ended.has(contextId)) {
      this.#answerText(contextId, message);
    }
    await waitFor(() => this.events.join(), 5);
    if (this.afterSend) await this.afterSend(message);
  }

  #answerText(contextId: string, message: Dict): void {
    let text: string = message.text ?? "";
    if (!this.#openTexts.has(contextId)) {
      let error: Dict = { type: "error", code: "invalid_request", status_code: 400 };
      const unknown = Object.keys(message)
        .filter((key) => !PLIVO_FIELDS.has(key))
        .sort();
      if (unknown.length > 0) {
        this.end(contextId, { ...error, message: `${unknown[0]}: unknown field` });
        return;
      }
      if ("language" in message && !PLIVO_LANGUAGES.has(message.language)) {
        this.end(contextId, { ...error, message: "language: not a Plivo code" });
        return;
      }
      if (message.voice_id === UNKNOWN_VOICE) {
        error = { type: "error", code: "voice_not_found", status_code: 404 };
        this.end(contextId, { ...error, message: "no voice has this ID" });
        return;
      }
    }
    const taken = this.#openTexts.get(contextId) ?? "";
    // as the API: the text that takes a context past its limit is dropped with a warning,
    // and so is every text after that one
    const chars = (this.#textChars.get(contextId) ?? 0) + Array.from(text).length;
    this.#textChars.set(contextId, chars);
    if (text && chars > MAX_TEXT) {
      const warning = { type: "warning", code: "text_too_long", param: "text" };
      this.emit(contextId, { ...warning, message: "text dropped" });
      text = "";
    }
    text = taken + text;
    this.#openTexts.set(contextId, text);
    if (message.finish) {
      this.spoken.push(text);
      const answer: Answer[] = [AUDIO, ...this.beforeDone, { type: "done", reason: "complete" }];
      const wait = this.answerAfter.get(text);
      if (wait) {
        const held = createTask(() => this.#endAfter(wait, contextId, ...answer));
        this.#held.set(contextId, held);
      } else {
        this.end(contextId, ...answer);
      }
    }
  }

  async #endAfter(wait: Event, contextId: string, ...events: Answer[]): Promise<void> {
    await wait.wait();
    this.#held.delete(contextId);
    this.end(contextId, ...events);
  }

  end(contextId: string, ...events: Answer[]): void {
    this.#openTexts.delete(contextId);
    this.#ended.add(contextId);
    this.emit(contextId, ...events);
  }

  emit(contextId: string, ...events: Answer[]): void {
    const id = encoder.encode(contextId);
    const header = concatBytes(new Uint8Array([id.length & 0xff, id.length >> 8]), id);
    for (let event of events) {
      if (event instanceof Uint8Array) {
        this.events.putNowait(concatBytes(header, event));
        continue;
      }
      if (event.type !== "timestamps") {
        event = { ...event, api_id: this.apiId };
      }
      this.events.putNowait(JSON.stringify({ ...event, context_id: contextId }));
    }
  }

  /** Give the service each message once it has handled the one before. */
  async *[Symbol.asyncIterator](): AsyncGenerator<string | Uint8Array, void> {
    while (true) {
      const message = await this.events.get();
      if (message === null) break;
      yield message;
      this.events.taskDone();
    }
    this.state = State.CLOSED;
    this.events.taskDone();
  }
}

/**
 * A fake HTTP session: `AUDIO` in two pieces that split a sample, or a refusal.
 *
 * - `status`: the status of each response.
 * - `body`: the body of a response whose status is not 200.
 * - `bodyError`: raised between the two pieces of audio.
 */
class _FakeHttpSession {
  requests: [string, Dict, Dict][] = [];
  status = 200;
  body: Uint8Array = new Uint8Array();
  bodyError: Error | null = null;

  /** The session's `post`, as a `fetch`. */
  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers: Dict = { ...(init?.headers as Dict) };
    delete headers["Content-Type"];
    this.requests.push([String(input), headers, JSON.parse(init?.body as string)]);
    const apiId = `${headers["client-ref"] ?? "plivo"}-api-2`;
    const responseHeaders = { "api-id": apiId };
    if (this.status !== 200) {
      return new Response(this.body as BodyInit, {
        status: this.status,
        headers: responseHeaders,
      });
    }
    const bodyError = this.bodyError;
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(AUDIO.slice(0, 481));
        } else if (bodyError) {
          controller.error(bodyError);
        } else {
          controller.enqueue(AUDIO.slice(481));
          controller.close();
        }
      },
    });
    return new Response(stream, { status: 200, headers: responseHeaders });
  };
}

/** Makes `_Gate` hold the frames after it until `event` is set, then interrupt if asked. */
class _WaitFrame extends DataFrame {
  event: Event;
  interrupt: boolean;

  constructor(options: { event?: Event; interrupt?: boolean } = {}) {
    super(options);
    this.event = options.event ?? new Event();
    this.interrupt = options.interrupt ?? false;
  }
}

/** Passes each frame on to the service, and waits at a `_WaitFrame` for its event. */
class _Gate extends FrameProcessor {
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (!(frame instanceof _WaitFrame)) {
      await this.pushFrame(frame, direction);
      return;
    }
    await waitFor(() => frame.event.wait(), 5);
    if (frame.interrupt) {
      await this.pushFrame(new InterruptionFrame());
    }
  }
}

function plivoFixture(): _FakePlivo {
  return new _FakePlivo();
}

function loggedFixture(): string[] {
  const lines: string[] = [];
  sinks.push(logger.addSink((record) => lines.push(record.message)));
  return lines;
}

function _makeService(options: Dict = {}): PlivoTTSService {
  const settings = new PlivoTTSService.Settings({ voice: "test-voice" });
  return new PlivoTTSService({ authId: "MA_TEST", authToken: "secret", settings, ...options });
}

function _makeHttpService(session: _FakeHttpSession, options: Dict = {}): PlivoHttpTTSService {
  return new PlivoHttpTTSService({
    authId: "MA_TEST",
    authToken: "secret",
    fetch: session.fetch,
    settings: new PlivoHttpTTSService.Settings({ voice: "test-voice" }),
    ...options,
  });
}

/** An event that is set when the service has processed, or pushed, a frame of a type. */
function _after(
  service: PlivoTTSService,
  frameType: abstract new (...args: any[]) => Frame,
  pushed = false,
): Event {
  const event = new Event();
  service.eventHandler(
    pushed ? "on_after_push_frame" : "on_after_process_frame",
    async (_service: unknown, frame: Frame) => {
      if (frame instanceof frameType) event.set();
    },
  );
  return event;
}

function _reconnected(plivo: _FakePlivo, service: PlivoTTSService): Event {
  const reconnected = new Event();
  service.eventHandler("on_connected", async () => {
    if (plivo.connects.length > 1) reconnected.set();
  });
  return reconnected;
}

/** Frames that interrupt the service once `after` is set, and wait until it has handled it. */
function _interruption(service: PlivoTTSService, after: Event): Frame[] {
  return [
    new _WaitFrame({ event: after, interrupt: true }),
    new _WaitFrame({ event: _after(service, InterruptionFrame) }),
  ];
}

function _voiceUpdate(): TTSUpdateSettingsFrame {
  return new TTSUpdateSettingsFrame({
    delta: new PlivoTTSService.Settings({ voice: "other-voice" }),
  });
}

/** The frames of an LLM response: each string is a token, in order with the frames given. */
function _llmResponse(parts: (string | Frame)[], ended = true): Frame[] {
  const frames = parts.map((part) =>
    typeof part === "string" ? new LLMTextFrame({ text: part }) : part,
  );
  const end = ended ? [new LLMFullResponseEndFrame()] : [];
  return [new LLMFullResponseStartFrame(), ...frames, ...end];
}

/** A `timestamps` event for text spoken from `startMs`, at 10 ms a character. */
function _timestamps(spoken: string, startMs: number): Dict {
  const chars = Array.from(spoken);
  const starts = chars.map((_, at) => startMs + 10 * at);
  return {
    type: "timestamps",
    chars,
    start_ms: starts,
    duration_ms: chars.map(() => 10),
  };
}

function _finishMessage(first: Dict): Dict {
  return { type: "text", context_id: first.context_id, finish: true };
}

function _types(frames: Frame[], ...types: (abstract new (...args: any[]) => Frame)[]): unknown[] {
  return frames
    .filter((frame) => types.some((type) => frame instanceof type))
    .map((frame) => frame.constructor);
}

function _texts(frames: Frame[]): string[] {
  return frames.filter((f): f is TTSTextFrame => f instanceof TTSTextFrame).map((f) => f.text);
}

function _audio(frames: Frame[]): Uint8Array {
  return concatBytes(
    ...frames
      .filter((f): f is TTSAudioRawFrame => f instanceof TTSAudioRawFrame)
      .map((f) => f.audio),
  );
}

function _playedContexts(frames: Frame[]): Set<string> {
  return new Set(
    frames
      .filter((f): f is TTSAudioRawFrame => f instanceof TTSAudioRawFrame)
      .map((f) => f.contextId as string),
  );
}

function _errors(frames: Frame[], about = ""): string[] {
  const errors = frames.filter((f): f is ErrorFrame => f instanceof ErrorFrame).map((f) => f.error);
  return errors.filter((error) => error.includes(about));
}

function authorization(): string {
  return `Basic ${bytesToBase64(encoder.encode("MA_TEST:secret"))}`;
}

describe("test_plivo_tts", () => {
  const protocolCases: [string, string | null, Dict][] = [
    ["no client_ref", null, {}],
    ["client_ref", "call-42", { "client-ref": "call-42" }],
  ];
  for (const [id, clientRef, headers] of protocolCases) {
    test(
      `test_protocol_roundtrip[${id}]`,
      async () => {
        const plivo = plivoFixture();
        const logged = loggedFixture();

        const [down, up] = await runTest(_makeService({ clientRef }), {
          framesToSend: [new TTSSpeakFrame({ text: "Hello." })],
          pipelineParams: new PipelineParams({ audioOutSampleRate: 16000 }),
        });

        const url = "wss://api.plivo.com/v1/Account/MA_TEST/TTS/Realtime";
        expect(plivo.connects).toEqual([[url, { Authorization: authorization(), ...headers }]]);
        expect(logged.some((line) => line.includes(`Plivo API ID ${plivo.apiId}`))).toBe(true);
        const played = [TTSStartedFrame, TTSAudioRawFrame, TTSStoppedFrame];
        const [started, audio, stopped] = down.filter((frame) =>
          played.some((type) => frame instanceof type),
        ) as [TTSStartedFrame, TTSAudioRawFrame, TTSStoppedFrame];
        expect([audio.audio, audio.sampleRate, audio.numChannels]).toEqual([AUDIO, 16000, 1]);
        expect(started.contextId).toBe(audio.contextId as string);
        expect(audio.contextId).toBe(stopped.contextId as string);
        expect(_errors([...down, ...up])).toEqual([]);
        expect(plivo.close).toHaveBeenCalledTimes(1);
      },
      TEST_TIMEOUT,
    );
  }

  test(
    "test_token_streaming_sends_tokens_into_one_context",
    async () => {
      // Only the first message carries the settings, and the turn's end sends the finish.
      const plivo = plivoFixture();

      const [, up] = await runTest(_makeService(), {
        framesToSend: _llmResponse(["Hello", " there."]),
        pipelineParams: new PipelineParams({ audioOutSampleRate: 16000 }),
      });

      const contextId = plivo.sent[0]!.context_id;
      const text = { type: "text", context_id: contextId, text: "Hello", finish: false };
      const outputFormat = { container: "raw", encoding: "pcm_s16le", sample_rate: 16000 };
      const settings = {
        model_id: "koyal-v1",
        voice_id: "test-voice",
        output_format: outputFormat,
      };
      expect(plivo.sent).toEqual([
        { ...text, ...settings, timestamps: true },
        { ...text, text: " there." },
        _finishMessage(text),
      ]);
      expect(_errors(up)).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  test(
    "test_sentence_mode_flushes_each_sentence",
    async () => {
      // A flush has a sentence spoken without a wait for more text.
      const plivo = plivoFixture();
      const service = _makeService({ textAggregationMode: TextAggregationMode.SENTENCE });

      await runTest(service, { framesToSend: _llmResponse(["One. ", "Two. ", "Three."]) });

      expect(plivo.sent.map((message) => message.type)).toEqual([
        "text",
        "flush",
        "text",
        "flush",
        "text",
        "flush",
        "text",
      ]);
      const sentences = plivo.sent.slice(0, -1).filter((_, at) => at % 2 === 0);
      expect(sentences.map((message) => message.text)).toEqual(["One. ", "Two. ", "Three. "]);
      expect(plivo.sent.at(-1)).toEqual(_finishMessage(plivo.sent[0]!));
      expect(new Set(plivo.sent.map((message) => message.context_id)).size).toBe(1);
    },
    TEST_TIMEOUT,
  );

  const textFrameCases: [string, TextAggregationMode, string[]][] = [
    ["TOKEN", TextAggregationMode.TOKEN, ["One. ", "Two. ", "Three."]],
    // Pipecat hands over the last sentence after the service has stopped.
    ["SENTENCE", TextAggregationMode.SENTENCE, ["One. ", "Two. ", "Three. "]],
  ];
  for (const [id, mode, texts] of textFrameCases) {
    test(
      `test_text_frame_is_its_own_context[${id}]`,
      async () => {
        const plivo = plivoFixture();
        const service = _makeService({ textAggregationMode: mode });
        const spoken = [
          new TextFrame({ text: "One. " }),
          new TextFrame({ text: "Two. " }),
          new TextFrame({ text: "Three." }),
        ];

        const [, up] = await runTest(service, { framesToSend: [_voiceUpdate(), ...spoken] });

        expect(plivo.sent.every((message) => message.type === "text" && message.finish)).toBe(true);
        expect(plivo.sent.map((message) => message.text)).toEqual(texts);
        expect(new Set(plivo.sent.map((message) => message.context_id)).size).toBe(
          plivo.sent.length,
        );
        expect(plivo.sent[0]!.voice_id).toBe("other-voice");
        expect(_errors(up)).toEqual([]);
      },
      TEST_TIMEOUT,
    );
  }

  test(
    "test_turn_without_text_sends_nothing",
    async () => {
      const plivo = plivoFixture();

      const [, up] = await runTest(_makeService(), { framesToSend: _llmResponse([]) });

      expect(plivo.sent).toEqual([]);
      expect(_errors(up)).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  test(
    "test_interruption_cancels_the_context",
    async () => {
      const plivo = plivoFixture();
      const service = _makeService();
      const frames = [
        ..._llmResponse(["Hello"], false),
        ..._interruption(service, _after(service, LLMTextFrame)),
        ..._llmResponse(["Next."]),
      ];

      const [down] = await runTest(new Pipeline([new _Gate(), service]), { framesToSend: frames });

      const [first, cancel, second, finish] = plivo.sent as [Dict, Dict, Dict, Dict];
      expect(cancel).toEqual({ type: "cancel", context_id: first.context_id });
      expect(second.context_id).not.toBe(first.context_id);
      expect(second.voice_id).toBe("test-voice");
      expect(finish.context_id).toBe(second.context_id);
      expect(plivo.connects.length).toBe(1);
      // The audio that arrives for the cancelled context is not played.
      expect(_playedContexts(down)).toEqual(new Set([second.context_id]));
    },
    TEST_TIMEOUT,
  );

  test(
    "test_interruption_of_two_contexts_drops_late_audio",
    async () => {
      // While Pipecat cancels two contexts in turn, audio that comes for the first is not played.
      const plivo = plivoFixture();
      const service = _makeService();
      // The speech has no answer yet when the interruption comes.
      plivo.answerAfter.set("Please hold.", new Event());
      const frames = [
        ..._llmResponse(["Hello there", new TTSSpeakFrame({ text: "Please hold." })], false),
        ..._interruption(service, _after(service, TTSSpeakFrame)),
      ];

      const [down, up] = await runTest(new Pipeline([new _Gate(), service]), {
        framesToSend: frames,
      });

      const [hello, speech] = plivo.sent as [Dict, Dict];
      // The turn's context is cancelled first, and its audio comes with the second cancel.
      expect(plivo.sent.slice(-2)).toEqual([
        { type: "cancel", context_id: hello.context_id },
        { type: "cancel", context_id: speech.context_id },
      ]);
      expect(_types(down, TTSAudioRawFrame)).toEqual([]);
      expect(_errors(up)).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  test(
    "test_late_error_of_an_interrupted_context_is_skipped",
    async () => {
      // A cancelled context's late error is skipped: the uninterruptible speech plays in full.
      const plivo = plivoFixture();
      const service = _makeService();
      const error = { type: "error", code: "backend_error", status_code: 502 };
      const speech = new TTSSpeakFrame({ text: "Important." });
      speech.interruptible = false;
      plivo.beforeDone = [_timestamps("Important.", 0)];
      const firstChunkPlayed = _after(service, TTSAudioRawFrame, true);

      const holdTheAnswers = async (message: Dict) => {
        if (message.type === "cancel") {
          // The answer to the cancel comes later, with an error.
          plivo.end(message.context_id);
        } else if (message.finish) {
          // The rest of the speech comes once the next interruption is handled.
          plivo.answerAfter.set("Important.", _after(service, InterruptionFrame));
        }
      };

      const playAChunkThenEndHello = async (message: Dict) => {
        if (message.finish) {
          plivo.end(message.context_id, AUDIO);
          await waitFor(() => firstChunkPlayed.wait(), 5);
          plivo.end(plivo.sent[0]!.context_id, { ...error, message: "the engine failed" });
          await waitFor(() => plivo.events.join(), 5);
        }
      };

      plivo.beforeSend = holdTheAnswers;
      plivo.afterSend = playAChunkThenEndHello;
      const frames = [
        ..._llmResponse(["Hello"], false),
        ..._interruption(service, _after(service, LLMTextFrame)),
        speech,
        new _WaitFrame({ event: _after(service, TTSSpeakFrame), interrupt: true }),
      ];

      const [down, up] = await runTest(new Pipeline([new _Gate(), service]), {
        framesToSend: frames,
      });

      expect(_audio(down)).toEqual(concatBytes(AUDIO, AUDIO));
      expect(_texts(down)).toEqual(["Important."]);
      expect(service.getAudioContexts()).toEqual([]);
      expect(_errors(up)).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  test(
    "test_error_of_a_waiting_context_keeps_the_speech_playing",
    async () => {
      // An error for a context behind uninterruptible speech: the speech plays in full.
      const plivo = plivoFixture();
      const service = _makeService();
      const speech = new TTSSpeakFrame({ text: "Important." });
      speech.interruptible = false;
      plivo.beforeDone = [_timestamps("Important.", 0)];
      // The rest of the speech comes once the interruption is handled.
      plivo.answerAfter.set("Important.", _after(service, InterruptionFrame));
      const firstChunkPlayed = _after(service, TTSAudioRawFrame, true);

      plivo.afterSend = async (message: Dict) => {
        if (message.finish && message.context_id === plivo.sent[0]!.context_id) {
          plivo.end(message.context_id, AUDIO);
        }
      };
      const refused = new TTSUpdateSettingsFrame({
        delta: new PlivoTTSService.Settings({ voice: UNKNOWN_VOICE }),
      });
      const frames = [
        speech,
        new _WaitFrame({ event: firstChunkPlayed }),
        refused,
        new TTSSpeakFrame({ text: "Next." }),
        ..._interruption(service, _after(service, ErrorFrame, true)),
      ];

      const [down, up] = await runTest(new Pipeline([new _Gate(), service]), {
        framesToSend: frames,
      });

      expect(_errors(up)).toEqual([
        "Plivo error voice_not_found: no voice has this ID (API ID plivo-api-1)",
      ]);
      expect(_audio(down)).toEqual(concatBytes(AUDIO, AUDIO));
      expect(_types(down, TTSStartedFrame, TTSStoppedFrame)).toEqual([
        TTSStartedFrame,
        TTSStoppedFrame,
      ]);
      expect(_texts(down)).toEqual(["Important."]);
      expect(service.getAudioContexts()).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  const settingsCases: [string, Dict, Dict][] = [
    ["voice", { voice: "other-voice" }, { voice_id: "other-voice" }],
    ["model", { model: "koyal-v2" }, { model_id: "koyal-v2" }],
    ["language", { language: Language.HI_IN }, { language: "hi" }],
  ];
  for (const [id, delta, expected] of settingsCases) {
    test(
      `test_settings_update_rotates_context[${id}]`,
      async () => {
        // A context takes its settings from the text that opens it.
        const plivo = plivoFixture();
        const update = new TTSUpdateSettingsFrame({ delta: new PlivoTTSService.Settings(delta) });

        const [down, up] = await runTest(_makeService(), {
          framesToSend: _llmResponse(["Hello", update, " there."]),
        });

        const [hello, finished, there] = plivo.sent as [Dict, Dict, Dict, Dict];
        expect([hello.text, hello.voice_id]).toEqual(["Hello", "test-voice"]);
        expect(finished).toEqual(_finishMessage(hello));
        expect(there.context_id).not.toBe(hello.context_id);
        expect(there.text).toBe(" there.");
        expect(there).toMatchObject(expected);
        expect(_texts(down)).toEqual(["Hello", "there."]);
        expect(_types(down, TTSAudioRawFrame).length).toBe(2);
        expect(_errors(up)).toEqual([]);
      },
      TEST_TIMEOUT,
    );
  }

  test(
    "test_voice_change_keeps_word_order_and_times",
    async () => {
      // The old context plays first, with its words, even when the new one is answered first.
      const plivo = plivoFixture();
      const newContextAnswered = new Event();
      plivo.answerAfter.set("Hello", newContextAnswered);

      plivo.beforeSend = async (message: Dict) => {
        if (message.text) {
          plivo.beforeDone = [_timestamps(message.text, 0)];
        } else if (message.context_id !== plivo.sent[0]!.context_id) {
          newContextAnswered.set();
        }
      };

      const [down, up] = await runTest(_makeService(), {
        framesToSend: _llmResponse(["Hello", _voiceUpdate(), " there."]),
      });

      const old = plivo.sent[0]!.context_id;
      const next = plivo.sent[2]!.context_id;
      const spoken = down.filter(
        (frame): frame is TTSAudioRawFrame | TTSTextFrame =>
          frame instanceof TTSAudioRawFrame || frame instanceof TTSTextFrame,
      );
      expect(spoken.map((frame) => [frame.constructor, frame.contextId])).toEqual([
        [TTSAudioRawFrame, old],
        [TTSTextFrame, old],
        [TTSAudioRawFrame, next],
        [TTSTextFrame, next],
      ]);
      const [hello, there] = spoken.filter(
        (frame): frame is TTSTextFrame => frame instanceof TTSTextFrame,
      ) as [TTSTextFrame, TTSTextFrame];
      expect([hello.text, there.text]).toEqual(["Hello", "there."]);
      // "Hello" ends at 50 ms, and "there." starts 10 ms into the new context, after its space.
      expect(Math.round((there.pts! - hello.pts!) / 1e6)).toBe(60);
      expect(_errors(up)).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  test(
    "test_interruption_during_a_voice_change",
    async () => {
      const plivo = plivoFixture();
      const service = _makeService();
      const interrupted = _after(service, InterruptionFrame);

      plivo.beforeSend = async (message: Dict) => {
        if (message.type === "text" && !("text" in message)) {
          await service.queueFrame(new InterruptionFrame());
          await waitFor(() => interrupted.wait(), 5);
        }
      };
      const turn = _llmResponse(["Hello", _voiceUpdate()], false);
      const frames = [
        ...turn,
        new _WaitFrame({ event: interrupted }),
        new TextFrame({ text: "Outside." }),
      ];

      const [down, up] = await runTest(new Pipeline([new _Gate(), service]), {
        framesToSend: frames,
      });

      const outside = plivo.sent.at(-1)!;
      expect([outside.text, outside.finish]).toEqual(["Outside.", true]);
      expect(outside.voice_id).toBe("other-voice");
      expect(_playedContexts(down)).toEqual(new Set([outside.context_id]));
      expect(_errors(up)).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  test(
    "test_other_settings_apply_from_the_next_context",
    async () => {
      const plivo = plivoFixture();
      const delta = new PlivoTTSService.Settings({
        voice: "test-voice",
        speed: 1.2,
        volume: 1.5,
        pronunciationDictionaryId: "support-terms",
        seed: 0,
        continuation: false,
        textNormalization: false,
      });
      const updated = {
        voice_id: "test-voice",
        pace: 1.2,
        volume: 1.5,
        pronunciation_dictionary_id: "support-terms",
        seed: 0,
        continuation: false,
        text_normalization: false,
      };
      const update = new TTSUpdateSettingsFrame({ delta });

      const frames = [..._llmResponse(["Hello", update, " there."]), ..._llmResponse(["Next."])];
      const [, up] = await runTest(_makeService(), { framesToSend: frames });

      const [hello, there, , following] = plivo.sent as [Dict, Dict, Dict, Dict, Dict];
      expect(there).toEqual({
        type: "text",
        context_id: hello.context_id,
        text: " there.",
        finish: false,
      });
      const picked: Dict = {};
      for (const name of Object.keys(updated)) picked[name] = following[name];
      expect(picked).toEqual(updated);
      expect(_errors(up)).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  const languageCases: [Language, string][] = [
    [Language.EN_AU, "en-AU"],
    [Language.EN_GB, "en-GB"],
    [Language.EN_IN, "en-IN"],
    [Language.EN_US, "en-US"],
    [Language.HI_IN, "hi"],
    // The API refuses `en`.
    [Language.EN_NZ, "en"],
    [Language.EN, "en"],
  ];
  for (const [language, expected] of languageCases) {
    test(`test_language_is_mapped_to_a_plivo_code[${language}-${expected}]`, () => {
      expect(languageToPlivoLanguage(language)).toBe(expected);
    });
  }

  test(
    "test_timestamps_become_timed_words",
    async () => {
      // A word starts at its first character's time, and a later sentence starts with a space.
      const plivo = plivoFixture();
      plivo.beforeDone = [_timestamps("Hello there.", 0), _timestamps(" Bye now.", 500)];

      const [down] = await runTest(_makeService(), {
        framesToSend: _llmResponse(["Hello there.", " Bye now."]),
      });

      const words = down.filter((frame): frame is TTSTextFrame => frame instanceof TTSTextFrame);
      expect(_texts(down)).toEqual(["Hello", "there.", "Bye", "now."]);
      const startsMs = words.map((word) => Math.round((word.pts! - words[0]!.pts!) / 1e6));
      expect(startsMs).toEqual([0, 60, 510, 550]);
    },
    TEST_TIMEOUT,
  );

  test(
    "test_phoneme_span_is_one_timed_word",
    async () => {
      // A word that a pronunciation transform wrote as a `{ }` span is timed as that span.
      //
      // The context keeps the word as the LLM wrote it.
      const plivo = plivoFixture();
      const pronounce = PlivoTTSService.pronunciationTransformIpa({ Plivo: "ˈpliːvoʊ" });
      plivo.beforeDone = [_timestamps("Welcome to {ˈpliːvoʊ}, friend.", 0)];

      const [down] = await runTest(_makeService({ textTransforms: [["*", pronounce]] }), {
        framesToSend: _llmResponse(["Welcome to Plivo, friend."]),
      });

      const words = down.filter((frame): frame is TTSTextFrame => frame instanceof TTSTextFrame);
      expect(plivo.spoken).toEqual(["Welcome to {ˈpliːvoʊ}, friend."]);
      expect(words.map((word) => word.text)).toEqual(["Welcome", "to", "{ˈpliːvoʊ},", "friend."]);
      expect(words.map((word) => word.rawText || word.text).join(" ")).toBe(
        "Welcome to Plivo, friend.",
      );
    },
    TEST_TIMEOUT,
  );

  test(
    "test_warning_is_logged_and_not_an_error",
    async () => {
      // The text that takes a context past 20,000 characters is dropped, with a warning.
      const plivo = plivoFixture();
      const logged = loggedFixture();
      const text = "word ".repeat(Math.floor(MAX_TEXT / 5));

      const [down, up] = await runTest(_makeService(), {
        framesToSend: _llmResponse([text, "more "]),
      });

      expect(plivo.spoken).toEqual([text]);
      expect(
        logged.some((line) => line.includes("Plivo warning text_too_long: text dropped")),
      ).toBe(true);
      expect(_errors(up)).toEqual([]);
      expect(_types(down, TTSStoppedFrame)).toEqual([TTSStoppedFrame]);
    },
    TEST_TIMEOUT,
  );

  const errorCases: [string, Dict, () => Frame[], string][] = [
    [
      "voice, a text outside a turn",
      { voice: UNKNOWN_VOICE },
      () => [new TextFrame({ text: "Hello" })],
      "voice_not_found: no voice has this ID",
    ],
    // The API refuses the text that opens the turn's context and gives the rest no answer. The
    // turn keeps its audio context until the idle timeout, so it is one context with no audio.
    [
      "language, a turn",
      { language: Language.EN },
      () => _llmResponse(["Hello", " there", " again."]),
      "invalid_request: language: not a Plivo code",
    ],
  ];
  for (const [id, refused, makeFrames, error] of errorCases) {
    test(
      `test_error_event_is_reported[${id}]`,
      async () => {
        plivoFixture();
        const bad = new TTSUpdateSettingsFrame({ delta: new PlivoTTSService.Settings(refused) });
        const good = new TTSUpdateSettingsFrame({
          delta: new PlivoTTSService.Settings({ voice: "test-voice", language: Language.EN_IN }),
        });
        const service = _makeService({ stopFrameTimeoutS: 0.5 });

        const [down, up] = await runTest(service, {
          framesToSend: [bad, ...makeFrames(), good, ..._llmResponse(["Next."])],
        });

        expect(_errors(up, "Plivo error")).toEqual([`Plivo error ${error} (API ID plivo-api-1)`]);
        expect(_errors(up, "completed with no audio").length).toBe(1);
        expect(_audio(down)).toEqual(AUDIO);
        expect(_types(down, TTSStartedFrame, TTSStoppedFrame)).toEqual([
          TTSStartedFrame,
          TTSStoppedFrame,
          TTSStartedFrame,
          TTSStoppedFrame,
        ]);
      },
      TEST_TIMEOUT,
    );
  }

  test(
    "test_error_event_without_a_context_is_reported",
    async () => {
      // It is the connection's own error. The connection stays open unless the API closes it.
      const plivo = plivoFixture();
      const error = {
        type: "error",
        code: "internal_error",
        status_code: 500,
        api_id: "plivo-api-1",
      };
      plivo.events.putNowait(JSON.stringify({ ...error, message: "the server failed" }));

      const [down, up] = await runTest(_makeService(), {
        framesToSend: [new TextFrame({ text: "Hello there" })],
      });

      expect(_errors(up, "Plivo error")).toEqual([
        "Plivo error internal_error: the server failed (API ID plivo-api-1)",
      ]);
      expect(_types(down, TTSAudioRawFrame)).toEqual([TTSAudioRawFrame]);
      expect(plivo.connects.length).toBe(1);
    },
    TEST_TIMEOUT,
  );

  for (const lostUnder of ["text", "flush"]) {
    test(
      `test_unsent_text_is_reported[${lostUnder}]`,
      async () => {
        const plivo = plivoFixture();
        plivo.dropAt = (message) => message.type === lostUnder;
        // In SENTENCE mode the sentence is sent while LLMFullResponseEndFrame is processed.
        const service = _makeService({
          textAggregationMode: TextAggregationMode.SENTENCE,
          stopFrameTimeoutS: 60,
        });

        // The turn does not wait for the idle timeout of its audio context.
        let result: [Frame[], Frame[]] | null = null;
        await timeout(30, async () => {
          result = await runTest(service, { framesToSend: _llmResponse(["Hello."]) });
        });
        const [down, up] = result as unknown as [Frame[], Frame[]];

        expect(_errors(up, "Plivo")).toEqual(["Plivo connection unavailable: message not sent"]);
        expect(_types(down, ..._TTS_FRAMES)).toEqual([
          TTSStartedFrame,
          TTSStoppedFrame,
          LLMFullResponseEndFrame,
        ]);
      },
      TEST_TIMEOUT,
    );
  }

  const continuesCases: [string, "beforeSend" | "afterSend", string[]][] = [
    // The send of " there." fails after the connection is replaced: it is still reported.
    ["under a text", "beforeSend", ["Plivo connection unavailable: message not sent"]],
    // Lost after " there." was sent: no message failed, so none is reported.
    ["between texts", "afterSend", []],
  ];
  for (const [id, lost, reported] of continuesCases) {
    test(
      `test_turn_continues_on_a_new_connection[${id}]`,
      async () => {
        const plivo = plivoFixture();
        const service = _makeService();
        const reconnected = _reconnected(plivo, service);

        const loseTheConnection = async (message: Dict) => {
          if (message.text === " there.") {
            plivo.drop();
            if (lost === "beforeSend") {
              await waitFor(() => reconnected.wait(), 5);
              throw new ConnectionClosedError(null, "");
            }
          }
        };

        plivo[lost] = loseTheConnection;
        const frames = _llmResponse([
          "Hello",
          " there.",
          new _WaitFrame({ event: reconnected }),
          " More.",
        ]);

        const [down, up] = await runTest(new Pipeline([new _Gate(), service]), {
          framesToSend: frames,
        });

        const hello = plivo.sent[0]!;
        const more = plivo.sent.at(-2)!;
        const finished = plivo.sent.at(-1)!;
        expect(plivo.connects.length).toBe(2);
        expect([more.text, more.voice_id]).toEqual([" More.", "test-voice"]);
        expect(more.context_id).not.toBe(hello.context_id);
        expect(finished).toEqual(_finishMessage(more));
        expect(_playedContexts(down)).toEqual(new Set([more.context_id]));
        expect(_errors(up, "Plivo")).toEqual(reported);
      },
      TEST_TIMEOUT,
    );
  }

  test(
    "test_new_connection_opens_the_turn_context_again",
    async () => {
      const plivo = plivoFixture();
      const service = _makeService();
      const reconnected = _reconnected(plivo, service);

      // Pipecat keeps the turn's context ID across a TTSSpeakFrame inside the turn, also when
      // the connection is replaced meanwhile.
      plivo.afterSend = async (message: Dict) => {
        if (message.text === "Please hold.") {
          plivo.drop();
          await waitFor(() => reconnected.wait(), 5);
        }
      };
      const frames = _llmResponse([
        "Hello",
        new TTSSpeakFrame({ text: "Please hold." }),
        " there.",
      ]);

      const [down] = await runTest(service, { framesToSend: frames });

      const [hello, , there, finished] = plivo.sent as [Dict, Dict, Dict, Dict];
      expect(plivo.connects.length).toBe(2);
      expect(there.context_id).toBe(hello.context_id);
      expect([there.text, there.voice_id]).toEqual([" there.", "test-voice"]);
      expect(finished).toEqual(_finishMessage(there));
      expect(_audio(down)).toEqual(AUDIO);
    },
    TEST_TIMEOUT,
  );

  const afterLoopCases: [string, boolean][] = [
    ["open context", false],
    ["refused context", true],
  ];
  for (const [id, refused] of afterLoopCases) {
    test(
      `test_text_connects_after_the_loop_ends[${id}]`,
      async () => {
        // With reconnect_on_error=False, Pipecat ends the receive loop when the connection closes.
        const plivo = plivoFixture();
        const service = _makeService({ reconnectOnError: false });
        const error = { type: "error", code: "backend_error", status_code: 502 };
        // On the new connection, the turn's context is answered after the turn has ended.
        plivo.answerAfter.set(" there.", _after(service, LLMFullResponseEndFrame));
        // The receive loop reports the closed connection as it ends.
        const closed = new Event();
        const loopEnded: boolean[] = [];

        service.eventHandler("on_connection_error", async (_service: unknown, error: string) => {
          if (error.includes("connection closed by server")) closed.set();
        });

        plivo.afterSend = async (message: Dict) => {
          if (message.text === "Hello") {
            if (refused) {
              plivo.end(message.context_id, { ...error, message: "the engine failed" });
            }
            plivo.drop();
            try {
              await waitFor(() => closed.wait(), 5);
              loopEnded.push(true);
            } catch (e) {
              if (!(e instanceof TimeoutError)) throw e;
              loopEnded.push(false);
            }
          }
        };

        const [down, up] = await runTest(service, {
          framesToSend: _llmResponse(["Hello", " there."]),
        });

        expect(loopEnded).toEqual([true]);
        const [hello, there, finished] = plivo.sent as [Dict, Dict, Dict];
        expect(plivo.connects.length).toBe(2);
        expect(there.context_id).toBe(hello.context_id);
        expect([there.text, there.voice_id]).toEqual([" there.", "test-voice"]);
        expect(finished).toEqual(_finishMessage(there));
        expect(_audio(down)).toEqual(AUDIO);
        expect(_errors(up, "connection closed by server").length).toBe(1);
        expect(_errors(up, "Plivo error backend_error").length).toBe(refused ? 1 : 0);
      },
      TEST_TIMEOUT,
    );
  }

  test(
    "test_interruption_on_a_lost_connection",
    async () => {
      const plivo = plivoFixture();
      const logged = loggedFixture();
      plivo.dropAt = (message) => message.type === "cancel";
      const service = _makeService();
      const frames = [
        ..._llmResponse(["Hello"], false),
        ..._interruption(service, _after(service, LLMTextFrame)),
        new _WaitFrame({ event: _reconnected(plivo, service) }),
        ..._llmResponse(["Next."]),
      ];

      const [down, up] = await runTest(new Pipeline([new _Gate(), service]), {
        framesToSend: frames,
      });

      expect(logged.some((line) => line.includes("on_audio_context_interrupted failed"))).toBe(
        false,
      );
      expect(_errors(up)).toEqual([]);
      expect(_audio(down)).toEqual(AUDIO);
      expect(plivo.connects.length).toBe(2);
    },
    TEST_TIMEOUT,
  );

  const refusalCases: [string, () => Error, number, string][] = [
    [
      "401",
      () =>
        new InvalidStatus({
          status: 401,
          headers: new Headers(),
          body: encoder.encode('{"code": "unauthorized"}'),
        }),
      1,
      '{"code": "unauthorized"}',
    ],
    [
      "429 with Retry-After",
      () =>
        new InvalidStatus({
          status: 429,
          headers: new Headers({ "Retry-After": "60" }),
          body: encoder.encode('{"code": "concurrency_limit"}'),
        }),
      1,
      '{"code": "concurrency_limit"}',
    ],
    // The first text retries at once; the texts after it fall within the
    // backoff, so they go unsent without a handshake.
    ["EOFError", () => new EOFError(), 2, ""],
  ];
  for (const [id, makeRefusal, connects, reason] of refusalCases) {
    test(
      `test_refused_handshake_reports_its_reason[${id}]`,
      async () => {
        // A text connects again only once a failed handshake's wait is over, and never after a 401.
        const plivo = plivoFixture();
        const refusal = makeRefusal();
        plivo.refusals = (function* () {
          while (true) yield refusal;
        })();
        // The turn gets no audio, and a short idle timeout ends its audio context.
        const service = _makeService({ stopFrameTimeoutS: 0.05 });
        const events: string[] = [];

        service.eventHandler("on_connection_error", async (_service: unknown, error: string) => {
          events.push(error);
        });

        const [, up] = await runTest(service, { framesToSend: _llmResponse("012".split("")) });

        expect(plivo.connects.length).toBe(connects);
        const refusals = _errors(up, "Error connecting to Plivo");
        expect(refusals.length).toBe(connects);
        expect(refusals.every((r) => r.includes(reason))).toBe(true);
        expect(events.length).toBe(connects);
        expect(events.every((event) => event.includes(reason))).toBe(true);
        expect(_errors(up, "processing frame")).toEqual([]);
      },
      TEST_TIMEOUT,
    );
  }

  test(
    "test_batch_request_posts_the_text_and_settings",
    async () => {
      const logged = loggedFixture();
      const session = new _FakeHttpSession();
      const delta = new PlivoHttpTTSService.Settings({
        language: Language.HI_IN,
        seed: 0,
        continuation: false,
      });

      const [down, up] = await runTest(_makeHttpService(session, { clientRef: "call-42" }), {
        framesToSend: [
          new TTSUpdateSettingsFrame({ delta }),
          new TTSSpeakFrame({ text: "Hello." }),
        ],
        pipelineParams: new PipelineParams({ audioOutSampleRate: 16000 }),
      });

      const body = {
        text: "Hello.",
        model_id: "koyal-v1",
        voice_id: "test-voice",
        language: "hi",
        seed: 0,
        continuation: false,
        output_format: { container: "raw", encoding: "pcm_s16le", sample_rate: 16000 },
      };
      const headers = { Authorization: authorization(), "client-ref": "call-42" };
      expect(session.requests).toEqual([
        ["https://api.plivo.com/v1/Account/MA_TEST/TTS", headers, body],
      ]);
      expect(_audio(down)).toEqual(AUDIO);
      const request = down.filter((frame) => _TTS_FRAMES.some((type) => frame instanceof type));
      expect(request.map((frame) => frame.constructor)).toEqual([
        TTSStartedFrame,
        TTSAudioRawFrame,
        TTSAudioRawFrame,
        TTSTextFrame,
        TTSStoppedFrame,
      ]);
      expect(_texts(down)).toEqual(["Hello."]);
      expect(new Set(request.map((frame) => (frame as TTSTextFrame).contextId)).size).toBe(1);
      expect(_errors(up)).toEqual([]);
      expect(logged.some((line) => line.includes("Plivo API ID call-42-api-2"))).toBe(true);
    },
    TEST_TIMEOUT,
  );

  const bodyErrorCases: [string, () => Error][] = [
    ["ends early", () => new Error("Response payload is not completed")],
    ["times out", () => new TimeoutError()],
  ];
  for (const [id, makeError] of bodyErrorCases) {
    test(
      `test_batch_stream_failure_is_reported[${id}]`,
      async () => {
        // A body that breaks off or times out plays the audio that came, then reports one error.
        const session = new _FakeHttpSession();
        session.bodyError = makeError();

        const [down, up] = await runTest(_makeHttpService(session), {
          framesToSend: [new TTSSpeakFrame({ text: "Hello." })],
        });

        expect(_audio(down)).toEqual(AUDIO.slice(0, 480));
        expect(_errors(up, "Plivo request or audio stream failed").length).toBe(1);
      },
      TEST_TIMEOUT,
    );
  }

  const batchErrorCases: [string, number, Uint8Array, string][] = [
    ["the API", 404, encoder.encode('{"code": "voice_not_found"}'), '{"code": "voice_not_found"}'],
    [
      "a proxy's page, not UTF-8",
      502,
      concatBytes(encoder.encode("Passerelle incorrecte "), new Uint8Array([0xe9])),
      "Passerelle incorrecte �",
    ],
  ];
  for (const [id, status, body, reported] of batchErrorCases) {
    test(
      `test_batch_error_response[${id}]`,
      async () => {
        const session = new _FakeHttpSession();
        session.status = status;
        session.body = body;
        const service = _makeHttpService(session, { stopFrameTimeoutS: 0.05 });

        const [down, up] = await runTest(service, {
          framesToSend: [new TTSSpeakFrame({ text: "Hello." })],
        });

        expect(_errors(up, "Plivo error")).toEqual([`Plivo error (status ${status}): ${reported}`]);
        expect(_types(down, TTSAudioRawFrame)).toEqual([]);
      },
      TEST_TIMEOUT,
    );
  }
});
