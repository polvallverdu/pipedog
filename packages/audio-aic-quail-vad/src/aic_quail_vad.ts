// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/audio/vad/aic_quail_vad.py

/**
 * Standalone VAD analyzer for Pipecat backed by the ai-coustics SDK.
 *
 * Runs a dedicated ai-coustics VAD model as its own detector. The analyzer owns
 * its `Vad` instance and can be placed anywhere in the pipeline.
 *
 * PORTING NOTES:
 * - STUB: upstream uses the native `aic_sdk` Python package, which has no
 *   edge-compatible JS equivalent. The SDK is described by the `AicSdk`
 *   interface below; the default SDK throws "not ported yet". Pass `sdk` (an
 *   object implementing `AicSdk`, e.g. a wrapper over ai-coustics' JS/WASM SDK)
 *   to use the analyzer.
 * - The deprecated `speech_hold_duration`, `minimum_speech_duration` and
 *   `sensitivity` parameters are not ported.
 * - Upstream shuts down the base-class executor when construction fails; there
 *   is no executor in the TS `VADAnalyzer`, so nothing needs to be released.
 *
 * Classes:
 *   AICQuailVADAnalyzer: Standalone ai-coustics VAD analyzer.
 */

import { rethrowIfCancelled } from "@pipedog/asyncio";
import { VADAnalyzer, type VADAnalyzerOptions } from "@pipedog/core/audio/vad/vad_analyzer";
import { logger } from "@pipedog/core/utils/logger";

export const DEFAULT_QUAIL_VAD_MODEL_ID = "vad-ms-2.1-xxs-16khz";

// Telemetry identifier registered with the AIC SDK; identifies pipecat to the
// vendor's usage pipeline. Mirrors the value used by AICFilter; kept private
// to avoid making it accidental public API.
const _AIC_SDK_PIPECAT_ID = 6;

// 2^15: normalizes int16 samples (-32768..32767) to float32 (-1.0..0.99997).
const _INT16_SCALE = 32768.0;

/** The part of `aic_sdk.Model` the analyzer uses. */
export interface AicModel {
  /** Optimal processing block size (in samples) for a sample rate. */
  getOptimalBlockSize(sampleRate: number): number;
}

/** Configuration passed to the SDK when constructing a `Vad` (`aic_sdk.ProcessorConfig`). */
export interface AicProcessorConfig {
  sampleRate: number;
  blockSize: number;
}

/** The part of `aic_sdk.VadContext` the analyzer uses. */
export interface AicVadContext {
  /** The model's raw speech probability (no SDK post-processing). */
  rawVadProbability(): number;
  /** Prediction delay in samples. */
  getPredictionDelay(): number;
}

/** The part of `aic_sdk.Vad` the analyzer uses. */
export interface AicVad {
  /** Process one block of float32 samples in [-1.0, 1.0). */
  process(samples: Float32Array): void;
  getContext(): AicVadContext;
  terminateSession(): void;
}

/** The part of the `aic_sdk` module the analyzer uses. */
export interface AicSdk {
  /** Register the telemetry identifier (`set_sdk_id`). */
  setSdkId(id: number): void;
  /** Load a model from a local `.aicmodel` file (`Model.from_file`). */
  modelFromFile(path: string): AicModel;
  /**
   * Download a model into `downloadDir`, creating the directory if needed, and
   * return the path of the downloaded file (`Model.download`).
   */
  modelDownload(modelId: string, downloadDir: string): string;
  /** Construct a VAD (`Vad(model, license_key, config)`). */
  createVad(model: AicModel, licenseKey: string, config: AicProcessorConfig): AicVad;
}

/** Default SDK: the ai-coustics SDK is not ported yet. */
const notPortedSdk: AicSdk = {
  setSdkId() {
    throw new Error("not ported yet: aic_sdk (pass the `sdk` option to supply an AicSdk)");
  },
  modelFromFile() {
    throw new Error("not ported yet: aic_sdk (pass the `sdk` option to supply an AicSdk)");
  },
  modelDownload() {
    throw new Error("not ported yet: aic_sdk (pass the `sdk` option to supply an AicSdk)");
  },
  createVad() {
    throw new Error("not ported yet: aic_sdk (pass the `sdk` option to supply an AicSdk)");
  },
};

function defaultModelDownloadDir(): string {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env;
  const home = env?.HOME ?? env?.USERPROFILE ?? ".";
  return `${home}/.cache/pipecat/aic-models`;
}

/** Options for {@link AICQuailVADAnalyzer}. */
export interface AICQuailVADAnalyzerOptions extends VADAnalyzerOptions {
  /** ai-coustics SDK license key. */
  licenseKey: string;
  /**
   * Dedicated VAD model identifier. Defaults to `"vad-ms-2.1-xxs-16khz"`. See
   * https://artifacts.ai-coustics.io/ for the catalogue. Ignored if `modelPath`
   * is provided. Enhancement models are rejected by the SDK.
   */
  modelId?: string | null;
  /** Optional path to a local `.aicmodel` file. Overrides `modelId` when set. */
  modelPath?: string | null;
  /** Directory for downloaded models. Defaults to `~/.cache/pipecat/aic-models`. */
  modelDownloadDir?: string | null;
  /** The ai-coustics SDK binding. Defaults to a stub that throws "not ported yet". */
  sdk?: AicSdk;
}

/**
 * Standalone VAD analyzer powered by the ai-coustics SDK.
 *
 * The analyzer owns a dedicated `Vad` initialized with a VAD-only model. Each
 * `voiceConfidence` call processes one audio window and returns the model's
 * raw speech probability in `[0.0, 1.0]` (`VadContext.rawVadProbability`). The
 * base `VADAnalyzer` state machine then gates speech start/stop using its own
 * `VADParams` (`confidence` threshold, `startSecs`, `stopSecs`), so the SDK's
 * own VAD post-processing (sensitivity thresholding, speech-hold) is bypassed:
 * Pipecat owns the thresholding.
 *
 * The analyzer reads whatever audio the pipeline feeds it. When `AICFilter` is
 * installed as the transport's `audioInFilter`, that audio has already been
 * enhanced, while the AIC SDK expects a VAD to run on the original signal.
 * Detection still works, but the model is judging audio it was not trained on
 * and the filter's own delay is added to the VAD's prediction delay. Pipecat
 * offers no hook for tapping pre-enhancement audio further down the pipeline,
 * so this is a limitation of pairing the two rather than something the
 * analyzer can correct.
 *
 * @example
 * ```ts
 * const analyzer = new AICQuailVADAnalyzer({ licenseKey: process.env.AIC_SDK_LICENSE!, sdk });
 * // `setSampleRate` is invoked by the pipeline once the transport
 * // sample rate is known.
 * ```
 */
export class AICQuailVADAnalyzer extends VADAnalyzer {
  protected readonly _sdk: AicSdk;
  protected readonly _licenseKey: string;
  protected readonly _modelId: string | null;
  protected readonly _modelPath: string | null;
  protected readonly _modelDownloadDir: string;

  protected _model: AicModel | null = null;
  protected _vad: AicVad | null = null;
  protected _vadCtx: AicVadContext | null = null;
  protected _framesPerBlock = 0;
  // Pre-allocated float32 buffer used by voiceConfidence; sized at
  // VAD init. Avoids per-call heap allocations on the audio path.
  protected _inF32: Float32Array | null = null;
  // Latches so we log inference / buffer-size errors at ERROR once and
  // drop subsequent occurrences to DEBUG. The inference latch resets on a
  // successful inference so a recovery followed by a new failure surfaces
  // at ERROR again. The buffer-size latch resets on VAD re-init.
  protected _inferenceErrorLogged = false;
  protected _bufferSizeWarningLogged = false;

  /**
   * Initialize the VAD analyzer.
   *
   * Loads the model eagerly so the cold-start CDN download happens at
   * construction time (typically before the event loop starts), rather than
   * on the first `setSampleRate` call from a running pipeline.
   *
   * Initial `sampleRate`: the pipeline will set this via `setSampleRate` once
   * the transport rate is known. `params`: optional `VADParams` for the base
   * state machine.
   *
   * @throws Error If neither `modelId` nor `modelPath` is provided.
   */
  constructor(options: AICQuailVADAnalyzerOptions) {
    const modelId = options.modelId === undefined ? DEFAULT_QUAIL_VAD_MODEL_ID : options.modelId;
    const modelPath = options.modelPath ?? null;
    if (modelId === null && modelPath === null) {
      throw new Error(
        "Either 'model_id' or 'model_path' must be provided. " +
          "See https://artifacts.ai-coustics.io/ for available models.",
      );
    }

    super(options);

    this._sdk = options.sdk ?? notPortedSdk;
    this._licenseKey = options.licenseKey;
    this._modelId = modelId;
    this._modelPath = modelPath;
    this._modelDownloadDir = options.modelDownloadDir ?? defaultModelDownloadDir();

    // Eager model load shifts CDN download out of the hot path.
    this._sdk.setSdkId(_AIC_SDK_PIPECAT_ID);
    this._ensureModelLoaded();
    if (options.sampleRate != null) {
      this._initializeVad(options.sampleRate);
    }
  }

  protected _ensureModelLoaded(): void {
    if (this._model !== null) {
      return;
    }
    if (this._modelPath !== null) {
      logger.debug(`Loading AIC VAD model from file: ${this._modelPath}`);
      this._model = this._sdk.modelFromFile(this._modelPath);
      return;
    }
    // model_id path (validated in constructor).
    const modelId = this._modelId as string;
    logger.debug(`Downloading AIC VAD model '${modelId}' to ${this._modelDownloadDir}`);
    const modelPath = this._sdk.modelDownload(modelId, this._modelDownloadDir);
    this._model = this._sdk.modelFromFile(modelPath);
  }

  protected _initializeVad(sampleRate: number): void {
    this._ensureModelLoaded();
    const model = this._model as AicModel;

    const blockSize = model.getOptimalBlockSize(sampleRate);
    const config: AicProcessorConfig = { sampleRate, blockSize };

    let vad: AicVad;
    try {
      vad = this._sdk.createVad(model, this._licenseKey, config);
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(
        `AICQuailVADAnalyzer failed to construct Vad at ${sampleRate} Hz; ` +
          "check license key, model type and SDK version.",
      );
      throw e;
    }

    // New VAD constructed successfully; only now is it safe to tear the
    // previous one down. Terminating before construction would wipe
    // in-flight state on the rollback path if createVad() threw.
    const previousVad = this._vad;
    if (previousVad !== null) {
      try {
        previousVad.terminateSession();
      } catch (e) {
        rethrowIfCancelled(e);
        logger.debug(`Old Vad termination failed during re-init: ${e}`);
      }
    }

    const vadCtx = vad.getContext();
    this._vad = vad;
    this._vadCtx = vadCtx;
    this._framesPerBlock = blockSize;
    this._inF32 = new Float32Array(blockSize);
    this._inferenceErrorLogged = false;
    this._bufferSizeWarningLogged = false;
    logger.debug(
      `AICQuailVADAnalyzer initialized at ${sampleRate} Hz, block_size=${blockSize}, ` +
        `prediction delay=${vadCtx.getPredictionDelay()} samples`,
    );
  }

  /**
   * Set the sample rate. Recreates the SDK VAD if the rate changed.
   *
   * Initializes the VAD before delegating to the base class so the base's
   * internal sizing uses the correct `numFramesRequired()` (driven by the
   * model's optimal block size) instead of the pre-init fallback. If VAD
   * initialization fails, the previous VAD/state is restored so the analyzer
   * stays usable at its old sample rate rather than half-initialized.
   *
   * @param sampleRate Audio sample rate in Hz.
   */
  override setSampleRate(sampleRate: number): void {
    // Snapshot current state for rollback if _initializeVad throws.
    const snapshot = [this._vad, this._vadCtx, this._inF32, this._framesPerBlock] as const;
    try {
      this._initializeVad(sampleRate);
    } catch (e) {
      rethrowIfCancelled(e);
      [this._vad, this._vadCtx, this._inF32, this._framesPerBlock] = snapshot;
      throw e;
    }
    super.setSampleRate(sampleRate);
  }

  /** Return the number of int16 frames per analysis window. */
  numFramesRequired(): number {
    if (this._framesPerBlock > 0) {
      return this._framesPerBlock;
    }
    // Pre-initialization fallback so the base class can compute internal
    // sizes before the pipeline calls setSampleRate.
    return this.sampleRate ? Math.trunc(this.sampleRate * 0.01) : 160;
  }

  /**
   * Run the VAD model on one audio window.
   *
   * @param buffer int16 little-endian audio samples for one window of
   *   `numFramesRequired()` samples.
   * @returns The model's raw speech probability in `[0.0, 1.0]`. The base
   *   `VADAnalyzer` compares this against `VADParams.confidence` to decide
   *   speech. Returns `0.0` if the VAD is not yet initialized (i.e.
   *   `setSampleRate` has not run), if the buffer size does not match the
   *   expected window, or if an SDK inference error occurs.
   */
  voiceConfidence(buffer: Uint8Array): number {
    if (this._vad === null || this._vadCtx === null || this._inF32 === null) {
      return 0.0;
    }
    const expectedBytes = this._framesPerBlock * 2; // int16 = 2 bytes per sample
    if (buffer.length !== expectedBytes) {
      if (!this._bufferSizeWarningLogged) {
        logger.warning(
          `AIC VAD buffer size ${buffer.length} != expected ${expectedBytes}; ` +
            "skipping window. Subsequent size-mismatch warnings will be silenced.",
        );
        this._bufferSizeWarningLogged = true;
      }
      return 0.0;
    }
    try {
      // Reuse the pre-allocated buffer: cast int16 -> float32 and normalize
      // to [-1.0, 0.99997].
      const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      const out = this._inF32;
      for (let i = 0; i < out.length; i++) {
        out[i] = view.getInt16(i * 2, true) / _INT16_SCALE;
      }
      this._vad.process(out);
      // Successful inference re-arms the error latch so a fresh error
      // after a recovery is reported at ERROR rather than buried at DEBUG.
      this._inferenceErrorLogged = false;
      // Raw model probability (no SDK post-processing); clamp defensively
      // to the [0.0, 1.0] the VADAnalyzer state machine expects.
      const probability = Number(this._vadCtx.rawVadProbability());
      return Math.max(0.0, Math.min(1.0, probability));
    } catch (e) {
      rethrowIfCancelled(e);
      // Keep the pipeline alive on SDK errors.
      if (!this._inferenceErrorLogged) {
        logger.error(`AIC VAD inference error: ${e}`);
        this._inferenceErrorLogged = true;
      } else {
        logger.debug(`AIC VAD inference error: ${e}`);
      }
      return 0.0;
    }
  }

  /**
   * Terminate the VAD session and release the model handle.
   *
   * Concurrency contract: callers must ensure no `voiceConfidence` call is in
   * flight when `cleanup` runs. The pipeline always orders `cleanup` after the
   * source-stream stop, so in normal pipeline use this is guaranteed. If you
   * invoke `cleanup` from outside that ordering, drain or cancel any in-flight
   * `analyzeAudio` work first.
   */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    if (this._vad !== null) {
      try {
        this._vad.terminateSession();
      } catch (e) {
        rethrowIfCancelled(e);
        logger.debug(`AIC VAD session termination failed during cleanup: ${e}`);
      }
    }
    this._vad = null;
    this._vadCtx = null;
    this._model = null;
    this._inF32 = null;
    this._framesPerBlock = 0;
  }
}
