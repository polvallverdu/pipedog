// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_aic_filter.py (as of upstream 595cbf52c)
//
// PORTING NOTES:
// - The aic_sdk mocks (tests/aic_mocks.py: MockModel, MockProcessorContext, MockProcessorAsync)
//   are inlined below. Upstream patches `set_sdk_id`, `ProcessorConfig`, `ProcessorAsync`, `Model`
//   and `AICModelManager` on the module; here the SDK binding is the `sdk` option (and
//   `AICModelManager.sdk`), a fake object, and `AICModelManager.acquire` / `release` are spied on.
// - The filter's `_licenseKey`, `_audioBuffer`, ... fields are protected; the tests reach them
//   through `Internals`.
// - The aic-sdk skip (`HAS_AIC_SDK`) does not apply: the SDK is mocked.
// - `ParameterOutOfRangeError` is the real exported class, so upstream's patching of it with
//   `ValueError` is unnecessary.
// - Model paths are plain strings (no `Path`).

import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { FilterEnableFrame } from "@pipedog/core/frames/frames";
import { logger } from "@pipedog/core/utils/logger";
import {
  AICFilter,
  type AICFilterOptions,
  AICModelManager,
  type AicModel,
  type AicProcessor,
  type AicProcessorContext,
  type AicSdk,
  ParameterOutOfRangeError,
  ProcessorParameter,
} from "../src/aic_filter.ts";

interface Internals {
  _licenseKey: string;
  _modelId: string | null;
  _modelPath: string | null;
  _modelDownloadDir: string;
  _enhancementLevel: number | null;
  _bypass: boolean;
  _sampleRate: number;
  _aicReady: boolean;
  _framesPerBlock: number;
  _audioBuffer: Uint8Array;
  _modelCacheKey: string | null;
  _model: AicModel | null;
  _processor: AicProcessor | null;
  _processorCtx: AicProcessorContext | null;
  _applyBypass(): void;
}

const internals = (f: AICFilter): Internals => f as unknown as Internals;

/** `aic_sdk.ProcessingNotAllowedError` stand-in. */
class ProcessingNotAllowedError extends Error {}

interface ManagerInternals {
  _cache: Map<string, [AicModel, number]>;
  _loadModelFromFile(cacheKey: string, options: object): Promise<AicModel>;
}

const managerInternals = (): ManagerInternals => AICModelManager as unknown as ManagerInternals;

/** Test helper: return reference count for a cache key (reads internal cache). */
function modelManagerRefCount(key: string): number {
  const entry = managerInternals()._cache.get(key);
  return entry ? entry[1] : 0;
}

class MockProcessorContext implements AicProcessorContext {
  parametersSet: [ProcessorParameter, number][] = [];
  resetCalled = false;
  _audioDelay = 0;

  getAudioDelay(): number {
    return this._audioDelay;
  }

  setParameter(param: ProcessorParameter, value: number): void {
    this.parametersSet.push([param, value]);
  }

  reset(): void {
    this.resetCalled = true;
  }
}

/** Processor context mock that rejects EnhancementLevel updates. */
class UnsupportedEnhancementProcessorContext extends MockProcessorContext {
  enhancementAttempts = 0;

  override setParameter(param: ProcessorParameter, value: number): void {
    if (param === ProcessorParameter.EnhancementLevel) {
      this.enhancementAttempts += 1;
      throw new ParameterOutOfRangeError("EnhancementLevel out of range");
    }
    super.setParameter(param, value);
  }
}

class MockProcessor implements AicProcessor {
  processorCtx: MockProcessorContext = new MockProcessorContext();
  processCalls: Float32Array[] = [];
  terminated = false;

  getContext(): AicProcessorContext {
    return this.processorCtx;
  }

  async processAsync(audio: Float32Array): Promise<Float32Array> {
    this.processCalls.push(audio.slice());
    return audio.slice();
  }

  async terminateSessionAsync(): Promise<void> {
    this.terminated = true;
  }
}

class MockModel implements AicModel {
  _modelId: string;
  _optimalBlockSize: number;
  _optimalSampleRate = 16000;

  constructor(options: { modelId?: string; optimalBlockSize?: number } = {}) {
    this._modelId = options.modelId ?? "test-model";
    this._optimalBlockSize = options.optimalBlockSize ?? 160;
  }

  getId(): string {
    return this._modelId;
  }

  getOptimalBlockSize(_sampleRate: number): number {
    return this._optimalBlockSize;
  }

  getOptimalSampleRate(): number {
    return this._optimalSampleRate;
  }
}

/** `np.random.randint(-32768, 32767, size=n, dtype=np.int16)` as little-endian bytes. */
function randomSamples(n: number): Int16Array {
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = Math.floor(Math.random() * 65535) - 32768;
  }
  return out;
}

const toBytes = (samples: Int16Array): Uint8Array =>
  new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength).slice();

const randomAudio = (n: number): Uint8Array => toBytes(randomSamples(n));

const restores: (() => void)[] = [];
afterEach(() => {
  for (const r of restores.splice(0)) r();
  mock.restore();
});

describe("TestAICFilter", () => {
  function setUp() {
    const state = { model: new MockModel(), processor: new MockProcessor() };
    const sdk = {
      setSdkId: mock((_id: number) => {}),
      modelFromFile: mock((_path: string): AicModel | Promise<AicModel> => state.model),
      modelDownloadAsync: mock(
        async (_modelId: string, _dir: string): Promise<string> => "/tmp/test.aicmodel",
      ),
      processorConfigOptimal: mock((_m: AicModel, _o: { sampleRate: number }): unknown => ({})),
      createProcessor: mock(
        (_m: AicModel, _k: string, _c: unknown): AicProcessor => state.processor,
      ),
    };
    // Create an AICFilter with mocked SDK components.
    const createFilterWithMocks = (options: Partial<AICFilterOptions> = {}): AICFilter =>
      new AICFilter({
        licenseKey: "test-key",
        modelId: "test-model",
        sdk: sdk as AicSdk,
        ...options,
      });

    // Start a filter with mocked SDK components.
    const startFilterWithMocks = async (filterInstance: AICFilter, sampleRate = 16000) => {
      const cacheKey = "test-cache-key";
      const acquire = spyOn(AICModelManager, "acquire").mockResolvedValue([state.model, cacheKey]);
      try {
        await filterInstance.start(sampleRate);
      } finally {
        acquire.mockRestore();
      }
    };

    const paramsFor = (parameter: ProcessorParameter) =>
      (state.processor.processorCtx.parametersSet as [ProcessorParameter, number][]).filter(
        ([p]) => p === parameter,
      );

    return { state, sdk, createFilterWithMocks, startFilterWithMocks, paramsFor };
  }

  test("test_initialization_requires_model_id_or_path", () => {
    const { sdk } = setUp();
    let error: Error | null = null;
    try {
      new AICFilter({ licenseKey: "test-key", sdk: sdk as AicSdk });
    } catch (e) {
      error = e as Error;
    }
    expect(error).toBeInstanceOf(Error);
    expect(String(error?.message)).toContain("model_id");
    expect(String(error?.message)).toContain("model_path");
  });

  test("test_initialization_with_model_id", () => {
    const { createFilterWithMocks } = setUp();
    const filterInstance = internals(createFilterWithMocks());

    expect(filterInstance._licenseKey).toBe("test-key");
    expect(filterInstance._modelId).toBe("test-model");
    expect(filterInstance._modelPath).toBeNull();
    expect(filterInstance._enhancementLevel).toBeNull();
    expect(filterInstance._bypass).toBe(false);
  });

  test("test_initialization_with_model_path", () => {
    const { createFilterWithMocks } = setUp();
    const modelPath = "/tmp/test.aicmodel";
    const filterInstance = internals(createFilterWithMocks({ modelId: null, modelPath }));

    expect(filterInstance._modelPath).toBe(modelPath);
    expect(filterInstance._modelId).toBeNull();
  });

  test("test_initialization_with_custom_download_dir", () => {
    const { createFilterWithMocks } = setUp();
    const downloadDir = "/custom/cache";
    const filterInstance = internals(createFilterWithMocks({ modelDownloadDir: downloadDir }));

    expect(filterInstance._modelDownloadDir).toBe(downloadDir);
  });

  test("test_initialization_with_valid_enhancement_level", () => {
    const { createFilterWithMocks } = setUp();
    const filterInstance = internals(createFilterWithMocks({ enhancementLevel: 0.75 }));

    expect(filterInstance._enhancementLevel).toBe(0.75);
  });

  test("test_initialization_with_none_enhancement_level", () => {
    const { createFilterWithMocks } = setUp();
    const filterInstance = internals(createFilterWithMocks({ enhancementLevel: null }));

    expect(filterInstance._enhancementLevel).toBeNull();
  });

  test("test_initialization_invalid_enhancement_level_raises", () => {
    const { sdk } = setUp();
    let error: Error | null = null;
    try {
      new AICFilter({
        licenseKey: "test-key",
        modelId: "test-model",
        enhancementLevel: 1.5,
        sdk: sdk as AicSdk,
      });
    } catch (e) {
      error = e as Error;
    }
    expect(error).toBeInstanceOf(Error);
    expect(String(error?.message)).toContain("enhancement_level");
  });

  test("test_start_with_model_path", async () => {
    const { state, createFilterWithMocks } = setUp();
    const modelPath = "/tmp/test.aicmodel";
    const filterInstance = createFilterWithMocks({ modelId: null, modelPath });

    const acquire = spyOn(AICModelManager, "acquire").mockResolvedValue([
      state.model,
      "path:/tmp/test.aicmodel",
    ]);

    await filterInstance.start(16000);

    expect(acquire).toHaveBeenCalledTimes(1);
    const callKw = acquire.mock.calls[0]?.[0] as { modelPath: string; modelId: string | null };
    expect(callKw.modelPath).toBe(modelPath);
    expect(callKw.modelId).toBeNull();
    expect(internals(filterInstance)._aicReady).toBe(true);
    expect(internals(filterInstance)._sampleRate).toBe(16000);
    expect(internals(filterInstance)._framesPerBlock).toBe(160);
  });

  test("test_start_with_model_id_downloads", async () => {
    const { state, createFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();

    const acquire = spyOn(AICModelManager, "acquire").mockResolvedValue([
      state.model,
      "id:test-model:/custom/cache",
    ]);

    await filterInstance.start(16000);

    expect(acquire).toHaveBeenCalledTimes(1);
    const callKw = acquire.mock.calls[0]?.[0] as { modelId: string };
    expect(callKw.modelId).toBe("test-model");
    expect(internals(filterInstance)._aicReady).toBe(true);
  });

  test("test_start_creates_processor", async () => {
    const { state, sdk, createFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();

    spyOn(AICModelManager, "acquire").mockResolvedValue([state.model, "test-cache-key"]);

    await filterInstance.start(16000);

    expect(sdk.processorConfigOptimal).toHaveBeenCalledTimes(1);
    expect(sdk.createProcessor).toHaveBeenCalledTimes(1);
    expect(internals(filterInstance)._processorCtx).not.toBeNull();
  });

  test("test_start_applies_initial_bypass_parameter", async () => {
    const { createFilterWithMocks, startFilterWithMocks, paramsFor } = setUp();
    const filterInstance = createFilterWithMocks();
    await startFilterWithMocks(filterInstance);

    const bypassParams = paramsFor(ProcessorParameter.Bypass);
    expect(bypassParams.length).toBeGreaterThan(0);
    expect(bypassParams[bypassParams.length - 1]?.[1]).toBe(0.0);
  });

  test("test_start_applies_enhancement_level_when_supported", async () => {
    const { createFilterWithMocks, startFilterWithMocks, paramsFor } = setUp();
    const filterInstance = createFilterWithMocks({ enhancementLevel: 0.65 });
    await startFilterWithMocks(filterInstance);

    const enhancementParams = paramsFor(ProcessorParameter.EnhancementLevel);
    expect(enhancementParams.length).toBeGreaterThan(0);
    expect(enhancementParams[enhancementParams.length - 1]?.[1]).toBe(0.65);
  });

  test("test_start_ignores_enhancement_level_when_unsupported", async () => {
    const { state, createFilterWithMocks, startFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks({ enhancementLevel: 0.65 });

    const unsupportedCtx = new UnsupportedEnhancementProcessorContext();
    state.processor.processorCtx = unsupportedCtx;
    await startFilterWithMocks(filterInstance);

    expect(internals(filterInstance)._aicReady).toBe(true);
    expect(internals(filterInstance)._enhancementLevel).toBeNull();
    expect(unsupportedCtx.enhancementAttempts).toBe(1);
  });

  test("test_start_does_not_set_enhancement_level_when_none", async () => {
    const { createFilterWithMocks, startFilterWithMocks, paramsFor } = setUp();
    const filterInstance = createFilterWithMocks({ enhancementLevel: null });
    const debug = spyOn(logger, "debug").mockImplementation(() => {});
    await startFilterWithMocks(filterInstance);

    expect(paramsFor(ProcessorParameter.EnhancementLevel)).toEqual([]);
    expect(debug.mock.calls.some((call) => String(call[0]).includes("default behavior"))).toBe(
      true,
    );
  });

  test("test_stop_cleans_up_resources", async () => {
    const { state, createFilterWithMocks, startFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();
    await startFilterWithMocks(filterInstance);
    const cacheKey = internals(filterInstance)._modelCacheKey;

    const release = spyOn(AICModelManager, "release").mockImplementation(() => {});
    await filterInstance.stop();

    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(cacheKey as string);
    expect(state.processor.terminated).toBe(true);
    expect(internals(filterInstance)._processor).toBeNull();
    expect(internals(filterInstance)._processorCtx).toBeNull();
    expect(internals(filterInstance)._model).toBeNull();
    expect(internals(filterInstance)._modelCacheKey).toBeNull();
    expect(internals(filterInstance)._aicReady).toBe(false);
  });

  test("test_stop_without_start", async () => {
    const { createFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();

    // Should not raise
    await filterInstance.stop();
  });

  test("test_model_manager_reference_count", async () => {
    const { sdk } = setUp();
    const modelPath = "/tmp/refcount-test.aicmodel";
    const mockModel = new MockModel();
    sdk.modelFromFile = mock((_path: string) => mockModel);
    const previousSdk = AICModelManager.sdk;
    AICModelManager.sdk = sdk as AicSdk;
    restores.push(() => {
      AICModelManager.sdk = previousSdk;
    });
    const manager = AICModelManager;

    // Acquire first reference
    const [model1, key] = await manager.acquire({ modelPath });
    expect(model1).toEqual(mockModel);
    expect(modelManagerRefCount(key)).toBe(1);

    // Acquire second reference (same key, cached)
    const [model2, key2] = await manager.acquire({ modelPath });
    expect(model2).toBe(model1);
    expect(key2).toBe(key);
    expect(modelManagerRefCount(key)).toBe(2);

    // Release one reference
    manager.release(key);
    expect(modelManagerRefCount(key)).toBe(1);

    // Release last reference (model evicted from cache)
    manager.release(key);
    expect(modelManagerRefCount(key)).toBe(0);
  });

  test("test_model_manager_concurrent_load_deduplication", async () => {
    const { sdk } = setUp();
    const modelPath = "/tmp/concurrent-load-test.aicmodel";
    const mockModel = new MockModel();
    const manager = AICModelManager;
    let loadCount = 0;

    // yield so other acquire callers can hit _loading and await the same task
    const fromFileOnce = async (_path: string): Promise<AicModel> => {
      loadCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return mockModel;
    };
    sdk.modelFromFile = mock(fromFileOnce);
    const previousSdk = AICModelManager.sdk;
    AICModelManager.sdk = sdk as AicSdk;
    restores.push(() => {
      AICModelManager.sdk = previousSdk;
    });

    // Start several acquire calls concurrently before any completes
    const results = await Promise.all([
      manager.acquire({ modelPath }),
      manager.acquire({ modelPath }),
      manager.acquire({ modelPath }),
    ]);

    // Model.from_file should be called once for concurrent callers
    expect(loadCount).toBe(1);
    const [model1, key1] = results[0] as [AicModel, string];
    const [model2, key2] = results[1] as [AicModel, string];
    const [model3, key3] = results[2] as [AicModel, string];
    expect(model1).toBe(mockModel);
    expect(model2).toBe(mockModel);
    expect(model3).toBe(mockModel);
    expect(key1).toBe(key2);
    expect(key2).toBe(key3);
    expect(modelManagerRefCount(key1)).toBe(3);

    // Release all references
    manager.release(key1);
    manager.release(key1);
    manager.release(key1);
    expect(modelManagerRefCount(key1)).toBe(0);
  });

  test("test_load_model_from_file_invalid_args_raises", async () => {
    // Test _load_model_from_file defensive else: raises.
    await expect(
      managerInternals()._loadModelFromFile("key", {
        modelPath: null,
        modelId: null,
        modelDownloadDir: null,
      }),
    ).rejects.toThrow("Unexpected");
  });

  test("test_model_manager_acquire_by_model_id_hits_download_path", async () => {
    const { sdk } = setUp();
    const modelId = "test-model-id";
    const modelDownloadDir = "/tmp/aic-downloads";
    const mockModel = new MockModel();
    const manager = AICModelManager;

    sdk.modelDownloadAsync = mock(async () => "/tmp/aic-downloads/model.aicmodel");
    sdk.modelFromFile = mock((_path: string) => mockModel);
    const previousSdk = AICModelManager.sdk;
    AICModelManager.sdk = sdk as AicSdk;
    restores.push(() => {
      AICModelManager.sdk = previousSdk;
    });

    const [model, key] = await manager.acquire({ modelId, modelDownloadDir });

    expect(sdk.modelDownloadAsync).toHaveBeenCalledTimes(1);
    expect(sdk.modelFromFile).toHaveBeenCalledTimes(1);
    expect(sdk.modelFromFile).toHaveBeenCalledWith("/tmp/aic-downloads/model.aicmodel");
    expect(model).toBe(mockModel);
    expect(modelManagerRefCount(key)).toBe(1);
    manager.release(key);
  });

  test("test_get_cache_key_invalid_raises", () => {
    let error: Error | null = null;
    try {
      AICModelManager._getCacheKey({ modelPath: null, modelId: null });
    } catch (e) {
      error = e as Error;
    }
    expect(error).toBeInstanceOf(Error);
    expect(String(error?.message)).toContain("model_path");

    let error2: Error | null = null;
    try {
      AICModelManager._getCacheKey({ modelPath: null, modelId: "x", modelDownloadDir: null });
    } catch (e) {
      error2 = e as Error;
    }
    expect(error2).toBeInstanceOf(Error);
    expect(String(error2?.message)).toContain("model_download_dir");
  });

  test("test_start_processor_init_failure", async () => {
    // start() when ProcessorAsync raises: the error is raised, _aic_ready False.
    const { state, sdk, createFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();

    sdk.createProcessor = mock(() => {
      throw new Error("SDK init failed");
    });
    spyOn(AICModelManager, "acquire").mockResolvedValue([state.model, "test-key"]);

    await expect(filterInstance.start(16000)).rejects.toThrow(Error);

    expect(internals(filterInstance)._processor).toBeNull();
    expect(internals(filterInstance)._aicReady).toBe(false);

    const audio = randomAudio(160);
    expect(await filterInstance.filter(audio)).toEqual(audio);
  });

  test("test_start_skips_unsupported_enhancement_level_after_first_attempt", async () => {
    const { state, createFilterWithMocks, startFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks({ enhancementLevel: 0.9 });

    const unsupportedCtx = new UnsupportedEnhancementProcessorContext();
    state.processor.processorCtx = unsupportedCtx;

    await startFilterWithMocks(filterInstance);
    await filterInstance.stop();
    await startFilterWithMocks(filterInstance);

    expect(unsupportedCtx.enhancementAttempts).toBe(1);
  });

  test("test_process_frame_disable_sets_bypass", async () => {
    const { createFilterWithMocks, startFilterWithMocks, paramsFor } = setUp();
    const filterInstance = createFilterWithMocks({ enhancementLevel: 0.7 });
    await startFilterWithMocks(filterInstance);
    await filterInstance.processFrame(new FilterEnableFrame({ enable: false }));

    const enhancementParams = paramsFor(ProcessorParameter.EnhancementLevel);
    const bypassParams = paramsFor(ProcessorParameter.Bypass);

    expect(internals(filterInstance)._bypass).toBe(true);
    expect(enhancementParams[enhancementParams.length - 1]?.[1]).toBe(0.7);
    expect(bypassParams[bypassParams.length - 1]?.[1]).toBe(1.0);
  });

  test("test_process_frame_enable_restores_configured_enhancement", async () => {
    const { createFilterWithMocks, startFilterWithMocks, paramsFor } = setUp();
    const filterInstance = createFilterWithMocks({ enhancementLevel: 0.7 });
    await startFilterWithMocks(filterInstance);

    await filterInstance.processFrame(new FilterEnableFrame({ enable: false }));
    await filterInstance.processFrame(new FilterEnableFrame({ enable: true }));

    const enhancementParams = paramsFor(ProcessorParameter.EnhancementLevel);
    const bypassParams = paramsFor(ProcessorParameter.Bypass);
    expect(internals(filterInstance)._bypass).toBe(false);
    expect(enhancementParams[enhancementParams.length - 1]?.[1]).toBe(0.7);
    expect(bypassParams[bypassParams.length - 1]?.[1]).toBe(0.0);
  });

  test("test_filter_when_not_ready", async () => {
    const { createFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();
    // Don't call start()

    const inputAudio = new Uint8Array([0x00, 0x01, 0x02, 0x03]);
    const outputAudio = await filterInstance.filter(inputAudio);

    expect(outputAudio).toEqual(inputAudio);
  });

  test("test_filter_with_incomplete_frame", async () => {
    const { createFilterWithMocks, startFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();
    await startFilterWithMocks(filterInstance);

    // Create audio data for less than one frame (100 samples = 200 bytes)
    const inputAudio = randomAudio(100);

    const outputAudio = await filterInstance.filter(inputAudio);

    // Should return empty bytes since no complete frame
    expect(outputAudio).toEqual(new Uint8Array(0));
  });

  test("test_filter_with_complete_frame", async () => {
    const { createFilterWithMocks, startFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();
    await startFilterWithMocks(filterInstance);

    // Create audio data for exactly one frame (160 samples = 320 bytes)
    const inputAudio = randomAudio(160);

    const outputAudio = await filterInstance.filter(inputAudio);

    expect(outputAudio).toBeInstanceOf(Uint8Array);
    expect(outputAudio.length).toBe(inputAudio.length);
  });

  test("test_filter_with_multiple_frames", async () => {
    const { createFilterWithMocks, startFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();
    await startFilterWithMocks(filterInstance);

    // Create audio data for 3 complete frames (480 samples = 960 bytes)
    const inputAudio = randomAudio(480);

    const outputAudio = await filterInstance.filter(inputAudio);

    expect(outputAudio.length).toBe(inputAudio.length);
  });

  test("test_filter_with_buffering", async () => {
    const { createFilterWithMocks, startFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();
    await startFilterWithMocks(filterInstance);

    // First call: Send 100 samples (incomplete frame)
    const outputAudio1 = await filterInstance.filter(randomAudio(100));

    expect(outputAudio1).toEqual(new Uint8Array(0));
    expect(internals(filterInstance)._audioBuffer.length).toBe(200);

    // Second call: Send 60 more samples (now we have 160 total = 1 complete frame)
    const outputAudio2 = await filterInstance.filter(randomAudio(60));

    expect(outputAudio2.length).toBe(320);
    expect(internals(filterInstance)._audioBuffer.length).toBe(0);
  });

  test("test_filter_with_partial_buffering", async () => {
    const { createFilterWithMocks, startFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();
    await startFilterWithMocks(filterInstance);

    // Send 250 samples (1 complete frame + 90 samples remainder)
    const outputAudio = await filterInstance.filter(randomAudio(250));

    expect(outputAudio.length).toBe(320); // 1 frame
    expect(internals(filterInstance)._audioBuffer.length).toBe(180); // 90 samples * 2 bytes
  });

  test("test_filter_passes_audio_through_after_stop", async () => {
    // A late chunk after stop is passed through instead of erroring.
    const { createFilterWithMocks, startFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();
    await startFilterWithMocks(filterInstance);
    await filterInstance.stop();

    const inputAudio = randomAudio(160);

    expect(await filterInstance.filter(inputAudio)).toEqual(inputAudio);
  });

  test("test_filter_raises_processing_error_then_passes_audio_through", async () => {
    // A processing error is raised and later audio passes through.
    const { state, createFilterWithMocks, startFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();
    await startFilterWithMocks(filterInstance);

    let calls = 0;

    state.processor.processAsync = async (audioArray: Float32Array) => {
      calls += 1;
      if (calls === 2) {
        throw new ProcessingNotAllowedError("license rejected");
      }
      return audioArray.slice();
    };

    // 3 complete blocks + 50 samples: block 1 is enhanced, block 2 fails.
    const inputAudio = randomAudio(530);

    await expect(filterInstance.filter(inputAudio)).rejects.toThrow(ProcessingNotAllowedError);

    expect(internals(filterInstance)._audioBuffer.length).toBe(0);
    expect(internals(filterInstance)._aicReady).toBe(false);

    const laterAudio = randomAudio(100);
    expect(await filterInstance.filter(laterAudio)).toEqual(laterAudio);
    expect(calls).toBe(2);
  });

  test("test_restart_after_processing_error_reenables_enhancement", async () => {
    // stop() then start() turns enhancement back on after a processing error.
    const { state, createFilterWithMocks, startFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();
    let tapCalls = 0;

    filterInstance.setPreProcessTap((_block, _sampleRate) => {
      tapCalls += 1;
    });
    await startFilterWithMocks(filterInstance);

    state.processor.processAsync = async (_audioArray: Float32Array) => {
      throw new ProcessingNotAllowedError("license rejected");
    };
    const block = randomAudio(160);
    await expect(filterInstance.filter(block)).rejects.toThrow(ProcessingNotAllowedError);
    expect(internals(filterInstance)._aicReady).toBe(false);

    // Passing through: neither the SDK nor the tap sees audio.
    tapCalls = 0;
    expect(await filterInstance.filter(block)).toEqual(block);
    expect(tapCalls).toBe(0);

    await filterInstance.stop();
    state.processor = new MockProcessor();
    await startFilterWithMocks(filterInstance);
    expect(internals(filterInstance)._aicReady).toBe(true);

    const output = await filterInstance.filter(block);
    expect(output.length).toBe(block.length);
    expect(state.processor.processCalls.length).toBe(1);
    expect(tapCalls).toBe(1);
  });

  test("test_multiple_start_stop_cycles", async () => {
    const { state, createFilterWithMocks, startFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();

    for (const sampleRate of [16000, 24000, 48000]) {
      // Create fresh mock processor for each cycle
      state.processor = new MockProcessor();
      await startFilterWithMocks(filterInstance, sampleRate);
      expect(internals(filterInstance)._aicReady).toBe(true);
      expect(internals(filterInstance)._sampleRate).toBe(sampleRate);

      await filterInstance.stop();
      expect(internals(filterInstance)._aicReady).toBe(false);
    }
  });

  test("test_concurrent_filter_calls", async () => {
    const { createFilterWithMocks, startFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();
    await startFilterWithMocks(filterInstance);

    const inputAudio = randomAudio(160);

    const filterAudio = async () => await filterInstance.filter(inputAudio);

    const tasks = Array.from({ length: 10 }, () => filterAudio());
    const results = await Promise.all(tasks);

    expect(results.length).toBe(10);
    for (const result of results) {
      expect(result).toBeInstanceOf(Uint8Array);
    }
  });

  test("test_concurrent_filter_no_buffer_resize_error", async () => {
    // Regression: concurrent filter() must not raise BufferError (see upstream docstring).
    const { state, createFilterWithMocks, startFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();

    // Make process_async yield to the event loop so concurrent filter()
    // calls can interleave.
    state.processor.processAsync = async (audioArray: Float32Array) => {
      await Promise.resolve();
      return audioArray.slice();
    };
    await startFilterWithMocks(filterInstance);

    const inputAudio = randomAudio(160);

    const filterAudio = async () => await filterInstance.filter(inputAudio);

    // 20 concurrent calls to reliably trigger the interleaving.
    const tasks = Array.from({ length: 20 }, () => filterAudio());
    const results = await Promise.all(tasks);

    for (const result of results) {
      expect(result).toBeInstanceOf(Uint8Array);
    }
  });

  test("test_stop_during_filter_no_buffer_resize_error", async () => {
    // Regression: stop() during filter() must not raise BufferError (see upstream docstring).
    const { state, createFilterWithMocks, startFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();

    // Gate so stop() waits until filter() is inside process_async.
    let startedResolve: () => void = () => {};
    const processingStarted = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });

    state.processor.processAsync = async (audioArray: Float32Array) => {
      startedResolve();
      await Promise.resolve(); // yield: stop() runs here
      return audioArray.slice();
    };
    await startFilterWithMocks(filterInstance);

    // Exactly one complete frame so the loop runs once.
    const inputAudio = randomAudio(160);

    const stopAfterFilterEntersProcessAsync = async () => {
      await processingStarted;
      await filterInstance.stop();
    };

    // filter() enters process_async -> yields -> stop() clears the buffer
    const [filterResult] = await Promise.all([
      filterInstance.filter(inputAudio),
      stopAfterFilterEntersProcessAsync(),
    ]);
    expect(filterResult).toBeInstanceOf(Uint8Array);
  });

  test("test_buffer_cleared_on_stop", async () => {
    const { createFilterWithMocks, startFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();
    await startFilterWithMocks(filterInstance);

    // Add incomplete frame to buffer
    await filterInstance.filter(randomAudio(100));

    // Verify buffer has data
    expect(internals(filterInstance)._audioBuffer.length).toBeGreaterThan(0);

    // Stop should clear buffer
    await filterInstance.stop();
    expect(internals(filterInstance)._audioBuffer.length).toBe(0);
  });

  test("test_set_sdk_id_called_on_init", () => {
    const { sdk } = setUp();
    new AICFilter({ licenseKey: "test-key", modelId: "test-model", sdk: sdk as AicSdk });

    expect(sdk.setSdkId).toHaveBeenCalledTimes(1);
    expect(sdk.setSdkId).toHaveBeenCalledWith(6);
  });

  test("test_apply_bypass_noop_without_processor_ctx", () => {
    // _apply_bypass returns early when the processor context isn't initialized.
    const { createFilterWithMocks } = setUp();
    const filterInstance = internals(createFilterWithMocks());
    expect(filterInstance._processorCtx).toBeNull();
    // Must not raise.
    filterInstance._applyBypass();
  });

  test("test_filter_enable_frame_swallows_set_parameter_exception", async () => {
    // process_frame logs and continues if _apply_bypass / _apply_enhancement_level raises.
    const { createFilterWithMocks, startFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks({ enhancementLevel: 0.5 });
    await startFilterWithMocks(filterInstance);
    // Force the bypass path to raise; process_frame must swallow it.
    spyOn(internals(filterInstance), "_applyBypass").mockImplementation(() => {
      throw new Error("boom");
    });
    await filterInstance.processFrame(new FilterEnableFrame({ enable: true }));
    // Filter state still updated to reflect the requested enable.
    expect(internals(filterInstance)._bypass).toBe(false);
  });

  test("test_tap_receives_blocks_before_enhancement", async () => {
    // The tap gets each normalized block and the sample rate before process_async.
    const { state, createFilterWithMocks, startFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();

    state.processor.processAsync = async (audioArray: Float32Array) =>
      audioArray.map((v) => v * 0.5);
    const calls: [Float32Array, number][] = [];
    filterInstance.setPreProcessTap((block, rate) => calls.push([block.slice(), rate]));
    await startFilterWithMocks(filterInstance);

    const samples = randomSamples(320);
    await filterInstance.filter(toBytes(samples));

    expect(calls.map(([, rate]) => rate)).toEqual([16000, 16000]);
    const expected = Float32Array.from(samples, (v) => v / 32768.0);
    const got = new Float32Array(320);
    got.set(calls[0]?.[0] as Float32Array, 0);
    got.set(calls[1]?.[0] as Float32Array, 160);
    expect(got).toEqual(expected);
  });

  test("test_tap_removed_with_none", async () => {
    // Setting the tap to None stops the calls.
    const { createFilterWithMocks, startFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();
    const calls: number[] = [];
    filterInstance.setPreProcessTap((_block, rate) => calls.push(rate));
    await startFilterWithMocks(filterInstance);

    filterInstance.setPreProcessTap(null);
    await filterInstance.filter(randomAudio(160));

    expect(calls).toEqual([]);
  });

  test("test_tap_kept_across_stop_and_start", async () => {
    // stop() keeps the tap, because the caller that sets it also removes it.
    const { state, createFilterWithMocks, startFilterWithMocks } = setUp();
    const filterInstance = createFilterWithMocks();
    const calls: number[] = [];
    filterInstance.setPreProcessTap((_block, rate) => calls.push(rate));
    await startFilterWithMocks(filterInstance);
    await filterInstance.stop();

    state.processor = new MockProcessor();
    await startFilterWithMocks(filterInstance);
    await filterInstance.filter(randomAudio(160));

    expect(calls).toEqual([16000]);
  });
});
