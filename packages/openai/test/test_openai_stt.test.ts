// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_openai_stt.py

import { expect, test } from "bun:test";

import {
  InputAudioRawFrame,
  MetricsFrame,
  TranscriptionFrame,
  TranscriptionSpeaker,
  UserAudioRawFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import { STTUsageMetricsData } from "@pipedog/core/metrics/metrics";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { runTest } from "@pipedog/core/tests/utils";
import { ExternalUserTurnStrategies } from "@pipedog/core/turns/user_turn_strategies";

import { OpenAIRealtimeSTTService, OpenAISTTService } from "../src/stt.ts";

const SAMPLE_RATE = 16000;

/** Stands in for `AsyncOpenAI`: records each transcription request. */
class FakeOpenAIClient {
  requests: Record<string, any>[] = [];
  response: unknown = { text: "hello world" };
  audio = { transcriptions: { create: this.create.bind(this) } };

  async create(kwargs: Record<string, any>): Promise<unknown> {
    this.requests.push(kwargs);
    return this.response;
  }
}

/** Swap the service's SDK client for the fake (upstream patches `AsyncOpenAI`). */
function openaiClient(service: OpenAISTTService, client: FakeOpenAIClient): void {
  (service as unknown as { _client: FakeOpenAIClient })._client = client;
}

/** The transcriptions the service yields for one audio segment. */
async function transcribe(
  service: OpenAISTTService,
  audio: Uint8Array = new Uint8Array([0x01, 0x02]),
): Promise<TranscriptionFrame[]> {
  const out: TranscriptionFrame[] = [];
  for await (const f of service.runStt(audio)) {
    if (f instanceof TranscriptionFrame) out.push(f);
  }
  return out;
}

test("test_segment_emits_usage_and_transcription", async () => {
  const client = new FakeOpenAIClient();
  // No trailing padding, so usage equals the buffered audio.
  const service = new OpenAISTTService({ apiKey: "test-key", trailingSilenceSecs: 0 });
  openaiClient(service, client);

  // 1s of 16-bit mono audio: each sample is the bytes 0x01 0x02.
  const pcm = new Uint8Array(SAMPLE_RATE * 2);
  for (let i = 0; i < pcm.length; i += 2) {
    pcm[i] = 0x01;
    pcm[i + 1] = 0x02;
  }

  const [receivedDown] = await runTest(service, {
    framesToSend: [
      new VADUserStartedSpeakingFrame(),
      new InputAudioRawFrame({ audio: pcm, sampleRate: SAMPLE_RATE, numChannels: 1 }),
      new VADUserStoppedSpeakingFrame(),
    ],
    pipelineParams: new PipelineParams({ enableUsageMetrics: true }),
  });

  const transcripts = receivedDown.filter(
    (f): f is TranscriptionFrame => f instanceof TranscriptionFrame,
  );
  expect(transcripts.length).toBe(1);
  expect(transcripts[0].text).toBe("hello world");
  expect(transcripts[0].finalized).toBe(true);

  const usageIndexes: number[] = [];
  receivedDown.forEach((f, i) => {
    if (f instanceof MetricsFrame && f.data.some((d) => d instanceof STTUsageMetricsData)) {
      usageIndexes.push(i);
    }
  });
  expect(usageIndexes.length).toBe(1);
  const usageFrame = receivedDown[usageIndexes[0]] as MetricsFrame;
  const usage = usageFrame.data.find(
    (d) => d instanceof STTUsageMetricsData,
  ) as STTUsageMetricsData;
  // pytest.approx: relative tolerance of 1e-6.
  const expectedSeconds = pcm.length / (SAMPLE_RATE * 2);
  expect(Math.abs(usage.value.audioSeconds - expectedSeconds)).toBeLessThanOrEqual(
    1e-6 * Math.abs(expectedSeconds),
  );

  // Usage precedes the transcript so tracing attaches it to the span the
  // finalized TranscriptionFrame closes.
  expect(usageIndexes[0]).toBeLessThan(receivedDown.indexOf(transcripts[0]));
});

test("test_openai_realtime_should_interrupt_rides_on_recommended_strategies", () => {
  // should_interrupt configures the strategies the service recommends via its
  // metadata frame; the service never broadcasts the interruption itself.
  for (const shouldInterrupt of [true, false]) {
    const service = new OpenAIRealtimeSTTService({
      apiKey: "test-key",
      turnDetection: { type: "server_vad" },
      shouldInterrupt,
    });
    const strategies = service.serviceMetadataFrame().userTurnStrategies;
    expect(strategies).toBeInstanceOf(ExternalUserTurnStrategies);
    expect((strategies as ExternalUserTurnStrategies).enableInterruptions).toBe(shouldInterrupt);
  }
});

test("test_openai_realtime_server_defaults_recommend_strategies", () => {
  // `turnDetection: null` omits the field, so the session's own default stands.
  // That default detects turns, so the recommendation applies just as it does
  // for an explicit configuration.
  const service = new OpenAIRealtimeSTTService({ apiKey: "test-key", turnDetection: null });
  const strategies = service.serviceMetadataFrame().userTurnStrategies;
  expect(strategies).toBeInstanceOf(ExternalUserTurnStrategies);
});

test("test_openai_realtime_local_vad_mode_recommends_no_strategies", () => {
  // With turn detection off the server reports no boundaries to propose.
  const service = new OpenAIRealtimeSTTService({ apiKey: "test-key" });
  expect(service.serviceMetadataFrame().userTurnStrategies).toBeNull();
});

// Probability metrics are requested in the form each model family accepts.
const probMetricsCases: [string, Record<string, unknown>][] = [
  ["gpt-transcribe", { response_format: "json", include: ["logprobs"] }],
  ["whisper-1", { response_format: "verbose_json" }],
  ["gpt-4o-transcribe-diarize", { response_format: "diarized_json" }],
];

for (const [model, expected] of probMetricsCases) {
  test(`test_prob_metrics_request_shape[${model}]`, async () => {
    // Probability metrics are requested in the form each model family accepts.
    const client = new FakeOpenAIClient();
    const service = new OpenAISTTService({
      apiKey: "test-key",
      settings: new OpenAISTTService.Settings({ model }),
      includeProbMetrics: true,
    });
    openaiClient(service, client);

    await transcribe(service);

    expect(client.requests.length).toBe(1);
    const captured = client.requests[0];
    expect(captured.model).toBe(model);
    const picked: Record<string, unknown> = {};
    for (const k of ["response_format", "include"]) {
      if (k in captured) picked[k] = captured[k];
    }
    expect(picked).toEqual(expected);
  });
}

test("test_diarization_model_requests_speaker_segments", async () => {
  const client = new FakeOpenAIClient();
  const service = new OpenAISTTService({
    apiKey: "test-key",
    settings: new OpenAISTTService.Settings({ model: "gpt-4o-transcribe-diarize" }),
  });
  openaiClient(service, client);

  await transcribe(service);

  expect(client.requests.length).toBe(1);
  const captured = client.requests[0];
  expect(captured.response_format).toBe("diarized_json");
  expect(captured.chunking_strategy).toBe("auto");
});

function diarized(text: string, segments: [string, string][]): unknown {
  return {
    duration: 1.0,
    task: "transcribe",
    text,
    segments: segments.map(([segmentText, speaker], index) => ({
      id: String(index),
      type: "transcript.text.segment",
      start: 0.0,
      end: 0.5,
      text: segmentText,
      speaker,
    })),
  };
}

test("test_diarized_response_emits_one_frame_per_speaker_run", async () => {
  const client = new FakeOpenAIClient();
  const service = new OpenAISTTService({
    apiKey: "test-key",
    settings: new OpenAISTTService.Settings({
      model: "gpt-4o-transcribe-diarize",
      speakerFormat: "{speaker}: {text}",
    }),
  });
  openaiClient(service, client);
  client.response = diarized("Hi there. How are you? Fine.", [
    [" Hi there.", "A"],
    [" How are you?", "A"],
    [" Fine.", "B"],
  ]);

  const [receivedDown] = await runTest(service, {
    framesToSend: [
      new VADUserStartedSpeakingFrame(),
      new UserAudioRawFrame({
        audio: new Uint8Array(320).map((_, i) => (i % 2 === 0 ? 1 : 2)),
        sampleRate: SAMPLE_RATE,
        numChannels: 1,
        userId: "session-user",
      }),
      new VADUserStoppedSpeakingFrame(),
    ],
  });

  const frames = receivedDown.filter(
    (f): f is TranscriptionFrame => f instanceof TranscriptionFrame,
  );

  expect(frames.map((f) => [f.speaker, f.text])).toEqual([
    [new TranscriptionSpeaker({ label: "A", number: 1 }), "A: Hi there. How are you?"],
    [new TranscriptionSpeaker({ label: "B", number: 2 }), "B: Fine."],
  ]);
  expect(frames.every((f) => f.userId === "session-user")).toBe(true);
});

test("test_segments_without_speakers_are_not_split", async () => {
  // Whisper's verbose segments carry no speaker, so the result is one unlabelled frame.
  const client = new FakeOpenAIClient();
  const service = new OpenAISTTService({
    apiKey: "test-key",
    settings: new OpenAISTTService.Settings({ model: "whisper-1" }),
  });
  openaiClient(service, client);
  client.response = {
    text: "Hi there. Hello.",
    segments: [{ text: "Hi there." }, { text: "Hello." }],
  };

  const frames = await transcribe(service);

  expect(frames.map((f) => [f.speaker, f.text])).toEqual([[null, "Hi there. Hello."]]);
});
