// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_elevenlabs_stt.py

import { afterEach, describe, expect, mock, test } from "bun:test";
import { Event } from "@pipedog/asyncio";
import { createStreamResampler } from "@pipedog/core/audio/utils";
import {
  type Frame,
  InputAudioRawFrame,
  InterruptionFrame,
  STTUpdateSettingsFrame,
  TranscriptionFrame,
  TranscriptionSpeaker,
  UserAudioRawFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import * as websocketServiceModule from "@pipedog/core/services/websocket_service";
import {
  State,
  type WebsocketClientConnection,
  type WebsocketConnectOptions,
} from "@pipedog/core/services/websocket_service";
import { runTest, WaitUntilFrame } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import {
  CommitStrategy,
  ElevenLabsRealtimeSTTService,
  ElevenLabsSTTService,
  languageToElevenlabsLanguage,
} from "../src/stt.ts";

// Tests reach into protected members.
type Any = any;

// Snapshot before any test mocks the module: mock.module also changes the namespace object.
const originalWebsocketServiceModule = { ...websocketServiceModule };

afterEach(() => {
  mock.module("@pipedog/core/services/websocket_service", () => originalWebsocketServiceModule);
});

const COMMITTED_TEXT = "Hello. This is a test of the speech-to-text service.";

const PLAIN_COMMITTED_MESSAGE = {
  message_type: "committed_transcript",
  text: COMMITTED_TEXT,
};

const TIMESTAMPED_COMMITTED_MESSAGE = {
  message_type: "committed_transcript_with_timestamps",
  text: COMMITTED_TEXT,
  language_code: "en",
  words: [{ text: "Hello.", start: 0.0, end: 0.5, type: "word" }],
};

/** Python `urllib.parse.parse_qs`: each key maps to the list of its values. */
function parseQs(query: string): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const [key, value] of new URLSearchParams(query)) {
    if (value === "") {
      continue; // parse_qs drops blank values by default
    }
    result[key] ??= [];
    result[key].push(value);
  }
  return result;
}

/**
 * An ElevenLabs Realtime connection that records what is sent.
 *
 * The server messages it was given are delivered once the first audio chunk
 * arrives, and the iterator then parks until `close()`, so the receive loop
 * never reconnects on its own.
 */
class FakeWebsocket {
  url: URL;
  query: Record<string, string[]>;
  headers: Record<string, string>;
  state: State = State.OPEN;
  sent: Record<string, any>[] = [];
  #replies: Record<string, unknown>[];
  #incoming: (string | null)[] = [];
  #wake = new Event();
  #waiting = false;

  constructor(url: string, headers: Record<string, string>, replies: Record<string, unknown>[]) {
    this.url = new URL(url);
    this.query = parseQs(this.url.search.slice(1));
    this.headers = headers;
    this.#replies = replies;
  }

  /** Whether the service has handled every reply and waits for the next message. */
  get answered(): boolean {
    return this.#replies.length === 0 && this.#incoming.length === 0 && this.#waiting;
  }

  async send(message: string): Promise<void> {
    this.sent.push(JSON.parse(message));
    for (const reply of this.#replies) {
      this.#incoming.push(JSON.stringify(reply));
    }
    this.#replies = [];
    this.#wake.set();
  }

  async ping(): Promise<void> {}

  async close(): Promise<void> {
    this.state = State.CLOSED;
    this.#incoming.push(null);
    this.#wake.set();
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: async () => {
        this.#waiting = true;
        while (this.#incoming.length === 0) {
          this.#wake.clear();
          await this.#wake.wait();
        }
        this.#waiting = false;
        const message = this.#incoming.shift() as string | null;
        if (message === null) {
          return { done: true, value: undefined };
        }
        return { done: false, value: message };
      },
    };
  }
}

/** Answer each Realtime connection with a fake socket, returning the sockets opened. */
function _patchServer(replies: Record<string, unknown>[] = []): FakeWebsocket[] {
  const connections: FakeWebsocket[] = [];

  const fakeWebsocketConnect = async (
    url: string,
    options: WebsocketConnectOptions = {},
  ): Promise<WebsocketClientConnection> => {
    const connection = new FakeWebsocket(url, options.additionalHeaders ?? {}, [...replies]);
    connections.push(connection);
    return connection as unknown as WebsocketClientConnection;
  };

  mock.module("@pipedog/core/services/websocket_service", () => ({
    ...originalWebsocketServiceModule,
    websocketConnect: fakeWebsocketConnect,
  }));
  return connections;
}

async function _runRealtime(
  service: ElevenLabsRealtimeSTTService,
  frames: Frame[],
  options: { sampleRate?: number } = {},
): Promise<[Frame[], Frame[]]> {
  return await runTest(service, {
    framesToSend: frames,
    pipelineParams: new PipelineParams({
      audioInSampleRate: options.sampleRate ?? 16000,
      enableMetrics: false,
      enableUsageMetrics: false,
    }),
  });
}

/** Send audio so the server replies, and return the transcriptions the service pushed. */
async function _realtimeTranscriptions(
  service: ElevenLabsRealtimeSTTService,
  replies: Record<string, unknown>[],
): Promise<TranscriptionFrame[]> {
  const connections = _patchServer(replies);
  const audio = new UserAudioRawFrame({
    audio: new Uint8Array(320),
    sampleRate: 16000,
    numChannels: 1,
  });
  const answered = new WaitUntilFrame({
    condition: () => connections.length > 0 && connections[0]!.answered,
  });
  const [down] = await _runRealtime(service, [audio, answered]);
  return down.filter((f): f is TranscriptionFrame => f instanceof TranscriptionFrame);
}

interface Captured {
  headers: Record<string, string | null>;
  fields: [string, string][];
}

/** Run one speech segment through a fake batch speech-to-text endpoint. */
async function _transcribeSegment(
  response: Record<string, unknown>,
  captured: Captured,
  settings: ElevenLabsSTTService["settings"],
): Promise<TranscriptionFrame[]> {
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method !== "POST" || url.pathname !== "/v1/speech-to-text") {
        return new Response("not found", { status: 404 });
      }
      captured.headers = Object.fromEntries(request.headers);
      captured.fields = [];
      const form = await request.formData();
      for (const [name, value] of form) {
        if (name === "file") {
          await (value as Blob).arrayBuffer();
        } else {
          captured.fields.push([name, value as string]);
        }
      }
      return Response.json(response);
    },
  });

  try {
    const baseUrl = `http://${server.hostname}:${server.port}`;
    const service = new ElevenLabsSTTService({
      apiKey: "test-key",
      baseUrl,
      settings,
    });
    const [down] = await runTest(service, {
      framesToSend: [
        new VADUserStartedSpeakingFrame(),
        new UserAudioRawFrame({
          audio: new Uint8Array(3200),
          sampleRate: 16000,
          numChannels: 1,
          userId: "session-user",
        }),
        new VADUserStoppedSpeakingFrame(),
      ],
    });
    return down.filter((f): f is TranscriptionFrame => f instanceof TranscriptionFrame);
  } finally {
    server.stop(true);
  }
}

describe("test_elevenlabs_stt", () => {
  test("test_elevenlabs_stt_sends_keyterms_multipart_fields", async () => {
    const captured: Captured = { headers: {}, fields: [] };

    const frames = await _transcribeSegment(
      { text: "hello", language_code: "eng", words: [] },
      captured,
      new ElevenLabsSTTService.Settings({
        language: Language.EN,
        keyterms: ["Pipecat", "Scribe V2"],
      }),
    );

    expect(frames.map((f) => f.text)).toEqual(["hello"]);
    expect(captured.headers["xi-api-key"]).toEqual("test-key");
    expect(captured.fields).toContainEqual(["model_id", "scribe_v2"]);
    expect(captured.fields).toContainEqual(["language_code", "eng"]);
    expect(
      captured.fields.filter(([name]) => name === "keyterms").map(([, value]) => value),
    ).toEqual(["Pipecat", "Scribe V2"]);
  });

  test("test_elevenlabs_stt_diarized_segment_emits_one_frame_per_speaker_run", async () => {
    const captured: Captured = { headers: {}, fields: [] };

    const frames = await _transcribeSegment(
      {
        text: "Hi there. Hello.",
        language_code: "eng",
        words: [
          { text: "Hi", type: "word", speaker_id: "speaker_0" },
          { text: " ", type: "spacing" },
          { text: "there.", type: "word", speaker_id: "speaker_0" },
          { text: " ", type: "spacing" },
          { text: "Hello.", type: "word", speaker_id: "speaker_1" },
        ],
      },
      captured,
      new ElevenLabsSTTService.Settings({ diarize: true, speakerFormat: "{speaker}: {text}" }),
    );

    expect(captured.fields).toContainEqual(["diarize", "true"]);
    expect(frames.map((f) => [f.speaker, f.text])).toEqual([
      [new TranscriptionSpeaker({ label: "speaker_0", number: 1 }), "speaker_0: Hi there."],
      [new TranscriptionSpeaker({ label: "speaker_1", number: 2 }), "speaker_1: Hello."],
    ]);
    expect(frames.every((f) => f.userId === "session-user")).toBe(true);
  });

  test.each([
    ["VAD", CommitStrategy.VAD, "scribe_v2_realtime"],
    ["TURN_PREDICTION", CommitStrategy.TURN_PREDICTION, "scribe_v3_live"],
  ] as const)(
    "test_elevenlabs_realtime_websocket_url_includes_keyterms[%s-%s]",
    async (_name, strategy, model) => {
      const connections = _patchServer();
      const service = new ElevenLabsRealtimeSTTService({
        apiKey: "test-key",
        baseUrl: "example.test",
        commitStrategy: strategy,
        sampleRate: 16000,
        includeTimestamps: true,
        settings: new ElevenLabsRealtimeSTTService.Settings({
          model,
          language: Language.EN,
          keyterms: ["Pipecat", "Scribe V2"],
          vadThreshold: 0.7,
          secondaryLanguages: ["spa", "fra"],
        }),
      });

      await _runRealtime(service, []);

      const parsed = connections[0]!.url;
      const query = connections[0]!.query;
      expect(parsed.protocol).toEqual("wss:");
      expect(parsed.host).toEqual("example.test");
      expect(parsed.pathname).toEqual("/v1/speech-to-text/realtime");
      expect(query.model_id).toEqual([model]);
      expect(query.language_code).toEqual(["eng"]);
      expect(query.audio_format).toEqual(["pcm_16000"]);
      expect(query.commit_strategy).toEqual([strategy]);
      expect(query.include_timestamps).toEqual(["true"]);
      expect(query.vad_threshold).toEqual(["0.7"]);
      expect(query.keyterms).toEqual(["Pipecat", "Scribe V2"]);
      expect(query.secondary_languages).toEqual(["spa", "fra"]);
      expect(connections[0]!.headers).toEqual({ "xi-api-key": "test-key" });
    },
  );

  test.each([
    ["MANUAL", CommitStrategy.MANUAL, 1],
    ["VAD", CommitStrategy.VAD, 0],
    ["TURN_PREDICTION", CommitStrategy.TURN_PREDICTION, 0],
  ] as const)(
    "test_realtime_commit_strategy_preserves_interruption[%s-%s]",
    async (_name, strategy, expectedCommits) => {
      const connections = _patchServer();
      const service = new ElevenLabsRealtimeSTTService({
        apiKey: "test-key",
        commitStrategy: strategy,
        settings: new ElevenLabsRealtimeSTTService.Settings({ model: "scribe_v3_live" }),
      });

      const interruption = new InterruptionFrame();
      const vadStop = new VADUserStoppedSpeakingFrame();
      const [downstream] = await runTest(service, { framesToSend: [interruption, vadStop] });

      expect(downstream).toContain(interruption);
      expect(downstream).toContain(vadStop);
      expect(connections.length).toEqual(1);
      const commits = connections[0]!.sent.filter((message) => message.commit);
      expect(commits.length).toEqual(expectedCommits);
    },
  );

  test.each([[0.7], [0.95], [null]] as const)(
    "test_realtime_turn_prediction_threshold_and_silence_fallback[%s]",
    async (threshold) => {
      const connections = _patchServer();
      const service = new ElevenLabsRealtimeSTTService({
        apiKey: "test-key",
        commitStrategy: CommitStrategy.TURN_PREDICTION,
        settings: new ElevenLabsRealtimeSTTService.Settings({
          model: "scribe_v3_live",
          endOfTurnThreshold: threshold,
          vadSilenceThresholdSecs: 1.5,
        }),
      });

      await runTest(service, { framesToSend: [] });

      expect(connections.length).toEqual(1);
      const query = connections[0]!.query;
      expect(query.commit_strategy).toEqual(["turn_prediction"]);
      expect(query.vad_silence_threshold_secs).toEqual(["1.5"]);
      if (threshold === null) {
        expect("end_of_turn_threshold" in query).toBe(false);
      } else {
        expect(query.end_of_turn_threshold).toEqual([String(threshold)]);
      }
    },
  );

  test.each([
    ["MANUAL", CommitStrategy.MANUAL],
    ["VAD", CommitStrategy.VAD],
  ] as const)(
    "test_realtime_ignores_turn_prediction_threshold_in_other_modes[%s]",
    async (_name, strategy) => {
      const connections = _patchServer();
      const service = new ElevenLabsRealtimeSTTService({
        apiKey: "test-key",
        commitStrategy: strategy,
        settings: new ElevenLabsRealtimeSTTService.Settings({ endOfTurnThreshold: 0.7 }),
      });

      await runTest(service, { framesToSend: [] });

      expect(connections.length).toEqual(1);
      expect(connections[0]!.query.commit_strategy).toEqual([strategy]);
      expect("end_of_turn_threshold" in connections[0]!.query).toBe(false);
    },
  );

  test("test_realtime_turn_prediction_default_threshold_is_omitted", async () => {
    const connections = _patchServer();
    const service = new ElevenLabsRealtimeSTTService({
      apiKey: "test-key",
      commitStrategy: CommitStrategy.TURN_PREDICTION,
      settings: new ElevenLabsRealtimeSTTService.Settings({ model: "scribe_v3_live" }),
    });

    await runTest(service, { framesToSend: [] });

    expect(connections.length).toEqual(1);
    expect("end_of_turn_threshold" in connections[0]!.query).toBe(false);
    expect("vad_silence_threshold_secs" in connections[0]!.query).toBe(false);
  });

  test("test_realtime_threshold_update_reconnects_and_can_restore_provider_default", async () => {
    const connections = _patchServer();
    const service = new ElevenLabsRealtimeSTTService({
      apiKey: "test-key",
      commitStrategy: CommitStrategy.TURN_PREDICTION,
      settings: new ElevenLabsRealtimeSTTService.Settings({
        model: "scribe_v3_live",
        vadSilenceThresholdSecs: 1.5,
      }),
    });

    await runTest(service, {
      framesToSend: [
        new STTUpdateSettingsFrame({
          delta: new ElevenLabsRealtimeSTTService.Settings({ endOfTurnThreshold: 0.7 }),
        }),
        new STTUpdateSettingsFrame({
          delta: new ElevenLabsRealtimeSTTService.Settings({ endOfTurnThreshold: null }),
        }),
      ],
    });

    const queries = connections.map((connection) => connection.query);
    expect(queries.length).toEqual(3);
    expect("end_of_turn_threshold" in queries[0]!).toBe(false);
    expect(queries[1]!.end_of_turn_threshold).toEqual(["0.7"]);
    expect("end_of_turn_threshold" in queries[2]!).toBe(false);
    expect(queries.every((query) => query.vad_silence_threshold_secs?.[0] === "1.5")).toBe(true);
  });

  test.each([
    [Language.EN, "eng"],
    [Language.EN_US, "eng"],
    [Language.ES_MX, "spa"],
    [Language.YUE, "yue"],
  ])(
    "test_language_to_elevenlabs_language_resolves_regional_variants[%s-%s]",
    (language, expected) => {
      expect(languageToElevenlabsLanguage(language)).toEqual(expected);
    },
  );

  test("test_elevenlabs_realtime_converts_language_on_settings_update", async () => {
    const connections = _patchServer();
    const service: Any = new ElevenLabsRealtimeSTTService({
      apiKey: "test-key",
      settings: new ElevenLabsRealtimeSTTService.Settings({ language: Language.EN_US }),
    });
    expect(service.settings.language).toEqual("eng");

    await _runRealtime(service, [
      new STTUpdateSettingsFrame({
        delta: new ElevenLabsRealtimeSTTService.Settings({ language: Language.ES_MX }),
      }),
    ]);

    expect(service.settings.language).toEqual("spa");
    expect(connections.at(-1)!.query.language_code).toEqual(["spa"]);
  });

  test("test_elevenlabs_realtime_websocket_url_includes_filter_background_audio", async () => {
    const connections = _patchServer();
    // Background filtering applies under either commit strategy, unlike the VAD tuning params.
    const service = new ElevenLabsRealtimeSTTService({
      apiKey: "test-key",
      baseUrl: "example.test",
      commitStrategy: CommitStrategy.MANUAL,
      sampleRate: 16000,
      settings: new ElevenLabsRealtimeSTTService.Settings({ filterBackgroundAudio: true }),
    });

    await _runRealtime(service, []);

    const query = connections[0]!.query;
    expect(query.commit_strategy).toEqual(["manual"]);
    expect(query.filter_background_audio).toEqual(["true"]);
  });

  test("test_elevenlabs_realtime_websocket_url_omits_unset_filter_background_audio", async () => {
    const connections = _patchServer();
    const service = new ElevenLabsRealtimeSTTService({
      apiKey: "test-key",
      baseUrl: "example.test",
      sampleRate: 16000,
    });

    await _runRealtime(service, []);

    const query = connections[0]!.query;
    expect("filter_background_audio" in query).toBe(false);
    expect("secondary_languages" in query).toBe(false);
  });

  test("test_elevenlabs_realtime_language_detection_emits_single_final", async () => {
    // Language detection turns on the timestamped message, which alone carries language.
    const service = new ElevenLabsRealtimeSTTService({
      apiKey: "test-key",
      sampleRate: 16000,
      includeLanguageDetection: true,
    });

    // The server sends the timestamped message first in this configuration.
    const captured = await _realtimeTranscriptions(service, [
      TIMESTAMPED_COMMITTED_MESSAGE,
      PLAIN_COMMITTED_MESSAGE,
    ]);

    expect(captured.length).toEqual(1);
    expect(captured[0]!.text).toEqual(COMMITTED_TEXT);
    expect(captured[0]!.language).toEqual("en" as Language);
  });

  test("test_elevenlabs_realtime_timestamps_emits_single_final", async () => {
    const service = new ElevenLabsRealtimeSTTService({
      apiKey: "test-key",
      sampleRate: 16000,
      includeTimestamps: true,
    });

    const captured = await _realtimeTranscriptions(service, [
      PLAIN_COMMITTED_MESSAGE,
      TIMESTAMPED_COMMITTED_MESSAGE,
    ]);

    expect(captured.length).toEqual(1);
    expect(captured[0]!.text).toEqual(COMMITTED_TEXT);
  });

  test("test_elevenlabs_realtime_both_options_emit_single_final", async () => {
    const service = new ElevenLabsRealtimeSTTService({
      apiKey: "test-key",
      sampleRate: 16000,
      includeTimestamps: true,
      includeLanguageDetection: true,
    });

    const captured = await _realtimeTranscriptions(service, [
      PLAIN_COMMITTED_MESSAGE,
      TIMESTAMPED_COMMITTED_MESSAGE,
    ]);

    expect(captured.length).toEqual(1);
    expect(captured[0]!.language).toEqual("en" as Language);
  });

  test.each([
    ["MANUAL", CommitStrategy.MANUAL, true],
    ["TURN_PREDICTION", CommitStrategy.TURN_PREDICTION, false],
  ] as const)(
    "test_elevenlabs_realtime_plain_committed_emitted_without_options[%s-%s]",
    async (_name, strategy, finalized) => {
      // Without either option the server sends only the plain message, so it must be emitted.
      const service = new ElevenLabsRealtimeSTTService({
        apiKey: "test-key",
        sampleRate: 16000,
        commitStrategy: strategy,
        settings: new ElevenLabsRealtimeSTTService.Settings({ model: "scribe_v3_live" }),
      });

      const captured = await _realtimeTranscriptions(service, [PLAIN_COMMITTED_MESSAGE]);

      expect(captured.length).toEqual(1);
      expect(captured[0]!.text).toEqual(COMMITTED_TEXT);
      expect(captured[0]!.language).toBeNull();
      expect(captured[0]!.finalized).toBe(finalized);
    },
  );

  test("test_realtime_audio_at_a_rate_elevenlabs_does_not_take_is_sent_at_16_khz", async () => {
    const connections = _patchServer();
    const samples = new Int16Array(3200);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = Math.trunc(Math.sin(2 * Math.PI * 220 * (i / 32000)) * 8000);
    }
    const audio = new Uint8Array(samples.buffer);
    const frame = new InputAudioRawFrame({ audio, sampleRate: 32000, numChannels: 1 });

    await _runRealtime(new ElevenLabsRealtimeSTTService({ apiKey: "test-key" }), [frame], {
      sampleRate: 32000,
    });

    const message = connections[0]!.sent[0]!;
    expect(connections[0]!.query.audio_format).toEqual(["pcm_16000"]);
    expect(message.sample_rate).toEqual(16000);
    const expected = await createStreamResampler().resample(audio, 32000, 16000);
    expect(new Uint8Array(Buffer.from(message.audio_base_64, "base64"))).toEqual(expected);
  });
});
