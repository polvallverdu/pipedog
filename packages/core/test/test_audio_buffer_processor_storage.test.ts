// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_audio_buffer_processor_storage.py

import { describe, expect, test } from "bun:test";
import { sleep, waitFor } from "@pipedog/asyncio";
import {
  BaseRecordingStorage,
  type BaseRecordingStorageOptions,
} from "../src/audio/recording/base_recording_storage.ts";
import {
  AudioBufferStartRecordingFrame,
  AudioBufferStopRecordingFrame,
  ErrorFrame,
  InputAudioRawFrame,
} from "../src/frames/frames.ts";
import {
  AudioBufferProcessor,
  type AudioBufferProcessorOptions,
} from "../src/processors/audio/audio_buffer_processor.ts";
import { runTest, SleepFrame } from "../src/tests/utils.ts";
import { TaskManager } from "../src/utils/asyncio/task_manager.ts";

const SAMPLE_RATE = 16000;
const ONE_SECOND = SAMPLE_RATE * 2;
const THIRTY_SECONDS = ONE_SECOND * 30;

class _PassthroughResampler {
  async resample(audio: Uint8Array, _inRate: number, _outRate: number): Promise<Uint8Array> {
    return audio;
  }

  async reset(): Promise<void> {}
}

type Call = ["start", number, number] | ["write", Uint8Array] | ["finish"] | ["abort"];

interface FakeStorageOptions extends BaseRecordingStorageOptions {
  writeDelay?: number;
  finishDelay?: number;
  failOnWrite?: number | null;
  error?: Error | null;
}

class FakeStorage extends BaseRecordingStorage {
  calls: Call[] = [];
  _writeDelay: number;
  _finishDelay: number;
  _finished = 0;
  _failOnWrite: number | null;
  _error: Error;
  _writes = 0;

  constructor(options: FakeStorageOptions = {}) {
    const { writeDelay, finishDelay, failOnWrite, error, ...rest } = options;
    super(rest);
    this._writeDelay = writeDelay ?? 0;
    this._finishDelay = finishDelay ?? 0;
    this._failOnWrite = failOnWrite ?? null;
    this._error = error ?? new Error("upload failed");
  }

  protected override async _start(sampleRate: number, numChannels: number): Promise<void> {
    this.calls.push(["start", sampleRate, numChannels]);
  }

  protected override async _write(audio: Uint8Array): Promise<void> {
    const index = this._writes;
    this._writes += 1;
    await sleep(this._writeDelay);
    if (index === this._failOnWrite) {
      throw this._error;
    }
    this.calls.push(["write", audio]);
  }

  protected override async _finish(): Promise<string> {
    await sleep(this._finishDelay);
    this.calls.push(["finish"]);
    this._finished += 1;
    return `fake://recording-${this._finished}`;
  }

  protected override async _abort(): Promise<void> {
    this.calls.push(["abort"]);
  }

  names(): string[] {
    return this.calls.map((call) => call[0]);
  }

  written(): Uint8Array {
    const chunks = this.calls.filter((c) => c[0] === "write").map((c) => c[1] as Uint8Array);
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.length;
    }
    return out;
  }
}

function _makeProcessor(
  storage: FakeStorage,
  options: AudioBufferProcessorOptions = {},
): AudioBufferProcessor {
  const processor = new AudioBufferProcessor({
    sampleRate: SAMPLE_RATE,
    numChannels: 1,
    storage,
    ...options,
  });
  const p = processor as unknown as { _inputResampler: unknown; _outputResampler: unknown };
  p._inputResampler = new _PassthroughResampler();
  p._outputResampler = new _PassthroughResampler();
  return processor;
}

/** 10 ms frames whose samples count up, so order and content can be checked. */
function _userAudio(seconds: number): [InputAudioRawFrame[], Uint8Array] {
  const samples = Math.trunc(SAMPLE_RATE * seconds);
  const audio = new Uint8Array(samples * 2);
  const view = new DataView(audio.buffer);
  for (let i = 0; i < samples; i++) view.setInt16(i * 2, i % 30000, true);
  const frames: InputAudioRawFrame[] = [];
  for (let i = 0; i < audio.length; i += 320) {
    frames.push(
      new InputAudioRawFrame({
        audio: audio.slice(i, i + 320),
        sampleRate: SAMPLE_RATE,
        numChannels: 1,
      }),
    );
  }
  return [frames, audio];
}

describe("TestAudioBufferProcessorStorage", () => {
  test("test_stores_recording_in_thirty_second_chunks", async () => {
    const storage = new FakeStorage();
    const processor = _makeProcessor(storage, { autoStartRecording: true });
    const [frames, audio] = _userAudio(61);

    await runTest(processor, { framesToSend: frames });

    expect(storage.calls[0]).toEqual(["start", SAMPLE_RATE, 1]);
    expect(storage.names().at(-1)).toBe("finish");
    const writes = storage.calls.filter((c) => c[0] === "write").map((c) => c[1] as Uint8Array);
    expect(writes.map((w) => w.length)).toEqual([THIRTY_SECONDS, THIRTY_SECONDS, ONE_SECOND]);
    expect(storage.written()).toEqual(audio);
  });

  test("test_slow_storage_keeps_order_and_stop_does_not_wait", async () => {
    const storage = new FakeStorage({ writeDelay: 0.02, finishDelay: 0.1 });
    const processor = _makeProcessor(storage, { bufferSize: 640, autoStartRecording: true });
    const [frames, audio] = _userAudio(0.2);
    const namesAtStop: string[] = [];
    const stored: [string[], string][] = [];

    processor.eventHandler("on_recording_stopped", async (_processor) => {
      namesAtStop.push(...storage.names());
    });

    processor.eventHandler("on_recording_stored", async (_processor, location: string) => {
      stored.push([storage.names(), location]);
    });

    await runTest(processor, { framesToSend: frames });

    expect(storage.written()).toEqual(audio);
    expect(namesAtStop).not.toContain("finish");
    expect(stored.length).toBe(1);
    const [namesAtStored, location] = stored[0]!;
    expect(namesAtStored.at(-1)).toBe("finish");
    expect(location).toBe("fake://recording-1");
  });

  test("test_recording_stopped_mid_call_is_stored_before_cleanup_ends", async () => {
    const storage = new FakeStorage({ finishDelay: 0.2 });
    const processor = _makeProcessor(storage, { bufferSize: 640 });
    const [frames] = _userAudio(0.1);
    const locations: string[] = [];

    processor.eventHandler("on_recording_stored", async (_processor, location: string) => {
      locations.push(location);
    });

    await runTest(processor, {
      framesToSend: [
        new AudioBufferStartRecordingFrame(),
        new SleepFrame({ sleep: 0.05 }),
        ...frames,
        new SleepFrame({ sleep: 0.05 }),
        new AudioBufferStopRecordingFrame(),
      ],
    });

    expect(storage.names().at(-1)).toBe("finish");
    expect(locations).toEqual(["fake://recording-1"]);
  });

  test("test_failure_aborts_and_pushes_error", async () => {
    const storage = new FakeStorage({ failOnWrite: 1 });
    const processor = _makeProcessor(storage, { bufferSize: 640, autoStartRecording: true });
    const [frames] = _userAudio(0.2);

    await runTest(processor, { framesToSend: frames, expectedUpFrames: [ErrorFrame] });

    expect(storage.names()).toEqual(["start", "write", "abort"]);
  });

  test("test_failure_with_permanent_http_status_keeps_processor_usable", async () => {
    const error = new Error("forbidden") as Error & { statusCode?: number };
    error.statusCode = 403;
    const storage = new FakeStorage({ failOnWrite: 0, error });
    const processor = _makeProcessor(storage, { bufferSize: 640, autoStartRecording: true });
    const [frames] = _userAudio(0.1);

    const [, upFrames] = await runTest(processor, {
      framesToSend: frames,
      expectedUpFrames: [ErrorFrame],
    });

    expect(processor.isUsable).toBe(true);
    expect((upFrames[0] as ErrorFrame).category!.isPermanent).toBe(false);
  });

  test("test_each_recording_is_stored_separately", async () => {
    const storage = new FakeStorage();
    const processor = _makeProcessor(storage, { bufferSize: 640 });
    const [frames] = _userAudio(0.1);

    await runTest(processor, {
      // Input audio is a system frame and would overtake the control
      // frames that start and stop recording, so each group waits.
      framesToSend: [
        new AudioBufferStartRecordingFrame(),
        new SleepFrame({ sleep: 0.05 }),
        ...frames,
        new SleepFrame({ sleep: 0.05 }),
        new AudioBufferStopRecordingFrame(),
        new SleepFrame({ sleep: 0.05 }),
        new AudioBufferStartRecordingFrame(),
        new SleepFrame({ sleep: 0.05 }),
        ...frames,
        new SleepFrame({ sleep: 0.05 }),
        new AudioBufferStopRecordingFrame(),
      ],
    });

    const names = storage.names();
    expect(names[0]).toBe("start");
    expect(names.filter((n) => n === "start").length).toBe(2);
    expect(names.filter((n) => n === "finish").length).toBe(2);
    expect(names[names.indexOf("finish") + 1]).toBe("start");
    expect(names.at(-1)).toBe("finish");
  });

  test("test_recording_without_audio_stores_nothing", async () => {
    const storage = new FakeStorage();
    const processor = _makeProcessor(storage, { autoStartRecording: true });

    await runTest(processor, { framesToSend: [] });

    expect(storage.calls).toEqual([]);
  });

  test("test_cleanup_aborts_storage_that_does_not_finish_in_time", async () => {
    const storage = new FakeStorage({ finishDelay: 10, cleanupTimeoutSecs: 0.2 });
    const processor = _makeProcessor(storage, { bufferSize: 640, autoStartRecording: true });
    const [frames] = _userAudio(0.1);
    const locations: string[] = [];

    processor.eventHandler("on_recording_stored", async (_processor, location: string) => {
      locations.push(location);
    });

    await waitFor(runTest(processor, { framesToSend: frames }), 5);

    expect(storage.names().at(-1)).toBe("abort");
    expect(locations).toEqual([]);
  });

  test("test_sharing_a_storage_between_processors_raises", async () => {
    const storage = new FakeStorage();
    const taskManager = new TaskManager();

    await storage.setup(taskManager);
    await expect(storage.setup(taskManager)).rejects.toThrow(Error);
    await storage.cleanup();
  });

  test("test_storage_reused_after_cleanup_timed_out_stores_the_next_session", async () => {
    const storage = new FakeStorage({ writeDelay: 10, cleanupTimeoutSecs: 0.2 });
    const [firstFrames] = _userAudio(0.1);
    let processor = _makeProcessor(storage, { bufferSize: 640, autoStartRecording: true });
    await waitFor(runTest(processor, { framesToSend: firstFrames }), 5);

    storage._writeDelay = 0;
    storage.calls.length = 0;
    const locations: string[] = [];
    processor = _makeProcessor(storage, { bufferSize: 640, autoStartRecording: true });

    processor.eventHandler("on_recording_stored", async (_processor, location: string) => {
      locations.push(location);
    });

    const [frames, audio] = _userAudio(0.1);
    await runTest(processor, { framesToSend: frames });

    expect(storage.written()).toEqual(audio);
    expect(locations.length).toBe(1);
  });
});
