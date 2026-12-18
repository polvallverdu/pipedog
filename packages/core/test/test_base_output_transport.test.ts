// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_base_output_transport.py

/** Tests for interruption handling in `BaseOutputTransport`. */

import { describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";

import { Event, sleep, type Task, waitFor } from "@pipedog/asyncio";

import { KeypadEntry } from "../src/audio/dtmf/types.ts";
import { BaseAudioFilter } from "../src/audio/filters/base_audio_filter.ts";
import { BaseAudioMixer } from "../src/audio/mixers/base_audio_mixer.ts";
import { SystemClock } from "../src/clocks/system_clock.ts";
import {
  BotSpeakingFrame,
  BotStartedSpeakingFrame,
  BotStoppedSpeakingFrame,
  CancelFrame,
  EndFrame,
  ErrorFrame,
  type FilterControlFrame,
  FilterEnableFrame,
  FilterUpdateSettingsFrame,
  type Frame,
  FunctionCallInProgressFrame,
  HeartbeatFrame,
  InputAudioRawFrame,
  InterruptionFrame,
  type MixerControlFrame,
  MixerEnableFrame,
  MixerUpdateSettingsFrame,
  OutputAudioRawFrame,
  OutputDTMFFrame,
  OutputDTMFUrgentFrame,
  OutputImageRawFrame,
  OutputTransportMessageFrame,
  OutputTransportMessageUrgentFrame,
  SpriteFrame,
  StartFrame,
  TextFrame,
  TTSAudioRawFrame,
  TTSStartedFrame,
  TTSStoppedFrame,
  TTSTextFrame,
  UserStartedSpeakingFrame,
  VolumeFrame,
  VolumeGainFrame,
} from "../src/frames/frames.ts";
import type { PipelineWorker } from "../src/pipeline/worker.ts";
import { FrameDirection, FrameProcessorSetup } from "../src/processors/frame_processor.ts";
import { runTest } from "../src/tests/utils.ts";
import { BaseOutputTransport } from "../src/transports/base_output.ts";
import { TransportParams } from "../src/transports/base_transport.ts";
import { TaskManager } from "../src/utils/asyncio/task_manager.ts";
import { LOG_LEVELS, type LogLevel, logger } from "../src/utils/logger.ts";

// Lets tests replace methods and read protected state, as upstream does by
// assigning AsyncMock attributes and reading `_private` members.
type Patchable = any;

/** AsyncMock() */
const asyncMock = (impl: (...args: Patchable[]) => Promise<unknown> = async () => undefined) =>
  mock(impl);

/** Minimal mixer that returns the input audio unchanged. */
class _PassthroughMixer extends BaseAudioMixer {
  async start(_sampleRate: number): Promise<void> {}

  async stop(): Promise<void> {}

  async processFrame(_frame: MixerControlFrame): Promise<void> {}

  async mix(audio: Uint8Array): Promise<Uint8Array> {
    return audio;
  }
}

/** Mixer that records its control frames and the bot audio it mixes, in order. */
class _RecordingMixer extends _PassthroughMixer {
  calls: (string | MixerControlFrame)[] = [];

  override async processFrame(frame: MixerControlFrame): Promise<void> {
    this.calls.push(frame);
  }

  override async mix(audio: Uint8Array): Promise<Uint8Array> {
    // Skip the silent chunks mixed on each pass with an empty queue.
    if (audio.some((b) => b !== 0)) {
      this.calls.push(_fingerprint(audio));
    }
    return audio;
  }
}

/** Filter that inverts every byte and records its calls in order. */
class _InvertingFilter extends BaseAudioFilter {
  sampleRate = 0;
  stops = 0;
  calls: (string | FilterControlFrame)[] = [];

  async start(sampleRate: number): Promise<void> {
    this.sampleRate = sampleRate;
  }

  async stop(): Promise<void> {
    this.stops += 1;
  }

  async processFrame(frame: FilterControlFrame): Promise<void> {
    this.calls.push(frame);
  }

  async filter(audio: Uint8Array): Promise<Uint8Array> {
    this.calls.push(_fingerprint(audio));
    return _inverted(audio);
  }
}

function _inverted(audio: Uint8Array): Uint8Array {
  return audio.map((b) => b ^ 0xff);
}

/** Name a chunk by its length and hash, so a failed comparison prints short. */
function _fingerprint(audio: Uint8Array): string {
  return `${audio.length}:${createHash("sha256").update(audio).digest("hex").slice(0, 12)}`;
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

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** bytes([value]) * n */
function filled(value: number, n: number): Uint8Array {
  return new Uint8Array(n).fill(value);
}

/** `b"\x01\x02" * n` */
function repeated(pattern: number[], n: number): Uint8Array {
  const out = new Uint8Array(pattern.length * n);
  for (let i = 0; i < n; i++) out.set(pattern, i * pattern.length);
  return out;
}

/** np.frombuffer(audio, dtype=np.int16) */
function int16(audio: Uint8Array): Int16Array {
  const copy = audio.slice();
  return new Int16Array(copy.buffer, 0, copy.length >> 1);
}

/** The first positional argument of each call to a mock. */
function firstArgs(m: Patchable): Patchable[] {
  return m.mock.calls.map((call: Patchable[]) => call[0]);
}

/**
 * `mock.assert_any_await(frame[, direction])`. A missing direction argument
 * and an explicit `FrameDirection.DOWNSTREAM` are the same call.
 */
function assertAnyAwait(m: Patchable, frame: Frame, direction?: FrameDirection): void {
  const matches = m.mock.calls.some(
    (call: Patchable[]) =>
      call[0] === frame &&
      (direction === undefined
        ? call[1] === undefined || call[1] === FrameDirection.DOWNSTREAM
        : (call[1] ?? FrameDirection.DOWNSTREAM) === direction),
  );
  expect(matches).toBe(true);
}

/** Capture log messages at `level` and above (loguru `logger.add(sink, level=...)`). */
function captureLogs(level: LogLevel): { output: () => string; remove: () => void } {
  const levels = Object.keys(LOG_LEVELS) as LogLevel[];
  const savedLevel = levels.find((l) => logger.isEnabledFor(l)) ?? "CRITICAL";
  let sink = "";
  const removeSink = logger.addSink((record) => {
    if (LOG_LEVELS[record.level] >= LOG_LEVELS[level]) sink += `${record.message}\n`;
  });
  if (LOG_LEVELS[level] < LOG_LEVELS[savedLevel]) logger.setLevel(level);
  return {
    output: () => sink,
    remove: () => {
      logger.setLevel(savedLevel);
      removeSink();
    },
  };
}

function _newTransport(
  options: {
    mixer?: BaseAudioMixer | null;
    audioOutSampleRate?: number | null;
    audioFilter?: BaseAudioFilter | null;
    audioOutVolume?: number;
    audioOutChannels?: number;
  } = {},
): Patchable {
  const params = new TransportParams({
    audioOutEnabled: true,
    audioOutChannels: options.audioOutChannels ?? 1,
    audioOutMixer: options.mixer ?? null,
    audioOutFilter: options.audioFilter ?? null,
    audioOutSampleRate: options.audioOutSampleRate ?? null,
    audioOutVolume: options.audioOutVolume ?? 1.0,
  });
  const transport: Patchable = new BaseOutputTransport(params);
  transport.pushFrame = asyncMock();
  transport.writeFrame = asyncMock(async () => true);
  return transport;
}

async function _makeTransport(
  options: Parameters<typeof _newTransport>[0] = {},
): Promise<Patchable> {
  const transport = _newTransport(options);
  await _startTransport(transport);
  return transport;
}

function _writtenAudio(transport: Patchable): OutputAudioRawFrame[] {
  return firstArgs(transport.writeFrame).filter((f) => f instanceof OutputAudioRawFrame);
}

function _pushed(transport: Patchable): Frame[] {
  return firstArgs(transport.pushFrame);
}

/** Start the transport and return the tasks it starts once it's ready to stream. */
async function _startTransport(transport: Patchable): Promise<Set<Task<unknown>>> {
  const taskManager = new TaskManager();
  const clock = new SystemClock();
  clock.start();
  await transport.setup(
    new FrameProcessorSetup({
      clock,
      taskManager,
      pipelineWorker: { appResources: null } as unknown as PipelineWorker,
    }),
  );
  // Upstream passes the deprecated `StartFrame(audio_out_sample_rate=16000)`,
  // which the transport ignores (the rate comes from the setup).
  const startFrame = new StartFrame();
  await transport.processFrame(startFrame, FrameDirection.DOWNSTREAM);
  const tasksBeforeReady = new Set(taskManager.currentTasks());
  await transport.setTransportReady(startFrame);
  return new Set(taskManager.currentTasks().filter((t) => !tasksBeforeReady.has(t)));
}

describe("TestBaseOutputTransportInterruptions", () => {
  const makeTransport = (mixer: BaseAudioMixer | null = null) => _makeTransport({ mixer });

  const _deliveredText = (transport: Patchable): string[] =>
    _pushed(transport)
      .filter((f) => f instanceof TTSTextFrame)
      .map((f) => (f as TTSTextFrame).text);

  const _waitForText = async (transport: Patchable, text: string): Promise<void> => {
    while (!_deliveredText(transport).includes(text)) {
      await sleep(0.01);
    }
  };

  test("test_uninterruptible_audio_write_finishes_after_interruption", async () => {
    const transport = await makeTransport();
    const entered = new Event();
    const release = new Event();
    const finished = new Event();

    const write = async (frame: Frame) => {
      if (!(frame instanceof OutputAudioRawFrame)) return true;
      entered.set();
      await release.wait();
      finished.set();
      return true;
    };

    transport.writeFrame.mockImplementation(write);
    try {
      const frame = new TTSAudioRawFrame({
        audio: filled(0x01, transport.audioChunkSize),
        sampleRate: transport.sampleRate,
        numChannels: 1,
      });
      frame.interruptible = false;
      await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
      await waitFor(() => entered.wait(), 1);
      await transport.processFrame(new InterruptionFrame(), FrameDirection.DOWNSTREAM);
      release.set();
      await waitFor(() => finished.wait(), 1);
    } finally {
      release.set();
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_interruption_preserves_waiting_and_queued_uninterruptible_text", async () => {
    for (const interruptible of [true, false]) {
      // subTest(interruptible=interruptible)
      const transport = await makeTransport();
      try {
        const now = transport.getClock().getTime();
        const first = new TTSTextFrame({ text: "first", textType: "sentence" });
        first.interruptible = interruptible;
        first.pts = now + 100_000_000;
        const kept = new TTSTextFrame({ text: "kept", textType: "sentence" });
        kept.interruptible = false;
        kept.pts = now + 120_000_000;
        const dropped = new TTSTextFrame({ text: "dropped", textType: "sentence" });
        dropped.pts = now + 130_000_000;
        for (const frame of [first, kept, dropped]) {
          await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
        }
        // The clock is waiting to push the first frame.
        await sleep(0.01);
        expect(_deliveredText(transport)).toEqual([]);

        await transport.processFrame(new InterruptionFrame(), FrameDirection.DOWNSTREAM);
        await waitFor(() => _waitForText(transport, "kept"), 1);
        // Past the time of the last frame.
        await sleep(0.05);
        expect(_deliveredText(transport)).toEqual(interruptible ? ["kept"] : ["first", "kept"]);
      } finally {
        await transport.cancel(new CancelFrame());
      }
    }
  });

  test("test_interruption_keeps_uninterruptible_leftover_audio_and_bot_speaking", async () => {
    const transport = await makeTransport();
    try {
      const chunkSize: number = transport.audioChunkSize;

      // A chunk and a half of uninterruptible audio, then a bit of normal audio:
      // one chunk plays and the rest waits in the buffer.
      const uninterruptible = new TTSAudioRawFrame({
        audio: filled(0x01, Math.floor((chunkSize * 3) / 2)),
        sampleRate: transport.sampleRate,
        numChannels: 1,
      });
      uninterruptible.interruptible = false;
      const normal = new TTSAudioRawFrame({
        audio: filled(0x02, Math.floor(chunkSize / 4)),
        sampleRate: transport.sampleRate,
        numChannels: 1,
      });
      await transport.processFrame(uninterruptible, FrameDirection.DOWNSTREAM);
      await transport.processFrame(normal, FrameDirection.DOWNSTREAM);
      await sleep(0.05);
      let pushed = _pushed(transport).map((f) => f.constructor);
      expect(pushed).toContain(BotStartedSpeakingFrame);

      await transport.processFrame(new InterruptionFrame(), FrameDirection.DOWNSTREAM);

      // The bot is still speaking.
      pushed = _pushed(transport).map((f) => f.constructor);
      expect(pushed).not.toContain(BotStoppedSpeakingFrame);

      // The uninterruptible speech ends: its leftover audio plays, without the
      // normal audio, and the bot stops speaking.
      await transport.processFrame(new TTSStoppedFrame(), FrameDirection.DOWNSTREAM);
      await sleep(0.05);

      const written = concat(..._writtenAudio(transport).map((f) => f.audio));
      expect(written).toEqual(
        concat(uninterruptible.audio, new Uint8Array(Math.floor(chunkSize / 2))),
      );
      pushed = _pushed(transport).map((f) => f.constructor);
      expect(pushed).toContain(BotStoppedSpeakingFrame);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_interruption_stops_bot_speaking_with_only_uninterruptible_control_frames", async () => {
    const transport = await makeTransport();
    const release = new Event();

    const write = async (frame: Frame) => {
      if (frame instanceof OutputAudioRawFrame) {
        await release.wait();
      }
      return true;
    };

    transport.writeFrame.mockImplementation(write);
    try {
      // The bot is speaking, with more audio and a function call (an
      // uninterruptible control frame) queued behind it.
      const audio = new TTSAudioRawFrame({
        audio: filled(0x01, transport.audioChunkSize * 2),
        sampleRate: transport.sampleRate,
        numChannels: 1,
      });
      await transport.processFrame(audio, FrameDirection.DOWNSTREAM);
      const functionCall = new FunctionCallInProgressFrame({
        functionName: "get_weather",
        toolCallId: "1",
        arguments: {},
      });
      await transport.processFrame(functionCall, FrameDirection.DOWNSTREAM);
      await sleep(0.01);
      let pushed = _pushed(transport).map((f) => f.constructor);
      expect(pushed).toContain(BotStartedSpeakingFrame);

      await transport.processFrame(new InterruptionFrame(), FrameDirection.DOWNSTREAM);

      // There's no audio left to play, so the bot stops speaking.
      pushed = _pushed(transport).map((f) => f.constructor);
      expect(pushed).toContain(BotStoppedSpeakingFrame);

      // The function call is kept, and goes on once the write in progress ends.
      release.set();
      await sleep(0.05);
      expect(_pushed(transport)).toContain(functionCall);
    } finally {
      release.set();
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_interruption_with_mixer_keeps_audio_task_and_mixer_output", async () => {
    const transport = _newTransport({ mixer: new _PassthroughMixer() });
    const tasks = await _startTransport(transport);
    try {
      expect(tasks.size).toBeGreaterThan(0);

      // Mixer-only frames flow while the queue is empty.
      await sleep(0.1);
      expect(transport.writeFrame.mock.calls.length).toBeGreaterThan(0);

      await transport.processFrame(new InterruptionFrame(), FrameDirection.DOWNSTREAM);

      // The tasks the transport started are not cancelled and not recreated.
      expect([...tasks].some((task) => task.done())).toBe(false);

      // Mixer frames keep flowing across the interruption.
      const countAfterInterruption = transport.writeFrame.mock.calls.length;
      await sleep(0.1);
      expect(transport.writeFrame.mock.calls.length).toBeGreaterThan(countAfterInterruption);
      expect([...tasks].some((task) => task.done())).toBe(false);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_interruption_without_mixer_keeps_audio_task", async () => {
    const transport = _newTransport({ mixer: null });
    const tasks = await _startTransport(transport);
    try {
      expect(tasks.size).toBeGreaterThan(0);

      await transport.processFrame(new InterruptionFrame(), FrameDirection.DOWNSTREAM);
      await sleep(0.01);

      expect([...tasks].some((task) => task.done())).toBe(false);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_interruption_with_mixer_still_discards_queued_bot_audio", async () => {
    const transport = await makeTransport(new _PassthroughMixer());
    const writeStarted = new Event();
    const releaseWrite = new Event();

    const slowWrite = async (_frame: Frame) => {
      writeStarted.set();
      await releaseWrite.wait();
      return true;
    };

    try {
      // Pause the audio task with a slow write, so the queued bot audio
      // can't be consumed before the interruption arrives.
      transport.writeFrame = asyncMock(slowWrite);
      await writeStarted.wait();

      // Queue bot audio (one full chunk) behind the in-flight write.
      const botAudio = new OutputAudioRawFrame({
        audio: repeated([0x01, 0x02], Math.floor(transport.audioChunkSize / 2)),
        sampleRate: transport.sampleRate,
        numChannels: 1,
      });
      await transport.processFrame(botAudio, FrameDirection.DOWNSTREAM);
      await transport.processFrame(new InterruptionFrame(), FrameDirection.DOWNSTREAM);
      releaseWrite.set();
      await sleep(0.1);

      // The queued bot audio was dropped, while the mixer kept writing.
      const written = _writtenAudio(transport).map((f) => f.audio);
      expect(written.length).toBeGreaterThan(1);
      expect(written.some((a) => bytesEqual(a, botAudio.audio))).toBe(false);
    } finally {
      releaseWrite.set();
      await transport.cancel(new CancelFrame());
    }
  });
});

/** A chunk cut from the audio buffer keeps the `interruptible` flag of the audio it holds. */
describe("TestBaseOutputTransportChunkInterruptibility", () => {
  test("test_chunks_carry_the_flag_of_their_audio", async () => {
    const transport = await _makeTransport({ mixer: null });
    try {
      const chunkSize: number = transport.audioChunkSize;
      const half = Math.floor(chunkSize / 2);

      const frame = (audio: Uint8Array, options: { interruptible: boolean }) => {
        const f = new TTSAudioRawFrame({
          audio,
          sampleRate: transport.sampleRate,
          numChannels: 1,
          contextId: "ctx",
        });
        f.interruptible = options.interruptible;
        return f;
      };

      // One uninterruptible chunk, then a chunk that spans an uninterruptible
      // frame and a plain one, then a plain chunk.
      for (const f of [
        frame(filled(0x01, chunkSize), { interruptible: false }),
        frame(filled(0x02, half), { interruptible: false }),
        frame(filled(0x03, half), { interruptible: true }),
        frame(filled(0x04, chunkSize), { interruptible: true }),
      ]) {
        await transport.processFrame(f, FrameDirection.DOWNSTREAM);
      }
      await sleep(0.1);

      const written = _writtenAudio(transport);
      expect(written.map((w) => w.interruptible)).toEqual([false, false, true]);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });
});

/**
 * Test for the trailing-partial-chunk audio buffer.
 *
 * `MediaSender` only enqueues complete `audioChunkSize` chunks (see
 * `handleAudioFrame`); whatever hasn't reached a full chunk stays buffered.
 * When `TTSStoppedFrame` arrives, that leftover audio is padded with silence
 * to a full chunk and queued for playback (see `handleTtsStopped`), instead
 * of being silently discarded.
 */
describe("TestBaseOutputTransportAudioBuffering", () => {
  test("test_tts_stopped_frame_flushes_partial_chunk_padded_with_silence", async () => {
    const transport = await _makeTransport({ mixer: null });
    try {
      const chunkSize: number = transport.audioChunkSize;

      // A full chunk: gets queued and played immediately, and marks the
      // bot as speaking so `_botStoppedSpeaking` won't just no-op.
      const fullAudio = repeated([0x01, 0x02], Math.floor(chunkSize / 2));
      const fullChunk = new TTSAudioRawFrame({
        audio: fullAudio,
        sampleRate: transport.sampleRate,
        numChannels: 1,
        contextId: "ctx1",
      });
      await transport.processFrame(fullChunk, FrameDirection.DOWNSTREAM);
      await sleep(0.1);
      expect(_pushed(transport).map((f) => f.constructor)).toContain(BotStartedSpeakingFrame);

      let written = concat(..._writtenAudio(transport).map((f) => f.audio));
      expect(written).toEqual(fullAudio);

      // Trailing audio that doesn't fill up a whole chunk, like the last
      // bit of a TTS turn typically would.
      const partialLen = Math.floor(chunkSize / 2);
      const partialAudio = repeated([0x03, 0x04], Math.floor(partialLen / 2));
      const partialChunk = new TTSAudioRawFrame({
        audio: partialAudio,
        sampleRate: transport.sampleRate,
        numChannels: 1,
        contextId: "ctx1",
      });
      await transport.processFrame(partialChunk, FrameDirection.DOWNSTREAM);
      await sleep(0.1);

      // It's sitting in the buffer, not yet written.
      written = concat(..._writtenAudio(transport).map((f) => f.audio));
      expect(written).toEqual(fullAudio);

      // TTSStoppedFrame marks the end of the turn: the leftover audio
      // should be padded with silence and flushed, not discarded.
      await transport.processFrame(
        new TTSStoppedFrame({ contextId: "ctx1" }),
        FrameDirection.DOWNSTREAM,
      );
      await sleep(0.1);

      // Everything written to the transport across both calls: the
      // first full chunk, followed by the flushed partial chunk once
      // it's been padded out to `chunkSize` with silence.
      written = concat(..._writtenAudio(transport).map((f) => f.audio));
      const silencePadding = new Uint8Array(chunkSize - partialLen);
      const expected = concat(fullAudio, partialAudio, silencePadding);
      expect(written).toEqual(expected);

      // The flush drains the buffer, so the next turn starts with its own audio.
      await transport.processFrame(fullChunk, FrameDirection.DOWNSTREAM);
      await sleep(0.1);
      written = concat(..._writtenAudio(transport).map((f) => f.audio));
      expect(written).toEqual(concat(expected, fullAudio));
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_flushed_partial_chunk_keeps_the_channel_count_of_its_audio", async () => {
    const transport = await _makeTransport({ audioOutChannels: 2 });
    try {
      const chunkSize: number = transport.audioChunkSize;

      // Mono audio, one and a half chunks long: one whole chunk and a
      // leftover that the end of the turn pads.
      const audio = repeated([0x01, 0x02], Math.floor((chunkSize * 3) / 4));
      await transport.processFrame(
        new TTSAudioRawFrame({
          audio,
          sampleRate: transport.sampleRate,
          numChannels: 1,
          contextId: "ctx1",
        }),
        FrameDirection.DOWNSTREAM,
      );
      await transport.processFrame(
        new TTSStoppedFrame({ contextId: "ctx1" }),
        FrameDirection.DOWNSTREAM,
      );
      await sleep(0.1);

      const written = _writtenAudio(transport);
      expect(written.map((frame) => frame.audio.length)).toEqual([chunkSize, chunkSize]);
      expect(written.map((frame) => frame.numChannels)).toEqual([1, 1]);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  /**
   * A turn whose entire audio never fills one chunk must still flush as the
   * frame type it was buffered from (e.g. `TTSAudioRawFrame`), so that
   * bot-speaking tracking (which dispatches on frame type) still fires for
   * it, instead of silently skipping start/stop speaking events.
   */
  test("test_tts_stopped_frame_for_short_turn_signals_bot_speaking", async () => {
    const transport = await _makeTransport({ mixer: null });
    try {
      const chunkSize: number = transport.audioChunkSize;

      // Audio shorter than a single chunk: never queued by
      // `handleAudioFrame`, only ever sitting in the buffer.
      const partialAudio = repeated([0x03, 0x04], Math.floor(chunkSize / 4));
      const partialChunk = new TTSAudioRawFrame({
        audio: partialAudio,
        sampleRate: transport.sampleRate,
        numChannels: 1,
        contextId: "ctx1",
      });
      await transport.processFrame(partialChunk, FrameDirection.DOWNSTREAM);
      await sleep(0.1);
      expect(_writtenAudio(transport)).toEqual([]);
      expect(_pushed(transport).map((f) => f.constructor)).not.toContain(BotStartedSpeakingFrame);

      await transport.processFrame(
        new TTSStoppedFrame({ contextId: "ctx1" }),
        FrameDirection.DOWNSTREAM,
      );
      await sleep(0.1);

      // The flushed frame must be written as the buffered frame's
      // original type, not a generic `OutputAudioRawFrame`, so that bot
      // speaking tracking (which dispatches on frame type) recognizes it.
      const writtenFrame = _writtenAudio(transport)[0] as OutputAudioRawFrame;
      expect(writtenFrame).toBeInstanceOf(TTSAudioRawFrame);
      const silencePadding = new Uint8Array(chunkSize - partialAudio.length);
      expect(writtenFrame.audio).toEqual(concat(partialAudio, silencePadding));

      // Bot started and stopped speaking events must have fired even
      // though no full chunk was ever queued for this turn.
      const pushedTypes = _pushed(transport).map((f) => f.constructor);
      expect(pushedTypes).toContain(BotStartedSpeakingFrame);
      expect(pushedTypes).toContain(BotStoppedSpeakingFrame);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });
});

async function _makeWedgingTransport(
  writeFrame: Patchable,
  options: { timeout: number },
): Promise<Patchable> {
  const params = new TransportParams({
    audioOutEnabled: true,
    audioOutEndSilenceSecs: 0,
    writeTimeoutSecs: options.timeout,
  });
  const transport: Patchable = new BaseOutputTransport(params);
  transport.pushFrame = asyncMock();
  transport.writeFrame = writeFrame;

  await transport.setup(
    new FrameProcessorSetup({
      clock: new SystemClock(),
      taskManager: new TaskManager(),
      pipelineWorker: { appResources: null } as unknown as PipelineWorker,
    }),
  );
  const startFrame = new StartFrame();
  await transport.processFrame(startFrame, FrameDirection.DOWNSTREAM);
  await transport.setTransportReady(startFrame);
  return transport;
}

function _oneSecondOfAudio(): OutputAudioRawFrame {
  // 16kHz, 16-bit mono, which the sender splits into 40ms chunks.
  return new OutputAudioRawFrame({
    audio: new Uint8Array(16000 * 2),
    sampleRate: 16000,
    numChannels: 1,
  });
}

/** A peer that stops reading blocks the write on buffers that never drain. */
describe("TestBaseOutputTransportWriteTimeout", () => {
  /** `processFrame` pushes the EndFrame only after `stop()` returns. */
  test("test_end_frame_still_reaches_downstream", async () => {
    const neverReturns = new Event();

    const wedged = async (_frame: unknown) => {
      await neverReturns.wait();
      return true;
    };

    const transport = await _makeWedgingTransport(asyncMock(wedged), { timeout: 0.5 });
    await transport.processFrame(_oneSecondOfAudio(), FrameDirection.DOWNSTREAM);
    await sleep(0.1);

    const endFrame = new EndFrame();
    await waitFor(() => transport.processFrame(endFrame, FrameDirection.DOWNSTREAM), 10.0);

    const pushed = firstArgs(transport.pushFrame);
    expect(pushed).toContain(endFrame);
  });

  /** Paying the timeout per queued frame would hang shutdown by a slower route. */
  test("test_peer_is_written_off_once", async () => {
    const neverReturns = new Event();

    const wedged = async (_frame: unknown) => {
      await neverReturns.wait();
      return true;
    };

    const write = asyncMock(wedged);
    const transport = await _makeWedgingTransport(write, { timeout: 0.3 });

    // A second of audio is 25 chunks, so a per-frame timeout would show up here.
    await transport.processFrame(_oneSecondOfAudio(), FrameDirection.DOWNSTREAM);
    await sleep(1.0);

    expect(write.mock.calls.length).toEqual(1);
    expect(transport.isUsable).toBe(false);
  });

  /** Long playout is legitimately slow; only a stalled write is written off. */
  test("test_slow_write_within_the_bound_is_not_cut_short", async () => {
    const slow = async (_frame: unknown) => {
      await sleep(0.05);
      return true;
    };

    const write = asyncMock(slow);
    const transport = await _makeWedgingTransport(write, { timeout: 1.0 });

    await transport.processFrame(_oneSecondOfAudio(), FrameDirection.DOWNSTREAM);
    await waitFor(() => transport.processFrame(new EndFrame(), FrameDirection.DOWNSTREAM), 30.0);

    // A second of audio is ~25 chunks; a written-off peer would show one
    // write, so the exact count (resampling shifts it) doesn't matter.
    expect(write.mock.calls.length).toBeGreaterThan(20);
    expect(transport.isUsable).toBe(true);
  }, 35_000);

  test("test_a_stuck_write_of_any_frame_writes_off_the_peer", async () => {
    const neverReturns = new Event();

    const wedged = async (_frame: unknown) => {
      await neverReturns.wait();
      return true;
    };

    const write = asyncMock(wedged);
    const transport = await _makeWedgingTransport(write, { timeout: 0.3 });

    const message = new OutputTransportMessageUrgentFrame({ message: { hello: "world" } });
    await waitFor(() => transport.processFrame(message, FrameDirection.DOWNSTREAM), 5.0);
    await transport.processFrame(_oneSecondOfAudio(), FrameDirection.DOWNSTREAM);
    await sleep(0.3);

    // assert_awaited_once_with(message)
    expect(write.mock.calls.length).toEqual(1);
    expect(write.mock.calls[0]).toEqual([message]);
    expect(transport.isUsable).toBe(false);
  });

  // Deprecated upstream API (`audio_out_write_timeout_secs`), not ported.
  test.skip("test_deprecated_audio_out_write_timeout_secs_sets_write_timeout_secs", () => {});
});

/**
 * Tests for audio that has to be resampled to the transport's output rate.
 *
 * `MediaSender` resamples on arrival, ahead of the paced `_audioQueue`, so it
 * sits idle whenever TTS delivers audio in bursts. Its resampler must
 * therefore keep the audio held in its filter across those pauses, and give
 * it up only when the speech run actually ends.
 */
describe("TestBaseOutputTransportResampling", () => {
  const TTS_RATE = 16000;
  const OUT_RATE = 8000;

  const framesFrom = (audio: Uint8Array, chunkSamples: number): TTSAudioRawFrame[] => {
    const chunk = chunkSamples * 2;
    const frames: TTSAudioRawFrame[] = [];
    for (let offset = 0; offset < audio.length; offset += chunk) {
      frames.push(
        new TTSAudioRawFrame({
          audio: audio.slice(offset, offset + chunk),
          sampleRate: TTS_RATE,
          numChannels: 1,
          contextId: "ctx1",
        }),
      );
    }
    return frames;
  };

  /** Split a ramp of TTS-rate audio into frames, as a TTS service would. */
  const _ttsFrames = (sampleCount: number, chunkSamples = 640): TTSAudioRawFrame[] => {
    const audio = new Uint8Array(sampleCount * 2);
    for (let i = 0; i < sampleCount; i++) {
      const v = i % 251;
      audio[i * 2] = v & 0xff;
      audio[i * 2 + 1] = (v >> 8) & 0xff;
    }
    return framesFrom(audio, chunkSamples);
  };

  /** TTS frames holding a constant level, so leftovers are easy to spot. */
  const _constantFrames = (
    value: number,
    sampleCount: number,
    chunkSamples = 640,
  ): TTSAudioRawFrame[] => {
    const samples = new Int16Array(sampleCount).fill(value);
    return framesFrom(new Uint8Array(samples.buffer), chunkSamples);
  };

  const _written = (transport: Patchable): Uint8Array =>
    concat(..._writtenAudio(transport).map((f) => f.audio));

  /**
   * A pause between TTS chunks must not cost any audio.
   *
   * The resampler runs ahead of playback, so a gap between two chunks says
   * nothing about the stream: the audio either side of it is one utterance,
   * and all of it has to reach the transport.
   */
  test("test_delivery_pause_does_not_drop_audio", async () => {
    const transport = await _makeTransport({ audioOutSampleRate: OUT_RATE });
    try {
      const inSamples = 16000;

      for (const [index, frame] of _ttsFrames(inSamples).entries()) {
        if (index === 12) {
          // A delivery pause longer than the resampler's inactivity
          // timeout, e.g. a TTS round trip between two sentences.
          await sleep(0.3);
        }
        await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
      }

      await transport.processFrame(
        new TTSStoppedFrame({ contextId: "ctx1" }),
        FrameDirection.DOWNSTREAM,
      );
      await sleep(0.2);

      // Every input sample reaches the transport, followed by the few
      // milliseconds the resampler's filter delays the audio by, and the
      // silence the last partial chunk is padded with: at most one chunk.
      const expected = Math.floor((inSamples * OUT_RATE) / TTS_RATE);
      const written = Math.floor(_written(transport).length / 2);
      expect(written).toBeGreaterThanOrEqual(expected);
      expect(written).toBeLessThanOrEqual(expected + Math.floor(transport.audioChunkSize / 2));
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  /** Audio cut short is dropped, not carried into what the bot says next. */
  test("test_interruption_does_not_replay_aborted_audio", async () => {
    const transport = await _makeTransport({ audioOutSampleRate: OUT_RATE });
    try {
      for (const frame of _constantFrames(8000, 8000)) {
        await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
      }
      await sleep(0.1);
      expect(_pushed(transport).map((f) => f.constructor)).toContain(BotStartedSpeakingFrame);

      await transport.processFrame(new InterruptionFrame(), FrameDirection.DOWNSTREAM);
      await sleep(0.1);
      const alreadyWritten = _writtenAudio(transport).length;

      // The next turn is entirely negative. The resampler's filter rings
      // by up to about a tenth of a sudden step, while audio left over
      // from the turn that was cut short would come back near +8000.
      for (const frame of _constantFrames(-8000, 8000)) {
        await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
      }
      await transport.processFrame(
        new TTSStoppedFrame({ contextId: "ctx1" }),
        FrameDirection.DOWNSTREAM,
      );
      await sleep(0.2);

      const after = concat(
        ..._writtenAudio(transport)
          .slice(alreadyWritten)
          .map((f) => f.audio),
      );
      const samples = int16(after);
      expect(samples.length).toBeGreaterThan(0);
      expect(samples.reduce((m, v) => Math.max(m, v), -Infinity)).toBeLessThan(
        Math.floor(8000 / 4),
      );
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  /**
   * A TTS turn that produced no audio writes nothing and starts no bot turn.
   *
   * The end of every TTS turn flushes the resampler, which has to give back
   * nothing when no audio went in since the last flush.
   */
  test("test_a_turn_without_audio_writes_nothing", async () => {
    const transport = await _makeTransport({ audioOutSampleRate: OUT_RATE });
    try {
      for (const frame of _ttsFrames(3200)) {
        await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
      }
      await transport.processFrame(
        new TTSStoppedFrame({ contextId: "ctx1" }),
        FrameDirection.DOWNSTREAM,
      );
      await sleep(0.8);
      const written = _written(transport);
      const pushed = transport.pushFrame.mock.calls.length;

      await transport.processFrame(
        new TTSStartedFrame({ contextId: "ctx2" }),
        FrameDirection.DOWNSTREAM,
      );
      await transport.processFrame(
        new TTSStoppedFrame({ contextId: "ctx2" }),
        FrameDirection.DOWNSTREAM,
      );
      await sleep(0.8);

      expect(_written(transport)).toEqual(written);
      const botFrames = _pushed(transport)
        .slice(pushed)
        .filter(
          (f) => f instanceof BotStartedSpeakingFrame || f instanceof BotStoppedSpeakingFrame,
        );
      expect(botFrames).toEqual([]);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  /** The resample log line shows up once, never for a match. */
  test("test_resampling_is_logged_once", async () => {
    const sink = captureLogs("DEBUG");
    const transport = await _makeTransport({ audioOutSampleRate: OUT_RATE });
    try {
      const frames = _ttsFrames(3200);
      const matching = frames.map(
        (frame) =>
          new TTSAudioRawFrame({
            audio: frame.audio,
            sampleRate: OUT_RATE,
            numChannels: 1,
            contextId: "ctx1",
          }),
      );
      for (const frame of [...frames, ...matching, ...frames]) {
        await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
      }

      const output = sink.output();
      expect(
        output.split(`resampling output audio from ${TTS_RATE} Hz to ${OUT_RATE} Hz`).length - 1,
      ).toEqual(1);
      expect(output).not.toContain(`resampling output audio from ${OUT_RATE} Hz`);
      expect(output).toContain(`output audio sample rate ${OUT_RATE} Hz (from transport params)`);
    } finally {
      await transport.cancel(new CancelFrame());
      sink.remove();
    }
  });
});

/** The output filter runs on the audio the pipeline sends, before it is written. */
describe("TestBaseOutputTransportAudioFilter", () => {
  /** One chunk of audio, every byte set to `fill`. */
  const _audio = (transport: Patchable, fill = 1): OutputAudioRawFrame =>
    new OutputAudioRawFrame({
      audio: filled(fill, transport.audioChunkSize),
      sampleRate: transport.sampleRate,
      numChannels: 1,
    });

  const _written = (transport: Patchable): string[] =>
    _writtenAudio(transport).map((f) => _fingerprint(f.audio));

  const _errors = (transport: Patchable): ErrorFrame[] =>
    transport.pushFrame.mock.calls
      .filter(
        (call: Patchable[]) => call[0] instanceof ErrorFrame && call[1] === FrameDirection.UPSTREAM,
      )
      .map((call: Patchable[]) => call[0]);

  test("test_transport_writes_the_filtered_audio", async () => {
    const audioFilter = new _InvertingFilter();
    const transport = await _makeTransport({ audioFilter });
    try {
      expect(audioFilter.sampleRate).toEqual(transport.sampleRate);

      const frame = _audio(transport);
      const audio = frame.audio;
      await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
      await sleep(0.1);
      expect(_written(transport)).toEqual([_fingerprint(_inverted(audio))]);
    } finally {
      await transport.cleanup();
    }
    expect(audioFilter.stops).toEqual(1);
  });

  test("test_transport_skips_a_chunk_the_filter_empties", async () => {
    const audioFilter: Patchable = new _InvertingFilter();
    audioFilter.filter = asyncMock(async () => new Uint8Array(0));
    const transport = await _makeTransport({ audioFilter });
    try {
      await transport.processFrame(_audio(transport), FrameDirection.DOWNSTREAM);
      await sleep(0.1);

      expect(audioFilter.filter.mock.calls.length).toEqual(1);
      expect(_written(transport)).toEqual([]);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_filter_runs_before_the_mixer_and_skips_mixer_audio", async () => {
    const audioFilter = new _InvertingFilter();
    const mixer: Patchable = new _PassthroughMixer();
    mixer.mix = asyncMock(async (audio: Uint8Array) => audio);
    const transport = await _makeTransport({ mixer, audioFilter });
    try {
      const frame = _audio(transport);
      const audio = frame.audio;
      await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
      await sleep(0.1);

      // The mixer mixes a silent chunk on each pass with an empty queue,
      // and the filter gets none of them.
      expect(audioFilter.calls).toEqual([_fingerprint(audio)]);
      const mixed = firstArgs(mixer.mix).map((a) => _fingerprint(a));
      expect(mixed).toContain(_fingerprint(_inverted(audio)));
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_control_frames_reach_the_filter_in_order_with_the_audio", async () => {
    const audioFilter = new _InvertingFilter();
    const transport = await _makeTransport({ audioFilter });
    try {
      const releaseWrite = new Event();

      const heldWrite = async (_frame: Frame) => {
        await releaseWrite.wait();
        return true;
      };

      transport.writeFrame = asyncMock(heldWrite);
      const [first, second, third] = [1, 2, 3].map((fill) => _audio(transport, fill)) as [
        OutputAudioRawFrame,
        OutputAudioRawFrame,
        OutputAudioRawFrame,
      ];
      const audio = [first, second, third].map((frame) => _fingerprint(frame.audio));
      const controls = [
        new FilterEnableFrame({ enable: false }),
        new FilterUpdateSettingsFrame({ settings: {} }),
      ];

      // The first chunk holds the write, so the second chunk is still
      // queued when the control frames arrive.
      await transport.processFrame(first, FrameDirection.DOWNSTREAM);
      await sleep(0.1);
      for (const frame of [second, ...controls, third]) {
        await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
      }
      releaseWrite.set();
      await sleep(0.1);

      expect(audioFilter.calls).toEqual([audio[0], audio[1], ...controls, audio[2]]);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_an_interruption_keeps_the_control_frames", async () => {
    const audioFilter = new _InvertingFilter();
    const transport = await _makeTransport({ audioFilter });
    try {
      const releaseWrite = new Event();

      const heldWrite = async (frame: Frame) => {
        if (frame instanceof OutputAudioRawFrame) {
          await releaseWrite.wait();
        }
        return true;
      };

      transport.writeFrame = asyncMock(heldWrite);
      const [first, second] = [1, 2].map((fill) => _audio(transport, fill)) as [
        OutputAudioRawFrame,
        OutputAudioRawFrame,
      ];
      const audio = _fingerprint(first.audio);
      const controls = [
        new FilterEnableFrame({ enable: false }),
        new FilterUpdateSettingsFrame({ settings: {} }),
      ];

      // The first chunk holds the write, so the control frames and the
      // chunk between them are still queued when the user interrupts.
      await transport.processFrame(first, FrameDirection.DOWNSTREAM);
      await sleep(0.1);
      for (const frame of [controls[0], second, controls[1]]) {
        await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
      }
      await transport.processFrame(new InterruptionFrame(), FrameDirection.DOWNSTREAM);
      releaseWrite.set();
      await sleep(0.1);

      expect(audioFilter.calls).toEqual([audio, ...controls]);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_failing_filter_is_reported_and_audio_passes_through", async () => {
    const audioFilter: Patchable = new _InvertingFilter();
    audioFilter.filter = asyncMock(async () => {
      throw new Error("license rejected");
    });
    const transport = await _makeTransport({ audioFilter });
    try {
      const [first, second] = [_audio(transport, 1), _audio(transport, 2)];
      const audio = [first, second].map((frame) => _fingerprint(frame.audio));
      for (const frame of [first, second]) {
        await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
      }
      await sleep(0.1);

      expect(audioFilter.filter.mock.calls.length).toEqual(1);
      expect(_written(transport)).toEqual(audio);
      const errors = _errors(transport);
      expect(errors.length).toEqual(1);
      expect(errors[0]?.exception).toBeInstanceOf(Error);
      expect(transport.isUsable).toBe(true);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_filter_that_fails_to_start_is_reported_and_never_used", async () => {
    const audioFilter: Patchable = new _InvertingFilter();
    audioFilter.start = asyncMock(async () => {
      throw new Error("license rejected");
    });
    audioFilter.filter = asyncMock(async () => {
      throw new Error("filter called");
    });
    const transport = await _makeTransport({ audioFilter });
    try {
      const frame = _audio(transport);
      const audio = frame.audio;
      await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
      await sleep(0.1);

      expect(audioFilter.filter).not.toHaveBeenCalled();
      expect(_written(transport)).toEqual([_fingerprint(audio)]);
      expect(_errors(transport).length).toEqual(1);
      expect(transport.isUsable).toBe(true);
    } finally {
      await transport.cleanup();
    }
    // Stopped anyway, to release whatever start() acquired before failing.
    expect(audioFilter.stops).toEqual(1);
  });
});

/** Mixer control frames take effect in order with the audio, then go on. */
describe("TestBaseOutputTransportMixer", () => {
  /** One chunk of audio, every byte set to `fill`. */
  const _audio = (transport: Patchable, fill = 1): OutputAudioRawFrame =>
    new OutputAudioRawFrame({
      audio: filled(fill, transport.audioChunkSize),
      sampleRate: transport.sampleRate,
      numChannels: 1,
    });

  /** Hold every audio write until the returned event is set. */
  const _holdWrites = async (transport: Patchable): Promise<Event> => {
    const releaseWrite = new Event();

    const heldWrite = async (frame: Frame) => {
      if (frame instanceof OutputAudioRawFrame) {
        await releaseWrite.wait();
      }
      return true;
    };

    transport.writeFrame = asyncMock(heldWrite);
    // The mixer writes silence while the queue is empty, so wait for that
    // write to be held.
    await sleep(0.1);
    return releaseWrite;
  };

  test("test_control_frames_reach_the_mixer_in_order_with_the_audio", async () => {
    const mixer = new _RecordingMixer();
    const transport = await _makeTransport({ mixer });
    try {
      const releaseWrite = await _holdWrites(transport);
      const [first, second] = [1, 2].map((fill) => _audio(transport, fill)) as [
        OutputAudioRawFrame,
        OutputAudioRawFrame,
      ];
      const audio = [first, second].map((frame) => _fingerprint(frame.audio));
      const controls = [
        new MixerEnableFrame({ enable: false }),
        new MixerUpdateSettingsFrame({ settings: {} }),
      ];

      for (const frame of [first, ...controls, second]) {
        await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
      }
      expect(mixer.calls).toEqual([]);

      releaseWrite.set();
      await sleep(0.1);
      expect(mixer.calls).toEqual([audio[0], ...controls, audio[1]]);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_control_frames_are_passed_on", async () => {
    for (const mixer of [null, new _RecordingMixer()]) {
      // subTest(mixer=mixer)
      const transport = await _makeTransport({ mixer });
      try {
        const frame = new MixerEnableFrame({ enable: false });
        await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
        await sleep(0.1);

        assertAnyAwait(transport.pushFrame, frame);
      } finally {
        await transport.cancel(new CancelFrame());
      }
    }
  });

  test("test_an_interruption_keeps_the_control_frames", async () => {
    const mixer = new _RecordingMixer();
    const transport = await _makeTransport({ mixer });
    try {
      const releaseWrite = await _holdWrites(transport);
      const controls = [
        new MixerEnableFrame({ enable: false }),
        new MixerEnableFrame({ enable: true }),
      ];

      // The control frames and the chunk between them are still queued
      // when the user interrupts.
      for (const frame of [controls[0], _audio(transport), controls[1]]) {
        await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
      }
      await transport.processFrame(new InterruptionFrame(), FrameDirection.DOWNSTREAM);
      releaseWrite.set();
      await sleep(0.1);

      expect(mixer.calls).toEqual(controls);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });
});

/** The output volume, and the gain on it, scale the audio that follows them. */
describe("TestBaseOutputTransportVolume", () => {
  /** One chunk of audio, every sample set to `sample`. */
  const _audio = (transport: Patchable, sample = 1000): OutputAudioRawFrame => {
    const samples = new Int16Array(Math.floor(transport.audioChunkSize / 2)).fill(sample);
    return new OutputAudioRawFrame({
      audio: new Uint8Array(samples.buffer),
      sampleRate: transport.sampleRate,
      numChannels: 1,
    });
  };

  /** The first sample of each chunk written, in order. */
  const _written = (transport: Patchable): number[] =>
    _writtenAudio(transport).map((f) => int16(f.audio)[0] as number);

  test("test_transport_writes_audio_at_its_volume", async () => {
    const transport = await _makeTransport({ audioOutVolume: 0.5 });
    try {
      await transport.processFrame(_audio(transport), FrameDirection.DOWNSTREAM);
      await sleep(0.1);

      expect(_written(transport)).toEqual([500]);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_volume_and_gain_scale_the_audio_after_them", async () => {
    const transport = await _makeTransport();
    try {
      const frames = [
        _audio(transport),
        new VolumeFrame({ volume: 0.5 }),
        _audio(transport),
        new VolumeGainFrame({ gain: 0.5 }),
        _audio(transport),
        new VolumeGainFrame({ gain: 1.0 }),
        _audio(transport),
      ];
      for (const frame of frames) {
        await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
      }
      await sleep(0.1);

      expect(_written(transport)).toEqual([1000, 500, 250, 500]);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_an_interruption_keeps_the_gain_frames", async () => {
    const transport = await _makeTransport();
    try {
      const releaseWrite = new Event();

      const heldWrite = async (_frame: Frame) => {
        await releaseWrite.wait();
        return true;
      };

      transport.writeFrame = asyncMock(heldWrite);

      // The first chunk holds the write, so the gain frames and the quiet
      // chunk between them are still queued when the user interrupts.
      await transport.processFrame(_audio(transport), FrameDirection.DOWNSTREAM);
      await sleep(0.1);
      for (const frame of [
        new VolumeGainFrame({ gain: 0.5 }),
        _audio(transport),
        new VolumeGainFrame({ gain: 1.0 }),
      ]) {
        await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
      }
      await transport.processFrame(new InterruptionFrame(), FrameDirection.DOWNSTREAM);
      releaseWrite.set();
      await transport.processFrame(_audio(transport), FrameDirection.DOWNSTREAM);
      await sleep(0.1);

      // The quiet chunk is dropped, and the audio after it plays at full
      // volume again.
      expect(_written(transport)).toEqual([1000, 1000]);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_a_loud_gain_clips_to_the_sample_range", async () => {
    const transport = await _makeTransport();
    try {
      for (const frame of [new VolumeGainFrame({ gain: 2.0 }), _audio(transport, 30000)]) {
        await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
      }
      await sleep(0.1);

      expect(_written(transport)).toEqual([32767]);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });
});

/** Frames reach `writeFrame` when they take effect. */
describe("TestBaseOutputTransportWriteFrame", () => {
  const _written = (transport: Patchable): Frame[] => firstArgs(transport.writeFrame);

  const _startNativeDtmfTransport = async (): Promise<Patchable> => {
    class _Transport extends BaseOutputTransport {
      protected override _supportsNativeDtmf(): boolean {
        return true;
      }
    }

    const transport: Patchable = new _Transport(new TransportParams({ audioOutEnabled: true }));
    transport.pushFrame = asyncMock();
    transport.writeFrame = asyncMock(async () => true);
    await _startTransport(transport);
    return transport;
  };

  test("test_downstream_system_frames_are_written_right_away", async () => {
    const transport = await _makeTransport();
    try {
      const frame = new UserStartedSpeakingFrame();
      await transport.processFrame(frame, FrameDirection.DOWNSTREAM);

      expect(_written(transport)).toContain(frame);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_heartbeat_passes_queued_audio_while_other_control_frames_wait", async () => {
    const transport = await _makeTransport({ audioOutSampleRate: 16000 });
    try {
      const writeStarted = new Event();
      const releaseWrite = new Event();

      const write = async (frame: Frame): Promise<boolean> => {
        if (frame instanceof OutputAudioRawFrame) {
          writeStarted.set();
          await releaseWrite.wait();
        }
        return true;
      };

      transport.writeFrame.mockImplementation(write);
      await transport.processFrame(_oneSecondOfAudio(), FrameDirection.DOWNSTREAM);
      await waitFor(() => writeStarted.wait(), 1);

      const nextTurn = new TTSStartedFrame();
      const heartbeat = new HeartbeatFrame({ timestamp: transport.getClock().getTime() });
      await transport.processFrame(nextTurn, FrameDirection.DOWNSTREAM);
      await transport.processFrame(heartbeat, FrameDirection.DOWNSTREAM);
      assertAnyAwait(transport.pushFrame, heartbeat, FrameDirection.DOWNSTREAM);
      expect(_written(transport)).toContain(heartbeat);
      expect(_written(transport)).not.toContain(nextTurn);

      releaseWrite.set();
      await transport.processFrame(new EndFrame(), FrameDirection.DOWNSTREAM);
      expect(_written(transport)).toContain(nextTurn);
      expect(_written(transport).filter((f) => f === heartbeat).length).toEqual(1);
      const pushed = _pushed(transport);
      expect(pushed.filter((f) => f === heartbeat || f === nextTurn)).toEqual([
        heartbeat,
        nextTurn,
      ]);
    } finally {
      await transport.cleanup();
    }
  });

  test("test_input_frames_are_not_written", async () => {
    const transport = await _makeTransport();
    try {
      const frame = new InputAudioRawFrame({
        audio: new Uint8Array(2 * 160),
        sampleRate: 16000,
        numChannels: 1,
      });
      await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
      await sleep(0.1);

      expect(_written(transport)).toEqual([]);
      assertAnyAwait(transport.pushFrame, frame, FrameDirection.DOWNSTREAM);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_upstream_frames_are_written_right_away_and_passed_on", async () => {
    const transport = await _makeTransport();
    try {
      for (const frame of [new ErrorFrame({ error: "error" }), new TextFrame({ text: "hello" })]) {
        // subTest(frame=frame.name)
        await transport.processFrame(frame, FrameDirection.UPSTREAM);
        expect(_written(transport).filter((f) => f === frame).length).toEqual(1);

        await sleep(0.1);
        const pushes = transport.pushFrame.mock.calls.filter(
          (call: Patchable[]) => call[0] === frame,
        );
        expect(pushes).toEqual([[frame, FrameDirection.UPSTREAM]]);
        expect(_written(transport).filter((f) => f === frame).length).toEqual(1);
      }
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_upstream_output_and_audio_control_frames_are_passed_on_unwritten", async () => {
    const transport = await _makeTransport({
      mixer: new _PassthroughMixer(),
      audioFilter: new _InvertingFilter(),
    });
    try {
      const image = new OutputImageRawFrame({
        image: new Uint8Array(12),
        size: [2, 2],
        format: "RGB",
      });
      const frames: Frame[] = [
        new TTSAudioRawFrame({
          audio: filled(0x01, transport.audioChunkSize),
          sampleRate: transport.sampleRate,
          numChannels: 1,
        }),
        image,
        new SpriteFrame({ images: [image] }),
        new OutputTransportMessageFrame({ message: { hello: "world" } }),
        new OutputDTMFFrame({ button: KeypadEntry.ONE }),
        new MixerEnableFrame({ enable: false }),
        new FilterEnableFrame({ enable: false }),
        new VolumeFrame({ volume: 0.5 }),
        new VolumeGainFrame({ gain: 0.5 }),
      ];
      for (const frame of frames) {
        await transport.processFrame(frame, FrameDirection.UPSTREAM);
      }
      await sleep(0.1);

      const written = _written(transport);
      for (const frame of frames) {
        expect(written).not.toContain(frame);
        assertAnyAwait(transport.pushFrame, frame, FrameDirection.UPSTREAM);
      }
      expect(written.some((frame) => frame instanceof BotStartedSpeakingFrame)).toBe(false);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_start_end_cancel_and_interruption_frames_are_not_written", async () => {
    for (const last of [new EndFrame(), new CancelFrame()]) {
      // subTest(last=last.name)
      const transport = await _makeTransport();
      await transport.processFrame(new InterruptionFrame(), FrameDirection.DOWNSTREAM);
      await transport.processFrame(last, FrameDirection.DOWNSTREAM);

      const written = _written(transport);
      expect(
        written.some(
          (frame) =>
            frame instanceof StartFrame ||
            frame instanceof EndFrame ||
            frame instanceof CancelFrame ||
            frame instanceof InterruptionFrame,
        ),
      ).toBe(false);
    }
  });

  test("test_timed_frames_are_written_when_due", async () => {
    const transport = await _makeTransport();
    try {
      const frame = new TTSTextFrame({ text: "hello", textType: "sentence" });
      frame.pts = transport.getClock().getTime() + 100_000_000;
      await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
      await sleep(0.05);
      expect(_written(transport)).not.toContain(frame);

      await sleep(0.1);
      expect(_written(transport)).toContain(frame);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_bot_speaking_frames_are_written_around_the_audio", async () => {
    const transport = await _makeTransport();
    try {
      const audio = new TTSAudioRawFrame({
        audio: filled(0x01, transport.audioChunkSize),
        sampleRate: transport.sampleRate,
        numChannels: 1,
      });
      await transport.processFrame(audio, FrameDirection.DOWNSTREAM);
      await transport.processFrame(new TTSStoppedFrame(), FrameDirection.DOWNSTREAM);
      await sleep(0.1);

      expect(_written(transport).map((frame) => frame.constructor)).toEqual([
        BotStartedSpeakingFrame,
        BotSpeakingFrame,
        TTSAudioRawFrame,
        TTSStoppedFrame,
        BotStoppedSpeakingFrame,
      ]);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_mixer_filter_and_volume_frames_are_not_written", async () => {
    for (const [mixer, audioFilter] of [
      [null, null],
      [new _PassthroughMixer(), new _InvertingFilter()],
    ] as [BaseAudioMixer | null, BaseAudioFilter | null][]) {
      // subTest(mixer=mixer, audio_filter=audio_filter)
      const transport = await _makeTransport({ mixer, audioFilter });
      try {
        const frames = [
          new MixerEnableFrame({ enable: true }),
          new FilterEnableFrame({ enable: true }),
          new VolumeFrame({ volume: 1.0 }),
          new VolumeGainFrame({ gain: 1.0 }),
        ];
        for (const frame of frames) {
          await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
        }
        await sleep(0.1);

        const written = _written(transport);
        for (const frame of frames) {
          expect(written).not.toContain(frame);
        }
      } finally {
        await transport.cancel(new CancelFrame());
      }
    }
  });

  test("test_transport_messages_are_written", async () => {
    const transport = await _makeTransport();
    try {
      const queued = new OutputTransportMessageFrame({ message: { urgent: false } });
      const urgent = new OutputTransportMessageUrgentFrame({ message: { urgent: true } });
      await transport.processFrame(queued, FrameDirection.DOWNSTREAM);
      await transport.processFrame(urgent, FrameDirection.DOWNSTREAM);
      await sleep(0.1);

      const written = _written(transport);
      expect(written).toContain(queued);
      expect(written).toContain(urgent);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_dtmf_is_written_with_native_dtmf", async () => {
    const transport = await _startNativeDtmfTransport();
    try {
      const queued = new OutputDTMFFrame({ button: KeypadEntry.ONE });
      const urgent = new OutputDTMFUrgentFrame({ button: KeypadEntry.TWO });
      await transport.processFrame(queued, FrameDirection.DOWNSTREAM);
      await transport.processFrame(urgent, FrameDirection.DOWNSTREAM);
      await sleep(0.1);

      const written = _written(transport);
      expect(written).toContain(queued);
      expect(written).toContain(urgent);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_urgent_frames_are_written_from_either_direction_and_go_no_further", async () => {
    const transport = await _startNativeDtmfTransport();
    try {
      for (const direction of [FrameDirection.DOWNSTREAM, FrameDirection.UPSTREAM]) {
        // subTest(direction=direction.name)
        const message = new OutputTransportMessageUrgentFrame({ message: { hello: "world" } });
        const dtmf = new OutputDTMFUrgentFrame({ button: KeypadEntry.ONE });
        await transport.processFrame(message, direction);
        await transport.processFrame(dtmf, direction);

        const written = _written(transport);
        const pushed = _pushed(transport);
        expect(written).toContain(message);
        expect(written).toContain(dtmf);
        expect(pushed).not.toContain(message);
        expect(pushed).not.toContain(dtmf);
      }
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_native_dtmf_that_write_frame_does_not_take_is_logged", async () => {
    const sink = captureLogs("WARNING");
    const transport = await _startNativeDtmfTransport();
    transport.writeFrame.mockImplementation(async () => false);
    try {
      const dtmf = new OutputDTMFUrgentFrame({ button: KeypadEntry.ONE });
      await transport.processFrame(dtmf, FrameDirection.DOWNSTREAM);

      expect(sink.output()).toContain("supports native DTMF, but write_frame() didn't write");
    } finally {
      sink.remove();
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_dtmf_is_written_as_tones_without_native_dtmf", async () => {
    const transport = await _makeTransport();
    try {
      const dtmf = new OutputDTMFUrgentFrame({ button: KeypadEntry.ONE });
      await transport.processFrame(dtmf, FrameDirection.DOWNSTREAM);
      await sleep(0.1);

      const written = _written(transport);
      expect(written).not.toContain(dtmf);
      expect(written.some((frame) => frame instanceof OutputAudioRawFrame)).toBe(true);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });
});

/**
 * Transports that override the deprecated write methods keep working.
 *
 * The deprecated write methods (`send_message`, `write_audio_frame`,
 * `write_transport_frame`, `write_dtmf`) and the `__init_subclass__` hook that
 * routes frames through a subclass's override of them are not ported:
 * transports override `writeFrame()`.
 */
describe("TestBaseOutputTransportDeprecatedWrites", () => {
  test.skip("test_audio_reaches_an_override_of_write_audio_frame", () => {});
  test.skip("test_other_frames_reach_an_override_of_write_transport_frame", () => {});
  test.skip("test_an_override_calling_super_reaches_write_frame", () => {});
  test.skip("test_messages_reach_an_override_of_send_message", () => {});
  test.skip("test_calling_send_message_writes_through_write_frame", () => {});
  test.skip("test_calling_write_audio_frame_writes_through_write_frame", () => {});
  test.skip("test_dtmf_reaches_an_override_of_write_dtmf_calling_super", () => {});
  test.skip("test_calling_write_dtmf_writes_through_write_frame", () => {});
});

/** An output transport that records the audio it is given to write. */
class _RecordingOutputTransport extends BaseOutputTransport {
  writtenAudio: OutputAudioRawFrame[] = [];

  override async start(frame: StartFrame): Promise<void> {
    await super.start(frame);
    await this.setTransportReady(frame);
  }

  override async writeFrame(frame: Frame): Promise<boolean> {
    if (frame instanceof OutputAudioRawFrame) {
      this.writtenAudio.push(frame);
    }
    return true;
  }
}

describe("TestBaseOutputTransportSkipPacing", () => {
  const _transport = (options: { skipPacing: boolean }): _RecordingOutputTransport =>
    new _RecordingOutputTransport(
      new TransportParams({
        audioOutEnabled: true,
        audioOutSampleRate: 16000,
        audioOutEndSilenceSecs: 0,
        audioOutSkipPacing: options.skipPacing,
      }),
    );

  const _turn = (): Frame[] => {
    // 100 ms of audio, then 50 ms the user can't interrupt.
    const first = new TTSAudioRawFrame({
      audio: repeated([0x01, 0x02], 1600),
      sampleRate: 16000,
      numChannels: 1,
      contextId: "ctx",
    });
    const second = new TTSAudioRawFrame({
      audio: repeated([0x03, 0x04], 800),
      sampleRate: 16000,
      numChannels: 1,
      contextId: "ctx",
    });
    second.interruptible = false;
    return [first, second, new TTSStoppedFrame({ contextId: "ctx" })];
  };

  test("test_audio_is_written_in_chunks_whether_paced_or_not", async () => {
    for (const skipPacing of [false, true]) {
      const transport = _transport({ skipPacing });
      await runTest(transport, { framesToSend: _turn() });

      // 40 ms chunks, each with the flag of its audio, the last one padded with silence.
      const written = transport.writtenAudio;
      expect(written.map((f) => f.audio.length)).toEqual([1280, 1280, 1280, 1280]);
      expect(written.map((f) => f.interruptible)).toEqual([true, true, false, false]);
    }
  });

  test("test_unpaced_audio_cannot_be_mixed", () => {
    expect(
      () =>
        new BaseOutputTransport(
          new TransportParams({ audioOutSkipPacing: true, audioOutMixer: new _PassthroughMixer() }),
        ),
    ).toThrow();
  });
});
