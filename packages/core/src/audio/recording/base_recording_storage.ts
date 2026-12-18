// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/audio/recording/base_recording_storage.py

/** Interface for where an AudioBufferProcessor's recordings are stored. */

import { CancelledError, Queue, rethrowIfCancelled, type Task, wait } from "@pipedog/asyncio";
import type { BaseTaskManager } from "../../utils/asyncio/task_manager.ts";
import { BaseObject, type BaseObjectOptions } from "../../utils/base_object.ts";
import { logger } from "../../utils/logger.ts";

/**
 * Build the 44-byte header of a 16-bit PCM WAV file.
 *
 * @param sampleRate Sample rate in Hz.
 * @param numChannels Number of interleaved channels.
 * @param dataSize Size in bytes of the audio that follows the header.
 * @returns The header bytes.
 */
export function wavHeader(sampleRate: number, numChannels: number, dataSize: number): Uint8Array {
  const sampleWidth = 2;
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  const ascii = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) header[offset + i] = s.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * sampleWidth, true);
  view.setUint16(32, numChannels * sampleWidth, true);
  view.setUint16(34, sampleWidth * 8, true);
  ascii(36, "data");
  view.setUint32(40, dataSize, true);
  return header;
}

class _StartRecording {
  sampleRate: number;
  numChannels: number;

  constructor(sampleRate: number, numChannels: number) {
    this.sampleRate = sampleRate;
    this.numChannels = numChannels;
  }
}

// Markers on the storage queue, between chunks of audio.
const _STOP_RECORDING: unique symbol = Symbol("STOP_RECORDING");
const _END_OF_STORAGE: unique symbol = Symbol("END_OF_STORAGE");

type StorageItem = _StartRecording | Uint8Array | typeof _STOP_RECORDING | typeof _END_OF_STORAGE;

export interface BaseRecordingStorageOptions extends BaseObjectOptions {
  /**
   * How long `cleanup()` waits for queued recordings to be stored before
   * aborting them. Defaults to 60.
   */
  cleanupTimeoutSecs?: number;
}

/**
 * Where an AudioBufferProcessor's recordings are stored.
 *
 * Given to `AudioBufferProcessor` as `storage`. The processor calls
 * `startRecording()`, `writeAudio()` and `stopRecording()`, which queue the
 * work and return at once. A task of the storage's own, created in
 * `setup()`, runs the queue in order, calling the subclass's `_start()`,
 * `_write()`, `_finish()` and `_abort()`, never two at once.
 *
 * A recording is started on its first audio, so a recording without audio
 * stores nothing. If storing a recording fails, it is aborted, the rest of
 * its audio is dropped and `on_recording_error` fires; the next recording is
 * stored as usual. `cleanup()` waits up to `cleanupTimeoutSecs` for queued
 * recordings, then aborts whatever is left.
 *
 * A storage stores one processor's recordings, so each processor needs its
 * own instance.
 *
 * Event handlers available:
 *
 * - on_recording_stored: Called once a recording is stored, with where it
 *   was stored.
 * - on_recording_error: Called when storing a recording fails, with the
 *   exception.
 *
 * @example
 * ```ts
 * storage.addEventHandler("on_recording_stored", async (storage, location) => {
 *   // ...
 * });
 * ```
 */
export abstract class BaseRecordingStorage extends BaseObject {
  protected _cleanupTimeoutSecs: number;
  protected _queue: Queue<StorageItem> = new Queue();
  protected _task: Task<unknown> | null = null;

  /**
   * Initialize the recording storage.
   *
   * @param options `cleanupTimeoutSecs`, plus the `BaseObject` options.
   */
  constructor(options: BaseRecordingStorageOptions = {}) {
    super(options);
    this._cleanupTimeoutSecs = options.cleanupTimeoutSecs ?? 60;
    this._registerEventHandler("on_recording_stored");
    this._registerEventHandler("on_recording_error");
  }

  /**
   * Start the task that stores recordings.
   *
   * @param taskManager The task manager to run the task with.
   * @throws Error If the storage is already set up, which happens when
   *   processors share this instance.
   */
  override async setup(taskManager: BaseTaskManager): Promise<void> {
    if (this._task) {
      throw new Error(`${this} is already in use; give each AudioBufferProcessor its own instance`);
    }
    await super.setup(taskManager);
    this._task = this.createTask(() => this._storeRecordings(), "store_recordings");
  }

  /**
   * Wait for queued recordings to be stored, then stop.
   *
   * Waits up to `cleanupTimeoutSecs`, then aborts whatever is left.
   */
  override async cleanup(): Promise<void> {
    if (this._task) {
      this._queue.putNowait(_END_OF_STORAGE);
      const [, pending] = await wait([this._task], { timeout: this._cleanupTimeoutSecs });
      if (pending.size > 0) {
        logger.warning(
          `${this}: recordings weren't stored within ${this._cleanupTimeoutSecs}s, aborting`,
        );
        await this.cancelTask(this._task);
      }
      this._task = null;
      // Whatever a timed-out cleanup left queued belongs to this session.
      this._queue = new Queue();
    }
    await super.cleanup();
  }

  /**
   * Queue the start of a new recording.
   *
   * @param sampleRate Sample rate in Hz of the audio that follows.
   * @param numChannels Number of channels in that audio, interleaved.
   */
  async startRecording(sampleRate: number, numChannels: number): Promise<void> {
    this._queue.putNowait(new _StartRecording(sampleRate, numChannels));
  }

  /**
   * Queue the next chunk of the current recording's audio.
   *
   * @param audio 16-bit PCM audio in the format given to `startRecording()`.
   */
  async writeAudio(audio: Uint8Array): Promise<void> {
    this._queue.putNowait(audio);
  }

  /** Queue the end of the current recording, which is then stored. */
  async stopRecording(): Promise<void> {
    this._queue.putNowait(_STOP_RECORDING);
  }

  /**
   * Begin a new recording.
   *
   * @param sampleRate Sample rate in Hz of the audio `_write()` will receive.
   * @param numChannels Number of channels in that audio, interleaved.
   */
  protected abstract _start(sampleRate: number, numChannels: number): Promise<void>;

  /**
   * Add the next chunk of audio to the recording.
   *
   * @param audio 16-bit PCM audio in the format given to `_start()`.
   */
  protected abstract _write(audio: Uint8Array): Promise<void>;

  /**
   * Complete the recording and make it available.
   *
   * @returns Where the recording was stored, such as a URL.
   */
  protected abstract _finish(): Promise<string>;

  /**
   * Discard the recording and release anything held for it.
   *
   * Called after another method raised, or when cleanup times out. Must not
   * raise itself.
   */
  protected abstract _abort(): Promise<void>;

  protected async _storeRecordings(): Promise<void> {
    // The format of the current recording, until its first audio starts it.
    let pendingStart: _StartRecording | null = null;
    // Whether the current recording is started, and whether it failed, in
    // which case the rest of its audio is dropped.
    let recording = false;
    let failed = false;
    try {
      for (;;) {
        const item = await this._queue.get();
        if (item === _END_OF_STORAGE) {
          break;
        }
        try {
          if (item instanceof _StartRecording) {
            pendingStart = item;
            failed = false;
          } else if (item === _STOP_RECORDING) {
            pendingStart = null;
            if (recording) {
              const location = await this._finish();
              recording = false;
              await this._callEventHandler("on_recording_stored", location);
            }
          } else if (item instanceof Uint8Array && !failed) {
            if (!recording && pendingStart) {
              recording = true;
              await this._start(pendingStart.sampleRate, pendingStart.numChannels);
            }
            if (recording) {
              await this._write(item);
            }
          }
        } catch (e) {
          rethrowIfCancelled(e);
          failed = item !== _STOP_RECORDING;
          recording = false;
          await this._abort();
          await this._callEventHandler("on_recording_error", e);
        }
      }
    } catch (e) {
      if (e instanceof CancelledError) {
        if (recording) {
          await this._abort();
        }
      }
      throw e;
    }
  }
}
