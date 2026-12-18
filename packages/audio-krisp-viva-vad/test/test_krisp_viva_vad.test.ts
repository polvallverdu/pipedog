// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_krisp_viva_vad.py

/** Unit tests for KrispVivaVadAnalyzer. */

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  intToKrispSampleRate,
  type KrispAudioSdk,
  KrispVivaSDKManager,
  setKrispAudioSdk,
} from "@pipedog/core/audio/krisp_instance";
import { VADParams } from "@pipedog/core/audio/vad/vad_analyzer";

import {
  type KrispVadSdk,
  type KrispVadSessionConfig,
  KrispVivaVadAnalyzer,
} from "../src/krisp_viva_vad.ts";

// Mock krisp_audio module. Upstream installs a MagicMock in sys.modules before
// importing; here the binding is installed with setKrispAudioSdk().
const mockKrispAudio = {
  SamplingRate: {
    Sr8000Hz: 8000,
    Sr16000Hz: 16000,
    Sr24000Hz: 24000,
    Sr32000Hz: 32000,
    Sr44100Hz: 44100,
    Sr48000Hz: 48000,
  },
  FrameDuration: {
    Fd10ms: "10ms",
    Fd15ms: "15ms",
    Fd20ms: "20ms",
    Fd30ms: "30ms",
    Fd32ms: "32ms",
  },
  LogLevel: { Off: 0 },
  getVersion: () => ({ major: 1, minor: 0, patch: 0 }),
  globalInit: () => {},
};
setKrispAudioSdk(mockKrispAudio as KrispAudioSdk);

describe("TestKrispVivaVadAnalyzer", () => {
  let tempDir: string;
  let modelPath: string;
  let mockSession: { process: ReturnType<typeof mock> };
  let createSession: ReturnType<typeof mock>;
  let sdk: KrispVadSdk;
  let acquire: ReturnType<typeof spyOn>;
  let release: ReturnType<typeof spyOn>;
  let savedEnv: string | undefined;

  // The analyzer's `_session`, `_model_path`, `_frame_duration_ms` and
  // `_samples_per_frame` are `#` private; they are observed through the
  // VadFloat.create mock, the session config and numFramesRequired().
  const makeAnalyzer = (options: ConstructorParameters<typeof KrispVivaVadAnalyzer>[0] = {}) =>
    new KrispVivaVadAnalyzer({ sdk, ...options });

  const lastConfig = (): KrispVadSessionConfig =>
    createSession.mock.calls[createSession.mock.calls.length - 1]?.[0] as KrispVadSessionConfig;

  const randomInt16Bytes = (size: number): Uint8Array => {
    const samples = new Int16Array(size);
    for (let i = 0; i < size; i++) {
      samples[i] = Math.floor(Math.random() * 65535) - 32768;
    }
    return new Uint8Array(samples.buffer);
  };

  beforeEach(() => {
    // Create a temporary .kef model file for testing
    tempDir = mkdtempSync(join(tmpdir(), "krisp-vad-"));
    modelPath = join(tempDir, "model.kef");
    writeFileSync(modelPath, "dummy model data");

    setKrispAudioSdk(mockKrispAudio as KrispAudioSdk);

    // Mock VAD session
    mockSession = { process: mock((_audio: Float32Array) => 0.75) }; // Return voice probability
    createSession = mock((_config: KrispVadSessionConfig) => mockSession);
    sdk = { createVadSession: createSession };

    savedEnv = process.env.KRISP_VIVA_VAD_MODEL_PATH;

    // Patch KrispVivaSDKManager
    acquire = spyOn(KrispVivaSDKManager, "acquire").mockImplementation(() => {});
    release = spyOn(KrispVivaSDKManager, "release").mockImplementation(() => {});
  });

  afterEach(() => {
    acquire.mockRestore();
    release.mockRestore();
    if (savedEnv === undefined) {
      delete process.env.KRISP_VIVA_VAD_MODEL_PATH;
    } else {
      process.env.KRISP_VIVA_VAD_MODEL_PATH = savedEnv;
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("test_initialization_with_model_path", () => {
    // Analyzer initialization with explicit model path.
    const analyzer = makeAnalyzer({ modelPath });

    // Verify SDK was acquired during initialization
    expect(acquire).toHaveBeenCalledTimes(1);

    // Verify analyzer attributes
    expect(analyzer.numFramesRequired()).toBe(160); // Default frame duration (10ms)
    expect(createSession).not.toHaveBeenCalled(); // Session created in setSampleRate
    analyzer.setSampleRate(16000);
    expect(lastConfig().modelInfo.path).toBe(modelPath);
  });

  test("test_initialization_with_env_variable", () => {
    // Analyzer initialization using KRISP_VIVA_VAD_MODEL_PATH environment variable.
    process.env.KRISP_VIVA_VAD_MODEL_PATH = modelPath;
    const analyzer = makeAnalyzer();

    expect(acquire).toHaveBeenCalledTimes(1);
    analyzer.setSampleRate(16000);
    expect(lastConfig().modelInfo.path).toBe(modelPath);
  });

  test("test_initialization_without_model_path", () => {
    // Analyzer initialization fails without model path.
    delete process.env.KRISP_VIVA_VAD_MODEL_PATH;
    expect(() => makeAnalyzer()).toThrow("Model path");

    // A constructor that fails before acquiring releases nothing
    expect(acquire).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  test("test_initialization_with_invalid_extension", () => {
    // Analyzer initialization fails with non-.kef file.
    const tmpPath = join(tempDir, "model.txt");
    writeFileSync(tmpPath, "dummy");

    expect(() => makeAnalyzer({ modelPath: tmpPath })).toThrow(".kef extension");
    // A constructor that fails before acquiring releases nothing
    expect(acquire).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  test("test_initialization_with_nonexistent_file", () => {
    // Analyzer initialization fails with non-existent model file.
    // (Upstream raises FileNotFoundError; the port raises a plain Error.)
    expect(() => makeAnalyzer({ modelPath: "/nonexistent/path/model.kef" })).toThrow(
      "Model file not found",
    );

    // A constructor that fails before acquiring releases nothing
    expect(acquire).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  test("test_initialization_with_custom_frame_duration", () => {
    // Analyzer initialization with custom frame duration.
    const analyzer = makeAnalyzer({ modelPath, frameDuration: 20 });

    analyzer.setSampleRate(16000);
    expect(analyzer.numFramesRequired()).toBe(320); // 16000 * 20 / 1000
  });

  test("test_initialization_with_sample_rate", () => {
    // Analyzer initialization with sample rate.
    const analyzer = makeAnalyzer({ modelPath, sampleRate: 16000, frameDuration: 10 });

    // Should calculate samples per frame
    expect(analyzer.numFramesRequired()).toBe(160); // 16000 * 10 / 1000
  });

  test("test_set_sample_rate_with_supported_rates", () => {
    // Setting sample rate with supported values.
    const analyzer = makeAnalyzer({ modelPath });

    for (const sampleRate of [8000, 16000, 32000, 44100, 48000]) {
      const callsBefore = createSession.mock.calls.length;
      analyzer.setSampleRate(sampleRate);

      // Verify session was created
      expect(createSession.mock.calls.length).toBe(callsBefore + 1);
      expect(analyzer.sampleRate).toBe(sampleRate);

      // Verify samples per frame was calculated
      const expectedSamples = Math.trunc((sampleRate * 10) / 1000);
      expect(analyzer.numFramesRequired()).toBe(expectedSamples);

      // Verify the session config was created and configured
      expect(lastConfig().modelInfo.path).toBe(modelPath);
    }
  });

  test("test_set_sample_rate_with_unsupported_rate", () => {
    // Setting sample rate with unsupported value raises an error.
    const analyzer = makeAnalyzer({ modelPath });

    expect(() => analyzer.setSampleRate(12000)).toThrow("sample rate needs to be"); // Unsupported
  });

  test("test_num_frames_required_with_session", () => {
    // num_frames_required when session is created.
    const analyzer = makeAnalyzer({ modelPath, sampleRate: 16000, frameDuration: 10 });
    analyzer.setSampleRate(16000);

    // Should return samples per frame from session
    const framesRequired = analyzer.numFramesRequired();
    expect(framesRequired).toBe(160); // 16000 * 10 / 1000
  });

  test("test_num_frames_required_without_session", () => {
    // num_frames_required when session is not created yet.
    const analyzer = makeAnalyzer({ modelPath, sampleRate: 16000, frameDuration: 10 });

    // Should calculate from sample_rate
    const framesRequired = analyzer.numFramesRequired();
    expect(framesRequired).toBe(160);
  });

  test("test_num_frames_required_with_different_sample_rates", () => {
    // num_frames_required with different sample rates.
    const testCases: Array<[number, number, number]> = [
      [8000, 10, 80], // 8kHz @ 10ms = 80 samples
      [16000, 10, 160], // 16kHz @ 10ms = 160 samples
      [16000, 20, 320], // 16kHz @ 20ms = 320 samples
      [32000, 10, 320], // 32kHz @ 10ms = 320 samples
      [44100, 10, 441], // 44.1kHz @ 10ms = 441 samples
      [48000, 10, 480], // 48kHz @ 10ms = 480 samples
    ];

    for (const [sampleRate, frameDuration, expectedFrames] of testCases) {
      const analyzer = makeAnalyzer({ modelPath, sampleRate, frameDuration });
      analyzer.setSampleRate(sampleRate);

      const framesRequired = analyzer.numFramesRequired();
      expect(framesRequired).toBe(expectedFrames); // `Failed for ${sampleRate}Hz @ ${frameDuration}ms`
    }
  });

  test("test_num_frames_required_fallback", () => {
    // num_frames_required fallback when sample rate not set.
    const analyzer = makeAnalyzer({ modelPath, frameDuration: 10 });

    // Should use default fallback (16kHz)
    const framesRequired = analyzer.numFramesRequired();
    expect(framesRequired).toBe(160); // 16000 * 10 / 1000
  });

  test("test_voice_confidence_with_valid_buffer", () => {
    // voice_confidence with valid audio buffer.
    const analyzer = makeAnalyzer({ modelPath });
    analyzer.setSampleRate(16000);

    // Create audio buffer for one frame (160 samples = 320 bytes)
    const audioBuffer = randomInt16Bytes(160);

    const confidence = analyzer.voiceConfidence(audioBuffer);

    // Verify confidence is returned
    expect(typeof confidence).toBe("number");
    expect(confidence).toBe(0.75); // Mock returns 0.75

    // Verify session.process was called
    expect(mockSession.process).toHaveBeenCalledTimes(1);
  });

  test("test_voice_confidence_without_session", () => {
    // voice_confidence when session is not initialized.
    const analyzer = makeAnalyzer({ modelPath });

    // Create audio buffer
    const audioBuffer = randomInt16Bytes(160);

    // Should return 0.0 and log warning
    const confidence = analyzer.voiceConfidence(audioBuffer);
    expect(confidence).toBe(0.0);

    // Verify session.process was NOT called
    expect(mockSession.process).not.toHaveBeenCalled();
  });

  test("test_voice_confidence_error_handling", () => {
    // voice_confidence handles processing errors gracefully.
    const analyzer = makeAnalyzer({ modelPath });
    analyzer.setSampleRate(16000);

    // Make session.process raise an exception
    mockSession.process.mockImplementation(() => {
      throw new Error("Processing error");
    });

    // Create audio buffer
    const audioBuffer = randomInt16Bytes(160);

    // Should return 0.0 on error
    const confidence = analyzer.voiceConfidence(audioBuffer);
    expect(confidence).toBe(0.0);
  });

  test("test_voice_confidence_audio_conversion", () => {
    // voice_confidence properly converts audio format.
    const analyzer = makeAnalyzer({ modelPath });
    analyzer.setSampleRate(16000);

    // Create deterministic audio buffer
    const samples = new Int16Array([1000, -2000, 3000, -4000]);
    const audioBuffer = new Uint8Array(samples.buffer);

    analyzer.voiceConfidence(audioBuffer);

    // Verify process was called with float32 array
    const callArgs = mockSession.process.mock.calls[0]?.[0];
    expect(callArgs).toBeInstanceOf(Float32Array);

    // Verify normalization (int16 to float32)
    const expectedFloat = Float32Array.from(samples, (s) => s / 32768.0);
    expect(callArgs.length).toBe(expectedFloat.length);
    for (let i = 0; i < expectedFloat.length; i++) {
      expect(callArgs[i]).toBeCloseTo(expectedFloat[i] as number, 6);
    }
  });

  test("test_voice_confidence_different_buffer_sizes", () => {
    // voice_confidence with different buffer sizes.
    const analyzer = makeAnalyzer({ modelPath });
    analyzer.setSampleRate(16000);

    const testSizes = [80, 160, 320, 480]; // Different numbers of samples

    for (const size of testSizes) {
      const audioBuffer = randomInt16Bytes(size);

      const confidence = analyzer.voiceConfidence(audioBuffer);

      // Should always return a float
      expect(typeof confidence).toBe("number");
      expect(confidence).toBeGreaterThanOrEqual(0.0);
      expect(confidence).toBeLessThanOrEqual(1.0);
    }
  });

  test("test_cleanup", async () => {
    // cleanup releases resources explicitly.
    const analyzer = makeAnalyzer({ modelPath });
    analyzer.setSampleRate(16000);

    // Reset mock to track calls
    release.mockClear();

    await analyzer.cleanup();

    // Verify SDK was released and session was cleared
    expect(release).toHaveBeenCalledTimes(1);
    mockSession.process.mockClear();
    expect(analyzer.voiceConfidence(randomInt16Bytes(160))).toBe(0.0);
    expect(mockSession.process).not.toHaveBeenCalled();
  });

  test("test_cleanup_is_idempotent", async () => {
    // Repeated cleanup releases the SDK reference only once.
    const analyzer = makeAnalyzer({ modelPath });
    analyzer.setSampleRate(16000);

    await analyzer.cleanup();
    await analyzer.cleanup();

    expect(release).toHaveBeenCalledTimes(1);
  });

  test("test_cleanup_clears_a_session_created_after_a_previous_cleanup", async () => {
    // cleanup drops the session even once the SDK reference is gone.
    //
    // An analyzer reused across sessions gets a new session from
    // setSampleRate(), which cleanup() must release regardless of whether it
    // still holds an SDK reference.
    const analyzer = makeAnalyzer({ modelPath });
    analyzer.setSampleRate(16000);
    await analyzer.cleanup();

    analyzer.setSampleRate(16000);
    // The session exists again
    expect(analyzer.voiceConfidence(randomInt16Bytes(160))).toBe(0.75);

    await analyzer.cleanup();
    mockSession.process.mockClear();
    expect(analyzer.voiceConfidence(randomInt16Bytes(160))).toBe(0.0);
    expect(mockSession.process).not.toHaveBeenCalled();
  });

  test("test_initialization_with_vad_params", () => {
    // Analyzer initialization with VAD parameters.
    const params = new VADParams({ confidence: 0.8, startSecs: 0.3, stopSecs: 0.9 });
    const analyzer = makeAnalyzer({ modelPath, sampleRate: 16000, params });

    expect(analyzer.params.confidence).toBe(0.8);
    expect(analyzer.params.startSecs).toBe(0.3);
    expect(analyzer.params.stopSecs).toBe(0.9);
  });

  test("test_set_sample_rate_creates_session", () => {
    // set_sample_rate creates a new session.
    const analyzer = makeAnalyzer({ modelPath });

    // Initially no session
    expect(createSession).not.toHaveBeenCalled();
    expect(analyzer.voiceConfidence(randomInt16Bytes(160))).toBe(0.0);

    // Set sample rate should create session
    analyzer.setSampleRate(16000);

    // Verify session was created
    expect(analyzer.voiceConfidence(randomInt16Bytes(160))).toBe(0.75);
    expect(createSession).toHaveBeenCalledTimes(1);
  });

  test("test_set_sample_rate_replaces_session", () => {
    // set_sample_rate replaces existing session.
    const analyzer = makeAnalyzer({ modelPath });

    // Create first session
    analyzer.setSampleRate(16000);
    expect(createSession).toHaveBeenCalledTimes(1);

    // Reset mock to track new calls
    createSession.mockClear();

    // Set different sample rate should create new session
    const session2 = { process: mock((_audio: Float32Array) => 0.5) };
    createSession.mockImplementation(() => session2);
    analyzer.setSampleRate(48000);

    // Verify new session was created
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(analyzer.voiceConfidence(randomInt16Bytes(480))).toBe(0.5);
  });

  test("test_session_configuration", () => {
    // Session is configured correctly.
    const analyzer = makeAnalyzer({ modelPath, frameDuration: 15 });
    analyzer.setSampleRate(16000);

    // Verify the session config was configured
    const config = lastConfig();
    expect(config.modelInfo.path).toBe(modelPath);
    expect(config.inputFrameDuration).toBe("15ms");

    // Verify sample rate was set
    const expectedSampleRate = intToKrispSampleRate(16000);
    expect(config.inputSampleRate).toBe(expectedSampleRate);
  });

  test("test_multiple_sample_rate_changes", () => {
    // Multiple sample rate changes.
    const analyzer = makeAnalyzer({ modelPath });

    const sampleRates = [8000, 16000, 32000, 48000];

    for (const sampleRate of sampleRates) {
      analyzer.setSampleRate(sampleRate);
      expect(analyzer.sampleRate).toBe(sampleRate);

      // Verify num_frames_required is correct
      const expectedFrames = Math.trunc((sampleRate * 10) / 1000);
      expect(analyzer.numFramesRequired()).toBe(expectedFrames);
    }
  });
});
