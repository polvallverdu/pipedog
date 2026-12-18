// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/audio/vad/krisp_viva_vad.py

/**
 * Krisp Voice Activity Detection (VAD) implementation for Pipecat.
 *
 * This module provides a VAD analyzer based on the Krisp VIVA SDK,
 * which can detect voice activity in audio streams with high accuracy.
 * Supports 8kHz, 16kHz, 32kHz, 44.1kHz and 48kHz sample rates.
 *
 * PORTING NOTES:
 * - STUB: the `krisp_audio` VAD session (`VadFloat.create`) has no
 *   edge-compatible JavaScript binding. Pass `sdk` (or call `setKrispVadSdk()`)
 *   to supply one; the default throws "not ported yet" when a session is created.
 *   The shared SDK lifecycle (`KrispVivaSDKManager`) is the one in core.
 */

import { rethrowIfCancelled } from "@pipedog/asyncio";
import {
  intToKrispFrameDuration,
  intToKrispSampleRate,
  KrispVivaSDKManager,
} from "@pipedog/core/audio/krisp_instance";
import { VADAnalyzer, type VADAnalyzerOptions } from "@pipedog/core/audio/vad/vad_analyzer";
import { logger } from "@pipedog/core/utils/logger";

/** A Krisp VAD session: processes float32 frames in [-1, 1] and returns a probability. */
export interface KrispVadSession {
  process(audio: Float32Array): number;
}

/** Configuration passed to `KrispVadSdk.createVadSession` (`krisp_audio.VadSessionConfig`). */
export interface KrispVadSessionConfig {
  inputSampleRate: unknown;
  inputFrameDuration: unknown;
  modelInfo: { path: string };
}

/** The part of the `krisp_audio` SDK the VAD analyzer uses (`VadFloat.create`). */
export interface KrispVadSdk {
  createVadSession(config: KrispVadSessionConfig): KrispVadSession;
}

const STUB_VAD_SDK: KrispVadSdk = {
  createVadSession() {
    // STUB: krisp_audio has no edge-compatible port yet.
    throw new Error("not ported yet: krisp_audio VadFloat (pass the `sdk` option)");
  },
};

let defaultSdk: KrispVadSdk = STUB_VAD_SDK;

/** Install the Krisp VAD SDK binding used by analyzers created without an `sdk` option. */
export function setKrispVadSdk(sdk: KrispVadSdk): void {
  defaultSdk = sdk;
}

function defaultFileExists(path: string): boolean {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  const fs = proc?.getBuiltinModule?.("node:fs") as
    | { statSync(p: string, o: { throwIfNoEntry: false }): { isFile(): boolean } | undefined }
    | undefined;
  if (!fs) {
    // No filesystem on this runtime: the SDK reports a bad path itself.
    return true;
  }
  return fs.statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

function getEnv(name: string): string | undefined {
  return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[
    name
  ];
}

export interface KrispVivaVadAnalyzerOptions extends VADAnalyzerOptions {
  /**
   * Path to the Krisp model file (.kef extension).
   * If null, uses the KRISP_VIVA_VAD_MODEL_PATH environment variable.
   */
  modelPath?: string | null;
  /** Frame duration in milliseconds (default: 10ms). */
  frameDuration?: number;
  /** Krisp SDK binding (default: the one set with `setKrispVadSdk()`, a stub). */
  sdk?: KrispVadSdk | null;
  /** Checks that the model file exists (default: `node:fs` when the runtime has it). */
  fileExists?: ((path: string) => boolean) | null;
}

/** Voice Activity Detection analyzer using the Krisp VIVA SDK. */
export class KrispVivaVadAnalyzer extends VADAnalyzer {
  #sdkAcquired = false;
  #modelPath: string;
  #session: KrispVadSession | null = null;
  #frameDurationMs: number;
  #samplesPerFrame: number | null = null;
  #sdk: KrispVadSdk | null;

  /**
   * Initialize the Krisp VIVA VAD analyzer.
   *
   * @throws Error if modelPath is not provided and KRISP_VIVA_VAD_MODEL_PATH is not set.
   * @throws Error if the model file doesn't have a .kef extension.
   * @throws Error if the model file doesn't exist.
   */
  constructor(options: KrispVivaVadAnalyzerOptions = {}) {
    super(options);
    const sampleRate = options.sampleRate ?? null;
    const frameDuration = options.frameDuration ?? 10;

    logger.debug("Loading Krisp VIVA VAD model...");

    // Set model path, checking environment if not specified
    let modelPath: string | undefined | null = options.modelPath;
    if (!modelPath) {
      modelPath = getEnv("KRISP_VIVA_VAD_MODEL_PATH");
      if (!modelPath) {
        logger.error("Model path is not provided and KRISP_VIVA_VAD_MODEL_PATH is not set.");
        throw new Error("Model path for KrispVivaVADAnalyzer must be provided.");
      }
    }
    this.#modelPath = modelPath;

    if (!this.#modelPath.endsWith(".kef")) {
      throw new Error("Model is expected with .kef extension");
    }

    if (!(options.fileExists ?? defaultFileExists)(this.#modelPath)) {
      throw new Error(`Model file not found: ${this.#modelPath}`);
    }

    this.#sdk = options.sdk ?? null;
    this.#frameDurationMs = frameDuration;
    // Calculate samples per frame if sampleRate is provided
    if (sampleRate !== null) {
      this.#samplesPerFrame = Math.trunc((sampleRate * frameDuration) / 1000);
    }

    // Acquire SDK reference (will initialize on first call)
    KrispVivaSDKManager.acquire();
    this.#sdkAcquired = true;

    logger.debug("Loaded Krisp VIVA VAD");
  }

  /**
   * Create a Krisp VAD session with a specific sample rate.
   *
   * @param sampleRate Sample rate for the session.
   * @param frameDuration Frame duration in milliseconds.
   * @returns Krisp VAD session instance.
   * @throws Error if session creation fails.
   */
  protected _createSession(sampleRate: number, frameDuration: number): KrispVadSession {
    try {
      const config: KrispVadSessionConfig = {
        inputSampleRate: intToKrispSampleRate(sampleRate),
        inputFrameDuration: intToKrispFrameDuration(frameDuration),
        modelInfo: { path: this.#modelPath },
      };

      this.#samplesPerFrame = Math.trunc((sampleRate * frameDuration) / 1000);
      return (this.#sdk ?? defaultSdk).createVadSession(config);
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`Failed to create Krisp VAD session: ${e}`, e);
      throw new Error(`Failed to create Krisp VAD session: ${e}`, { cause: e });
    }
  }

  /**
   * Set the sample rate for audio processing.
   *
   * @param sampleRate Audio sample rate (must be 8000, 16000, 32000, 44100 or 48000 Hz).
   * @throws Error if the sample rate is not supported or VAD session creation fails.
   */
  override setSampleRate(sampleRate: number): void {
    if (
      sampleRate !== 48000 &&
      sampleRate !== 44100 &&
      sampleRate !== 32000 &&
      sampleRate !== 16000 &&
      sampleRate !== 8000
    ) {
      throw new Error(
        `Krisp VIVA VAD sample rate needs to be 8000, 16000, 32000, 44100 or 48000 (sample rate: ${sampleRate})`,
      );
    }

    // Create or recreate session with new sample rate
    try {
      this.#session = this._createSession(sampleRate, this.#frameDurationMs);
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`Failed to set sample rate: ${e}`, e);
      throw new Error(`Failed to create Krisp VAD session: ${e}`, { cause: e });
    }

    super.setSampleRate(sampleRate);
  }

  /**
   * Get the number of audio frames required for analysis.
   *
   * @returns Number of frames (samples) needed for VAD processing based on
   * current sample rate and frame duration.
   */
  numFramesRequired(): number {
    // If already calculated from session creation, return it
    if (this.#samplesPerFrame !== null) {
      return this.#samplesPerFrame;
    }

    // Calculate from current sample rate if available
    if (this.sampleRate > 0) {
      return Math.trunc((this.sampleRate * this.#frameDurationMs) / 1000);
    }

    // Fallback: calculate from initial sample rate if provided
    if (this._initSampleRate !== null) {
      return Math.trunc((this._initSampleRate * this.#frameDurationMs) / 1000);
    }

    // Default fallback: assume 16kHz @ 10ms = 160 samples
    return Math.trunc((16000 * this.#frameDurationMs) / 1000);
  }

  /**
   * Calculate voice activity confidence for the given audio buffer.
   *
   * @param buffer Audio buffer to analyze (bytes, int16 format).
   * @returns Voice confidence score between 0.0 and 1.0.
   */
  voiceConfidence(buffer: Uint8Array): number {
    // Read the session once: cleanup() can clear it at any point during the call.
    const session = this.#session;
    if (session === null) {
      logger.warning("VAD session not initialized. Cannot process audio.");
      return 0.0;
    }

    try {
      // Buffer is int16 (2 bytes per sample), convert to float32 normalized to [-1.0, 1.0]
      if (buffer.byteLength % 2 !== 0) {
        // np.frombuffer raises on a buffer that is not a whole number of int16 samples.
        throw new Error("buffer size must be a multiple of element size");
      }
      const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      const audio = new Float32Array(view.byteLength / 2);
      for (let i = 0; i < audio.length; i++) {
        audio[i] = view.getInt16(i * 2, true) / 32768.0;
      }

      // Process through VAD session
      return session.process(audio);
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`Error analyzing audio with Krisp VIVA VAD: ${e}`, e);
      return 0.0;
    }
  }

  /**
   * Cleanup analyzer resources.
   *
   * The SDK release is guarded so repeated calls do not over-decrement the
   * shared reference count.
   */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    this.#session = null;
    if (this.#sdkAcquired) {
      this.#sdkAcquired = false;
      KrispVivaSDKManager.release();
    }
  }
}
