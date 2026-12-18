// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/audio/filters/aic_filter.py

/**
 * ai-coustics AIC SDK audio filter for Pipecat.
 *
 * This module provides an audio filter implementation using ai-coustics' AIC SDK to
 * enhance audio streams in real time. It mirrors the structure of other filters like
 * the Koala filter and integrates with Pipecat's input transport pipeline.
 *
 * Classes:
 *   AICFilter: For aic-sdk (uses the `AicSdk` interface)
 *   AICModelManager: Singleton manager for read-only AIC Model instances.
 *
 * PORTING NOTES:
 * - DIVERGENCE: the `aic_sdk` Python package is native and has no edge-compatible JS
 *   equivalent. Its surface is declared as the `AicSdk` interface below; the default
 *   implementation (`notPortedSdk`) is a stub that throws "not ported yet". Pass your own
 *   binding through `AICFilterOptions.sdk` (and `AICModelManager.sdk`).
 * - Paths are plain strings (core never imports `node:path`), so cache keys use the path as
 *   given (no `resolve()`). `model_download_dir` creation (`mkdir -p`) is the SDK
 *   binding's job in `downloadAsync`. The default download dir is
 *   `$HOME/.cache/pipecat/aic-models`.
 * - Upstream's thread lock is unnecessary: JS is single-threaded.
 */

import { createTask, rethrowIfCancelled, type Task } from "@pipedog/asyncio";
import { BaseAudioFilter } from "@pipedog/core/audio/filters/base_audio_filter";
import { type FilterControlFrame, FilterEnableFrame } from "@pipedog/core/frames/frames";
import { logger } from "@pipedog/core/utils/logger";

// Telemetry identifier registered with the AIC SDK; identifies pipecat to the
// vendor's usage pipeline. Kept private to avoid making it accidental public API.
const _AIC_SDK_PIPECAT_ID = 6;

/** Raised by an SDK binding when a parameter value is out of range (`ParameterOutOfRangeError`). */
export class ParameterOutOfRangeError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = "ParameterOutOfRangeError";
  }
}

/** Processor parameters (`aic_sdk.ProcessorParameter`). */
export const ProcessorParameter = {
  Bypass: "Bypass",
  EnhancementLevel: "EnhancementLevel",
} as const;
export type ProcessorParameter = (typeof ProcessorParameter)[keyof typeof ProcessorParameter];

/** A loaded AIC model (`aic_sdk.Model`). */
export interface AicModel {
  getId(): string;
  getOptimalSampleRate(): number;
  getOptimalBlockSize(sampleRate: number): number;
}

/** Processor configuration (`aic_sdk.ProcessorConfig`). Opaque to the filter. */
export type AicProcessorConfig = unknown;

/** Parameter control for a processor (`aic_sdk` processor context). */
export interface AicProcessorContext {
  setParameter(parameter: ProcessorParameter, value: number): void;
  getAudioDelay(): number;
}

/** An async enhancement processor (`aic_sdk.ProcessorAsync`). */
export interface AicProcessor {
  getContext(): AicProcessorContext;
  /** Enhance one block of float32 samples in -1..1; returns the enhanced block. */
  processAsync(block: Float32Array): Promise<Float32Array>;
  terminateSessionAsync(): Promise<void>;
}

/** The surface of the `aic_sdk` Python module that the filter uses. */
export interface AicSdk {
  setSdkId(id: number): void;
  /** `Model.from_file(path)`. */
  modelFromFile(path: string): AicModel | Promise<AicModel>;
  /** `Model.download_async(model_id, download_dir)`; creates the directory; returns the model path. */
  modelDownloadAsync(modelId: string, downloadDir: string): Promise<string>;
  /** `ProcessorConfig.optimal(model, sample_rate=...)`. */
  processorConfigOptimal(model: AicModel, options: { sampleRate: number }): AicProcessorConfig;
  /** `ProcessorAsync(model, license_key, config)`. */
  createProcessor(model: AicModel, licenseKey: string, config: AicProcessorConfig): AicProcessor;
}

/** STUB: the aic-sdk has no JS port yet. Every call throws. */
export const notPortedSdk: AicSdk = {
  setSdkId() {
    throw new Error("aic-sdk: not ported yet (pass a binding via the `sdk` option)");
  },
  modelFromFile() {
    throw new Error("aic-sdk: not ported yet (pass a binding via the `sdk` option)");
  },
  modelDownloadAsync() {
    throw new Error("aic-sdk: not ported yet (pass a binding via the `sdk` option)");
  },
  processorConfigOptimal() {
    throw new Error("aic-sdk: not ported yet (pass a binding via the `sdk` option)");
  },
  createProcessor() {
    throw new Error("aic-sdk: not ported yet (pass a binding via the `sdk` option)");
  },
};

interface ModelSource {
  modelPath?: string | null;
  modelId?: string | null;
  modelDownloadDir?: string | null;
  /** The SDK binding that loads the model. Defaults to `AICModelManager.sdk`. */
  sdk?: AicSdk;
}

/**
 * Singleton manager for read-only AIC Model instances with reference counting.
 *
 * Caches Model instances by path or (model_id + download_dir). Multiple
 * AICFilter instances using the same model share one Model; the manager
 * acquires on first use and releases when the last reference is dropped.
 */
export class AICModelManager {
  /** The SDK binding used to load models. */
  static sdk: AicSdk = notPortedSdk;

  protected static _cache = new Map<string, [AicModel, number]>(); // key -> [model, refCount]
  // key -> load task (deduplicates concurrent loads)
  protected static _loading = new Map<string, Task<AicModel>>();

  /** Increment reference count for cached entry. */
  protected static _incrementReference(
    cacheKey: string,
    entry: [AicModel, number],
  ): [AicModel, string] {
    const [cachedModel, refCount] = entry;
    AICModelManager._cache.set(cacheKey, [cachedModel, refCount + 1]);
    logger.debug(`AIC model cache key=${pyRepr(cacheKey)} ref_count=${refCount + 1}`);
    return [cachedModel, cacheKey];
  }

  /** Store new model in cache with ref count 1. */
  protected static _storeNewReference(cacheKey: string, model: AicModel): [AicModel, string] {
    AICModelManager._cache.set(cacheKey, [model, 1]);
    logger.debug(`AIC model cached key=${pyRepr(cacheKey)} ref_count=1`);
    return [model, cacheKey];
  }

  /** Run the actual load (file or download). Separate to allow createTask and deduplication. */
  protected static async _loadModelFromFile(
    _cacheKey: string,
    { modelPath = null, modelId = null, modelDownloadDir = null, sdk }: ModelSource = {},
  ): Promise<AicModel> {
    sdk ??= AICModelManager.sdk;
    let modelPathStr: string;
    if (modelPath != null) {
      logger.debug(`Loading AIC model from file: ${modelPath}`);
      modelPathStr = modelPath;
    } else if (modelId != null && modelDownloadDir != null) {
      logger.debug(`Downloading AIC model: ${modelId}`);
      modelPathStr = await sdk.modelDownloadAsync(modelId, modelDownloadDir);
      logger.debug(`Model downloaded to: ${modelPathStr}`);
    } else {
      throw new Error("Unexpected model_path or (model_id and model_download_dir) state.");
    }
    return await sdk.modelFromFile(modelPathStr);
  }

  /**
   * Build a stable cache key for the model.
   *
   * @param options.modelPath Path to a local .aicmodel file.
   * @param options.modelId Model identifier (See https://artifacts.ai-coustics.io/ for available models).
   * @param options.modelDownloadDir Directory used for downloading models.
   * @returns A string key unique per (path) or (model_id + download_dir).
   */
  static _getCacheKey({
    modelPath = null,
    modelId = null,
    modelDownloadDir = null,
  }: ModelSource = {}): string {
    if (modelPath != null) {
      return `path:${modelPath}`;
    }
    if (modelId != null && modelDownloadDir != null) {
      return `id:${modelId}:${modelDownloadDir}`;
    }
    throw new Error("Either model_path or (model_id and model_download_dir) must be set.");
  }

  /**
   * Get or load a Model and increment its reference count.
   *
   * Call this when starting a filter. Store the returned key and pass it
   * to release() when stopping the filter.
   *
   * @param options.modelPath Path to a local .aicmodel file. If set, modelId is ignored.
   * @param options.modelId Model identifier to download from CDN.
   * @param options.modelDownloadDir Directory for downloading models. Required if
   *   modelId is used.
   * @returns Tuple of [shared Model instance, cache key for release].
   * @throws Error if neither modelPath nor (modelId + modelDownloadDir) is provided, or
   *   if modelId is set without modelDownloadDir.
   */
  static async acquire(options: ModelSource = {}): Promise<[AicModel, string]> {
    const cacheKey = AICModelManager._getCacheKey(options);

    let entry = AICModelManager._cache.get(cacheKey);
    if (entry !== undefined) {
      return AICModelManager._incrementReference(cacheKey, entry);
    }

    // Deduplicate concurrent loads for the same key
    let loadTask = AICModelManager._loading.get(cacheKey);
    if (loadTask === undefined) {
      loadTask = createTask(() => AICModelManager._loadModelFromFile(cacheKey, options));
      AICModelManager._loading.set(cacheKey, loadTask);
    }

    let model: AicModel;
    try {
      model = await loadTask;
    } finally {
      AICModelManager._loading.delete(cacheKey);
    }

    entry = AICModelManager._cache.get(cacheKey);
    if (entry !== undefined) {
      return AICModelManager._incrementReference(cacheKey, entry);
    }
    return AICModelManager._storeNewReference(cacheKey, model);
  }

  /**
   * Release a reference to a cached model.
   *
   * Call this when stopping a filter, with the key returned from
   * acquire(). When the last reference is released, the model
   * is removed from the cache.
   *
   * @param key Cache key returned by acquire().
   */
  static release(key: string): void {
    const entry = AICModelManager._cache.get(key);
    if (entry === undefined) {
      logger.warning(`AIC model release unknown key=${pyRepr(key)}`);
      return;
    }

    const [model] = entry;
    const refCount = entry[1] - 1;

    if (refCount <= 0) {
      AICModelManager._cache.delete(key);
      logger.debug(`AIC model evicted key=${pyRepr(key)}`);
    } else {
      AICModelManager._cache.set(key, [model, refCount]);
      logger.debug(`AIC model key=${pyRepr(key)} ref_count=${refCount}`);
    }
  }
}

/** Python `repr()` of a str, for log parity (single quotes unless the string has one). */
function pyRepr(s: string): string {
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  return q + s.replaceAll("\\", "\\\\").replaceAll(q, `\\${q}`) + q;
}

export interface AICFilterOptions {
  /** ai-coustics license key for authentication. */
  licenseKey: string;
  /**
   * Model identifier to download from CDN. Required if modelPath is not provided.
   * See https://artifacts.ai-coustics.io/ for available models.
   */
  modelId?: string | null;
  /** Optional path to a local .aicmodel file. If provided, modelId is ignored and no download occurs. */
  modelPath?: string | null;
  /** Directory for downloading models. Defaults to a cache directory in the user's home folder. */
  modelDownloadDir?: string | null;
  /** Optional overall enhancement strength (0.0..1.0). If null, the model default is used. */
  enhancementLevel?: number | null;
  /** The aic-sdk binding. Defaults to `AICModelManager.sdk`; also used to load the model. */
  sdk?: AicSdk;
}

/**
 * Audio filter using ai-coustics' AIC SDK for real-time enhancement.
 *
 * Buffers incoming audio to the model's preferred block size and processes
 * frames using float32 samples normalized to the range -1 to +1.
 */
export class AICFilter extends BaseAudioFilter {
  protected _licenseKey: string;
  protected _modelId: string | null;
  protected _modelPath: string | null;
  protected _modelDownloadDir: string;
  protected _enhancementLevel: number | null;
  protected _bypass = false;
  protected _sdk: AicSdk;

  protected _sampleRate = 0;
  protected _aicReady = false;
  protected _framesPerBlock = 0;
  protected _audioBuffer: Uint8Array = new Uint8Array(0);

  // Audio format constants
  protected readonly _bytesPerSample = 2; // int16 = 2 bytes
  // 2^15, for normalizing int16 (-32768 to 32767) to float32 (-1.0 to 1.0)
  protected readonly _scale = 32768.0;

  // AIC SDK objects; models are shared via AICModelManager
  protected _modelCacheKey: string | null = null;
  protected _model: AicModel | null = null;
  protected _processor: AicProcessor | null = null;
  protected _processorCtx: AicProcessorContext | null = null;
  protected _preProcessTap: ((block: Float32Array, sampleRate: number) => void) | null = null;

  // Pre-allocated buffers (resized in start() once framesPerBlock is known)
  protected _inF32: Float32Array | null = null;
  protected _outI16: Int16Array | null = null;

  /**
   * Initialize the AIC filter.
   *
   * @throws Error if neither modelId nor modelPath is provided, or if
   *   enhancementLevel is out of range.
   */
  constructor(options: AICFilterOptions) {
    super();
    const { licenseKey, modelId = null, modelPath = null, modelDownloadDir = null } = options;
    const enhancementLevel = options.enhancementLevel ?? null;
    this._sdk = options.sdk ?? AICModelManager.sdk;

    // Set SDK ID for telemetry identification.
    this._sdk.setSdkId(_AIC_SDK_PIPECAT_ID);

    if (modelId == null && modelPath == null) {
      throw new Error(
        "Either 'model_id' or 'model_path' must be provided. " +
          "See https://artifacts.ai-coustics.io/ for available models.",
      );
    }

    if (enhancementLevel !== null && !(enhancementLevel >= 0.0 && enhancementLevel <= 1.0)) {
      throw new Error("'enhancement_level' must be between 0.0 and 1.0.");
    }

    this._licenseKey = licenseKey;
    this._modelId = modelId;
    this._modelPath = modelPath;
    this._modelDownloadDir = modelDownloadDir ?? defaultModelDownloadDir();
    this._enhancementLevel = enhancementLevel;
  }

  /** Apply enhancementLevel if configured and supported by the active model. */
  protected _applyEnhancementLevel(): void {
    if (this._processorCtx === null || this._enhancementLevel === null) {
      return;
    }

    try {
      this._processorCtx.setParameter(ProcessorParameter.EnhancementLevel, this._enhancementLevel);
    } catch (e) {
      rethrowIfCancelled(e);
      if (e instanceof ParameterOutOfRangeError) {
        logger.warning(`AIC EnhancementLevel set_parameter out-of-range: ${e.message}`);
        this._enhancementLevel = null;
      } else {
        throw e;
      }
    }
  }

  /** Apply bypass parameter to the active processor. */
  protected _applyBypass(): void {
    if (this._processorCtx === null) {
      return;
    }

    this._processorCtx.setParameter(ProcessorParameter.Bypass, this._bypass ? 1.0 : 0.0);
  }

  /**
   * Set a callable that receives the input audio before enhancement.
   *
   * The filter calls `tap(block, sampleRate)` with each float32 block,
   * normalized to the range -1 to +1, before it enhances the block. The
   * filter writes each new block into the same buffer, so the tap must copy
   * the data that it keeps. The filter does not remove the tap when it
   * stops. The caller that sets the tap must also remove it.
   *
   * The tap gets no audio when the enhancement processor fails to
   * initialize, or after it fails while processing, because the filter then
   * passes audio through unchanged until it is started again.
   *
   * @param tap The callable to call for each block, or null to remove the tap.
   */
  setPreProcessTap(tap: ((block: Float32Array, sampleRate: number) => void) | null): void {
    this._preProcessTap = tap;
  }

  /**
   * Initialize the filter with the transport's sample rate.
   *
   * If the enhancement processor can't be created (for example, a rejected
   * license key), the error is raised and `filter` passes audio
   * through unchanged until the filter is started again.
   *
   * @param sampleRate The sample rate of the input transport in Hz.
   */
  async start(sampleRate: number): Promise<void> {
    this._sampleRate = sampleRate;

    // Acquire shared read-only model from singleton manager
    const [model, cacheKey] = await AICModelManager.acquire({
      modelPath: this._modelPath,
      modelId: this._modelId,
      modelDownloadDir: this._modelDownloadDir,
      sdk: this._sdk,
    });
    this._model = model;
    this._modelCacheKey = cacheKey;

    // Get optimal block size for this sample rate
    this._framesPerBlock = model.getOptimalBlockSize(this._sampleRate);

    // Allocate processing buffers now that we know the block size
    this._inF32 = new Float32Array(this._framesPerBlock);
    this._outI16 = new Int16Array(this._framesPerBlock);

    // Create configuration
    const config = this._sdk.processorConfigOptimal(model, { sampleRate: this._sampleRate });

    // Create async processor. If this raises, #aicReady stays false and
    // filter() passes audio through.
    this._processor = this._sdk.createProcessor(model, this._licenseKey, config);
    this._aicReady = true;

    // Get context for parameter control
    this._processorCtx = this._processor.getContext();

    // Apply initial control parameters
    this._applyBypass();
    this._applyEnhancementLevel();

    // Log processor information
    logger.debug("ai-coustics filter started:");
    logger.debug(`  Model ID: ${model.getId()}`);
    logger.debug(`  Sample rate: ${this._sampleRate} Hz`);
    logger.debug(`  Frames per chunk: ${this._framesPerBlock}`);
    if (this._enhancementLevel !== null) {
      logger.debug(`  Enhancement level: ${pyFloat(this._enhancementLevel)}`);
    } else {
      logger.debug("  Enhancement level not configured; using the model's default behavior.");
    }
    logger.debug(`  Optimal sample rate: ${model.getOptimalSampleRate()} Hz`);
    logger.debug(
      `  Optimal block size for ${this._sampleRate} Hz: ` +
        `${model.getOptimalBlockSize(this._sampleRate)}`,
    );
    const delay = this._processorCtx.getAudioDelay();
    logger.debug(
      `  Audio delay: ${delay} samples ` + `(${((delay / this._sampleRate) * 1000).toFixed(2)}ms)`,
    );
  }

  /** Terminate the AIC sessions and release the models when stopping. */
  async stop(): Promise<void> {
    // Terminate independently so one failure doesn't strand the other session.
    if (this._processor !== null) {
      try {
        await this._processor.terminateSessionAsync();
      } catch (e) {
        rethrowIfCancelled(e);
        // teardown is best-effort
        logger.debug(`AIC processor session termination failed: ${errorMessage(e)}`);
      }
    }

    this._processor = null;
    this._processorCtx = null;
    this._model = null;
    this._aicReady = false;
    this._audioBuffer = new Uint8Array(0);

    if (this._modelCacheKey !== null) {
      AICModelManager.release(this._modelCacheKey);
      this._modelCacheKey = null;
    }
  }

  /**
   * Process control frames to enable/disable filtering.
   *
   * @param frame The control frame containing filter commands.
   */
  async processFrame(frame: FilterControlFrame): Promise<void> {
    if (frame instanceof FilterEnableFrame) {
      this._bypass = !frame.enable;
      if (this._processorCtx !== null) {
        try {
          this._applyBypass();
          this._applyEnhancementLevel();
        } catch (e) {
          rethrowIfCancelled(e);
          logger.error(`AIC set_parameter failed: ${errorMessage(e)}`);
        }
      }
    }
  }

  /**
   * Apply AIC enhancement to audio data.
   *
   * Buffers incoming audio and processes it in chunks that match the AIC
   * model's required block length. Returns enhanced audio data. If the SDK
   * fails while processing (for example, a rejected license), the error is
   * raised and later audio passes through unchanged until the filter is
   * started again.
   *
   * @param audio Raw audio data as bytes (int16 PCM).
   * @returns Enhanced audio data as bytes (int16 PCM).
   */
  async filter(audio: Uint8Array): Promise<Uint8Array> {
    if (!this._aicReady) {
      return audio;
    }

    // #aicReady is only set once start() has set all three
    const processor = this._processor as AicProcessor;
    const inF32 = this._inF32 as Float32Array;
    const outI16 = this._outI16 as Int16Array;

    const merged = new Uint8Array(this._audioBuffer.length + audio.length);
    merged.set(this._audioBuffer, 0);
    merged.set(audio, this._audioBuffer.length);
    this._audioBuffer = merged;

    const availableFrames = Math.floor(this._audioBuffer.length / this._bytesPerSample);
    const numBlocks = Math.floor(availableFrames / this._framesPerBlock);

    if (numBlocks === 0) {
      return new Uint8Array(0);
    }

    const blockSize = this._framesPerBlock * this._bytesPerSample;
    const totalSize = numBlocks * blockSize;
    // Copy so the Int16Array view is aligned.
    const blocksData = this._audioBuffer.slice(0, totalSize);
    this._audioBuffer = this._audioBuffer.slice(totalSize);

    const out = new Uint8Array(totalSize);

    for (let i = 0; i < numBlocks; i++) {
      const start = i * blockSize;
      const blockI16 = new Int16Array(blocksData.buffer, start, this._framesPerBlock);

      // Reuse input buffer, divide in place
      for (let j = 0; j < inF32.length; j++) {
        inF32[j] = (blockI16[j] as number) / this._scale;
      }

      if (this._preProcessTap !== null) {
        this._preProcessTap(inF32, this._sampleRate);
      }

      let outF32: Float32Array;
      try {
        outF32 = await processor.processAsync(inF32);
      } catch (e) {
        rethrowIfCancelled(e);
        // e.g. ProcessingNotAllowedError on a license check. The caller
        // reports the error; later audio passes through.
        this._aicReady = false;
        this._audioBuffer = new Uint8Array(0);
        throw e;
      }

      // Convert float32 output back to int16 (scale, clip, truncate toward zero)
      for (let j = 0; j < outI16.length; j++) {
        let v = Math.fround((outF32[j] as number) * this._scale);
        if (v < -this._scale) v = -this._scale;
        else if (v > this._scale - 1) v = this._scale - 1;
        outI16[j] = Math.trunc(v);
      }

      out.set(new Uint8Array(outI16.buffer, outI16.byteOffset, outI16.byteLength), start);
    }

    return out;
  }
}

function defaultModelDownloadDir(): string {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env;
  const home = env?.HOME ?? env?.USERPROFILE ?? ".";
  return `${home}/.cache/pipecat/aic-models`;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Python's str(float): `1` becomes `1.0`. */
function pyFloat(n: number): string {
  return Number.isInteger(n) ? n.toFixed(1) : String(n);
}
