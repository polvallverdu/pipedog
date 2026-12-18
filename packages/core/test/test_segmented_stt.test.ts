// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_segmented_stt.py

import { expect, test } from "bun:test";

import { sleep, waitFor } from "@pipedog/asyncio";

import {
  type Frame,
  InputAudioRawFrame,
  MetricsFrame,
  STTMuteFrame,
  TranscriptionFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "../src/frames/frames.ts";
import { STTUsageMetricsData } from "../src/metrics/metrics.ts";
import { Pipeline } from "../src/pipeline/pipeline.ts";
import { PipelineParams, PipelineWorker } from "../src/pipeline/worker.ts";
import { FrameProcessor, type FrameProcessorSetup } from "../src/processors/frame_processor.ts";
import {
  SegmentedSTTService,
  type SegmentedSTTServiceOptions,
} from "../src/services/stt_service.ts";
import { runTest, SleepFrame } from "../src/tests/utils.ts";
import { TaskManager } from "../src/utils/asyncio/task_manager.ts";
import { WorkerParams } from "../src/workers/base_worker.ts";

const SAMPLE_RATE = 16000;

/** Equivalent of `bytes(range(0, 240)) * 4` in Python. */
function makePcm(): Uint8Array {
  const out = new Uint8Array(240 * 4);
  for (let r = 0; r < 4; r++) for (let i = 0; i < 240; i++) out[r * 240 + i] = i;
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

// Distinct, non-zero 16-bit samples so a misread WAV header would be obvious.
const PCM = makePcm(); // 960 bytes, even length
// What the default trailingSilenceSecs (0.5 s) appends, as 16-bit mono PCM.
const DEFAULT_SILENCE = new Uint8Array(Math.trunc(SAMPLE_RATE * 0.5) * 2);

interface CapturingOptions extends SegmentedSTTServiceOptions {
  wantsWav?: boolean | null;
  segmentSampleRate?: number | null;
  transcribeSecs?: number;
}

/**
 * Build a SegmentedSTTService that captures the bytes handed to runStt().
 *
 * Defined as a factory (not a module-level class) so this concrete subclass
 * isn't picked up by the service-discovery scan in test_service_init, which
 * would try to construct it and fail on its (intentionally minimal) settings.
 *
 * @param options.wantsWav If null, inherit the base default; otherwise force
 *   the `wantsWavSegments` contract to this value.
 * @param options.segmentSampleRate If null, inherit the base default;
 *   otherwise force `segmentSampleRate` to this value.
 * @param options.transcribeSecs When set, `runStt` takes this long and then
 *   yields a `TranscriptionFrame` naming the segment ("segment 1", ...).
 */
function makeCapturingService(options: CapturingOptions = {}) {
  const { wantsWav = null, segmentSampleRate = null, transcribeSecs = 0.0, ...kwargs } = options;

  class _CapturingSegmentedSTTService extends SegmentedSTTService {
    captured: Uint8Array[] = [];

    constructor(opts: SegmentedSTTServiceOptions) {
      super({ ...opts, sampleRate: SAMPLE_RATE });
    }

    override canGenerateMetrics(): boolean {
      return true;
    }

    async *runStt(audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
      this.captured.push(audio);
      if (transcribeSecs) {
        await sleep(transcribeSecs);
        yield new TranscriptionFrame({
          text: `segment ${this.captured.length}`,
          userId: "",
          timestamp: "",
        });
      }
    }
  }

  if (wantsWav !== null) {
    Object.defineProperty(_CapturingSegmentedSTTService.prototype, "wantsWavSegments", {
      get: () => wantsWav,
      configurable: true,
    });
  }
  if (segmentSampleRate !== null) {
    Object.defineProperty(_CapturingSegmentedSTTService.prototype, "segmentSampleRate", {
      get: () => segmentSampleRate,
      configurable: true,
    });
  }

  return new _CapturingSegmentedSTTService(kwargs);
}

function segmentFrames(): Frame[] {
  return [
    new VADUserStartedSpeakingFrame(),
    new InputAudioRawFrame({ audio: PCM, sampleRate: SAMPLE_RATE, numChannels: 1 }),
    new VADUserStoppedSpeakingFrame(),
  ];
}

async function driveOneSegment(service: SegmentedSTTService): Promise<void> {
  await runTest(service, { framesToSend: segmentFrames() });
}

/** Drive one segment with usage metrics on and return the reported audio seconds. */
async function driveOneSegmentWithUsage(service: SegmentedSTTService): Promise<number> {
  const [receivedDown] = await runTest(service, {
    framesToSend: segmentFrames(),
    pipelineParams: new PipelineParams({ enableUsageMetrics: true }),
  });
  const usageData: STTUsageMetricsData[] = [];
  for (const f of receivedDown) {
    if (f instanceof MetricsFrame) {
      for (const d of f.data) {
        if (d instanceof STTUsageMetricsData) usageData.push(d);
      }
    }
  }
  expect(usageData.length).toBe(1);
  return usageData[0]!.value.audioSeconds;
}

interface WavInfo {
  framerate: number;
  sampwidth: number;
  nchannels: number;
  frames: Uint8Array;
}

/** Minimal equivalent of Python's `wave` reader. */
function readWav(audio: Uint8Array): WavInfo {
  const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
  const ascii = (off: number, len: number) =>
    String.fromCharCode(...audio.subarray(off, off + len));
  expect(ascii(0, 4)).toBe("RIFF");
  expect(ascii(8, 4)).toBe("WAVE");
  let offset = 12;
  let fmt: Omit<WavInfo, "frames"> | null = null;
  while (offset + 8 <= audio.length) {
    const id = ascii(offset, 4);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt ") {
      expect(view.getUint16(body, true)).toBe(1); // PCM
      fmt = {
        nchannels: view.getUint16(body + 2, true),
        framerate: view.getUint32(body + 4, true),
        sampwidth: view.getUint16(body + 14, true) / 8,
      };
    } else if (id === "data") {
      expect(fmt).not.toBeNull();
      return { ...fmt!, frames: audio.subarray(body, body + size) };
    }
    offset = body + size + (size % 2);
  }
  throw new Error("no data chunk in WAV");
}

function wavFrames(audio: Uint8Array): Uint8Array {
  const wav = readWav(audio);
  expect(wav.framerate).toBe(SAMPLE_RATE);
  expect(wav.sampwidth).toBe(2);
  expect(wav.nchannels).toBe(1);
  return wav.frames;
}

test("test_audio_keeps_flowing_while_a_segment_is_transcribed", async () => {
  // A streaming STT never holds the audio path while a transcript is pending;
  // neither does a segmented one: audio sent after the VAD stop reaches
  // downstream before the segment's transcript does.
  const service = makeCapturingService({ transcribeSecs: 0.2, trailingSilenceSecs: 0 });
  const afterStop = Array.from(
    { length: 3 },
    () => new InputAudioRawFrame({ audio: PCM, sampleRate: SAMPLE_RATE, numChannels: 1 }),
  );

  const [receivedDown] = await runTest(service, {
    framesToSend: [...segmentFrames(), ...afterStop],
  });

  const kinds = receivedDown.map((f) => f.constructor);
  const transcriptAt = kinds.indexOf(TranscriptionFrame);
  expect(transcriptAt).toBeGreaterThanOrEqual(0);
  const audioAt = kinds.flatMap((k, i) => (k === InputAudioRawFrame ? [i] : []));
  expect(audioAt.length).toBe(4);
  expect(audioAt.every((i) => i < transcriptAt)).toBe(true);
});

test("test_segments_are_transcribed_in_order_and_flushed_on_stop", async () => {
  const service = makeCapturingService({ transcribeSecs: 0.05, trailingSilenceSecs: 0 });

  const [receivedDown] = await runTest(service, {
    framesToSend: [...segmentFrames(), ...segmentFrames(), ...segmentFrames()],
  });

  const transcripts = receivedDown
    .filter((f): f is TranscriptionFrame => f instanceof TranscriptionFrame)
    .map((f) => f.text);
  expect(transcripts).toEqual(["segment 1", "segment 2", "segment 3"]);
});

test("test_cleanup_stops_the_transcription_task", async () => {
  // A processor after the service times out setting up, so the pipeline that
  // the service already started in is only cleaned up: no EndFrame or
  // CancelFrame ever reaches it.
  class _BlockedSetup extends FrameProcessor {
    override async setup(setup: FrameProcessorSetup): Promise<void> {
      await super.setup(setup);
      await sleep(30);
    }
  }

  const taskManager = new TaskManager();
  const worker = new PipelineWorker(new Pipeline([makeCapturingService(), new _BlockedSetup()]), {
    setupTimeoutSecs: 0.2,
  });

  await waitFor(worker.run(new WorkerParams({ taskManager })), 5.0);

  expect(taskManager.currentTasks().length).toBe(0);
});

test("test_a_transcript_is_finalized_when_its_segment_is_the_latest", async () => {
  const service = makeCapturingService({ transcribeSecs: 0.05, trailingSilenceSecs: 0 });

  const [receivedDown] = await runTest(service, { framesToSend: segmentFrames() });

  const transcripts = receivedDown.filter(
    (f): f is TranscriptionFrame => f instanceof TranscriptionFrame,
  );
  expect(transcripts.length).toBe(1);
  expect(transcripts[0]!.finalized).toBe(true);
});

test("test_transcripts_of_segments_spoken_past_are_not_finalized", async () => {
  // Segments are transcribed in order, so an earlier one can finish after
  // the user's next stop.
  const service = makeCapturingService({ transcribeSecs: 0.2, trailingSilenceSecs: 0 });

  const [receivedDown] = await runTest(service, {
    framesToSend: [...segmentFrames(), ...segmentFrames(), ...segmentFrames()],
  });

  const finalized = receivedDown
    .filter((f): f is TranscriptionFrame => f instanceof TranscriptionFrame)
    .map((f) => f.finalized);
  expect(finalized).toEqual([false, false, true]);
});

test("test_a_transcript_landing_while_the_user_speaks_again_is_not_finalized", async () => {
  const service = makeCapturingService({ transcribeSecs: 0.1, trailingSilenceSecs: 0 });
  const resumed = [
    new VADUserStartedSpeakingFrame(),
    new InputAudioRawFrame({ audio: PCM, sampleRate: SAMPLE_RATE, numChannels: 1 }),
    new SleepFrame({ sleep: 0.3 }),
    new VADUserStoppedSpeakingFrame(),
  ];

  const [receivedDown] = await runTest(service, {
    framesToSend: [...segmentFrames(), ...resumed],
  });

  const finalized = receivedDown
    .filter((f): f is TranscriptionFrame => f instanceof TranscriptionFrame)
    .map((f) => f.finalized);
  expect(finalized).toEqual([false, true]);
});

test("test_default_mode_wraps_segment_in_wav", async () => {
  const service = makeCapturingService({ trailingSilenceSecs: 0 });
  expect(service.wantsWavSegments).toBe(true);

  await driveOneSegment(service);

  expect(service.captured.length).toBe(1);
  // A valid WAV container with the right sample rate and the exact PCM payload.
  expect(wavFrames(service.captured[0]!)).toEqual(PCM);
});

test("test_passthrough_mode_preserves_exact_pcm", async () => {
  const service = makeCapturingService({ wantsWav: false, trailingSilenceSecs: 0 });
  expect(service.wantsWavSegments).toBe(false);

  await driveOneSegment(service);

  expect(service.captured.length).toBe(1);
  // Raw PCM, byte-for-byte: no WAV header prepended.
  expect(service.captured[0]).toEqual(PCM);
});

test("test_segment_is_resampled_to_the_segment_sample_rate", async () => {
  const service = makeCapturingService({
    wantsWav: false,
    segmentSampleRate: SAMPLE_RATE / 2,
    trailingSilenceSecs: 0,
  });

  await driveOneSegment(service);

  // The same duration at half the rate.
  expect(service.captured.length).toBe(1);
  expect(service.captured[0]!.length).toBe(Math.floor(PCM.length / 2));
});

test("test_wav_segment_is_labeled_with_the_segment_sample_rate", async () => {
  const service = makeCapturingService({
    segmentSampleRate: SAMPLE_RATE / 2,
    trailingSilenceSecs: 0,
  });

  await driveOneSegment(service);

  const wav = readWav(service.captured[0]!);
  expect(wav.framerate).toBe(SAMPLE_RATE / 2);
  expect(wav.frames.length / (wav.sampwidth * wav.nchannels)).toBe(Math.floor(PCM.length / 4));
});

test("test_usage_measures_the_input_audio_of_a_resampled_segment", async () => {
  const service = makeCapturingService({
    segmentSampleRate: SAMPLE_RATE / 2,
    trailingSilenceSecs: 0,
  });

  const audioSeconds = await driveOneSegmentWithUsage(service);

  expect(audioSeconds).toBeCloseTo(PCM.length / (SAMPLE_RATE * 2), 6);
});

test("test_a_segment_starts_with_the_last_second_before_speech", async () => {
  const service = makeCapturingService({ wantsWav: false, trailingSilenceSecs: 0 });
  const earlier = new Uint8Array(SAMPLE_RATE * 2 * 2).fill(1);
  const lastSecond = new Uint8Array(SAMPLE_RATE * 2).fill(2);

  await runTest(service, {
    framesToSend: [
      new InputAudioRawFrame({ audio: earlier, sampleRate: SAMPLE_RATE, numChannels: 1 }),
      new InputAudioRawFrame({ audio: lastSecond, sampleRate: SAMPLE_RATE, numChannels: 1 }),
      ...segmentFrames(),
    ],
  });

  expect(service.captured).toEqual([concat(lastSecond, PCM)]);
});

test("test_segment_emits_usage_for_raw_buffer_duration", async () => {
  // WAV mode: usage must measure the PCM audio, not the WAV container.
  const service = makeCapturingService({ trailingSilenceSecs: 0 });

  const audioSeconds = await driveOneSegmentWithUsage(service);

  expect(audioSeconds).toBeCloseTo(PCM.length / (SAMPLE_RATE * 2), 6);
});

test("test_segment_is_padded_with_trailing_silence_by_default", async () => {
  const service = makeCapturingService({ wantsWav: false });

  await driveOneSegment(service);

  expect(service.captured).toEqual([concat(PCM, DEFAULT_SILENCE)]);
});

test("test_wav_segment_includes_trailing_silence", async () => {
  const service = makeCapturingService();

  await driveOneSegment(service);

  expect(wavFrames(service.captured[0]!)).toEqual(concat(PCM, DEFAULT_SILENCE));
});

test("test_trailing_silence_is_configurable", async () => {
  const service = makeCapturingService({ wantsWav: false, trailingSilenceSecs: 0.1 });

  await driveOneSegment(service);

  expect(service.captured).toEqual([
    concat(PCM, new Uint8Array(Math.trunc(SAMPLE_RATE * 0.1) * 2)),
  ]);
});

test("test_usage_includes_trailing_silence", async () => {
  // The padding is submitted to the provider, so it counts as audio usage.
  const service = makeCapturingService();

  const audioSeconds = await driveOneSegmentWithUsage(service);

  expect(audioSeconds).toBeCloseTo((PCM.length + DEFAULT_SILENCE.length) / (SAMPLE_RATE * 2), 6);
});

/** Audio whose every 16-bit sample is `sample`, to tell the phases apart. */
function markedAudio(sample: number): InputAudioRawFrame {
  const audio = new Uint8Array(2 * 160);
  for (let i = 0; i < audio.length; i += 2) audio[i] = sample;
  return new InputAudioRawFrame({ audio, sampleRate: SAMPLE_RATE, numChannels: 1 });
}

function mutedTurn(): Frame[] {
  return [
    new STTMuteFrame({ mute: true }),
    new VADUserStartedSpeakingFrame(),
    markedAudio(3),
    new VADUserStoppedSpeakingFrame(),
  ];
}

function muteMidSegment(): Frame[] {
  return [
    new VADUserStartedSpeakingFrame(),
    markedAudio(2),
    new STTMuteFrame({ mute: true }),
    markedAudio(3),
    new STTMuteFrame({ mute: false }),
    markedAudio(4),
    new VADUserStoppedSpeakingFrame(),
  ];
}

function audioBeforeAMutedTurn(): Frame[] {
  return [markedAudio(1), ...mutedTurn()];
}

function unmutedBeforeSpeech(): Frame[] {
  return [
    markedAudio(1),
    new STTMuteFrame({ mute: true }),
    markedAudio(3),
    new STTMuteFrame({ mute: false }),
    markedAudio(4),
    new VADUserStartedSpeakingFrame(),
    markedAudio(2),
    new VADUserStoppedSpeakingFrame(),
  ];
}

test.each([
  ["turn spoken while muted", mutedTurn, []],
  ["mute in the middle of a segment", muteMidSegment, [[2, 4]]],
  ["audio before a muted turn", audioBeforeAMutedTurn, []],
  ["unmuted before speech", unmutedBeforeSpeech, [[4, 2]]],
] as [string, () => Frame[], number[][]][])(
  "test_audio_received_while_muted_is_not_transcribed[%s]",
  async (_id, frames, expected) => {
    const service = makeCapturingService({ wantsWav: false, trailingSilenceSecs: 0 });

    await runTest(service, { framesToSend: frames() });

    expect(service.captured).toEqual(
      expected.map((segment) => concat(...segment.map((sample) => markedAudio(sample).audio))),
    );
  },
);

test("test_a_muted_turn_is_not_sent_as_trailing_silence", async () => {
  const service = makeCapturingService();

  await runTest(service, { framesToSend: mutedTurn() });

  expect(service.captured).toEqual([]);
});

test("test_a_muted_turn_leaves_the_transcript_before_it_finalized", async () => {
  // The earlier segment is still being transcribed when the muted turn ends.
  const service = makeCapturingService({ transcribeSecs: 0.2, trailingSilenceSecs: 0 });

  const [receivedDown] = await runTest(service, {
    framesToSend: [...segmentFrames(), ...mutedTurn()],
  });

  const finalized = receivedDown
    .filter((f): f is TranscriptionFrame => f instanceof TranscriptionFrame)
    .map((f) => f.finalized);
  expect(finalized).toEqual([true]);
});
