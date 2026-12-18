// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_rime_stt_stream.py

/**
 * Rime STT segment streaming, ordering, errors and metrics against a fake SDK.
 *
 * Porting notes:
 * - `tests/rime_stt_helpers.py` (`FakeRime`, `FakeStream`, `Capture`, `harness`, `send`, `audio`,
 *   `next_stream`, `wait`) is ported locally. The fake client is injected through the service's
 *   `client` option; `monkeypatch.setattr(rime, "Rime", create)` in the startup test becomes
 *   `mock.module` on `../src/_sdk.ts`'s `createRimeClient`.
 * - The SDK's `TranscriptionPartial` / `TranscriptionDelta` / `TranscriptionFinal` are the
 *   `revision` / `delta` / `final` updates of the TypeScript client interface (`src/_sdk.ts`).
 */

import { afterAll, describe, expect, mock, test } from "bun:test";
import { createTask, Event, Queue, sleep, type Task, waitFor } from "@pipedog/asyncio";
import { createStreamResampler } from "@pipedog/core/audio/utils";
import { VADAnalyzer, VADParams } from "@pipedog/core/audio/vad/vad_analyzer";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  CancelFrame,
  EndFrame,
  ErrorFrame,
  type Frame,
  InputAudioRawFrame,
  InterimTranscriptionFrame,
  InterruptionFrame,
  MetricsFrame,
  STTMuteFrame,
  STTUpdateSettingsFrame,
  StartFrame,
  TranscriptionFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import { STTUsageMetricsData, TTFBMetricsData } from "@pipedog/core/metrics/metrics";
import { Pipeline } from "@pipedog/core/pipeline/pipeline";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import {
  LLMUserAggregator,
  LLMUserAggregatorParams,
} from "@pipedog/core/processors/aggregators/llm_response_universal";
import { VADProcessor } from "@pipedog/core/processors/audio/vad_processor";
import {
  FrameDirection,
  FrameProcessor,
  FrameProcessorSetup,
} from "@pipedog/core/processors/frame_processor";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { VADUserTurnStartStrategy } from "@pipedog/core/turns/user_start/vad_user_turn_start_strategy";
import { SpeechTimeoutUserTurnStopStrategy } from "@pipedog/core/turns/user_stop/speech_timeout_user_turn_stop_strategy";
import { UserTurnStrategies } from "@pipedog/core/turns/user_turn_strategies";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import * as sdk from "../src/_sdk.ts";
import {
  RimeAuthenticationError,
  RimeBillingError,
  RimeInputError,
  RimePermissionError,
  RimeResourceLimitError,
  RimeStreamError,
  RimeTimeoutError,
  RimeUnavailableError,
} from "../src/_sdk.ts";

type Any = any;

// `rime.Rime` is patched in the startup test: the service builds its client with this function
// when none is injected.
let createClient: ((options?: Any) => Any) | null = null;
const actualCreate = sdk.createRimeClient;
mock.module("../src/_sdk.ts", () => ({
  ...sdk,
  createRimeClient: (options?: Any) => (createClient ?? actualCreate)(options),
}));
afterAll(() => {
  createClient = null;
});

const { RimeSTTService } = await import("../src/stt.ts");
type RimeSTTService = InstanceType<typeof RimeSTTService>;

class FakeStream {
  audio: AsyncIterable<Uint8Array>;
  options: Any;
  requestId: string;
  chunks: Uint8Array[] = [];
  updates = new Queue<Any>();
  uploaded = new Event();
  exhausted = new Event();
  closed = new Event();
  task: Task<void> | null = null;
  automatic: boolean;

  constructor(audio: AsyncIterable<Uint8Array>, options: Any, index: number, automatic = false) {
    this.audio = audio;
    this.options = options;
    this.requestId = `request-${index}`;
    this.automatic = automatic;
    this.task = createTask(() => this.#upload());
  }

  async #upload(): Promise<void> {
    for await (const chunk of this.audio) {
      this.chunks.push(chunk);
      this.uploaded.set();
    }
    this.exhausted.set();
    if (this.automatic) {
      await this.finish(`segment ${this.requestId}`);
    }
  }

  async close(): Promise<void> {
    if (this.task) {
      this.task.cancel();
      await this.task.then(
        () => {},
        () => {},
      );
    }
    this.closed.set();
  }

  [Symbol.asyncIterator](): AsyncIterator<Any> {
    return {
      next: async () => {
        const update = await this.updates.get();
        if (update instanceof Error) throw update;
        if (update === null) return { done: true, value: undefined };
        return { done: false, value: update };
      },
    };
  }

  async finish(text: string, language = "en"): Promise<void> {
    await this.updates.put({ kind: "final", text, language });
    await this.updates.put(null);
  }
}

class FakeRime {
  stt = this;
  streams: FakeStream[] = [];
  newStream = new Queue<FakeStream>();
  closed = false;
  automatic: boolean;

  constructor(automatic = false) {
    this.automatic = automatic;
  }

  stream(audio: AsyncIterable<Uint8Array>, options: Any): FakeStream {
    const stream = new FakeStream(audio, options, this.streams.length, this.automatic);
    this.streams.push(stream);
    this.newStream.putNowait(stream);
    return stream;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

class Capture extends FrameProcessor {
  frames: Frame[] = [];
  #waiters: Array<() => void> = [];

  constructor() {
    super({ enableDirectMode: true });
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    this.frames.push(frame);
    for (const wake of this.#waiters.splice(0)) wake();
    await this.pushFrame(frame, direction);
  }

  async waitFor<T extends Frame>(cls: new (...args: Any[]) => T, count = 1): Promise<T[]> {
    const matching = () => this.frames.filter((f): f is T => f instanceof cls);
    const deadline = Date.now() + 2000;
    while (matching().length < count) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("timeout");
      await Promise.race([
        new Promise<void>((resolve) => this.#waiters.push(resolve)),
        new Promise<void>((resolve) => setTimeout(resolve, remaining)),
      ]);
    }
    return matching();
  }

  get transcripts(): TranscriptionFrame[] {
    return this.frames.filter((f): f is TranscriptionFrame => f instanceof TranscriptionFrame);
  }
}

async function harness(
  service: FrameProcessor,
  body: (after: Capture, before: Capture) => Promise<void>,
  options: { downstream?: FrameProcessor | null; requireClient?: boolean } = {},
): Promise<void> {
  const requireClient = options.requireClient ?? true;
  const manager = new TaskManager();
  const setup = new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    taskManager: manager,
    enableMetrics: true,
    enableUsageMetrics: true,
  });
  const before = new Capture();
  const after = new Capture();
  before.link(service);
  service.link(after);
  const processors: FrameProcessor[] = [before, service, after];
  if (options.downstream) {
    after.link(options.downstream);
    processors.push(options.downstream);
  }
  for (const processor of processors) await processor.setup(setup);
  await before.processFrame(new StartFrame(), FrameDirection.DOWNSTREAM);
  // StartFrame has a priority path even when normal processing is direct. The
  // service creates its client before passing StartFrame on.
  const deadline = Date.now() + 2000;
  while (after.frames.length === 0) {
    if (Date.now() > deadline) throw new Error("timeout");
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (requireClient) {
    expect(before.frames.filter((f) => f instanceof ErrorFrame)).toEqual([]);
  }
  try {
    await body(after, before);
  } finally {
    for (const processor of processors) await processor.cleanup();
    for (const task of [...manager.currentTasks()]) await manager.cancelTask(task);
  }
}

async function send(service: FrameProcessor, ...frames: Frame[]): Promise<void> {
  for (const frame of frames) await service.processFrame(frame, FrameDirection.DOWNSTREAM);
}

function audio(
  data: Uint8Array = new Uint8Array(160 * 2).map((_, i) => (i % 2 === 0 ? 1 : 0)),
  rate = 16000,
  channels = 1,
): InputAudioRawFrame {
  return new InputAudioRawFrame({ audio: data, sampleRate: rate, numChannels: channels });
}

async function nextStream(client: FakeRime): Promise<FakeStream> {
  return await waitFor(() => client.newStream.get(), 2);
}

async function wait(event: Event): Promise<void> {
  await waitFor(() => event.wait(), 2);
}

async function speak(service: FrameProcessor, ...frames: Frame[]): Promise<void> {
  await send(
    service,
    new VADUserStartedSpeakingFrame(),
    ...frames,
    new VADUserStoppedSpeakingFrame(),
  );
}

/** `b"\x01\0" * n` */
function pcm(lo: number, hi: number, n: number): Uint8Array {
  const out = new Uint8Array(2 * n);
  for (let i = 0; i < n; i++) {
    out[2 * i] = lo;
    out[2 * i + 1] = hi;
  }
  return out;
}

function join(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  return join(parts);
}

const partial = (text: string) => ({ kind: "revision", text, language: "en" });
const delta = (text: string) => ({ kind: "delta", text, language: "en" });

function newClient(): FakeRime {
  return new FakeRime();
}

function makeService(client: FakeRime, options: Any = {}): RimeSTTService {
  return new RimeSTTService({ apiKey: "test", client: client as Any, ...options });
}

describe("test_rime_stt_stream", () => {
  test("test_stream_starts_with_audio_from_before_speech", async () => {
    const client = newClient();
    const service = makeService(client);
    await harness(service, async (out) => {
      const before = pcm(1, 0, 160);
      const speech = pcm(2, 0, 160);
      await send(service, audio(before), new VADUserStartedSpeakingFrame());
      const stream = await nextStream(client);
      await send(service, audio(speech));
      await send(service, new VADUserStoppedSpeakingFrame());
      await wait(stream.exhausted);
      expect(join(stream.chunks)).toEqual(concat(before, speech));
      await stream.finish("hello");
      expect((await out.waitFor(TranscriptionFrame))[0]?.finalized).toBeTruthy();
      expect(client.streams.length).toBe(1);
    });
  });

  test("test_audio_without_vad_is_not_streamed", async () => {
    const client = newClient();
    const service = makeService(client);
    await harness(service, async () => {
      await send(service, ...Array.from({ length: 10 }, () => audio()));
      expect(client.streams.length).toBe(0);
    });
  });

  const contracts: Array<[string, Any[], string[]]> = [
    ["revised_hypotheses", [partial("a red"), partial("a blue")], ["a red", "a blue"]],
    ["append_fragments", [delta("hello "), delta("world\nnext")], ["hello ", "hello world\nnext"]],
  ];
  for (const [contract, updates, expected] of contracts) {
    test(`test_interims_are_cumulative_for_both_contracts[${contract}]`, async () => {
      const client = newClient();
      const service = makeService(client, {
        settings: new RimeSTTService.Settings({ outputContract: contract as Any }),
      });
      await harness(service, async (out) => {
        await send(service, new VADUserStartedSpeakingFrame(), audio());
        const stream = await nextStream(client);
        expect(stream.options.outputContract).toBe(contract);
        for (const [index, update] of updates.entries()) {
          await stream.updates.put(update);
          await out.waitFor(InterimTranscriptionFrame, index + 1);
        }
        await send(service, new VADUserStoppedSpeakingFrame());
        await wait(stream.exhausted);
        await stream.finish(expected[expected.length - 1] as string);
        expect((await out.waitFor(TranscriptionFrame)).map((f) => f.text)).toEqual([
          expected[expected.length - 1],
        ]);
        expect(
          out.frames.filter((f) => f instanceof InterimTranscriptionFrame).map((f) => f.text),
        ).toEqual(expected);
      });
    });
  }

  test("test_finals_keep_speech_order_and_each_segment_keeps_its_settings", async () => {
    const client = newClient();
    const service = makeService(client);
    await harness(service, async (out) => {
      await speak(service, audio());
      const first = await nextStream(client);
      await send(
        service,
        new STTUpdateSettingsFrame({
          delta: new RimeSTTService.Settings({ language: "es-MX" }),
        }),
      );
      await speak(service, audio());
      const second = await nextStream(client);
      expect(first.options.language).toBe("en");
      expect(second.options.language).toBe("es-MX");
      await wait(second.exhausted);
      await second.finish("segundo", "es");
      await wait(second.closed);
      await sleep(0.01);
      expect(out.transcripts).toEqual([]);
      await first.finish("first");
      const finals = await out.waitFor(TranscriptionFrame, 2);
      expect(finals.map((f) => f.text)).toEqual(["first", "segundo"]);
      expect(finals.map((f) => f.finalized)).toEqual([false, true]);
    });
  });

  test("test_final_is_not_finalized_once_the_user_speaks_again", async () => {
    const client = newClient();
    const service = makeService(client);
    await harness(service, async (out) => {
      await speak(service, audio());
      const first = await nextStream(client);
      await send(service, new VADUserStartedSpeakingFrame(), audio());
      await nextStream(client);
      await wait(first.exhausted);
      await first.finish("first");
      expect((await out.waitFor(TranscriptionFrame))[0]?.finalized).toBeFalsy();
    });
  });

  const failures: Array<[string, Any, ErrorCategory, boolean]> = [
    ["RimeAuthenticationError", RimeAuthenticationError, ErrorCategory.AUTHENTICATION, false],
    ["RimePermissionError", RimePermissionError, ErrorCategory.AUTHORIZATION, false],
    ["RimeBillingError", RimeBillingError, ErrorCategory.QUOTA, true],
    ["RimeInputError", RimeInputError, ErrorCategory.INVALID_REQUEST, false],
    ["RimeTimeoutError", RimeTimeoutError, ErrorCategory.CONNECTIVITY, true],
    ["RimeUnavailableError", RimeUnavailableError, ErrorCategory.CONNECTIVITY, true],
    ["RimeResourceLimitError", RimeResourceLimitError, ErrorCategory.UNKNOWN, true],
    ["RimeStreamError", RimeStreamError, ErrorCategory.UNKNOWN, true],
  ];
  for (const [name, error, category, usable] of failures) {
    test(`test_stream_error_category_and_usability[${name}]`, async () => {
      const client = newClient();
      const service = makeService(client);
      await harness(service, async (out, upstream) => {
        await send(service, new VADUserStartedSpeakingFrame(), audio());
        const stream = await nextStream(client);
        await stream.updates.put(partial("unfinished"));
        await out.waitFor(InterimTranscriptionFrame);
        await stream.updates.put(new error("echoed recognition hints", { requestId: "request-7" }));
        const errors = await upstream.waitFor(ErrorFrame);
        expect(errors.length).toBe(1);
        expect(errors[0]?.category).toBe(category);
        expect(errors[0]?.exception).toBeInstanceOf(error);
        expect(errors[0]?.error).toContain("request-7");
        expect(errors[0]?.error).not.toContain("recognition hints");
        expect(out.transcripts).toEqual([]);
        expect(service.isUsable).toBe(usable);
      });
    });
  }

  test("test_failed_segment_does_not_block_the_next", async () => {
    const client = newClient();
    const service = makeService(client);
    await harness(service, async (out, upstream) => {
      await speak(service, audio());
      const first = await nextStream(client);
      await speak(service, audio());
      const second = await nextStream(client);
      await wait(second.exhausted);
      await second.finish("second");
      await first.updates.put(new RimeUnavailableError("down"));
      await upstream.waitFor(ErrorFrame);
      const finals = await out.waitFor(TranscriptionFrame);
      expect(finals.map((f) => f.text)).toEqual(["second"]);
      expect(finals[0]?.finalized).toBeTruthy();
    });
  });

  for (const [name, error] of [
    ["RimeAuthenticationError", RimeAuthenticationError],
    ["RimePermissionError", RimePermissionError],
  ] as const) {
    test(`test_credential_failure_recovers_when_marked_usable[${name}]`, async () => {
      const client = newClient();
      const service = makeService(client);
      await harness(service, async (out, upstream) => {
        await send(service, new VADUserStartedSpeakingFrame(), audio());
        const first = await nextStream(client);
        await first.updates.put(new error("rejected"));
        await upstream.waitFor(ErrorFrame);
        await wait(first.closed);
        await send(service, new VADUserStoppedSpeakingFrame());
        expect(service.isUsable).toBe(false);
        await speak(service, audio());
        expect(client.streams.length).toBe(1);

        await service.setUsable(true);
        await speak(service, audio());
        const second = await nextStream(client);
        await wait(second.exhausted);
        await second.finish("hello again");
        expect((await out.waitFor(TranscriptionFrame)).map((f) => f.text)).toEqual(["hello again"]);
      });
    });
  }

  test("test_startup_credential_failure_recovers_when_marked_usable", async () => {
    const client = newClient();
    let attempts = 0;
    createClient = () => {
      attempts += 1;
      if (attempts === 1) {
        throw new RimeAuthenticationError("missing credential");
      }
      return client;
    };
    try {
      const service = new RimeSTTService();
      await harness(
        service,
        async (out, upstream) => {
          const errors = await upstream.waitFor(ErrorFrame);
          expect(errors[0]?.category).toBe(ErrorCategory.AUTHENTICATION);
          expect(service.isUsable).toBe(false);
          await speak(service, audio());
          expect(client.streams.length).toBe(0);
          expect(attempts).toBe(1);

          await service.setUsable(true);
          await speak(service, audio());
          const stream = await nextStream(client);
          await wait(stream.exhausted);
          await stream.finish("hello");
          expect((await out.waitFor(TranscriptionFrame)).map((f) => f.text)).toEqual(["hello"]);
          expect(attempts).toBe(2);
        },
        { requireClient: false },
      );
    } finally {
      createClient = null;
    }
  });

  for (const rate of [8000, 16000, 24000, 48000]) {
    test(`test_supported_rate_is_sent_as_is[${rate}]`, async () => {
      const client = newClient();
      const service = makeService(client, { sampleRate: rate });
      await harness(service, async () => {
        const speech = new Uint8Array(Math.floor((rate * 2) / 10));
        await speak(service, audio(speech, rate));
        const stream = await nextStream(client);
        await wait(stream.exhausted);
        expect(stream.options.inputFormat.sampleRate).toBe(rate);
        expect(stream.options.inputFormat.channels).toBe(1);
        expect(join(stream.chunks)).toEqual(speech);
      });
    });
  }

  test("test_unsupported_rate_is_resampled", async () => {
    const client = newClient();
    const service = makeService(client, { sampleRate: 44100 });
    await harness(service, async () => {
      await speak(service, ...Array.from({ length: 3 }, () => audio(pcm(1, 0, 4410), 44100)));
      const stream = await nextStream(client);
      await wait(stream.exhausted);
      expect(stream.options.inputFormat.sampleRate).toBe(16000);
      const length = join(stream.chunks).length;
      expect(length).toBeGreaterThan(0);
      expect(length).toBeLessThanOrEqual(3 * 3200);
    });
  });

  test("test_pre_speech_and_speech_are_resampled_as_one_stream", async () => {
    const client = newClient();
    const service = makeService(client, { sampleRate: 44100 });
    const ramp = (up: boolean) => {
      const one = Uint8Array.from({ length: 256 }, (_, i) => (up ? i : 255 - i));
      return join(Array.from({ length: 34 }, () => one));
    };
    const preSpeech = ramp(true);
    const speech = ramp(false);
    await harness(service, async () => {
      await send(service, audio(preSpeech, 44100));
      await speak(service, audio(speech, 44100));
      const stream = await nextStream(client);
      await wait(stream.exhausted);
      const expected = await createStreamResampler().resample(
        concat(preSpeech, speech),
        44100,
        16000,
      );
      expect(join(stream.chunks)).toEqual(expected);
    });
  });

  test("test_a_segment_does_not_start_with_the_previous_segments_audio", async () => {
    const client = newClient();
    const service = makeService(client, { sampleRate: 44100 });
    const tone = new Uint8Array(4410 * 2);
    const view = new DataView(tone.buffer);
    for (let n = 0; n < 4410; n++) {
      view.setInt16(2 * n, Math.trunc(8000 * Math.sin((2 * Math.PI * 440 * n) / 44100)), true);
    }
    let stream!: FakeStream;
    await harness(service, async () => {
      await speak(service, audio(tone, 44100));
      await wait((await nextStream(client)).exhausted);
      // More than the pre-speech window of silence between the segments.
      await send(service, ...Array.from({ length: 12 }, () => audio(new Uint8Array(8820), 44100)));
      await speak(service, audio(new Uint8Array(8820), 44100));
      stream = await nextStream(client);
      await wait(stream.exhausted);
    });

    const sent = join(stream.chunks);
    const samples = new Int16Array(
      sent.buffer.slice(sent.byteOffset, sent.byteOffset + sent.length),
    );
    expect(samples.length).toBeGreaterThan(0);
    expect(Math.max(...Array.from(samples, (s) => Math.abs(s)))).toBeLessThan(100);
  });

  test("test_usage_and_ttfb_are_reported_with_the_final", async () => {
    const client = newClient();
    const service = makeService(client);
    await harness(service, async (out) => {
      await send(service, audio(new Uint8Array(3200)), new VADUserStartedSpeakingFrame());
      await send(
        service,
        audio(new Uint8Array(3200)),
        new VADUserStoppedSpeakingFrame({ stopSecs: 0.1 }),
      );
      const stream = await nextStream(client);
      await wait(stream.exhausted);
      await stream.finish("done");
      await out.waitFor(TranscriptionFrame);
      const metrics = out.frames.filter((f) => f instanceof MetricsFrame).flatMap((f) => f.data);
      const usage = metrics.filter((d) => d instanceof STTUsageMetricsData);
      expect(usage.reduce((sum, d) => sum + d.value.audioSeconds, 0)).toBeCloseTo(0.2, 5);
      expect(metrics.filter((d) => d instanceof TTFBMetricsData).length).toBe(1);
    });
  });

  test("test_mute_stops_audio_and_new_segments", async () => {
    const client = newClient();
    const service = makeService(client);
    await harness(service, async (out) => {
      const speech = pcm(1, 0, 160);
      await send(service, new VADUserStartedSpeakingFrame(), audio(speech));
      const stream = await nextStream(client);
      await send(service, new STTMuteFrame({ mute: true }), audio(pcm(2, 0, 160)));
      await send(service, new VADUserStoppedSpeakingFrame());
      await wait(stream.exhausted);
      expect(join(stream.chunks)).toEqual(speech);
      await stream.finish("before mute");
      await out.waitFor(TranscriptionFrame);
      await speak(service, audio());
      expect(client.streams.length).toBe(1);
    });
  });

  test("test_interruption_keeps_the_segment_streaming", async () => {
    const client = newClient();
    const service = makeService(client);
    await harness(service, async (out) => {
      await send(service, new VADUserStartedSpeakingFrame(), audio());
      const stream = await nextStream(client);
      await send(service, new InterruptionFrame(), audio(), new VADUserStoppedSpeakingFrame());
      await wait(stream.exhausted);
      await stream.finish("barge in");
      expect((await out.waitFor(TranscriptionFrame)).map((f) => f.text)).toEqual(["barge in"]);
    });
  });

  test("test_end_frame_finishes_the_segment_in_progress", async () => {
    const client = newClient();
    const service = makeService(client);
    await harness(service, async (out) => {
      await send(service, new VADUserStartedSpeakingFrame(), audio());
      const stream = await nextStream(client);
      const ending = createTask(() => send(service, new EndFrame()));
      await wait(stream.exhausted);
      await stream.finish("last words");
      await waitFor(() => ending, 2);
      expect(out.transcripts.map((f) => f.text)).toEqual(["last words"]);
      expect(client.closed).toBe(true);
    });
  });

  test("test_cancel_drops_segments_without_errors", async () => {
    const client = newClient();
    const service = makeService(client);
    await harness(service, async (out, upstream) => {
      await send(service, new VADUserStartedSpeakingFrame(), audio());
      const stream = await nextStream(client);
      await waitFor(() => send(service, new CancelFrame()), 0.5);
      expect(client.closed).toBe(true);
      expect(stream.closed.isSet()).toBe(true);
      expect(out.transcripts).toEqual([]);
      expect(upstream.frames.some((f) => f instanceof ErrorFrame)).toBe(false);
    });
  });

  for (const secondText of ["second", ""]) {
    test(`test_user_turn_waits_for_the_latest_final[${secondText}]`, async () => {
      const client = newClient();
      const context = new LLMContext();
      const aggregator = new LLMUserAggregator(context, {
        params: new LLMUserAggregatorParams({
          userTurnStrategies: new UserTurnStrategies({
            start: [new VADUserTurnStartStrategy()],
            stop: [new SpeechTimeoutUserTurnStopStrategy({ userSpeechTimeout: 0.01 })],
          }),
        }),
        enableDirectMode: true,
      });
      const turns: Array<string | null> = [];
      const completed = new Event();

      aggregator.eventHandler("on_user_turn_stopped", async (_aggregator, _strategy, message) => {
        turns.push((message as Any).content);
        completed.set();
      });

      const service = makeService(client, { ttfsP99Latency: 60 });
      await harness(
        service,
        async (out) => {
          await speak(service, audio());
          const first = await nextStream(client);
          await speak(service, audio());
          const second = await nextStream(client);
          await sleep(0.03);
          await first.finish("first");
          await out.waitFor(TranscriptionFrame);
          expect(completed.isSet()).toBe(false);
          await wait(second.exhausted);
          await second.finish(secondText);
          await wait(completed);
          expect(turns).toEqual([secondText ? "first second" : "first"]);
        },
        { downstream: aggregator },
      );
    });
  }

  test("test_empty_final_adds_no_user_message", async () => {
    const client = newClient();
    const context = new LLMContext();
    const aggregator = new LLMUserAggregator(context, { enableDirectMode: true });
    const service = makeService(client);
    await harness(
      service,
      async (out) => {
        await speak(service, audio());
        const stream = await nextStream(client);
        await wait(stream.exhausted);
        await stream.finish("");
        expect((await out.waitFor(TranscriptionFrame))[0]?.finalized).toBeTruthy();
        expect(context.messages).toEqual([]);
      },
      { downstream: aggregator },
    );
  });

  for (const placement of ["upstream", "aggregator"]) {
    test(`test_vad_from_either_placement_drives_one_stream[${placement}]`, async () => {
      class TestVAD extends VADAnalyzer {
        numFramesRequired(): number {
          return 160;
        }

        voiceConfidence(buffer: Uint8Array): number {
          return buffer.some((b) => b !== 0) ? 1.0 : 0.0;
        }
      }

      const client = new FakeRime(true);
      const service = makeService(client);
      const vad = new TestVAD({
        params: new VADParams({ startSecs: 0.01, stopSecs: 0.01, minVolume: 0 }),
      });
      const processors: FrameProcessor[] =
        placement === "upstream"
          ? [new VADProcessor({ vadAnalyzer: vad }), service]
          : [
              service,
              new LLMUserAggregator(new LLMContext(), {
                params: new LLMUserAggregatorParams({ vadAnalyzer: vad }),
              }),
            ];
      const speech = pcm(0x10, 0x10, 160);
      const silence = new Uint8Array(320);
      const frames: Frame[] = [];
      for (const chunk of [...Array(5).fill(speech), ...Array(5).fill(silence)]) {
        frames.push(audio(chunk), new SleepFrame({ sleep: 0.015 }));
      }
      await runTest(new Pipeline(processors), { framesToSend: frames });
      expect(client.streams.length).toBe(1);
      const stream = client.streams[0] as FakeStream;
      expect(stream.exhausted.isSet()).toBe(true);
      const received = join(stream.chunks);
      expect(received.subarray(0, speech.length * 5)).toEqual(join(Array(5).fill(speech)));
      // received.count(speech) == 5: non-overlapping occurrences of one speech chunk.
      let count = 0;
      for (let i = 0; i + speech.length <= received.length; ) {
        if (speech.every((b, j) => received[i + j] === b)) {
          count += 1;
          i += speech.length;
        } else {
          i += 1;
        }
      }
      expect(count).toBe(5);
    });
  }
});
