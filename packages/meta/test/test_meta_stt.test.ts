// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_meta_stt.py

/**
 * Tests for the Meta streaming STT service handshake and event handling.
 *
 * Porting notes:
 * - `monkeypatch.setattr("pipecat.services.websocket_service.websocket_connect", fake)`
 *   → spying on the service's `_websocketConnect`; the connect kwargs it
 *   receives are the options object.
 * - `asyncio.Queue` → `Queue`; the fake socket's `async for` is an async
 *   generator over it.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Queue } from "@pipedog/asyncio";
import { version as pipecatVersion } from "@pipedog/core";
import {
  ErrorFrame,
  type Frame,
  InputAudioRawFrame,
  InterimTranscriptionFrame,
  MetricsFrame,
  STTUpdateSettingsFrame,
  TranscriptionFrame,
  UserAudioRawFrame,
} from "@pipedog/core/frames/frames";
import { STTUsageMetricsData } from "@pipedog/core/metrics/metrics";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { State } from "@pipedog/core/services/websocket_service";
import { runTest, WaitUntilFrame } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { MetaSTTService } from "../src/stt.ts";

type Any = any;

/**
 * A Meta connection that acknowledges the handshake and records what is sent.
 *
 * The server messages it was given are delivered once audio arrives, and the
 * iterator then parks until `close()`, so the receive loop never reconnects
 * on its own.
 */
class FakeWebsocket {
  state: State = State.OPEN;
  sent: (string | Uint8Array)[] = [];
  closed = false;
  connectKwargs: Record<string, any>;
  #messages: string[];
  #ack: string;
  #incoming = new Queue<string | null>();
  #waiting = false;

  constructor(messages: string[], ack: unknown, connectKwargs: Record<string, any>) {
    this.connectKwargs = connectKwargs;
    this.#messages = messages;
    this.#ack = JSON.stringify(ack);
  }

  /** Whether the service has handled every message and waits for the next. */
  get answered(): boolean {
    return this.#messages.length === 0 && this.#incoming.empty() && this.#waiting;
  }

  async send(payload: string | Uint8Array): Promise<void> {
    this.sent.push(payload);
    if (payload instanceof Uint8Array) {
      for (const message of this.#messages) this.#incoming.putNowait(message);
      this.#messages = [];
    }
  }

  async recv(): Promise<string> {
    return this.#ack;
  }

  async ping(): Promise<void> {}

  async close(): Promise<void> {
    this.closed = true;
    this.state = State.CLOSED;
    this.#incoming.putNowait(null);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<string> {
    while (true) {
      this.#waiting = true;
      const message = await this.#incoming.get();
      this.#waiting = false;
      if (message === null) return;
      yield message;
    }
  }

  handshake(): any {
    return JSON.parse(this.sent[0] as string);
  }

  audio(): Uint8Array {
    const chunks = this.sent.filter((c): c is Uint8Array => c instanceof Uint8Array);
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
}

const spies: { mockRestore(): void }[] = [];

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

/** Answer each connection with a fake socket, returning the sockets opened. */
function patchServer(messages: string[] = [], options: { ack?: unknown } = {}): FakeWebsocket[] {
  const connections: FakeWebsocket[] = [];

  spies.push(
    spyOn(MetaSTTService.prototype as Any, "_websocketConnect").mockImplementation(
      async (_uri: string, kwargs: Record<string, any> = {}) => {
        connections.push(
          new FakeWebsocket(
            [...messages],
            options.ack === undefined ? { sessionId: "stream-123" } : options.ack,
            kwargs,
          ),
        );
        return connections[connections.length - 1];
      },
    ),
  );
  return connections;
}

async function run(
  service: MetaSTTService,
  frames: Frame[],
  options: { sampleRate?: number; usageMetrics?: boolean } = {},
): Promise<[Frame[], Frame[]]> {
  const usageMetrics = options.usageMetrics ?? false;
  return await runTest(service, {
    framesToSend: frames,
    pipelineParams: new PipelineParams({
      audioInSampleRate: options.sampleRate ?? 16000,
      enableMetrics: usageMetrics,
      enableUsageMetrics: usageMetrics,
    }),
  });
}

/** Hold the test until the service has handled the server's messages. */
function answered(connections: FakeWebsocket[]): WaitUntilFrame {
  return new WaitUntilFrame({
    condition: () => connections.length > 0 && connections[0]?.answered,
  });
}

/** Send audio so the server replies, and return the frames the service pushed. */
async function transcribe(
  connections: FakeWebsocket[],
  service: MetaSTTService,
  options: { sampleRate?: number; usageMetrics?: boolean } = {},
): Promise<Frame[]> {
  const audio = new UserAudioRawFrame({
    audio: new Uint8Array(320),
    sampleRate: 16000,
    numChannels: 1,
  });
  const [down] = await run(service, [audio, answered(connections)], options);
  return down.filter((f) => !(f instanceof UserAudioRawFrame));
}

function transcriptions(frames: Frame[]): Any[] {
  return frames.filter(
    (f) => f instanceof InterimTranscriptionFrame || f instanceof TranscriptionFrame,
  );
}

function metaService(settings: Record<string, unknown> = {}): MetaSTTService {
  return new MetaSTTService({
    apiKey: "test-key",
    settings: new MetaSTTService.Settings(settings),
  });
}

test("test_handshake_carries_credential_and_session_config", async () => {
  const connections = patchServer();

  await run(metaService(), []);

  const hs = connections[0]!.handshake();
  expect(hs.authorization.accessToken).toBe("Bearer test-key");
  expect(hs.model).toBe("muse-voice-transcribe-1.0");
  expect(hs.mode).toBe("ENDPOINTING");
  expect(hs.partialMode).toBe("CUMULATIVE");
  expect(hs.emitAudioProgress).toBe(false);
  expect(hs.languageBias).toEqual(["English"]);
});

test("test_connect_identifies_the_pipecat_integration", async () => {
  const connections = patchServer();

  await run(metaService(), []);

  const userAgent = connections[0]!.connectKwargs.additionalHeaders["User-Agent"];
  expect(userAgent).toBe(`Meta/1.0 (integration=Pipecat/${pipecatVersion()})`);
});

test("test_handshake_language_bias_replaces_the_single_language", async () => {
  const connections = patchServer();
  const service = metaService({ languageBias: [Language.EN, Language.FR] });

  await run(service, []);

  expect(connections[0]!.handshake().languageBias).toEqual(["English", "French"]);
});

test("test_handshake_omits_language_bias_when_language_is_unset", async () => {
  const connections = patchServer();
  const service = metaService({ language: null });

  await run(service, []);

  expect("languageBias" in connections[0]!.handshake()).toBe(false);
});

describe("test_audio_encoding_follows_the_pipeline_sample_rate", () => {
  for (const [sampleRate, encoding] of [
    [16000, "PCM_16KHZ"],
    [24000, "PCM_24KHZ"],
    [8000, "PCM_16KHZ"],
  ] as const) {
    test(`${sampleRate} -> ${encoding}`, async () => {
      const connections = patchServer();

      await run(metaService(), [], { sampleRate });

      expect(connections[0]!.handshake().audioEncoding).toBe(encoding);
    });
  }
});

test("test_off_rate_audio_is_resampled_before_it_is_sent", async () => {
  const connections = patchServer();
  const frames = Array.from(
    { length: 10 },
    () =>
      new InputAudioRawFrame({
        audio: new Uint8Array(1600),
        sampleRate: 8000,
        numChannels: 1,
      }),
  );

  await run(metaService(), frames, { sampleRate: 8000 });

  // 8 kHz in, 16 kHz out: twice the bytes, less what the resampler still holds.
  const ratio = connections[0]!.audio().length / (2 * 10 * 1600);
  expect(ratio).toBeGreaterThan(0.9);
  expect(ratio).toBeLessThanOrEqual(1.0);
});

test("test_native_rate_audio_is_sent_unchanged", async () => {
  const connections = patchServer();
  const audio = new Uint8Array(480).fill(1);
  const frame = new InputAudioRawFrame({ audio, sampleRate: 24000, numChannels: 1 });

  await run(metaService(), [frame], { sampleRate: 24000 });

  expect(connections[0]!.audio()).toEqual(audio);
});

test("test_accepted_handshake_readies_the_session", async () => {
  const connections = patchServer();
  const audio = new Uint8Array(320).fill(1);
  const frame = new InputAudioRawFrame({ audio, sampleRate: 16000, numChannels: 1 });

  const [, up] = await run(metaService(), [frame]);

  expect(connections[0]!.audio()).toEqual(audio);
  expect(up.filter((f) => f instanceof ErrorFrame)).toEqual([]);
});

test("test_rejected_handshake_makes_the_service_unusable", async () => {
  const connections = patchServer([], { ack: { type: "error", message: "invalid credential" } });
  const service = metaService();
  const frame = new InputAudioRawFrame({
    audio: new Uint8Array(320).fill(1),
    sampleRate: 16000,
    numChannels: 1,
  });

  const [, up] = await run(service, [frame]);

  const errors = up.filter((f): f is ErrorFrame => f instanceof ErrorFrame);
  expect(connections[0]!.closed).toBe(true);
  expect(connections[0]!.audio().length).toBe(0);
  expect(service.isUsable).toBe(false);
  expect(errors[0]!.category).toBe(ErrorCategory.AUTHENTICATION);
});

test("test_endpointing_turn_emits_interims_then_the_completed_transcript", async () => {
  const connections = patchServer([
    JSON.stringify({ type: "speechStart", turnId: 1, audioProcessedMs: 100 }),
    JSON.stringify({ type: "transcript", transcript: "what is the", final: false }),
    JSON.stringify({ type: "transcript", transcript: "what is the capital", final: false }),
    JSON.stringify({ type: "speechEnd", turnId: 1, audioProcessedMs: 900 }),
    JSON.stringify({
      type: "speechComplete",
      turnId: 1,
      transcript: "What is the capital?",
      audioProcessedMs: 900,
    }),
  ]);

  const frames = transcriptions(await transcribe(connections, metaService()));

  expect(frames.map((frame) => frame.constructor)).toEqual([
    InterimTranscriptionFrame,
    InterimTranscriptionFrame,
    TranscriptionFrame,
  ]);
  const last = frames.at(-1) as TranscriptionFrame;
  expect(last.text).toBe("What is the capital?");
  expect(last.finalized).toBeTruthy();
  expect(last.language).toBe(Language.EN);
});

test("test_final_transcript_is_interim_until_the_turn_completes", async () => {
  const connections = patchServer([
    JSON.stringify({ type: "transcript", transcript: "Berlin.", final: true }),
  ]);

  const frames = transcriptions(await transcribe(connections, metaService()));

  expect(frames.map((frame) => frame.constructor)).toEqual([InterimTranscriptionFrame]);
});

test("test_final_transcript_ends_the_turn_in_push_to_talk", async () => {
  const connections = patchServer([
    JSON.stringify({ type: "transcript", transcript: "Berlin.", final: true }),
  ]);
  const service = metaService({ mode: "PUSH_TO_TALK" });

  const frames = transcriptions(await transcribe(connections, service));

  expect(frames.map((frame) => frame.constructor)).toEqual([TranscriptionFrame]);
});

test("test_usage_is_reported_before_the_transcription_frame", async () => {
  const connections = patchServer([
    JSON.stringify({ type: "speechComplete", turnId: 1, transcript: "Berlin." }),
  ]);

  const frames = await transcribe(connections, metaService(), { usageMetrics: true });

  const events = frames
    .filter(
      (f) =>
        f instanceof TranscriptionFrame ||
        (f instanceof MetricsFrame && f.data.some((d) => d instanceof STTUsageMetricsData)),
    )
    .map((f) => (f instanceof MetricsFrame ? "usage" : "transcription"));
  expect(events.slice(0, 2)).toEqual(["usage", "transcription"]);
});

test("test_error_event_is_reported", async () => {
  const connections = patchServer([
    JSON.stringify({ type: "error", message: "backend failure", sessionId: "stream-123" }),
  ]);
  const audio = new UserAudioRawFrame({
    audio: new Uint8Array(320),
    sampleRate: 16000,
    numChannels: 1,
  });

  const [, up] = await run(metaService(), [audio, answered(connections)]);

  const errors = up.filter((f): f is ErrorFrame => f instanceof ErrorFrame);
  expect(errors.length).toBe(1);
  expect(errors[0]!.error).toContain("backend failure");
});

test("test_settings_change_reconnects", async () => {
  const connections = patchServer();
  const service = metaService();

  await run(service, [
    new STTUpdateSettingsFrame({
      delta: new MetaSTTService.Settings({ keywords: ["Pipecat"] }),
    }),
  ]);

  expect(service.settings.keywords).toEqual(["Pipecat"]);
  expect(connections.length).toBe(2);
  expect(connections[1]!.handshake().keywords).toEqual(["Pipecat"]);
});

/** A turn as Meta sends it in DIARIZATION mode, speaker event before speechEnd. */
function diarizedTurn(turnId: number, label: string, transcript: string): string[] {
  return [
    JSON.stringify({ type: "speechStart", turnId, audioProcessedMs: 0 }),
    JSON.stringify({ type: "transcript", transcript, final: false }),
    JSON.stringify({ type: "speaker", label, audioProcessedMs: 900 }),
    JSON.stringify({ type: "speechEnd", turnId, audioProcessedMs: 800 }),
    JSON.stringify({ type: "speechComplete", turnId, transcript }),
  ];
}

test("test_diarized_turns_carry_their_speaker", async () => {
  const connections = patchServer([
    ...diarizedTurn(0, "A", "My favorite fruit is the mango."),
    ...diarizedTurn(1, "B", "Mine is the banana."),
    ...diarizedTurn(2, "A", "I take the train."),
  ]);
  const service = metaService({
    mode: "DIARIZATION",
    speakerFormat: "[Speaker {speaker_number}] {text}",
  });

  const frames = transcriptions(await transcribe(connections, service));

  const finals = frames.filter((f) => f instanceof TranscriptionFrame);
  expect(finals.map((f) => [f.speaker.label, f.speaker.number, f.text])).toEqual([
    ["A", 1, "[Speaker 1] My favorite fruit is the mango."],
    ["B", 2, "[Speaker 2] Mine is the banana."],
    ["A", 1, "[Speaker 1] I take the train."],
  ]);
  expect(
    frames.filter((f) => f instanceof InterimTranscriptionFrame).every((f) => f.speaker == null),
  ).toBe(true);
});

test("test_speaker_belongs_to_the_turn_open_when_it_arrives", async () => {
  const connections = patchServer([
    JSON.stringify({ type: "speechStart", turnId: 0 }),
    JSON.stringify({ type: "speaker", label: "A" }),
    JSON.stringify({ type: "speechEnd", turnId: 0 }),
    // The next turn opens before the first one completes.
    JSON.stringify({ type: "speechStart", turnId: 1 }),
    JSON.stringify({ type: "speechComplete", turnId: 0, transcript: "Hello." }),
    JSON.stringify({ type: "speaker", label: "B" }),
    JSON.stringify({ type: "speechComplete", turnId: 1, transcript: "Hi." }),
  ]);
  const service = metaService({ mode: "DIARIZATION" });

  const frames = transcriptions(await transcribe(connections, service));

  expect(frames.map((f) => [f.speaker.label, f.text])).toEqual([
    ["A", "Hello."],
    ["B", "Hi."],
  ]);
});

test("test_turn_with_several_speakers_is_not_labelled", async () => {
  const connections = patchServer([
    JSON.stringify({ type: "speechStart", turnId: 0 }),
    JSON.stringify({ type: "speaker", label: "A" }),
    JSON.stringify({ type: "speaker", label: "B" }),
    JSON.stringify({ type: "speechComplete", turnId: 0, transcript: "Hello. Hi." }),
  ]);
  const service = metaService({ mode: "DIARIZATION" });

  const frames = transcriptions(await transcribe(connections, service));

  expect(frames.length).toBe(1);
  expect(frames[0].speaker).toBeNull();
  expect(frames[0].text).toBe("Hello. Hi.");
});

test("test_speaker_format_change_does_not_reconnect", async () => {
  const connections = patchServer();
  const service = metaService({ speakerFormat: "[{speaker}] {text}" });

  await run(service, [
    new STTUpdateSettingsFrame({
      delta: new MetaSTTService.Settings({ speakerFormat: "{speaker}: {text}" }),
    }),
  ]);

  expect(service.settings.speakerFormat).toBe("{speaker}: {text}");
  expect(connections.length).toBe(1);
  expect(connections[0]!.sent[0] as string).not.toContain("speaker_format");
});

test("test_disconnect_half_closes_the_input_stream", async () => {
  const connections = patchServer();

  await run(metaService(), []);

  expect(JSON.parse(connections[0]!.sent.at(-1) as string)).toEqual({ type: "endStream" });
  expect(connections[0]!.closed).toBe(true);
});
