// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_google_stt.py

/** Tests for Google STT streaming responses and adaptation handling. */

import { describe, expect, test } from "bun:test";
import { Event, sleep } from "@pipedog/asyncio";
import {
  ErrorFrame,
  type Frame,
  InputAudioRawFrame,
  InterimTranscriptionFrame,
  STTUpdateSettingsFrame,
  TranscriptionFrame,
  UserStoppedSpeakingFrame,
  VADUserStartedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import { FrameDirection } from "@pipedog/core/processors/frame_processor";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import {
  type GoogleSTTClient,
  GoogleSTTService,
  type GoogleSTTServiceOptions,
  type GoogleSTTStreamingCall,
  type SpeechAdaptation,
  type StreamingRecognizeRequest,
  type StreamingRecognizeResponse,
} from "../src/stt.ts";

type Any = any;

function response({
  transcript,
  isFinal,
}: {
  transcript: string;
  isFinal: boolean;
}): StreamingRecognizeResponse {
  return {
    results: [{ alternatives: [{ transcript }], isFinal }],
  };
}

/**
 * A StreamingRecognize call that records its config and audio.
 *
 * It answers each audio chunk with the client's `reply`, and once the
 * request stream half-closes, with the client's `onClose` before ending.
 */
class FakeStream implements GoogleSTTStreamingCall {
  client: FakeSpeechClient;
  config: Any = null;
  chunks = 0;
  #responses: (StreamingRecognizeResponse | null)[] = [];
  #waiter: Event | null = null;
  #cancelled = false;

  constructor(client: FakeSpeechClient) {
    this.client = client;
  }

  get codes(): string[] {
    if (this.config === null) throw new Error("no config");
    return [...this.config.languageCodes];
  }

  #put(item: StreamingRecognizeResponse | null): void {
    this.#responses.push(item);
    this.#waiter?.set();
  }

  write(request: StreamingRecognizeRequest): void {
    if (request.streamingConfig) {
      this.config = (request.streamingConfig as Any).config;
    } else if (request.audio?.length) {
      this.chunks += 1;
      for (const item of this.client.reply(this)) this.#put(item);
    }
  }

  end(): void {
    for (const item of this.client.onClose(this)) this.#put(item);
    this.#put(null);
  }

  cancel(): void {
    this.#cancelled = true;
    this.#waiter?.set();
  }

  [Symbol.asyncIterator](): AsyncIterator<StreamingRecognizeResponse> {
    return {
      next: async () => {
        while (this.#responses.length === 0) {
          if (this.#cancelled) return { done: true, value: undefined };
          this.#waiter = new Event();
          await this.#waiter.wait();
        }
        const item = this.#responses.shift() as StreamingRecognizeResponse | null;
        if (item === null) return { done: true, value: undefined };
        return { done: false, value: item };
      },
    };
  }
}

/** Stands in for the Speech client, recording each stream it opens. */
class FakeSpeechClient implements GoogleSTTClient {
  streams: FakeStream[] = [];
  reply: (stream: FakeStream) => StreamingRecognizeResponse[];
  onClose: (stream: FakeStream) => StreamingRecognizeResponse[];

  constructor({
    reply,
    onClose,
  }: {
    reply?: (stream: FakeStream) => StreamingRecognizeResponse[];
    onClose?: (stream: FakeStream) => StreamingRecognizeResponse[];
  } = {}) {
    this.reply = reply ?? (() => []);
    this.onClose = onClose ?? (() => []);
  }

  streamingRecognize(): GoogleSTTStreamingCall {
    const stream = new FakeStream(this);
    this.streams.push(stream);
    return stream;
  }

  async getProjectId(): Promise<string> {
    return "test-project";
  }
}

function makeService(
  client: FakeSpeechClient,
  options: Partial<GoogleSTTServiceOptions> = {},
  ServiceClass: typeof GoogleSTTService = GoogleSTTService,
): GoogleSTTService {
  return new ServiceClass({ sampleRate: 16000, ...options, client });
}

function audio(): InputAudioRawFrame {
  return new InputAudioRawFrame({
    audio: new Uint8Array([1, 2])
      .slice()
      .fill(0)
      .map((_, i) => (i === 0 ? 1 : 2)),
    sampleRate: 16000,
    numChannels: 1,
  });
}

function transcriptions(frames: Frame[]): Frame[] {
  return frames.filter(
    (f) => f instanceof InterimTranscriptionFrame || f instanceof TranscriptionFrame,
  );
}

test("test_google_final_result_emits_finalized_transcription_frame", async () => {
  const replies = [
    [response({ transcript: "hel", isFinal: false })],
    [response({ transcript: "hello", isFinal: true })],
  ];
  const client = new FakeSpeechClient({ reply: (stream) => replies[stream.chunks - 1] as Any });

  const [downstream] = await runTest(makeService(client), {
    framesToSend: [
      audio(),
      new SleepFrame({ sleep: 0.05 }),
      audio(),
      new SleepFrame({ sleep: 0.05 }),
    ],
  });

  const frames = transcriptions(downstream);
  expect(frames[0]).toBeInstanceOf(InterimTranscriptionFrame);
  expect(frames[1]).toBeInstanceOf(TranscriptionFrame);
  expect((frames[1] as TranscriptionFrame).text).toBe("hello");
  expect((frames[1] as TranscriptionFrame).finalized).toBe(true);
  expect((frames[1] as TranscriptionFrame).language).toBe(Language.EN_US);
});

test("test_google_results_past_the_streaming_limit_reach_the_pipeline", async () => {
  // Everything Google delivers is pushed, including past the streaming limit.
  //
  // The final is produced by the request stream half-closing at the limit, so it
  // arrives after the limit and behind any interim still in flight.
  const onClose = (stream: FakeStream): StreamingRecognizeResponse[] => {
    if (stream !== client.streams[0]) return [];
    return [
      response({ transcript: "hel", isFinal: false }),
      response({ transcript: "hello there", isFinal: true }),
    ];
  };
  const client = new FakeSpeechClient({ onClose });

  // `patch.object(GoogleSTTService, "STREAMING_LIMIT", 200)`: a subclass override.
  class ShortLimitService extends GoogleSTTService {
    static override readonly STREAMING_LIMIT = 200;
  }

  const [downstream] = await runTest(makeService(client, {}, ShortLimitService), {
    framesToSend: [
      audio(),
      new SleepFrame({ sleep: 0.3 }),
      audio(),
      new SleepFrame({ sleep: 0.1 }),
    ],
  });

  const frames = transcriptions(downstream) as Any[];
  expect(frames.map((f) => f.text)).toEqual(["hel", "hello there"]);
  expect(frames[1].finalized).toBe(true);
});

test("test_adaptation_accepts_native_message", () => {
  // `cloud_speech.SpeechAdaptation()`: messages are plain objects in this port.
  const adaptation: SpeechAdaptation = {};

  const service = makeService(new FakeSpeechClient(), {
    settings: new GoogleSTTService.Settings({ adaptation }),
  });

  expect(service.settings.adaptation).toBe(adaptation);
});

/** The adaptation a service keeps after normalizing the given setting. */
function adaptationFor(adaptation: SpeechAdaptation): Any {
  const service = makeService(new FakeSpeechClient(), {
    settings: new GoogleSTTService.Settings({ adaptation }),
  });
  return service.settings.adaptation;
}

test("test_adaptation_accepts_single_phrase_set_string", () => {
  const phraseSet = "projects/test/locations/global/phraseSets/support-terms";

  const normalized = adaptationFor({ phrase_sets: phraseSet });

  expect(normalized.phrase_sets.length).toBe(1);
  expect(normalized.phrase_sets[0].phrase_set).toBe(phraseSet);
});

test("test_adaptation_accepts_single_inline_phrase_set", () => {
  const normalized = adaptationFor({ phrase_sets: { phrases: [{ value: "pipecat" }] } });

  expect(normalized.phrase_sets.length).toBe(1);
  expect(normalized.phrase_sets[0].inline_phrase_set.phrases[0].value).toBe("pipecat");
});

test("test_adaptation_converts_string_and_inline_phrase_sets", () => {
  const normalized = adaptationFor({
    phrase_sets: [
      "projects/test/locations/global/phraseSets/catalog",
      {
        phrases: [{ value: "pipecat", boost: 15.0 }, { value: "voice pipeline" }],
      },
    ],
  });

  expect(normalized.phrase_sets[0].phrase_set).toBe(
    "projects/test/locations/global/phraseSets/catalog",
  );
  expect(normalized.phrase_sets[1].inline_phrase_set.phrases[0].value).toBe("pipecat");
  expect(normalized.phrase_sets[1].inline_phrase_set.phrases[0].boost).toBe(15.0);
  expect(normalized.phrase_sets[1].inline_phrase_set.phrases[1].value).toBe("voice pipeline");
});

test("test_adaptation_rejects_invalid_phrase_set_entries", () => {
  // upstream: ValueError
  expect(() => adaptationFor({ phrase_sets: [123] })).toThrow(
    /Invalid Google SpeechAdaptation phrase_set entry/,
  );
});

test("test_google_stt_rejects_invalid_adaptation_during_initialization", () => {
  const settings = new GoogleSTTService.Settings({
    adaptation: { phrase_sets: [{ phrases: ["hello"] }] },
  });

  let error: unknown;
  try {
    new GoogleSTTService({ settings, client: new FakeSpeechClient() });
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(TypeError);
  expect((error as Error).message).toMatch(/expected.*Phrase.*got.*str/);
});

test("test_google_stt_rejects_invalid_runtime_adaptation_before_commit", async () => {
  const service = makeService(new FakeSpeechClient());
  const delta = new GoogleSTTService.Settings({
    adaptation: { phrase_sets: [{ phrases: ["hello"] }] },
  });

  const [, upstream] = await runTest(service, {
    framesToSend: [new STTUpdateSettingsFrame({ delta }), new SleepFrame({ sleep: 0.05 })],
  });

  expect(upstream.some((f) => f instanceof ErrorFrame)).toBe(true);
  expect(service.settings.adaptation).toBeNull();
});

/** Open a stream and return the recognition config it was opened with. */
async function connectedRecognitionConfig(
  adaptation: SpeechAdaptation | null,
  model = "latest_long",
  denoiserConfig: Record<string, unknown> | null = null,
  encoding = "LINEAR16",
): Promise<Any> {
  const client = new FakeSpeechClient();
  const settings = new GoogleSTTService.Settings({
    model,
    denoiserConfig,
    enableAutomaticPunctuation: true,
    enableSpokenPunctuation: false,
    enableSpokenEmojis: false,
    profanityFilter: false,
    enableWordTimeOffsets: false,
    enableWordConfidence: false,
    enableInterimResults: true,
    enableVoiceActivityEvents: false,
    adaptation,
  });
  const service = makeService(client, { settings, encoding });

  await runTest(service, { framesToSend: [audio(), new SleepFrame({ sleep: 0.05 })] });

  const config = (client.streams[0] as FakeStream).config;
  expect(config).not.toBeNull();
  return config;
}

describe("test_google_connect_sends_adaptation_for_supporting_models", () => {
  for (const model of ["latest_long", "short", "chirp_2", "telephony_short"]) {
    test(`test_google_connect_sends_adaptation_for_supporting_models[${model}]`, async () => {
      const phraseSet = "projects/test/locations/global/phraseSets/catalog";

      const config = await connectedRecognitionConfig({ phrase_sets: [phraseSet] }, model);

      expect(config.model).toBe(model);
      expect(config.adaptation.phraseSets[0].phraseSet).toBe(phraseSet);
    });
  }
});

describe("test_google_connect_omits_adaptation_for_the_telephony_model", () => {
  for (const model of ["telephony", "TELEPHONY"]) {
    test(`test_google_connect_omits_adaptation_for_the_telephony_model[${model}]`, async () => {
      const phraseSet = "projects/test/locations/global/phraseSets/catalog";

      const config = await connectedRecognitionConfig({ phrase_sets: [phraseSet] }, model);

      expect("adaptation" in config).toBe(false);
    });
  }
});

test("test_google_connect_sends_the_configured_encoding", async () => {
  const config = await connectedRecognitionConfig(null, "latest_long", null, "MULAW");

  expect(config.explicitDecodingConfig.encoding).toBe("MULAW");
});

test("test_google_stt_rejects_an_unknown_encoding", () => {
  expect(() => new GoogleSTTService({ encoding: "mulaw" })).toThrow(
    "Unsupported Google STT audio encoding: 'mulaw'",
  );
});

test("test_google_connect_sends_denoiser_config", async () => {
  const config = await connectedRecognitionConfig(null, "chirp_3", { denoise_audio: true });

  expect(config.denoiserConfig.denoiseAudio).toBe(true);
});

test("test_google_connect_leaves_denoiser_config_unset_when_not_configured", async () => {
  const config = await connectedRecognitionConfig(null);

  expect("denoiserConfig" in config).toBe(false);
});

test("test_google_connect_leaves_adaptation_unset_when_not_configured", async () => {
  const config = await connectedRecognitionConfig(null);

  expect("adaptation" in config).toBe(false);
});

test("test_google_stt_defers_settings_reconnect_until_user_stops_speaking", async () => {
  const client = new FakeSpeechClient();
  const service = makeService(client);

  await runTest(service, {
    framesToSend: [
      new VADUserStartedSpeakingFrame({ startSecs: 0.2 }),
      audio(),
      new SleepFrame({ sleep: 0.05 }),
      new STTUpdateSettingsFrame({
        delta: new GoogleSTTService.Settings({ languages: [Language.ES_ES] }),
      }),
      new SleepFrame({ sleep: 0.05 }),
      audio(),
      new SleepFrame({ sleep: 0.05 }),
      new UserStoppedSpeakingFrame(),
      new SleepFrame({ sleep: 0.05 }),
      audio(),
      new SleepFrame({ sleep: 0.05 }),
    ],
  });

  expect(service.settings.languages).toEqual([Language.ES_ES]);
  expect(client.streams.map((s) => s.codes)).toEqual([["en-US"], ["es-ES"]]);
  expect(client.streams.map((s) => s.chunks)).toEqual([2, 1]);
});

test("test_google_stt_does_not_reconnect_once_the_stream_is_gone", async () => {
  const client = new FakeSpeechClient();
  const service = makeService(client);

  await runTest(service, { framesToSend: [audio(), new SleepFrame({ sleep: 0.05 })] });
  expect(client.streams.length).toBe(1);

  // The service is stopped: a settings change must not bring a stream back.
  await service.processFrame(
    new STTUpdateSettingsFrame({
      delta: new GoogleSTTService.Settings({ languages: [Language.ES_ES] }),
    }),
    FrameDirection.DOWNSTREAM,
  );
  await service.processFrame(audio(), FrameDirection.DOWNSTREAM);
  await sleep(0.05);

  expect(client.streams.length).toBe(1);
});

test("test_google_stt_keeps_the_utterance_on_one_stream_across_a_settings_update", async () => {
  // A mid-turn settings update must not split the turn or relabel its transcript.
  const reply = (stream: FakeStream) => [
    response({ transcript: `chunk-${stream.chunks}`, isFinal: stream.chunks === 10 }),
  ];
  const client = new FakeSpeechClient({ reply });
  const service = makeService(client);

  const frames: Frame[] = [
    new SleepFrame({ sleep: 0.05 }),
    new VADUserStartedSpeakingFrame({ startSecs: 0.2 }),
  ];
  for (let i = 0; i < 5; i++) frames.push(audio(), new SleepFrame({ sleep: 0.01 }));
  frames.push(
    new STTUpdateSettingsFrame({
      delta: new GoogleSTTService.Settings({ languages: [Language.ES_ES] }),
    }),
    new SleepFrame({ sleep: 0.02 }),
  );
  for (let i = 0; i < 5; i++) frames.push(audio(), new SleepFrame({ sleep: 0.01 }));
  frames.push(
    new SleepFrame({ sleep: 0.1 }),
    new UserStoppedSpeakingFrame(),
    new SleepFrame({ sleep: 0.2 }),
  );

  const [downstream] = await runTest(service, { framesToSend: frames, sendEndFrame: true });

  expect(client.streams.length).toBe(1);
  expect((client.streams[0] as FakeStream).codes).toEqual(["en-US"]);
  expect((client.streams[0] as FakeStream).chunks).toBe(10);

  // Transcripts keep the language their own stream was opened with.
  const finals = downstream.filter((f) => f instanceof TranscriptionFrame) as TranscriptionFrame[];
  expect(finals.map((f) => f.text)).toEqual(["chunk-10"]);
  expect(new Set(finals.map((f) => f.language))).toEqual(new Set([Language.EN_US]));
  expect(
    new Set(
      downstream
        .filter((f) => f instanceof InterimTranscriptionFrame)
        .map((f) => (f as Any).language),
    ),
  ).toEqual(new Set([Language.EN_US]));
});
