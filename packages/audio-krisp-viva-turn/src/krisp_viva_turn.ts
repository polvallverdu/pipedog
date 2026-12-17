// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/audio/turn/krisp_viva_turn.py

/**
 * Krisp turn analyzer for end-of-turn detection using Krisp VIVA SDK.
 *
 * This module provides a turn analyzer implementation using Krisp's turn detection
 * v3 (Tt) API to determine when a user has finished speaking in a conversation.
 * The Tt API accepts an external VAD flag alongside audio frames, allowing the
 * model to leverage voice activity information for more accurate turn detection.
 *
 * Note: This analyzer uses a different model than KrispVivaFilter. The model path
 * can be specified via the KRISP_VIVA_TURN_MODEL_PATH environment variable or
 * passed directly to the constructor.
 *
 * PORTING NOTE: the Krisp VIVA SDK (`krisp_audio`) has no edge-compatible
 * JavaScript binding. This module is ported against the `KrispTtSdk` interface
 * below; the default SDK is a stub whose calls throw "not ported yet". A
 * runtime-specific package can provide the real binding with `setKrispTtSdk()`
 * (and the base SDK with `setKrispAudioSdk()` from core's `krisp_instance`).
 */

import { monotonic, rethrowIfCancelled } from "@pipedog/asyncio";
import {
  intToKrispFrameDuration,
  intToKrispSampleRate,
  KrispVivaSDKManager,
} from "@pipedog/core/audio/krisp_instance";
import {
  BaseTurnAnalyzer,
  type BaseTurnAnalyzerOptions,
  BaseTurnParams,
  EndOfTurnState,
} from "@pipedog/core/audio/turn/base_turn_analyzer";
import { type MetricsData, TurnMetricsData } from "@pipedog/core/metrics/metrics";
import { logger } from "@pipedog/core/utils/logger";

/** A Krisp turn detection (Tt) session (`krisp_audio.TtFloat`). */
export interface KrispTtSession {
  /**
   * Process one frame of float32 audio in [-1, 1].
   *
   * @returns The turn completion probability.
   */
  process(frame: Float32Array, isSpeech: boolean, flag: boolean): number;
}

/** Configuration of a Tt session (`krisp_audio.TtSessionConfig`). */
export interface KrispTtSessionConfig {
  inputSampleRate: unknown;
  inputFrameDuration: unknown;
  modelInfo: { path: string };
}

/** The subset of the `krisp_audio` SDK surface used for turn detection. */
export interface KrispTtSdk {
  /** Create a Tt session from a configuration (`krisp_audio.TtFloat.create`). */
  createTtSession(config: KrispTtSessionConfig): KrispTtSession;
}

const STUB_KRISP_TT_SDK: KrispTtSdk = {
  createTtSession() {
    throw new Error("krisp_audio is not ported yet");
  },
};

let krispTtSdk: KrispTtSdk = STUB_KRISP_TT_SDK;

/**
 * Install the Krisp turn detection binding used by this module.
 *
 * STUB SUPPORT: there is no bundled binding; until one is installed session
 * creation throws.
 */
export function setKrispTtSdk(sdk: KrispTtSdk): void {
  krispTtSdk = sdk;
}

function getEnv(name: string): string | undefined {
  return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[
    name
  ];
}

// Default for `os.path.isfile`: uses node:fs when the runtime has it, without
// a static import. Where there is no filesystem the check is skipped.
function defaultIsFile(path: string): boolean {
  const proc = (
    globalThis as {
      process?: { getBuiltinModule?: (id: string) => unknown };
    }
  ).process;
  const fs = proc?.getBuiltinModule?.("node:fs") as
    | {
        statSync(
          path: string,
          options: { throwIfNoEntry: false },
        ): { isFile(): boolean } | undefined;
      }
    | undefined;
  if (!fs) return true;
  return fs.statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

export interface KrispTurnParamsOptions {
  /**
   * Probability threshold for turn completion (0.0 to 1.0). Higher values
   * require more confidence before marking turn as complete.
   */
  threshold?: number;
  /** Frame duration in milliseconds for turn detection. Supported values: 10, 15, 20, 30, 32. */
  frameDurationMs?: number;
}

/** Configuration parameters for Krisp turn analysis. */
export class KrispTurnParams extends BaseTurnParams {
  threshold: number;
  frameDurationMs: number;

  constructor(options: KrispTurnParamsOptions = {}) {
    super(options);
    this.threshold = options.threshold ?? 0.5;
    this.frameDurationMs = options.frameDurationMs ?? 20;
  }
}

export interface KrispVivaTurnOptions extends BaseTurnAnalyzerOptions {
  /**
   * Path to the Krisp turn detection model file (.kef extension). If null,
   * uses KRISP_VIVA_TURN_MODEL_PATH environment variable.
   */
  modelPath?: string | null;
  /** Configuration parameters for turn analysis behavior. */
  params?: KrispTurnParams | null;
  /**
   * Krisp SDK API key. If empty, falls back to the KRISP_VIVA_API_KEY
   * environment variable.
   */
  apiKey?: string;
  /**
   * pipedog-only: replacement for `os.path.isfile`, for runtimes without a
   * filesystem or to check remote storage.
   */
  isFile?: (path: string) => boolean;
}

/**
 * Turn analyzer using Krisp VIVA SDK for end-of-turn detection.
 *
 * Uses Krisp's turn detection v3 (Tt) API to determine when a user has
 * finished speaking. The Tt API receives an external VAD flag with each
 * audio frame, which the `isSpeech` parameter of `appendAudio` provides.
 * This analyzer requires a valid Krisp model file to operate.
 */
export class KrispVivaTurn extends BaseTurnAnalyzer {
  #sdkAcquired: boolean;
  #modelPath: string | null = null;
  #params: KrispTurnParams = new KrispTurnParams();
  #ttSession: KrispTtSession | null = null;
  #preloadTtSession: KrispTtSession | null = null;
  #samplesPerFrame: number | null = null;
  #audioBuffer: Uint8Array = new Uint8Array(0);

  // State tracking
  #speechTriggered = false;
  #lastProbability: number | null = null;
  #frameProbabilities: number[] = [];
  #lastState: EndOfTurnState = EndOfTurnState.INCOMPLETE;
  #speechStoppedTime: number | null = null;
  #e2eProcessingTimeMs: number | null = null;
  #lastMetrics: TurnMetricsData | null = null;

  /**
   * Initialize the Krisp turn analyzer.
   *
   * @throws Error if modelPath is not provided and KRISP_VIVA_TURN_MODEL_PATH is not set.
   * @throws Error if model file doesn't have .kef extension.
   * @throws Error if model file doesn't exist.
   * @throws Error if Krisp SDK initialization fails.
   */
  constructor(options: KrispVivaTurnOptions = {}) {
    super(options);
    const { modelPath = null, params = null, apiKey = "", isFile = defaultIsFile } = options;

    // Acquire SDK reference (will initialize on first call)
    try {
      KrispVivaSDKManager.acquire(apiKey);
      this.#sdkAcquired = true;
    } catch (e) {
      rethrowIfCancelled(e);
      this.#sdkAcquired = false;
      throw new Error(`Failed to initialize Krisp SDK: ${e}`);
    }

    try {
      // Set model path, checking environment if not specified
      this.#modelPath = modelPath || getEnv("KRISP_VIVA_TURN_MODEL_PATH") || null;
      if (!this.#modelPath) {
        logger.error("Model path is not provided and KRISP_VIVA_TURN_MODEL_PATH is not set.");
        throw new Error("Model path for KrispVivaTurn must be provided.");
      }

      if (!this.#modelPath.endsWith(".kef")) {
        throw new Error("Model is expected with .kef extension");
      }

      if (!isFile(this.#modelPath)) {
        throw new Error(`Model file not found: ${this.#modelPath}`);
      }

      this.#params = params ?? new KrispTurnParams();

      // Create session with provided sample rate or default to 16000 Hz
      // This preloads the model to improve latency when setSampleRate is called later
      const preloadSampleRate = options.sampleRate ? options.sampleRate : 16000;
      try {
        this.#preloadTtSession = this.#createTtSession(preloadSampleRate);
      } catch (e) {
        rethrowIfCancelled(e);
        logger.error(`Failed to create turn detection session: ${e}`, e);
        this.#preloadTtSession = null;
        throw new Error(`Failed to create turn detection session: ${e}`, { cause: e });
      }
    } catch (e) {
      rethrowIfCancelled(e);
      // If initialization fails, release the SDK reference
      if (this.#sdkAcquired) {
        KrispVivaSDKManager.release();
        this.#sdkAcquired = false;
      }
      throw e;
    }
  }

  /** Release SDK reference when analyzer is destroyed. */
  override async cleanup(): Promise<void> {
    if (this.#sdkAcquired) {
      try {
        // Clean up session first
        if (this.#ttSession !== null) {
          this.#ttSession = null;
        }
        if (this.#preloadTtSession !== null) {
          this.#preloadTtSession = null;
        }

        KrispVivaSDKManager.release();
        this.#sdkAcquired = false;
      } catch (e) {
        rethrowIfCancelled(e);
        logger.error(`Error in __del__: ${e}`, e);
      }
    }
  }

  /**
   * Create a turn detection session with the specified sample rate.
   *
   * @param sampleRate Sample rate for the session.
   * @returns The Krisp Tt session.
   * @throws Error if sample rate or frame duration is not supported, or session creation fails.
   */
  #createTtSession(sampleRate: number): KrispTtSession {
    try {
      const modelInfo = { path: this.#modelPath as string };

      const ttCfg: KrispTtSessionConfig = {
        inputSampleRate: intToKrispSampleRate(sampleRate),
        inputFrameDuration: intToKrispFrameDuration(this.#params.frameDurationMs),
        modelInfo,
      };

      // Calculate samples per frame for this sample rate
      this.#samplesPerFrame = Math.trunc((sampleRate * this.#params.frameDurationMs) / 1000);

      return krispTtSdk.createTtSession(ttCfg);
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`Failed to create Krisp turn detection session: ${e}`, e);
      throw new Error(`Failed to create Krisp turn detection session: ${e}`, { cause: e });
    }
  }

  /**
   * Set the sample rate and create/update the turn detection session.
   *
   * @param sampleRate The sample rate to set.
   */
  override setSampleRate(sampleRate: number): void {
    if (this._sampleRate === sampleRate) {
      return;
    }

    super.setSampleRate(sampleRate);
    // Create session when sample rate is set
    try {
      this.#ttSession = this.#createTtSession(this._sampleRate);
      this.clear();
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`Failed to create turn detection session: ${e}`, e);
      this.#ttSession = null;
    }
  }

  /**
   * All probabilities from the last appendAudio call.
   *
   * @returns Probability values for each frame processed in the last appendAudio call.
   */
  get frameProbabilities(): number[] {
    return this.#frameProbabilities;
  }

  /**
   * The last turn probability value computed.
   *
   * @returns Last probability value, or null if no frames have been processed yet.
   */
  get lastProbability(): number | null {
    return this.#lastProbability;
  }

  /**
   * Whether speech has been detected and triggered analysis.
   *
   * @returns True if speech has been detected and turn analysis is active.
   */
  get speechTriggered(): boolean {
    return this.#speechTriggered;
  }

  /**
   * The current turn analyzer parameters.
   *
   * @returns Current turn analyzer configuration parameters.
   */
  get params(): KrispTurnParams {
    return this.#params;
  }

  /**
   * Append audio data for turn analysis.
   *
   * @param buffer Raw audio data bytes to append for analysis.
   * @param isSpeech Whether the audio buffer contains detected speech.
   * @returns Current end-of-turn state after processing the audio.
   */
  appendAudio(buffer: Uint8Array, isSpeech: boolean): EndOfTurnState {
    if (this.#ttSession === null) {
      logger.warning("Turn detection session not initialized, returning INCOMPLETE");
      this.#lastState = EndOfTurnState.INCOMPLETE;
      return EndOfTurnState.INCOMPLETE;
    }

    if (this.#samplesPerFrame === null) {
      logger.warning("Samples per frame not initialized, returning INCOMPLETE");
      this.#lastState = EndOfTurnState.INCOMPLETE;
      return EndOfTurnState.INCOMPLETE;
    }

    try {
      // Add incoming audio to our buffer
      const combined = new Uint8Array(this.#audioBuffer.length + buffer.length);
      combined.set(this.#audioBuffer, 0);
      combined.set(buffer, this.#audioBuffer.length);
      this.#audioBuffer = combined;

      // Clear frame probabilities from previous call
      this.#frameProbabilities = [];

      const totalSamples = Math.floor(this.#audioBuffer.length / 2); // 2 bytes per int16 sample
      const numCompleteFrames = Math.floor(totalSamples / this.#samplesPerFrame);

      if (numCompleteFrames === 0) {
        // Not enough samples for a complete frame yet, return current state
        this.#lastState = EndOfTurnState.INCOMPLETE;
        return EndOfTurnState.INCOMPLETE;
      }

      const completeSamplesCount = numCompleteFrames * this.#samplesPerFrame;
      const bytesToProcess = completeSamplesCount * 2; // 2 bytes per sample

      const audioToProcess = this.#audioBuffer.slice(0, bytesToProcess);

      this.#audioBuffer = this.#audioBuffer.slice(bytesToProcess);

      const view = new DataView(
        audioToProcess.buffer,
        audioToProcess.byteOffset,
        audioToProcess.byteLength,
      );
      const audioFloat32 = new Float32Array(completeSamplesCount);
      for (let i = 0; i < completeSamplesCount; i++) {
        audioFloat32[i] = view.getInt16(i * 2, true) / 32768.0;
      }

      let state: EndOfTurnState = EndOfTurnState.INCOMPLETE;

      // Process each complete frame
      for (let f = 0; f < numCompleteFrames; f++) {
        const frame = audioFloat32.subarray(
          f * this.#samplesPerFrame,
          (f + 1) * this.#samplesPerFrame,
        );
        if (isSpeech) {
          // Track speech start time
          if (!this.#speechTriggered) {
            logger.trace("Speech detected, turn analysis started");
            this.#e2eProcessingTimeMs = null;
          }
          this.#speechTriggered = true;
          // Reset speech stopped time when speech resumes
          this.#speechStoppedTime = null;
        } else {
          // Record the moment speech transitions to non-speech
          if (this.#speechTriggered && this.#speechStoppedTime === null) {
            this.#speechStoppedTime = monotonic();
          }
        }
        // Note: We don't immediately mark as complete on silence detection.
        // Instead, we wait for the model's probability check below to confirm
        // end-of-turn based on the threshold.

        const prob = this.#ttSession.process(frame, isSpeech, false);

        // Store the probability for external access
        this.#lastProbability = prob;
        this.#frameProbabilities.push(prob);

        // Check if turn is complete based on probability threshold
        // Only mark as complete if we've detected speech and the model
        // confirms with sufficient confidence
        if (this.#speechTriggered && prob >= this.#params.threshold) {
          // Calculate e2e processing time: time from speech stop to threshold crossing
          if (this.#speechStoppedTime !== null) {
            this.#e2eProcessingTimeMs = (monotonic() - this.#speechStoppedTime) * 1000;
            this.#lastMetrics = new TurnMetricsData({
              processor: "KrispVivaTurn",
              isComplete: true,
              probability: prob,
              e2eProcessingTimeMs: this.#e2eProcessingTimeMs,
            });
            logger.debug("Krisp turn complete");
          }
          state = EndOfTurnState.COMPLETE;
          this.clear();
          break;
        }
      }

      // Store the last state for analyzeEndOfTurn()
      this.#lastState = state;
      return state;
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`Error during Krisp turn detection: ${e}`, e);
      const errorState = EndOfTurnState.INCOMPLETE;
      this.#lastState = errorState;
      return errorState;
    }
  }

  /**
   * Analyze the current audio state to determine if turn has ended.
   *
   * @returns Tuple containing the end-of-turn state and optional metrics data.
   *   Returns the last state determined by appendAudio().
   */
  async analyzeEndOfTurn(): Promise<[EndOfTurnState, MetricsData | null]> {
    // For real-time processing, the state is determined in appendAudio.
    // Consume metrics so they aren't pushed twice.
    const metrics = this.#lastMetrics;
    this.#lastMetrics = null;
    return [this.#lastState, metrics];
  }

  /** Reset the turn analyzer to its initial state. */
  clear(): void {
    this.#speechTriggered = false;
    this.#audioBuffer = new Uint8Array(0);
    this.#lastState = EndOfTurnState.INCOMPLETE;
    this.#speechStoppedTime = null;
  }
}
