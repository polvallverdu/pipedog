// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_xai_stt.py

/**
 * Tests for the xAI streaming STT service.
 *
 * Porting notes:
 * - `monkeypatch.setattr("pipecat.services.websocket_service.websocket_connect", ...)`
 *   → `mock.module` on the core websocket service module.
 */

import { afterEach, expect, mock, test } from "bun:test";
import { Queue } from "@pipedog/asyncio";
import {
  type Frame,
  InterimTranscriptionFrame,
  STTUpdateSettingsFrame,
  TranscriptionFrame,
  TranscriptionSpeaker,
  UserAudioRawFrame,
} from "@pipedog/core/frames/frames";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import * as websocketServiceModule from "@pipedog/core/services/websocket_service";
import { State } from "@pipedog/core/services/websocket_service";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { XAISTTService } from "../src/stt.ts";

type Dict = Record<string, any>;

// Snapshot before any test mocks the module: mock.module also changes the namespace object.
const originalWebsocketServiceModule = { ...websocketServiceModule };

afterEach(() => {
  mock.module("@pipedog/core/services/websocket_service", () => originalWebsocketServiceModule);
});

/** An xAI STT session that answers the first audio with `replies`. */
class FakeWebsocket {
  state: State = State.OPEN;
  sendTimeout: number | null = null;
  replies: Dict[];
  incoming = new Queue<string | null>();

  constructor(replies: Dict[]) {
    this.replies = [...replies];
    this.incoming.putNowait(JSON.stringify({ type: "transcript.created" }));
  }

  async send(message: string | Uint8Array): Promise<void> {
    if (message instanceof Uint8Array) {
      for (const reply of this.replies) {
        this.incoming.putNowait(JSON.stringify(reply));
      }
      this.replies = [];
    }
  }

  async close(): Promise<void> {
    this.state = State.CLOSED;
    this.incoming.putNowait(null);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<string> {
    while (true) {
      const message = await this.incoming.get();
      if (message === null) {
        return;
      }
      yield message;
    }
  }
}

/** Connect the service to fake xAI sessions, returning the URLs it connects to. */
function _fakeXai(replies: Dict[] = []): string[] {
  const urls: string[] = [];
  mock.module("@pipedog/core/services/websocket_service", () => ({
    ...originalWebsocketServiceModule,
    websocketConnect: async (url: string, _options?: unknown) => {
      urls.push(url);
      return new FakeWebsocket(replies);
    },
  }));
  return urls;
}

/** Run the service and return the query parameters of the URL it connects to. */
async function _connectionQuery(
  service: XAISTTService,
  sampleRate = 16000,
): Promise<Record<string, string[]>> {
  const urls = _fakeXai();
  await runTest(service, {
    framesToSend: [],
    pipelineParams: new PipelineParams({
      audioInSampleRate: sampleRate,
      enableMetrics: false,
      enableUsageMetrics: false,
    }),
  });
  const params = new URL(urls[0] as string).searchParams;
  const out: Record<string, string[]> = {};
  for (const key of new Set(params.keys())) {
    out[key] = params.getAll(key);
  }
  return out;
}

/** The transcription frames the service pushes for the server's `messages`. */
async function _transcriptions(service: XAISTTService, messages: Dict[]): Promise<Frame[]> {
  _fakeXai(messages);
  const audio = new UserAudioRawFrame({
    audio: new Uint8Array(320),
    sampleRate: 16000,
    numChannels: 1,
    userId: "session-user",
  });

  // The pause lets the session become ready before the audio is sent.
  const [down] = await runTest(service, {
    framesToSend: [new SleepFrame({ sleep: 0.05 }), audio, new SleepFrame({ sleep: 0.1 })],
  });

  return down.filter(
    (f) => f instanceof InterimTranscriptionFrame || f instanceof TranscriptionFrame,
  );
}

test("test_sample_rate_inherits_setup_when_omitted", async () => {
  const service = new XAISTTService({ apiKey: "test-key" });

  const query = await _connectionQuery(service, 8000);

  expect(service.sampleRate).toBe(8000);
  expect(query.sample_rate).toEqual(["8000"]);
});

test("test_explicit_sample_rate_overrides_setup", async () => {
  const service = new XAISTTService({ apiKey: "test-key", sampleRate: 16000 });

  const query = await _connectionQuery(service, 8000);

  expect(service.sampleRate).toBe(16000);
  expect(query.sample_rate).toEqual(["16000"]);
});

test("test_model_is_sent_as_query_parameter", async () => {
  let service = new XAISTTService({ apiKey: "test-key" });
  expect((await _connectionQuery(service)).model).toEqual(["grok-voice-transcribe-2.0"]);

  service = new XAISTTService({
    apiKey: "test-key",
    settings: new XAISTTService.Settings({ model: "grok-voice-transcribe-1.0" }),
  });
  expect((await _connectionQuery(service)).model).toEqual(["grok-voice-transcribe-1.0"]);
});

function _partial(text: string, options: { isFinal?: boolean; speechFinal?: boolean } = {}): Dict {
  return {
    type: "transcript.partial",
    text,
    is_final: options.isFinal ?? false,
    speech_final: options.speechFinal ?? false,
  };
}

function _describe(frames: Frame[]): [string, string][] {
  return frames.map((frame) => [frame.constructor.name, (frame as any).text]);
}

test("test_utterance_final_is_the_only_transcription_frame", async () => {
  // The utterance final restates every chunk final, so it is the one
  // TranscriptionFrame for the utterance; chunk finals are interims.
  const service = new XAISTTService({ apiKey: "test-key" });

  const pushed = await _transcriptions(service, [
    _partial("my order"),
    _partial("my order number", { isFinal: true }),
    _partial("is four"),
    _partial("is four two one.", { isFinal: true }),
    _partial("my order number is four two one.", { isFinal: true, speechFinal: true }),
  ]);

  expect(_describe(pushed)).toEqual([
    ["InterimTranscriptionFrame", "my order"],
    ["InterimTranscriptionFrame", "my order number"],
    ["InterimTranscriptionFrame", "is four"],
    ["InterimTranscriptionFrame", "is four two one."],
    ["TranscriptionFrame", "my order number is four two one."],
  ]);
  expect((pushed.at(-1) as TranscriptionFrame).finalized).toBe(true);
});

test("test_each_utterance_gets_its_own_transcription_frame", async () => {
  // Utterance finals are scoped to one utterance, not cumulative across the
  // session, so back-to-back utterances yield one frame each.
  const service = new XAISTTService({ apiKey: "test-key" });

  const pushed = await _transcriptions(service, [
    _partial("My order number is", { isFinal: false }),
    _partial("My order number is four two one.", { isFinal: true }),
    _partial("My order number is four two one.", { isFinal: true, speechFinal: true }),
    _partial("And I would like to know when it will ship.", { isFinal: true }),
    _partial("And I would like to know when it will ship.", { isFinal: true, speechFinal: true }),
  ]);

  const finals = pushed.filter((frame) => frame instanceof TranscriptionFrame);
  expect(finals.map((frame) => (frame as TranscriptionFrame).text)).toEqual([
    "My order number is four two one.",
    "And I would like to know when it will ship.",
  ]);
});

test("test_empty_finals_are_ignored", async () => {
  // The server sends an empty chunk final and an empty transcript.done after
  // the stream ends; neither produces a frame.
  const service = new XAISTTService({ apiKey: "test-key" });

  const pushed = await _transcriptions(service, [
    _partial("", { isFinal: true }),
    { type: "transcript.done", text: "", duration: 5.6 },
  ]);

  expect(pushed).toEqual([]);
});

test("test_transcript_done_with_text_is_a_transcription_frame", async () => {
  const service = new XAISTTService({ apiKey: "test-key" });

  const pushed = await _transcriptions(service, [
    { type: "transcript.done", text: "trailing words", duration: 1.0 },
  ]);

  expect(_describe(pushed)).toEqual([["TranscriptionFrame", "trailing words"]]);
  expect((pushed[0] as TranscriptionFrame).finalized).toBe(true);
});

test("test_keyterm_expands_into_one_parameter_per_term", async () => {
  const service = new XAISTTService({
    apiKey: "test-key",
    settings: new XAISTTService.Settings({ keyterm: ["Pipecat", "xAI"], smartTurn: 0.7 }),
  });

  const query = await _connectionQuery(service);

  expect(query.keyterm).toEqual(["Pipecat", "xAI"]);
  expect(query.smart_turn).toEqual(["0.7"]);
});

test("test_diarized_utterance_final_emits_one_frame_per_speaker_run", async () => {
  const service = new XAISTTService({
    apiKey: "test-key",
    settings: new XAISTTService.Settings({ diarize: true, speakerFormat: "{speaker}: {text}" }),
  });
  const message = _partial("Hi there. Hello.", { isFinal: true, speechFinal: true });
  message.words = [
    { text: "Hi", speaker: 0 },
    { text: "there.", speaker: 0 },
    { text: "Hello.", speaker: 1 },
  ];

  const pushed = await _transcriptions(service, [message]);

  const frames = pushed.filter((f) => f instanceof TranscriptionFrame) as TranscriptionFrame[];
  expect(frames.map((f) => [f.speaker, f.text, f.finalized])).toEqual([
    [new TranscriptionSpeaker({ label: "0", number: 1 }), "0: Hi there.", false],
    [new TranscriptionSpeaker({ label: "1", number: 2 }), "1: Hello.", true],
  ]);
  expect(frames.every((f) => f.userId === "session-user")).toBe(true);
});

test("test_speaker_format_update_does_not_reconnect", async () => {
  const urls = _fakeXai();
  const service = new XAISTTService({ apiKey: "test-key" });

  await runTest(service, {
    framesToSend: [
      new STTUpdateSettingsFrame({
        delta: new XAISTTService.Settings({ speakerFormat: "{speaker}: {text}" }),
      }),
    ],
  });

  expect(service.settings.speakerFormat).toBe("{speaker}: {text}");
  expect(urls.length).toBe(1);
});
