// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_aic_quail_vad.py
//
// PORTING NOTES:
// - The aic_sdk mocks (tests/aic_mocks.py: MockModel, MockVadSync, MockVadContext) are inlined
//   below. Upstream patches `set_sdk_id`, `Model`, `ProcessorConfig` and `Vad` on the module; here
//   the SDK binding is the `sdk` option, a fake object whose functions the tests swap out.
// - The analyzer's `_vad`, `_vadCtx`, `_inF32`, `_framesPerBlock` and latches are protected; the
//   tests reach them through `Internals`.
// - The aic-sdk skip (`HAS_AIC_SDK`) does not apply: the SDK is mocked.
// - DIVERGENCE: the TS `VADAnalyzer` has no thread-pool executor, so the tests asserting that the
//   executor is shut down when construction fails are skipped.
// - The deprecated `speech_hold_duration`, `minimum_speech_duration` and `sensitivity`
//   parameters are not ported, so the test of their warnings is skipped.

import { describe, expect, mock, test } from "bun:test";
import {
  AICQuailVADAnalyzer,
  type AICQuailVADAnalyzerOptions,
  type AicModel,
  type AicProcessorConfig,
  type AicSdk,
  type AicVad,
  type AicVadContext,
  DEFAULT_QUAIL_VAD_MODEL_ID,
} from "../src/aic_quail_vad.ts";

interface Internals {
  _modelId: string | null;
  _modelDownloadDir: string;
  _model: AicModel | null;
  _vad: AicVad | null;
  _vadCtx: AicVadContext | null;
  _framesPerBlock: number;
  _inF32: Float32Array | null;
  _vadFrames: number;
  _sampleRate: number;
  _inferenceErrorLogged: boolean;
  _bufferSizeWarningLogged: boolean;
}

const internals = (a: AICQuailVADAnalyzer): Internals => a as unknown as Internals;

class MockVadContext implements AicVadContext {
  speechDetected: boolean;
  rawProbability: number;
  raiseOnDetect: boolean;
  predictionDelay: number;

  constructor(options: { rawProbability?: number } = {}) {
    this.speechDetected = false;
    this.rawProbability = options.rawProbability ?? 0.0;
    this.raiseOnDetect = false;
    this.predictionDelay = 0;
  }

  rawVadProbability(): number {
    if (this.raiseOnDetect) {
      throw new Error("VAD error");
    }
    return this.rawProbability;
  }

  getPredictionDelay(): number {
    return this.predictionDelay;
  }
}

class MockVadSync implements AicVad {
  vadCtx = new MockVadContext();
  processCalls: Float32Array[] = [];
  terminated = false;

  getContext(): AicVadContext {
    return this.vadCtx;
  }

  process(audio: Float32Array): void {
    this.processCalls.push(audio.slice());
  }

  terminateSession(): void {
    this.terminated = true;
  }
}

class MockModel implements AicModel {
  _modelId: string;
  _optimalBlockSize: number;

  constructor(options: { modelId?: string; optimalBlockSize?: number } = {}) {
    this._modelId = options.modelId ?? "test-model";
    this._optimalBlockSize = options.optimalBlockSize ?? 160;
  }

  getOptimalBlockSize(_sampleRate: number): number {
    return this._optimalBlockSize;
  }
}

const bytes = (n: number): Uint8Array => new Uint8Array(n);

const DEFAULT_DOWNLOAD_DIR = `${process.env.HOME ?? process.env.USERPROFILE ?? "."}/.cache/pipecat/aic-models`;

interface FakeSdk extends AicSdk {
  setSdkId: ReturnType<typeof mock<(id: number) => void>>;
  modelFromFile: ReturnType<typeof mock<(path: string) => AicModel>>;
  modelDownload: ReturnType<typeof mock<(modelId: string, dir: string) => string>>;
  createVad: ReturnType<
    typeof mock<(model: AicModel, key: string, config: AicProcessorConfig) => AicVad>
  >;
}

describe("TestAICQuailVADAnalyzer", () => {
  function setUp() {
    const mockModel = new MockModel({ modelId: "vad-ms-2.1-xxs-16khz", optimalBlockSize: 160 });
    const mockVad = new MockVadSync();
    let lastConfig: AicProcessorConfig | null = null;
    const sdk: FakeSdk = {
      setSdkId: mock((_id: number) => {}),
      modelFromFile: mock((_path: string): AicModel => mockModel),
      modelDownload: mock((_modelId: string, _dir: string) => "/tmp/test.aicmodel"),
      createVad: mock((_m: AicModel, _k: string, config: AicProcessorConfig): AicVad => {
        lastConfig = config;
        return mockVad;
      }),
    };

    // Construct the analyzer with all SDK touchpoints mocked.
    const createAnalyzer = (options: Partial<AICQuailVADAnalyzerOptions> = {}) => {
      const analyzer = new AICQuailVADAnalyzer({
        licenseKey: "test-key",
        sdk,
        ...options,
      } as AICQuailVADAnalyzerOptions);
      return { analyzer, sdk };
    };

    // Drive `setSampleRate` with Vad returning the shared mock.
    const initializeAt = (analyzer: AICQuailVADAnalyzer, sampleRate = 16000) => {
      sdk.createVad = mock((_m: AicModel, _k: string, config: AicProcessorConfig): AicVad => {
        lastConfig = config;
        return mockVad;
      });
      analyzer.setSampleRate(sampleRate);
      return sdk.createVad;
    };

    const withCreateVad = <T>(impl: (...args: never[]) => AicVad, fn: () => T): T => {
      sdk.createVad = mock(impl as never) as never;
      return fn();
    };

    return {
      mockModel,
      mockVad,
      sdk,
      createAnalyzer,
      initializeAt,
      withCreateVad,
      lastConfig: () => lastConfig,
    };
  }

  // --- Construction --------------------------------------------------------

  test("test_initialization_requires_model_id_or_path", () => {
    const { sdk } = setUp();
    let error: Error | null = null;
    try {
      new AICQuailVADAnalyzer({ licenseKey: "test-key", modelId: null, modelPath: null, sdk });
    } catch (e) {
      error = e as Error;
    }
    expect(error).toBeInstanceOf(Error);
    expect(String(error?.message)).toContain("model_id");
    expect(String(error?.message)).toContain("model_path");
  });

  test("test_validation_runs_before_set_sdk_id", () => {
    // Invalid kwargs raise before mutating global telemetry state.
    const { sdk } = setUp();
    expect(
      () =>
        new AICQuailVADAnalyzer({ licenseKey: "test-key", modelId: null, modelPath: null, sdk }),
    ).toThrow();
    expect(sdk.setSdkId).not.toHaveBeenCalled();
  });

  // DIVERGENCE: the TS VADAnalyzer has no ThreadPoolExecutor to shut down.
  test.skip("test_init_shuts_down_executor_on_eager_load_failure", () => {});

  test("test_init_tolerates_executor_shutdown_failure", () => {
    // Upstream: if executor.shutdown itself raises during eager-load cleanup, the original
    // construction error still propagates. There is no executor in TS; the original error must
    // still propagate.
    const { sdk, createAnalyzer } = setUp();
    sdk.modelDownload = mock(() => {
      throw new Error("CDN unreachable");
    });
    expect(() => createAnalyzer()).toThrow("CDN unreachable");
  });

  // DIVERGENCE: the TS VADAnalyzer has no ThreadPoolExecutor to shut down.
  test.skip("test_init_shuts_down_executor_on_set_sdk_id_failure", () => {});

  // DIVERGENCE: the TS VADAnalyzer has no ThreadPoolExecutor to shut down.
  test.skip("test_init_shuts_down_executor_on_vad_init_failure", () => {});

  test("test_default_model_id", () => {
    // Default model_id is the SDK's current dedicated VAD model.
    const { createAnalyzer } = setUp();
    const { analyzer } = createAnalyzer();
    expect(internals(analyzer)._modelId).toBe("vad-ms-2.1-xxs-16khz");
    expect(internals(analyzer)._modelId).toBe(DEFAULT_QUAIL_VAD_MODEL_ID);
  });

  test("test_default_download_dir", () => {
    // Default model_download_dir lives under the user's cache.
    const { createAnalyzer } = setUp();
    const { analyzer } = createAnalyzer();
    expect(internals(analyzer)._modelDownloadDir).toBe(DEFAULT_DOWNLOAD_DIR);
  });

  test("test_custom_download_dir", () => {
    // Caller-supplied model_download_dir is honored.
    const custom = "/tmp/custom-cache";
    const { createAnalyzer } = setUp();
    const { analyzer } = createAnalyzer({ modelDownloadDir: custom });
    expect(internals(analyzer)._modelDownloadDir).toBe(custom);
  });

  // The released SDK-side VAD knobs (speech_hold_duration, minimum_speech_duration, sensitivity)
  // are deprecated upstream and not ported.
  test.skip("test_legacy_vad_params_warn_and_are_ignored", () => {});

  test("test_no_deprecation_warning_without_legacy_params", () => {
    // Constructing without the legacy params works (there are no deprecation warnings in TS).
    const { createAnalyzer } = setUp();
    const { analyzer } = createAnalyzer();
    expect(analyzer).not.toBeNull();
  });

  test("test_construction_eagerly_loads_model_via_model_id", () => {
    // __init__ downloads and loads the model so cold-start happens off-hot-path.
    const { createAnalyzer } = setUp();
    const { sdk } = createAnalyzer();
    expect(sdk.modelDownload).toHaveBeenCalledTimes(1);
    expect(sdk.modelDownload).toHaveBeenCalledWith("vad-ms-2.1-xxs-16khz", DEFAULT_DOWNLOAD_DIR);
    expect(sdk.modelFromFile).toHaveBeenCalledTimes(1);
    expect(sdk.modelFromFile).toHaveBeenCalledWith("/tmp/test.aicmodel");
  });

  test("test_construction_eagerly_loads_model_via_model_path", () => {
    // model_path skips the download step entirely.
    const { createAnalyzer } = setUp();
    const { sdk } = createAnalyzer({ modelId: null, modelPath: "/tmp/custom.aicmodel" });
    expect(sdk.modelDownload).not.toHaveBeenCalled();
    expect(sdk.modelFromFile).toHaveBeenCalledTimes(1);
    expect(sdk.modelFromFile).toHaveBeenCalledWith("/tmp/custom.aicmodel");
  });

  test("test_eager_init_when_sample_rate_supplied", () => {
    // sample_rate in __init__ triggers immediate VAD construction.
    const { createAnalyzer } = setUp();
    const { analyzer, sdk } = createAnalyzer({ sampleRate: 16000 });
    expect(internals(analyzer)._framesPerBlock).toBe(160);
    expect(internals(analyzer)._inF32).not.toBeNull();
    expect(internals(analyzer)._inF32?.length).toBe(160);
    expect(sdk.createVad).toHaveBeenCalledTimes(1);
  });

  // --- set_sample_rate -----------------------------------------------------

  test("test_set_sample_rate_creates_vad", () => {
    // set_sample_rate after construction creates the VAD.
    const { createAnalyzer, initializeAt, lastConfig } = setUp();
    const { analyzer } = createAnalyzer();
    const createVad = initializeAt(analyzer, 16000);
    expect(createVad).toHaveBeenCalledTimes(1);
    expect(analyzer.sampleRate).toBe(16000);
    expect(internals(analyzer)._framesPerBlock).toBe(160);
    // The VAD is configured with the model's optimal block size for this rate.
    expect(lastConfig()).toEqual({ sampleRate: 16000, blockSize: 160 });
  });

  test("test_set_sample_rate_does_not_reload_model", () => {
    // A second set_sample_rate call must not re-call Model.from_file/download.
    const { createAnalyzer, initializeAt } = setUp();
    const { analyzer, sdk } = createAnalyzer();
    // __init__ already loaded the model once.
    expect(sdk.modelFromFile).toHaveBeenCalledTimes(1);
    expect(sdk.modelDownload).toHaveBeenCalledTimes(1);
    initializeAt(analyzer, 16000);
    expect(sdk.modelFromFile).toHaveBeenCalledTimes(1);
    expect(sdk.modelDownload).toHaveBeenCalledTimes(1);
  });

  test("test_set_sample_rate_vad_init_failure_propagates", () => {
    // Vad() raising at init propagates so the pipeline crashes loudly.
    const { createAnalyzer, withCreateVad } = setUp();
    const { analyzer } = createAnalyzer();
    expect(() =>
      withCreateVad(
        () => {
          throw new Error("license expired");
        },
        () => analyzer.setSampleRate(16000),
      ),
    ).toThrow("license expired");
  });

  test("test_set_sample_rate_rolls_back_state_on_vad_init_failure", () => {
    // If Vad() raises mid-set_sample_rate, the previous state is restored.
    const { createAnalyzer, initializeAt, withCreateVad } = setUp();
    const { analyzer } = createAnalyzer();
    // Successfully initialize at 16000 first.
    initializeAt(analyzer, 16000);
    const oldVad = internals(analyzer)._vad;
    const oldVadCtx = internals(analyzer)._vadCtx;
    const oldFrames = internals(analyzer)._framesPerBlock;
    const oldInF32 = internals(analyzer)._inF32;

    // Now fail a re-init at a different rate. State must be restored.
    expect(() =>
      withCreateVad(
        () => {
          throw new Error("license expired");
        },
        () => analyzer.setSampleRate(8000),
      ),
    ).toThrow();

    expect(internals(analyzer)._vad).toBe(oldVad);
    expect(internals(analyzer)._vadCtx).toBe(oldVadCtx);
    expect(internals(analyzer)._framesPerBlock).toBe(oldFrames);
    expect(internals(analyzer)._inF32).toBe(oldInF32);
  });

  test("test_set_sample_rate_failure_preserves_old_vad_state", () => {
    // Rollback must not tear down the VAD it is about to restore.
    const { createAnalyzer, withCreateVad } = setUp();
    const { analyzer } = createAnalyzer();
    const firstVad = new MockVadSync();
    withCreateVad(
      () => firstVad,
      () => analyzer.setSampleRate(16000),
    );

    // Fail the next set_sample_rate at Vad construction.
    expect(() =>
      withCreateVad(
        () => {
          throw new Error("license expired");
        },
        () => analyzer.setSampleRate(8000),
      ),
    ).toThrow();

    // The old VAD must NOT have been terminated.
    expect(firstVad.terminated).toBe(false);
  });

  test("test_set_sample_rate_reinit_terminates_old_vad", () => {
    // A second set_sample_rate terminates the previous VAD's session.
    const { createAnalyzer, withCreateVad } = setUp();
    const { analyzer } = createAnalyzer();
    const firstVad = new MockVadSync();
    withCreateVad(
      () => firstVad,
      () => analyzer.setSampleRate(16000),
    );
    expect(firstVad.terminated).toBe(false);

    // Second init terminates the first VAD.
    withCreateVad(
      () => new MockVadSync(),
      () => analyzer.setSampleRate(16000),
    );
    expect(firstVad.terminated).toBe(true);
  });

  test("test_set_sample_rate_reinit_tolerates_old_vad_termination_failure", () => {
    // Old VAD's terminate_session() failing during re-init is logged, not raised.
    const { createAnalyzer, withCreateVad } = setUp();
    const { analyzer } = createAnalyzer();
    const firstVad = new MockVadSync();
    withCreateVad(
      () => firstVad,
      () => analyzer.setSampleRate(16000),
    );

    // Make the old VAD's termination fail. Re-init must still succeed.
    firstVad.terminateSession = mock(() => {
      throw new Error("flaky");
    });
    withCreateVad(
      () => new MockVadSync(),
      () => analyzer.setSampleRate(16000), // must not raise
    );
  });

  test("test_set_sample_rate_uses_correct_frames_per_block_when_model_optimal_differs", () => {
    // num_frames_required reflects model.get_optimal_block_size after init.
    const { mockModel, createAnalyzer, initializeAt } = setUp();
    mockModel._optimalBlockSize = 240; // e.g. 16 kHz Quail VAD model
    const { analyzer } = createAnalyzer();
    initializeAt(analyzer, 16000);
    expect(internals(analyzer)._framesPerBlock).toBe(240);
    expect(analyzer.numFramesRequired()).toBe(240);
    // Base class also stores its own _vad_frames; verify it matches.
    expect(internals(analyzer)._vadFrames).toBe(240);
  });

  // --- num_frames_required branches ----------------------------------------

  test("test_num_frames_required_before_init", () => {
    // No sample rate and no init: returns the safe 160 fallback.
    const { createAnalyzer } = setUp();
    const { analyzer } = createAnalyzer({ sampleRate: null });
    expect(analyzer.numFramesRequired()).toBe(160);
  });

  test("test_num_frames_required_after_init", () => {
    // Post-init: returns the model's optimal frame count.
    const { createAnalyzer, initializeAt } = setUp();
    const { analyzer } = createAnalyzer();
    initializeAt(analyzer, 16000);
    expect(analyzer.numFramesRequired()).toBe(160);
  });

  test("test_num_frames_required_defensive_middle_branch", () => {
    // Defensive branch: sample_rate set but frames-per-block still 0.
    const { createAnalyzer } = setUp();
    const { analyzer } = createAnalyzer({ sampleRate: null });
    internals(analyzer)._sampleRate = 24000; // Simulate base setting rate without _initialize_vad
    expect(internals(analyzer)._framesPerBlock).toBe(0);
    expect(analyzer.numFramesRequired()).toBe(240); // 24000 * 0.01
  });

  // --- voice_confidence ----------------------------------------------------

  test("test_voice_confidence_before_init_returns_zero", () => {
    // No VAD yet -> no confidence.
    const { createAnalyzer } = setUp();
    const { analyzer } = createAnalyzer();
    expect(analyzer.voiceConfidence(bytes(320))).toBe(0.0);
  });

  test("test_voice_confidence_returns_raw_probability", () => {
    // voice_confidence returns the model's raw probability verbatim.
    const { mockVad, createAnalyzer, initializeAt } = setUp();
    const { analyzer } = createAnalyzer();
    initializeAt(analyzer, 16000);
    mockVad.vadCtx.rawProbability = 0.42;
    // 10 ms at 16 kHz int16 -> 320 bytes.
    const confidence = analyzer.voiceConfidence(bytes(320));
    expect(confidence).toBeCloseTo(0.42, 7);
    expect(mockVad.processCalls.length).toBe(1);
    expect(mockVad.processCalls[0]?.length).toBe(160);
  });

  test("test_voice_confidence_reports_high_and_low", () => {
    // High raw probability ~ speech, low ~ silence: both pass through.
    const { mockVad, createAnalyzer, initializeAt } = setUp();
    const { analyzer } = createAnalyzer();
    initializeAt(analyzer, 16000);
    mockVad.vadCtx.rawProbability = 0.97;
    expect(analyzer.voiceConfidence(bytes(320))).toBeCloseTo(0.97, 7);
    mockVad.vadCtx.rawProbability = 0.01;
    expect(analyzer.voiceConfidence(bytes(320))).toBeCloseTo(0.01, 7);
  });

  test("test_voice_confidence_clamps_out_of_range", () => {
    // Probabilities outside [0.0, 1.0] are clamped to the VADAnalyzer range.
    const { mockVad, createAnalyzer, initializeAt } = setUp();
    const { analyzer } = createAnalyzer();
    initializeAt(analyzer, 16000);
    mockVad.vadCtx.rawProbability = 1.5;
    expect(analyzer.voiceConfidence(bytes(320))).toBe(1.0);
    mockVad.vadCtx.rawProbability = -0.2;
    expect(analyzer.voiceConfidence(bytes(320))).toBe(0.0);
  });

  test("test_voice_confidence_passes_through_exact_boundaries", () => {
    // The in-range boundaries 0.0 and 1.0 pass through unchanged (not clamped away).
    const { mockVad, createAnalyzer, initializeAt } = setUp();
    const { analyzer } = createAnalyzer();
    initializeAt(analyzer, 16000);
    mockVad.vadCtx.rawProbability = 0.0;
    expect(analyzer.voiceConfidence(bytes(320))).toBe(0.0);
    mockVad.vadCtx.rawProbability = 1.0;
    expect(analyzer.voiceConfidence(bytes(320))).toBe(1.0);
  });

  test("test_voice_confidence_swallows_sdk_errors", () => {
    // Exceptions from Vad.process() return 0.0 (pipeline stays alive).
    const { mockVad, createAnalyzer, initializeAt } = setUp();
    const { analyzer } = createAnalyzer();
    initializeAt(analyzer, 16000);
    mockVad.process = mock(() => {
      throw new Error("boom");
    });
    expect(analyzer.voiceConfidence(bytes(320))).toBe(0.0);
  });

  test("test_voice_confidence_swallows_raw_probability_errors", () => {
    // raw_vad_probability() raising after process() succeeds returns 0.0 and re-arms the error
    // latch (distinct path from process() failure).
    const { mockVad, createAnalyzer, initializeAt } = setUp();
    const { analyzer } = createAnalyzer();
    initializeAt(analyzer, 16000);
    // process() succeeds; the failure happens in raw_vad_probability().
    mockVad.vadCtx.raiseOnDetect = true;
    expect(analyzer.voiceConfidence(bytes(320))).toBe(0.0);
    expect(internals(analyzer)._inferenceErrorLogged).toBe(true);
  });

  test("test_voice_confidence_logs_inference_error_once", () => {
    // Persistent SDK errors log at ERROR once, then go silent.
    const { mockVad, createAnalyzer, initializeAt } = setUp();
    const { analyzer } = createAnalyzer();
    initializeAt(analyzer, 16000);
    mockVad.process = mock(() => {
      throw new Error("boom");
    });

    expect(internals(analyzer)._inferenceErrorLogged).toBe(false);
    analyzer.voiceConfidence(bytes(320));
    expect(internals(analyzer)._inferenceErrorLogged).toBe(true);
    // Second call: still returns 0.0, no second ERROR-level log emission.
    expect(analyzer.voiceConfidence(bytes(320))).toBe(0.0);
    expect(internals(analyzer)._inferenceErrorLogged).toBe(true);
  });

  test("test_voice_confidence_resets_error_latch_on_success", () => {
    // A successful inference re-arms the error latch so fresh errors after a recovery surface at
    // ERROR level rather than being buried at DEBUG.
    const { mockVad, createAnalyzer, initializeAt } = setUp();
    const { analyzer } = createAnalyzer();
    initializeAt(analyzer, 16000);
    // First call fails: sets the latch.
    mockVad.process = mock(() => {
      throw new Error("transient");
    });
    analyzer.voiceConfidence(bytes(320));
    expect(internals(analyzer)._inferenceErrorLogged).toBe(true);
    // Recovery: a successful call clears the latch.
    mockVad.process = mock(() => undefined);
    analyzer.voiceConfidence(bytes(320));
    expect(internals(analyzer)._inferenceErrorLogged).toBe(false);
  });

  test("test_voice_confidence_rejects_wrong_buffer_size", () => {
    // Buffers not matching frames_per_block * 2 bytes return 0.0 without calling process.
    const { mockVad, createAnalyzer, initializeAt } = setUp();
    const { analyzer } = createAnalyzer();
    initializeAt(analyzer, 16000);
    // 161 frames * 2 bytes = 322 bytes (off by one frame).
    expect(analyzer.voiceConfidence(bytes(322))).toBe(0.0);
    expect(internals(analyzer)._bufferSizeWarningLogged).toBe(true);
    expect(mockVad.processCalls.length).toBe(0);
  });

  test("test_buffer_size_warning_latch_resets_on_reinit", () => {
    // A successful set_sample_rate reset re-arms the buffer-size warning latch.
    const { createAnalyzer, initializeAt, withCreateVad } = setUp();
    const { analyzer } = createAnalyzer();
    initializeAt(analyzer, 16000);
    // Trip the latch with a bad-size call.
    analyzer.voiceConfidence(bytes(322));
    expect(internals(analyzer)._bufferSizeWarningLogged).toBe(true);
    // Re-init at the same rate. The latch must clear so the next bad-size call at the new
    // configuration logs again.
    withCreateVad(
      () => new MockVadSync(),
      () => analyzer.setSampleRate(16000),
    );
    expect(internals(analyzer)._bufferSizeWarningLogged).toBe(false);
  });

  // --- Cleanup -------------------------------------------------------------

  test("test_cleanup_releases_resources", async () => {
    // cleanup() terminates the VAD session and nils out state.
    const { mockVad, createAnalyzer, initializeAt } = setUp();
    const { analyzer } = createAnalyzer();
    initializeAt(analyzer, 16000);
    expect(internals(analyzer)._vad).not.toBeNull();
    await analyzer.cleanup();
    expect(internals(analyzer)._vad).toBeNull();
    expect(internals(analyzer)._vadCtx).toBeNull();
    expect(internals(analyzer)._model).toBeNull();
    expect(internals(analyzer)._inF32).toBeNull();
    expect(internals(analyzer)._framesPerBlock).toBe(0);
    expect(mockVad.terminated).toBe(true);
  });

  test("test_cleanup_tolerates_termination_failure", async () => {
    // cleanup() logs and continues if terminate_session raises.
    const { mockVad, createAnalyzer, initializeAt } = setUp();
    const { analyzer } = createAnalyzer();
    initializeAt(analyzer, 16000);
    mockVad.terminateSession = mock(() => {
      throw new Error("nope");
    });
    await analyzer.cleanup(); // must not raise
    expect(internals(analyzer)._vad).toBeNull();
  });

  test("test_cleanup_without_init_is_safe", async () => {
    // cleanup() can be called before set_sample_rate.
    const { createAnalyzer } = setUp();
    const { analyzer } = createAnalyzer();
    await analyzer.cleanup(); // must not raise
  });
});
