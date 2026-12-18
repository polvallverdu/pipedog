// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/audio/filters/krisp_viva_filter.py

/**
 * Krisp noise reduction audio filter for Pipecat.
 *
 * This module provides an audio filter implementation using Krisp VIVA SDK.
 *
 * PORTING NOTES:
 * - STUB: the `krisp_audio` SDK has no edge-compatible JavaScript binding. The
 *   filter is ported against the `KrispFilterSdk` interface below; the default
 *   SDK throws "not ported yet". Supply a binding with the `krispAudio` option.
 *   The module is "partial" for this reason. (`KrispVivaSDKManager` in core has
 *   its own binding hook, `setKrispAudioSdk()`.)
 * - Deprecated upstream API not ported: the `KRISP_VIVA_MODEL_PATH` environment
 *   variable fallback (deprecated since 0.0.99).
 * - DIVERGENCE: the file checks use `node:fs` through `process.getBuiltinModule`
 *   when available; override with the `fileExists` option on other runtimes.
 */

import { rethrowIfCancelled } from "@pipedog/asyncio";
import { BaseAudioFilter } from "@pipedog/core/audio/filters/base_audio_filter";
import {
  intToKrispFrameDuration,
  intToKrispSampleRate,
  KrispVivaSDKManager,
  krispSdkUsesNanobindBindings,
} from "@pipedog/core/audio/krisp_instance";
import { type FilterControlFrame, FilterEnableFrame } from "@pipedog/core/frames/frames";
import { logger } from "@pipedog/core/utils/logger";

/** A Krisp noise cancellation session (`krisp_audio.NcInt16`). */
export interface KrispNcSession {
  process(frame: Int16Array, noiseSuppressionLevel: number): Int16Array;
}

/** A Krisp TTS detector session (`krisp_audio.TtsDetectorFloat`). */
export interface KrispTtsDetector {
  process(frame: Float32Array): number;
}

/** The subset of the `krisp_audio` SDK surface this filter uses. */
export interface KrispFilterSdk {
  ModelInfo: new () => { path: string };
  NcSessionConfig: new () => {
    inputSampleRate: unknown;
    inputFrameDuration: unknown;
    outputSampleRate: unknown;
    modelInfo: unknown;
  };
  NcInt16: { create(config: unknown): KrispNcSession };
  TtsDetectionSessionConfig: new () => {
    inputSampleRate: unknown;
    inputFrameDuration: unknown;
    modelInfo: unknown;
  };
  TtsDetectorFloat: { create(config: unknown): KrispTtsDetector };
}

function notPorted(): never {
  throw new Error("krisp_audio is not ported yet");
}

// STUB: every use of the placeholder SDK throws.
const STUB_SDK: KrispFilterSdk = {
  ModelInfo: notPorted as unknown as KrispFilterSdk["ModelInfo"],
  NcSessionConfig: notPorted as unknown as KrispFilterSdk["NcSessionConfig"],
  NcInt16: { create: notPorted },
  TtsDetectionSessionConfig: notPorted as unknown as KrispFilterSdk["TtsDetectionSessionConfig"],
  TtsDetectorFloat: { create: notPorted },
};

// Seconds of no TTS before considering the TTS stream cleared.
const _TTS_CLEARED_COOLDOWN = 0.5;

function getEnv(name: string): string | undefined {
  return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[
    name
  ];
}

function defaultFileExists(path: string): boolean {
  const proc = (
    globalThis as {
      process?: { getBuiltinModule?: (id: string) => unknown };
    }
  ).process;
  const fs = proc?.getBuiltinModule?.("node:fs") as
    | { statSync(path: string): { isFile(): boolean } }
    | undefined;
  if (!fs) {
    throw new Error("No filesystem available: pass the `fileExists` option.");
  }
  try {
    return fs.statSync(path).isFile();
  } catch {
    return false;
  }
}

export interface KrispVivaFilterOptions {
  /**
   * Path to the Krisp NC model file (.kef extension). If undefined, uses the
   * KRISP_VIVA_FILTER_MODEL_PATH environment variable.
   */
  modelPath?: string | null;
  /** Frame duration in milliseconds. Defaults to 10. */
  frameDuration?: number;
  /** Noise suppression level. Defaults to 100. */
  noiseSuppressionLevel?: number;
  /** Krisp SDK API key. If empty, falls back to the KRISP_VIVA_API_KEY environment variable. */
  apiKey?: string;
  /**
   * Path to the Krisp TTS detection model file (.kef extension). If undefined,
   * uses the KRISP_VIVA_TTS_MODEL_PATH environment variable. When not set, TTS
   * detection is disabled and NC starts immediately.
   */
  ttsModelPath?: string | null;
  /**
   * Probability threshold (0-1) above which a frame is classified as containing
   * TTS. Only used when ttsModelPath is set. Defaults to 0.5.
   */
  ttsThreshold?: number;
  /**
   * Seconds to wait for TTS before starting NC. If no TTS is detected within
   * this window the NC filter activates immediately. Only used when ttsModelPath
   * is set. Defaults to 3.0.
   */
  ttsDetectionTimeout?: number;
  /** The `krisp_audio` binding (default: a stub that throws "not ported yet"). */
  krispAudio?: KrispFilterSdk;
  /** File existence check (default: `node:fs` when available). */
  fileExists?: (path: string) => boolean;
}

/**
 * Audio filter using the Krisp VIVA SDK.
 *
 * Provides real-time noise reduction for audio streams using Krisp's
 * proprietary noise suppression algorithms. This filter requires a
 * valid Krisp model file to operate.
 *
 * Optionally supports TTS detection (iPhone screening feature is standalone model) to delay voice isolation until
 * bot speech playback has stopped, preventing later real human speech suppression artifacts.
 * Provide `ttsModelPath` (or set the `KRISP_VIVA_TTS_MODEL_PATH` environment variable) to enable this feature.
 */
export class KrispVivaFilter extends BaseAudioFilter {
  #krispAudio: KrispFilterSdk;
  #apiKey: string;
  #modelPath: string;
  #ttsModelPath: string | undefined;
  #session: KrispNcSession | null = null;
  #ttsDetector: KrispTtsDetector | null = null;
  #sdkAcquired = false;
  #samplesPerFrame: number | null = null;
  #usesNanobindBindings: boolean;
  #noiseSuppressionLevel: number;
  #frameDurationMs: number;
  #audioBuffer: Uint8Array = new Uint8Array(0);
  #filtering = true;

  // TTS detection state (active only when ttsModelPath is set)
  #ttsThreshold: number;
  #ttsDetectionTimeout: number;
  #ttsDetectionActive = false;
  #ttsElapsedS = 0.0;
  #ttsEverDetected = false;
  #ttsLastDetectedS: number | null = null;

  /**
   * Initialize the Krisp noise reduction filter.
   *
   * @param options See {@link KrispVivaFilterOptions}.
   * @throws Error if modelPath is not provided and KRISP_VIVA_FILTER_MODEL_PATH
   *   is not set, if a model file doesn't have .kef extension, or if a model
   *   file doesn't exist.
   */
  constructor(options: KrispVivaFilterOptions = {}) {
    super();
    const fileExists = options.fileExists ?? defaultFileExists;
    this.#krispAudio = options.krispAudio ?? STUB_SDK;
    this.#apiKey = options.apiKey ?? "";

    // Set model path, checking environment if not specified
    const modelPath = options.modelPath || getEnv("KRISP_VIVA_FILTER_MODEL_PATH");
    if (!modelPath) {
      logger.error("Model path is not provided and KRISP_VIVA_FILTER_MODEL_PATH is not set.");
      throw new Error("Model path for KrispAudioProcessor must be provided.");
    }
    this.#modelPath = modelPath;

    if (!this.#modelPath.endsWith(".kef")) {
      throw new Error("Model is expected with .kef extension");
    }

    if (!fileExists(this.#modelPath)) {
      throw new Error(`Model file not found: ${this.#modelPath}`);
    }

    // Resolve TTS detection model path (optional)
    this.#ttsModelPath = options.ttsModelPath || getEnv("KRISP_VIVA_TTS_MODEL_PATH") || undefined;
    if (this.#ttsModelPath) {
      if (!this.#ttsModelPath.endsWith(".kef")) {
        throw new Error("TTS model is expected with .kef extension");
      }
      if (!fileExists(this.#ttsModelPath)) {
        throw new Error(`TTS model file not found: ${this.#ttsModelPath}`);
      }
    }

    this.#usesNanobindBindings = krispSdkUsesNanobindBindings();
    const level = options.noiseSuppressionLevel ?? 100.0;
    this.#noiseSuppressionLevel = this.#usesNanobindBindings ? level : Math.trunc(level);
    this.#frameDurationMs = options.frameDuration ?? 10;
    this.#ttsThreshold = options.ttsThreshold ?? 0.5;
    this.#ttsDetectionTimeout = options.ttsDetectionTimeout ?? 3.0;
  }

  /**
   * Create a Krisp session with a specific sample rate.
   *
   * @param sampleRate Sample rate for the session.
   * @param frameDuration Frame duration in milliseconds.
   * @throws Error if session creation fails.
   */
  #createSession(sampleRate: number, frameDuration: number): KrispNcSession {
    try {
      const modelInfo = new this.#krispAudio.ModelInfo();
      modelInfo.path = this.#modelPath;

      const ncCfg = new this.#krispAudio.NcSessionConfig();
      ncCfg.inputSampleRate = intToKrispSampleRate(sampleRate);
      ncCfg.inputFrameDuration = intToKrispFrameDuration(frameDuration);
      ncCfg.outputSampleRate = ncCfg.inputSampleRate;
      ncCfg.modelInfo = modelInfo;

      this.#samplesPerFrame = Math.trunc((sampleRate * frameDuration) / 1000);
      return this.#krispAudio.NcInt16.create(ncCfg);
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`Failed to create Krisp session: ${e}`);
      throw new Error(`Failed to create Krisp processing session: ${e}`, { cause: e });
    }
  }

  /**
   * Create a Krisp TTS detector session.
   *
   * @param sampleRate Sample rate for the session.
   * @param frameDuration Frame duration in milliseconds.
   * @throws Error if detector creation fails.
   */
  #createTtsDetector(sampleRate: number, frameDuration: number): KrispTtsDetector {
    try {
      const modelInfo = new this.#krispAudio.ModelInfo();
      modelInfo.path = this.#ttsModelPath as string;

      const config = new this.#krispAudio.TtsDetectionSessionConfig();
      config.inputSampleRate = intToKrispSampleRate(sampleRate);
      config.inputFrameDuration = intToKrispFrameDuration(frameDuration);
      config.modelInfo = modelInfo;

      return this.#krispAudio.TtsDetectorFloat.create(config);
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`Failed to create TTS detector: ${e}`);
      throw new Error(`Failed to create TTS detector session: ${e}`, { cause: e });
    }
  }

  /**
   * Run TTS detection on audio frames.
   *
   * @param samples Audio as int16 samples, a whole number of frames long.
   * @param samplesPerFrame Number of samples in each frame.
   * @returns True when noise cancellation should activate, False while still
   *   in the TTS detection phase.
   */
  #advanceTtsDetection(samples: Int16Array, samplesPerFrame: number): boolean {
    const detector = this.#ttsDetector as KrispTtsDetector;

    const frameDurationS = this.#frameDurationMs / 1000.0;

    for (let i = 0; i < samples.length; i += samplesPerFrame) {
      const ttsFrame = samples.subarray(i, i + samplesPerFrame);
      const frameFloat = new Float32Array(ttsFrame.length);
      for (let j = 0; j < ttsFrame.length; j++) {
        frameFloat[j] = (ttsFrame[j] as number) / 32768.0;
      }
      const probability = detector.process(frameFloat);
      this.#ttsElapsedS += frameDurationS;
      if (probability > this.#ttsThreshold) {
        this.#ttsEverDetected = true;
        this.#ttsLastDetectedS = this.#ttsElapsedS;
      }
    }

    if (this.#ttsEverDetected) {
      // Recorded whenever the flag above is set
      if (this.#ttsElapsedS - (this.#ttsLastDetectedS as number) >= _TTS_CLEARED_COOLDOWN) {
        logger.debug("TTS cleared, starting NC filter");
        return true;
      }
      return false;
    }

    if (this.#ttsElapsedS >= this.#ttsDetectionTimeout) {
      logger.debug(
        `TTS detection timeout (${this.#ttsDetectionTimeout}s elapsed), starting NC filter`,
      );
      return true;
    }

    return false;
  }

  /**
   * Initialize the Krisp processor with the transport's sample rate.
   *
   * @param sampleRate The sample rate of the input transport in Hz.
   */
  async start(sampleRate: number): Promise<void> {
    try {
      // Acquire SDK reference (will initialize on first call)
      KrispVivaSDKManager.acquire(this.#apiKey);
      this.#sdkAcquired = true;
      this.#session = this.#createSession(sampleRate, this.#frameDurationMs);

      if (this.#ttsModelPath) {
        this.#ttsDetector = this.#createTtsDetector(sampleRate, this.#frameDurationMs);
        this.#ttsDetectionActive = true;
        this.#ttsElapsedS = 0.0;
        this.#ttsEverDetected = false;
        this.#ttsLastDetectedS = null;
        logger.debug(
          `TTS detection enabled (timeout=${this.#ttsDetectionTimeout}s), delaying filter start`,
        );
      }
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`Failed to start Krisp session: ${e}`);
      this.#session = null;
      throw new Error(`Failed to create Krisp processing session: ${e}`, { cause: e });
    }
  }

  /**
   * Release the Krisp processor and its SDK reference.
   *
   * The SDK release is guarded so repeated calls do not over-decrement the
   * shared reference count.
   */
  async stop(): Promise<void> {
    try {
      this.#session = null;
      this.#ttsDetector = null;
      this.#ttsDetectionActive = false;
      this.#audioBuffer = new Uint8Array(0);
      if (this.#sdkAcquired) {
        this.#sdkAcquired = false;
        KrispVivaSDKManager.release();
      }
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`Error in stop: ${e}`);
      throw new Error(`Failed to stop Krisp processor: ${e}`, { cause: e });
    }
  }

  /**
   * Process control frames to enable/disable filtering.
   *
   * @param frame The control frame containing filter commands.
   */
  async processFrame(frame: FilterControlFrame): Promise<void> {
    if (frame instanceof FilterEnableFrame) {
      this.#filtering = frame.enable;
    }
  }

  /**
   * Apply Krisp noise reduction to audio data.
   *
   * When TTS detection is enabled the audio passes through unmodified until
   * TTS is no longer present (or the detection timeout expires), after which
   * noise cancellation activates for the remainder of the session.
   *
   * @param audio Raw audio data to be filtered.
   * @returns Noise-reduced audio data, or the original audio while in the TTS
   *   detection phase.
   */
  async filter(audio: Uint8Array): Promise<Uint8Array> {
    const samplesPerFrame = this.#samplesPerFrame;
    if (!this.#filtering || this.#session === null || samplesPerFrame === null) {
      return audio;
    }

    // Add incoming audio to our buffer
    const combined = new Uint8Array(this.#audioBuffer.length + audio.length);
    combined.set(this.#audioBuffer, 0);
    combined.set(audio, this.#audioBuffer.length);
    this.#audioBuffer = combined;

    // Calculate how many complete frames we can process
    const totalSamples = Math.floor(this.#audioBuffer.length / 2); // 2 bytes per int16 sample
    const numCompleteFrames = Math.floor(totalSamples / samplesPerFrame);

    if (numCompleteFrames === 0) {
      // Not enough samples for a complete frame yet, return empty
      return new Uint8Array(0);
    }

    // Calculate how many bytes we need for complete frames
    const completeSamplesCount = numCompleteFrames * samplesPerFrame;
    const bytesToProcess = completeSamplesCount * 2; // 2 bytes per sample

    // Extract the bytes we can process (a copy, so the samples are aligned and writable)
    const audioToProcess = this.#audioBuffer.slice(0, bytesToProcess);

    // Remove processed bytes from buffer, keep the remainder
    this.#audioBuffer = this.#audioBuffer.slice(bytesToProcess);

    const samples = new Int16Array(
      audioToProcess.buffer,
      audioToProcess.byteOffset,
      completeSamplesCount,
    );

    // TTS detection phase: pass audio through until bot speech clears
    if (this.#ttsDetectionActive && this.#ttsDetector !== null) {
      if (!this.#advanceTtsDetection(samples, samplesPerFrame)) {
        return audioToProcess;
      }
      this.#ttsDetectionActive = false;
    }

    // Apply NC filter
    const processedSamples = new Int16Array(samples.length);

    for (let i = 0; i < numCompleteFrames; i++) {
      const frame = samples.subarray(i * samplesPerFrame, (i + 1) * samplesPerFrame);
      const cleanedFrame = this.#session.process(frame, this.#noiseSuppressionLevel);
      processedSamples.set(cleanedFrame, i * samplesPerFrame);
    }

    return new Uint8Array(
      processedSamples.buffer,
      processedSamples.byteOffset,
      processedSamples.byteLength,
    );
  }
}
