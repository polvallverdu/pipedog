// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_stt_service.py

/** Tests for the audio handling shared by every STTService. */

import { afterEach, expect, spyOn, test } from "bun:test";

import { createStreamResampler } from "../src/audio/utils.ts";
import {
  EagerTranscriptionFrame,
  ErrorFrame,
  type Frame,
  InputAudioRawFrame,
  InterimTranscriptionFrame,
  MetricsFrame,
  OutputAudioRawFrame,
  STTMetadataFrame,
  STTMuteFrame,
  TranscriptionFinalizedFrame,
  TranscriptionFrame,
  TranscriptionSpeaker,
  UserAudioRawFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "../src/frames/frames.ts";
import { STTUsageMetricsData } from "../src/metrics/metrics.ts";
import { BaseObserver, type FramePushed } from "../src/observers/base_observer.ts";
import { PipelineParams } from "../src/pipeline/worker.ts";
import { FrameDirection } from "../src/processors/frame_processor.ts";
import { AIService } from "../src/services/ai_service.ts";
import { STTSettings, type STTSettingsOptions } from "../src/services/settings.ts";
import {
  SegmentedSTTService,
  STTService,
  type STTServiceOptions,
  TranscriptionType,
} from "../src/services/stt_service.ts";
import { runTest } from "../src/tests/utils.ts";
import { EagerEndOfTurnSTTServiceMixin } from "../src/turns/eager_end_of_turn_mixin.ts";
import { NOT_GIVEN, type NotGiven } from "../src/utils/types.ts";

const SAMPLE_RATE = 16000;

/** Equivalent of `pattern * count` on Python bytes. */
function repeatBytes(pattern: number[], count: number): Uint8Array {
  const out = new Uint8Array(pattern.length * count);
  for (let i = 0; i < count; i++) out.set(pattern, i * pattern.length);
  return out;
}

// Distinct payloads so the audio handed to runStt() shows which frame it came from.
const INPUT_PCM = repeatBytes([0x01, 0x00], 160);
const OUTPUT_PCM = repeatBytes([0x02, 0x00], 160);

interface _DiarizingSettingsOptions extends STTSettingsOptions {
  speakerFormat?: string | null | NotGiven;
}

class _DiarizingSettings extends STTSettings {
  speakerFormat: string | null | NotGiven = NOT_GIVEN;

  constructor(options: _DiarizingSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

function diarizingSettings(speakerFormat: string | null = null): _DiarizingSettings {
  return new _DiarizingSettings({ model: null, language: null, speakerFormat });
}

/**
 * Build an STTService that records the audio handed to runStt().
 *
 * Defined as a factory (not a module-level class) so this concrete subclass
 * isn't picked up by the service-discovery scan in test_service_init.
 */
function makeCapturingService(
  options: STTServiceOptions & { sendSampleRate?: number | null; generatesMetrics?: boolean } = {},
) {
  const { sendSampleRate = null, generatesMetrics = false, ...kwargs } = options;

  class _CapturingSTTService extends STTService {
    captured: Uint8Array[] = [];

    override get sendSampleRate(): number {
      return sendSampleRate || this.sampleRate;
    }

    override canGenerateMetrics(): boolean {
      return generatesMetrics;
    }

    // biome-ignore lint/correctness/useYield: matches upstream (empty async generator)
    async *runStt(audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
      this.captured.push(audio);
    }
  }

  return new _CapturingSTTService(kwargs);
}

function inputAudio(): InputAudioRawFrame {
  return new InputAudioRawFrame({ audio: INPUT_PCM, sampleRate: SAMPLE_RATE, numChannels: 1 });
}

function tone(rate: number, seconds: number): InputAudioRawFrame {
  const n = Math.trunc(rate * seconds);
  const samples = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    // numpy's astype(np.int16) truncates toward zero.
    samples[i] = Math.trunc(Math.sin(2 * Math.PI * 220 * (i / rate)) * 8000);
  }
  return new InputAudioRawFrame({
    audio: new Uint8Array(samples.buffer),
    sampleRate: rate,
    numChannels: 1,
  });
}

async function resampled(frame: InputAudioRawFrame, outRate: number): Promise<Uint8Array> {
  return await createStreamResampler().resample(frame.audio, frame.sampleRate, outRate);
}

function outputAudio(): OutputAudioRawFrame {
  return new OutputAudioRawFrame({ audio: OUTPUT_PCM, sampleRate: SAMPLE_RATE, numChannels: 1 });
}

test("test_output_audio_is_forwarded_without_being_transcribed", async () => {
  const service = makeCapturingService();

  await runTest(service, {
    framesToSend: [inputAudio(), outputAudio()],
    expectedDownFrames: [STTMetadataFrame, InputAudioRawFrame, OutputAudioRawFrame],
  });

  expect(service.captured).toEqual([INPUT_PCM]);
});

test("test_output_audio_is_forwarded_even_without_audio_passthrough", async () => {
  const service = makeCapturingService({ audioPassthrough: false });

  await runTest(service, {
    framesToSend: [inputAudio(), outputAudio()],
    expectedDownFrames: [STTMetadataFrame, OutputAudioRawFrame],
  });

  expect(service.captured).toEqual([INPUT_PCM]);
});

test("test_input_audio_at_another_rate_is_resampled_to_the_sample_rate", async () => {
  const service = makeCapturingService();
  const frame = tone(24000, 0.1);

  await runTest(service, {
    framesToSend: [frame],
    expectedDownFrames: [STTMetadataFrame, InputAudioRawFrame],
  });

  expect(service.captured).toEqual([await resampled(frame, SAMPLE_RATE)]);
});

test("test_input_audio_is_resampled_to_the_send_sample_rate", async () => {
  const service = makeCapturingService({ sendSampleRate: 8000 });
  const frame = tone(SAMPLE_RATE, 0.1);

  await runTest(service, {
    framesToSend: [frame],
    expectedDownFrames: [STTMetadataFrame, InputAudioRawFrame],
  });

  expect(service.captured).toEqual([await resampled(frame, 8000)]);
});

test("test_usage_is_counted_at_the_send_sample_rate", async () => {
  const service = makeCapturingService({ sendSampleRate: 8000, generatesMetrics: true });

  const [down] = await runTest(service, {
    framesToSend: [tone(48000, 1.0)],
    pipelineParams: new PipelineParams({ audioInSampleRate: 48000, enableMetrics: true }),
  });

  expect(service.captured[0]?.length).toBe(8000 * 2);
  const usage: number[] = [];
  for (const frame of down) {
    if (frame instanceof MetricsFrame) {
      for (const data of frame.data) {
        if (data instanceof STTUsageMetricsData) {
          usage.push(data.value.audioSeconds);
        }
      }
    }
  }
  // pytest.approx(1.0): relative tolerance 1e-6.
  expect(usage.length).toBe(1);
  expect(Math.abs((usage[0] as number) - 1.0)).toBeLessThanOrEqual(1e-6);
});

test("test_muting_starts_the_resampled_audio_afresh", async () => {
  const service = makeCapturingService();
  const before = tone(24000, 0.1);
  const after = tone(24000, 0.1);

  await runTest(service, {
    framesToSend: [
      before,
      new STTMuteFrame({ mute: true }),
      new STTMuteFrame({ mute: false }),
      after,
    ],
    expectedDownFrames: [STTMetadataFrame, InputAudioRawFrame, InputAudioRawFrame],
  });

  expect(service.captured.at(-1)).toEqual(await resampled(after, SAMPLE_RATE));
});

type WordPairs = [string, unknown][] | null;

/**
 * Build an STTService that transcribes each audio frame as the next diarized result.
 *
 * Each result is a transcript and its `[text, label]` word pairs, or `null`
 * for a result without speaker information.
 */
function makeDiarizingService(
  results: [string, WordPairs][],
  options: STTServiceOptions = {},
): STTService {
  class _DiarizingSTTService extends STTService {
    async *runStt(_audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
      const [transcript, words] = results.shift() as [string, WordPairs];
      await this._pushTranscriptionRuns(this._diarizedRuns(transcript, words));
      yield null;
    }
  }

  return new _DiarizingSTTService(options);
}

/** Send audio frames through the service and return the transcription frames it pushed. */
async function transcribe(
  service: STTService,
  numFrames = 1,
): Promise<(TranscriptionFrame | TranscriptionFinalizedFrame)[]> {
  const audio: Frame[] = [];
  for (let i = 0; i < numFrames; i++) {
    audio.push(
      new UserAudioRawFrame({
        audio: INPUT_PCM,
        sampleRate: SAMPLE_RATE,
        numChannels: 1,
        userId: "session-user",
      }),
    );
  }
  const [down] = await runTest(service, { framesToSend: audio });
  return down.filter(
    (f): f is TranscriptionFrame | TranscriptionFinalizedFrame =>
      f instanceof TranscriptionFrame || f instanceof TranscriptionFinalizedFrame,
  );
}

/** Transcribe one diarized result and return each frame's speaker label and text. */
async function speakerRuns(
  transcript: string,
  words: WordPairs,
  options: STTServiceOptions = {},
): Promise<[string | null, string][]> {
  const frames = (await transcribe(
    makeDiarizingService([[transcript, words]], options),
  )) as TranscriptionFrame[];
  return frames.map((f) => [f.speaker ? f.speaker.label : null, f.text]);
}

function speaker(label: string, number: number): TranscriptionSpeaker {
  return new TranscriptionSpeaker({ label, number });
}

/** Speaker runs are built from plain (text, speaker) pairs, or the result is left whole. */
test.each([
  [
    [
      ["Hi", 0],
      ["there", 0],
      ["hello", 1],
    ],
    [
      ["0", "Hi there"],
      ["1", "hello"],
    ],
  ],
  [
    [
      ["Hi", 0],
      ["there", null],
    ],
    [[null, " Hi there hello "]],
  ],
  [
    [
      ["Hi", 0],
      ["missing", 1],
    ],
    [[null, " Hi there hello "]],
  ],
  [
    [
      ["Hi", 0],
      ["", 1],
    ],
    [[null, " Hi there hello "]],
  ],
  [[], [[null, " Hi there hello "]]],
] as [[string, unknown][], [string | null, string][]][])(
  "test_speaker_runs_from_word_pairs[%#]",
  async (words, expected) => {
    expect(await speakerRuns(" Hi there hello ", words)).toEqual(expected);
  },
);

/** A repeated word is matched after the previous one, not at its first occurrence. */
test("test_speaker_runs_locate_repeated_words_in_order", async () => {
  const runs = await speakerRuns("no, no, no.", [
    ["no", 0],
    ["no", 1],
    ["no", 0],
  ]);

  expect(runs).toEqual([
    ["0", "no,"],
    ["1", "no,"],
    ["0", "no."],
  ]);
});

/** String labels pass through unchanged. */
test("test_speaker_runs_keep_provider_labels", async () => {
  const runs = await speakerRuns("Hi. Hello.", [
    ["Hi.", "A"],
    ["Hello.", "B"],
  ]);

  expect(runs).toEqual([
    ["A", "Hi."],
    ["B", "Hello."],
  ]);
});

/** The format is applied only when both a format and a speaker are present. */
test.each([
  ["{speaker}: {text}", [["hello", "A"]], "A: hello"],
  ["Speaker {speaker_number}: {text}", [["hello", "A"]], "Speaker 1: hello"],
  ["{speaker}: {text}", null, "hello"],
  [null, [["hello", "A"]], "hello"],
] as [string | null, WordPairs, string][])(
  "test_apply_speaker_format[%#]",
  async (speakerFormat, words, expected) => {
    const runs = await speakerRuns("hello", words, {
      settings: diarizingSettings(speakerFormat),
    });

    expect(runs.map(([, text]) => text)).toEqual([expected]);
  },
);

/** A service whose settings have no `speakerFormat` leaves text unchanged. */
test("test_apply_speaker_format_without_the_setting", async () => {
  expect(await speakerRuns("hello", [["hello", "A"]])).toEqual([["A", "hello"]]);
});

/** Labels are numbered in the order speakers first appear, whatever the provider calls them. */
test("test_speaker_numbers_follow_order_of_first_appearance", async () => {
  const words: [string, unknown][] = [
    ["a", "S7"],
    ["b", "A"],
    ["c", "S7"],
    ["d", 0],
    ["e", "A"],
  ];
  const service = makeDiarizingService([
    ["a b c", words.slice(0, 3)],
    ["d e", words.slice(3)],
  ]);

  const frames = (await transcribe(service, 2)) as TranscriptionFrame[];

  expect(frames.map((f) => f.speaker)).toEqual([
    speaker("S7", 1),
    speaker("A", 2),
    speaker("S7", 1),
    speaker("0", 3),
    speaker("A", 2),
  ]);
});

test("test_diarized_runs_give_each_run_its_speaker_and_format", async () => {
  const service = makeDiarizingService(
    [
      [
        "Hi. Hello.",
        [
          ["Hi.", 0],
          ["Hello.", 1],
        ],
      ],
    ],
    { settings: diarizingSettings("{speaker}: {text}") },
  );

  const frames = (await transcribe(service)) as TranscriptionFrame[];

  expect(frames.map((f) => [f.speaker, f.text])).toEqual([
    [speaker("0", 1), "0: Hi."],
    [speaker("1", 2), "1: Hello."],
  ]);
});

test.each([
  [null],
  [[]],
  [
    [
      ["Hi.", 0],
      ["missing", 1],
    ],
  ],
] as [WordPairs][])("test_diarized_runs_fall_back_to_the_whole_transcript[%#]", async (words) => {
  const runs = await speakerRuns("Hi. Hello.", words, {
    settings: diarizingSettings("{speaker}: {text}"),
  });

  expect(runs).toEqual([[null, "Hi. Hello."]]);
});

function makeFinalizingService(confirmed: boolean): STTService {
  class _FinalizingSTTService extends STTService {
    async *runStt(_audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
      if (confirmed) {
        this.requestFinalize();
        this.confirmFinalize();
      }
      const runs: [TranscriptionSpeaker | null, string][] = [
        [speaker("0", 1), "Hi."],
        [speaker("1", 2), "Hello."],
      ];
      await this._pushTranscriptionRuns(runs, { finalized: !confirmed });
      yield null;
    }
  }

  return new _FinalizingSTTService();
}

/** A finalized transcript ends the turn, so earlier runs must not be finalized. */
test.each([[false], [true]])(
  "test_push_transcription_runs_finalizes_only_the_last_run[%p]",
  async (confirmed) => {
    const frames = (await transcribe(makeFinalizingService(confirmed))) as TranscriptionFrame[];

    expect(frames.map((f) => [f.speaker, f.text, f.finalized])).toEqual([
      [speaker("0", 1), "Hi.", false],
      [speaker("1", 2), "Hello.", true],
    ]);
    expect(frames.every((f) => f.userId === "session-user")).toBe(true);
  },
);

/** Build an STTService that transcribes its first audio frame and confirms on the second. */
function makeLateConfirmationService(): STTService {
  class _LateConfirmationSTTService extends STTService {
    transcribed = false;

    async *runStt(_audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
      if (!this.transcribed) {
        this.transcribed = true;
        await this._pushTranscriptionRuns([[null, "Hi."]]);
      } else {
        this.requestFinalize();
        this.confirmFinalize();
        await this._pushTranscriptionFinalized();
        // One confirmation finalizes once.
        await this._pushTranscriptionFinalized();
      }
      yield null;
    }
  }

  return new _LateConfirmationSTTService();
}

/** The transcript arrived before the service confirmed it was the last. */
test("test_a_confirmation_without_text_is_pushed_as_a_frame_of_its_own", async () => {
  const service = makeLateConfirmationService();
  const stopped: boolean[] = [];

  service.stopTtfbMetrics = async () => {
    stopped.push(true);
  };

  const frames = await transcribe(service, 2);

  expect(frames.length).toBe(2);
  const [transcript, confirmation] = frames as [TranscriptionFrame, TranscriptionFinalizedFrame];
  expect([transcript.text, transcript.finalized]).toEqual(["Hi.", false]);
  expect(confirmation).toBeInstanceOf(TranscriptionFinalizedFrame);
  expect(confirmation.userId).toBe("session-user");
  // The wait for the final transcript ends at the confirmation.
  expect(stopped).toEqual([true]);
});

function makeUnconfirmedService(): STTService {
  class _UnconfirmedSTTService extends STTService {
    async *runStt(_audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
      await this._pushTranscriptionFinalized();
      this.requestFinalize();
      await this._pushTranscriptionFinalized();
      yield null;
    }
  }

  return new _UnconfirmedSTTService();
}

/** Nothing is finalized unless the service asked and the server confirmed. */
test("test_no_finalized_frame_without_a_confirmed_finalization", async () => {
  expect(await transcribe(makeUnconfirmedService())).toEqual([]);
});

function makeConfirmedWithTextService(): STTService {
  class _ConfirmedWithTextSTTService extends STTService {
    async *runStt(_audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
      this.requestFinalize();
      this.confirmFinalize();
      await this._pushTranscriptionRuns([[null, "Hi."]]);
      await this._pushTranscriptionFinalized();
      yield null;
    }
  }

  return new _ConfirmedWithTextSTTService();
}

/** An utterance is finalized by its transcript or by the frame, never both. */
test("test_a_confirmation_with_text_finalizes_its_transcript_only", async () => {
  const frames = await transcribe(makeConfirmedWithTextService());

  expect(frames.map((f) => [f.constructor, (f as TranscriptionFrame).finalized])).toEqual([
    [TranscriptionFrame, true],
  ]);
});

/**
 * Build a SegmentedSTTService that yields the frames for a segment.
 *
 * It records the transcription frames it pushes, and what it had pushed each
 * time runStt resumed after a yield.
 */
function makeSegmentedService(frames: Frame[]) {
  class _SegmentedSTTService extends SegmentedSTTService {
    pushed: TranscriptionFrame[] = [];
    pushedOnResume: TranscriptionFrame[][] = [];

    override async pushFrame(
      frame: Frame,
      direction: FrameDirection = FrameDirection.DOWNSTREAM,
    ): Promise<void> {
      await super.pushFrame(frame, direction);
      if (frame instanceof TranscriptionFrame) {
        this.pushed.push(frame);
      }
    }

    async *runStt(_audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
      for (const frame of frames) {
        yield frame;
        this.pushedOnResume.push([...this.pushed]);
      }
    }
  }

  return new _SegmentedSTTService();
}

/** Send one spoken segment through the service. */
async function transcribeSegment(service: SegmentedSTTService): Promise<void> {
  await runTest(service, {
    framesToSend: [
      new VADUserStartedSpeakingFrame(),
      inputAudio(),
      new VADUserStoppedSpeakingFrame(),
    ],
  });
}

test("test_segment_finalizes_only_the_last_of_consecutive_transcripts", async () => {
  const first = new TranscriptionFrame({
    text: "Hi.",
    userId: "",
    timestamp: "",
    speaker: speaker("0", 1),
  });
  const second = new TranscriptionFrame({
    text: "Hello.",
    userId: "",
    timestamp: "",
    speaker: speaker("1", 2),
  });
  const service = makeSegmentedService([first, second]);

  await transcribeSegment(service);

  expect(service.pushed).toEqual([first, second]);
  expect(service.pushed.map((f) => f.finalized)).toEqual([false, true]);
});

test("test_segment_keeps_frame_order_around_other_frames", async () => {
  const first = new TranscriptionFrame({ text: "Hi.", userId: "", timestamp: "" });
  const error = new ErrorFrame({ error: "boom" });
  const second = new TranscriptionFrame({ text: "Hello.", userId: "", timestamp: "" });
  const service = makeSegmentedService([first, error, second]);
  const errors: [number, ErrorFrame][] = [];

  service.pushErrorFrame = async (frame: ErrorFrame) => {
    errors.push([service.pushed.length, frame]);
  };

  await transcribeSegment(service);

  expect(service.pushed).toEqual([first, second]);
  expect(errors).toEqual([[1, error]]);
  expect(first.finalized && second.finalized).toBe(true);
});

/** A transcript with no speaker is pushed before runStt resumes. */
test("test_segment_pushes_unlabelled_transcript_without_waiting", async () => {
  const transcript = new TranscriptionFrame({ text: "Hello.", userId: "", timestamp: "" });
  const service = makeSegmentedService([transcript]);

  await transcribeSegment(service);

  expect(service.pushedOnResume).toEqual([[transcript]]);
  expect(transcript.finalized).toBe(true);
});

let restorePushFrame: (() => void) | null = null;

afterEach(() => {
  restorePushFrame?.();
  restorePushFrame = null;
});

/** Capture frames below STTService.pushFrame, so its transcription handling still runs. */
function pushedFrames(): Frame[] {
  const pushed: Frame[] = [];
  const spy = spyOn(AIService.prototype, "pushFrame").mockImplementation(async (frame: Frame) => {
    pushed.push(frame);
  });
  restorePushFrame = () => spy.mockRestore();
  return pushed;
}

async function maskCard(text: string, _textType: string): Promise<string> {
  return text.replace("4111 1111 1111 1111", "[card number]");
}

function transcription(
  text: string,
  frameClass: typeof TranscriptionFrame | typeof InterimTranscriptionFrame = TranscriptionFrame,
): TranscriptionFrame | InterimTranscriptionFrame {
  return new frameClass({ text, userId: "user", timestamp: "now", result: { transcript: text } });
}

test.each([
  [TranscriptionFrame, TranscriptionType.FINAL],
  [InterimTranscriptionFrame, TranscriptionType.INTERIM],
] as [typeof TranscriptionFrame | typeof InterimTranscriptionFrame, TranscriptionType][])(
  "test_text_transforms_rewrite_a_transcript_before_it_is_pushed[%#]",
  async (frameClass, textType) => {
    const pushed = pushedFrames();
    const types: string[] = [];

    async function transform(text: string, textType: string): Promise<string> {
      types.push(textType);
      return await maskCard(text, textType);
    }

    const service = makeCapturingService({ textTransforms: [["*", transform]] });

    await service.pushFrame(transcription("It's 4111 1111 1111 1111", frameClass));

    expect(pushed.map((f) => (f as TranscriptionFrame).text)).toEqual(["It's [card number]"]);
    expect(types).toEqual([textType]);
    // The provider's result has the transcript as heard, so it goes.
    expect((pushed[0] as TranscriptionFrame).result).toBeNull();
  },
);

test("test_a_transcript_a_transform_leaves_alone_keeps_its_result", async () => {
  const pushed = pushedFrames();
  const service = makeCapturingService({ textTransforms: [["*", maskCard]] });

  await service.pushFrame(transcription("Hello"));

  expect(
    pushed.map((f) => [(f as TranscriptionFrame).text, (f as TranscriptionFrame).result]),
  ).toEqual([["Hello", { transcript: "Hello" }]]);
});

test("test_text_transforms_apply_to_their_text_type_in_order", async () => {
  const pushed = pushedFrames();

  async function upper(text: string, _textType: string): Promise<string> {
    return text.toUpperCase();
  }

  async function exclaim(text: string, _textType: string): Promise<string> {
    return `${text}!`;
  }

  const service = makeCapturingService({
    textTransforms: [
      [TranscriptionType.FINAL, upper],
      ["*", exclaim],
    ],
  });

  await service.pushFrame(transcription("hi"));
  await service.pushFrame(transcription("hi", InterimTranscriptionFrame));

  expect(pushed.map((f) => (f as TranscriptionFrame).text)).toEqual(["HI!", "hi!"]);
});

test("test_an_eager_transcript_is_rewritten_like_a_final_one", async () => {
  class _EagerSTTService extends EagerEndOfTurnSTTServiceMixin(STTService) {
    async *runStt(_audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
      await this._pushEagerEndOfTurn("It's 4111 1111 1111 1111", {
        userId: "user",
        result: "as heard",
      });
      yield null;
    }
  }

  const service = new _EagerSTTService({
    enableEagerEndOfTurn: true,
    textTransforms: [[TranscriptionType.FINAL, maskCard]],
  });

  const [down] = await runTest(service, { framesToSend: [inputAudio()] });

  expect(
    down
      .filter((f): f is EagerTranscriptionFrame => f instanceof EagerTranscriptionFrame)
      .map((f) => [f.text, f.result]),
  ).toEqual([["It's [card number]", null]]);
});

test("test_text_transformers_can_be_added_and_removed", async () => {
  const pushed = pushedFrames();
  const service = makeCapturingService();

  service.addTextTransformer(maskCard);
  await service.pushFrame(transcription("4111 1111 1111 1111"));
  service.removeTextTransformer(maskCard);
  await service.pushFrame(transcription("4111 1111 1111 1111"));

  expect(pushed.map((f) => (f as TranscriptionFrame).text)).toEqual([
    "[card number]",
    "4111 1111 1111 1111",
  ]);
});

test("test_a_transcription_going_upstream_isnt_transformed", async () => {
  const pushed = pushedFrames();
  const service = makeCapturingService({ textTransforms: [["*", maskCard]] });

  await service.pushFrame(transcription("4111 1111 1111 1111"), FrameDirection.UPSTREAM);

  expect(pushed.map((f) => (f as TranscriptionFrame).text)).toEqual(["4111 1111 1111 1111"]);
});

/** An observer, such as the RTVI client's transcript, sees a frame as it's pushed. */
test("test_observers_see_only_the_transformed_transcript", async () => {
  class TranscriptObserver extends BaseObserver {
    texts: string[] = [];

    override async onPushFrame(data: FramePushed): Promise<void> {
      if (data.frame instanceof TranscriptionFrame) {
        this.texts.push(data.frame.text);
      }
    }
  }

  class _TranscribingSTTService extends STTService {
    async *runStt(_audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
      yield transcription("It's 4111 1111 1111 1111");
    }
  }

  const observer = new TranscriptObserver();
  const service = new _TranscribingSTTService({
    settings: new STTSettings({ model: null, language: null }),
    textTransforms: [["*", maskCard]],
  });

  await runTest(service, {
    framesToSend: [inputAudio()],
    expectedDownFrames: [STTMetadataFrame, TranscriptionFrame, InputAudioRawFrame],
    observers: [observer],
  });

  expect(observer.texts.length > 0 && new Set(observer.texts)).toEqual(
    new Set(["It's [card number]"]),
  );
});
