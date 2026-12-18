// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_krisp_viva_filter.py

/** Unit tests for KrispVivaFilter. */

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  intToKrispSampleRate,
  KRISP_SAMPLE_RATES,
  type KrispAudioSdk,
  KrispVivaSDKManager,
  setKrispAudioSdk,
} from "@pipedog/core/audio/krisp_instance";
import { FilterEnableFrame } from "@pipedog/core/frames/frames";

import { type KrispFilterSdk, KrispVivaFilter } from "../src/krisp_viva_filter.ts";

// Mock krisp_audio module. Upstream installs a MagicMock in sys.modules before
// importing; here the binding is installed with setKrispAudioSdk() and passed
// to the filter with the `krispAudio` option.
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
  LogLevel: { Off: "Off" },
  getVersion: () => ({ major: 1, minor: 12, patch: 0 }),
  globalInit: () => {},
} as KrispAudioSdk;

function randomSamples(size: number): Uint8Array {
  const samples = new Int16Array(size);
  for (let i = 0; i < size; i++) {
    samples[i] = Math.floor(Math.random() * 65535) - 32768;
  }
  return new Uint8Array(samples.buffer);
}

describe("TestKrispVivaFilter", () => {
  let tempDir: string;
  let modelPath: string;
  let mockModelInfo: { path: string };
  let mockNcCfg: Record<string, unknown>;
  let mockSession: { process: ReturnType<typeof mock> };
  let ncSessionConfigMock: ReturnType<typeof mock>;
  let ncCreateMock: ReturnType<typeof mock>;
  let krispSdk: KrispFilterSdk;
  let acquireSpy: ReturnType<typeof spyOn>;
  let releaseSpy: ReturnType<typeof spyOn>;
  const savedEnv: Record<string, string | undefined> = {};

  const newFilter = (options: ConstructorParameters<typeof KrispVivaFilter>[0] = {}) =>
    new KrispVivaFilter({ krispAudio: krispSdk, ...options });

  beforeEach(() => {
    for (const name of [
      "KRISP_VIVA_FILTER_MODEL_PATH",
      "KRISP_VIVA_MODEL_PATH",
      "KRISP_VIVA_TTS_MODEL_PATH",
    ]) {
      savedEnv[name] = process.env[name];
    }

    // Create a temporary .kef model file for testing
    tempDir = mkdtempSync(join(tmpdir(), "krisp-"));
    modelPath = join(tempDir, "model.kef");
    writeFileSync(modelPath, "dummy model data");

    setKrispAudioSdk(mockKrispAudio);

    // Mock ModelInfo
    mockModelInfo = { path: "" };
    // Mock NcSessionConfig
    mockNcCfg = {};
    ncSessionConfigMock = mock(() => mockNcCfg);
    // Mock session
    mockSession = { process: mock((x: Int16Array, _level: number) => x) };
    ncCreateMock = mock((_cfg: unknown) => mockSession);

    krispSdk = {
      ModelInfo: mock(() => mockModelInfo) as unknown as KrispFilterSdk["ModelInfo"],
      NcSessionConfig: ncSessionConfigMock as unknown as KrispFilterSdk["NcSessionConfig"],
      NcInt16: { create: ncCreateMock as unknown as (config: unknown) => typeof mockSession },
      TtsDetectionSessionConfig: mock(
        () => ({}),
      ) as unknown as KrispFilterSdk["TtsDetectionSessionConfig"],
      TtsDetectorFloat: { create: mock(() => ({ process: () => 0 })) },
    };

    // Patch KrispVivaSDKManager
    acquireSpy = spyOn(KrispVivaSDKManager, "acquire").mockImplementation(() => {});
    releaseSpy = spyOn(KrispVivaSDKManager, "release").mockImplementation(() => {});
  });

  afterEach(() => {
    acquireSpy.mockRestore();
    releaseSpy.mockRestore();
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("test_initialization_with_model_path", async () => {
    const filterInstance = newFilter({ modelPath });

    // Verify SDK was NOT acquired during initialization (happens in start())
    expect(acquireSpy).not.toHaveBeenCalled();

    // Verify filter attributes. The private attributes are observed through
    // behavior: the model path reaches the session config on start(), the
    // noise suppression level reaches process(), and filtering starts enabled.
    await filterInstance.start(16000);
    expect(mockModelInfo.path).toBe(modelPath); // _model_path
    await filterInstance.filter(randomSamples(160)); // _filtering is True
    expect(mockSession.process).toHaveBeenCalledTimes(1);
    expect(mockSession.process.mock.calls[0]?.[1]).toBe(100); // _noise_suppression_level
    // _audio_buffer is not None (and empty here)
    await filterInstance.filter(randomSamples(160));
    expect(mockSession.process).toHaveBeenCalledTimes(2);
  });

  test("test_initialization_with_env_variable", async () => {
    // Test filter initialization using KRISP_VIVA_FILTER_MODEL_PATH environment variable.
    process.env.KRISP_VIVA_FILTER_MODEL_PATH = modelPath;
    const filterInstance = newFilter();

    // Verify SDK was NOT acquired during initialization (happens in start())
    expect(acquireSpy).not.toHaveBeenCalled();
    await filterInstance.start(16000);
    expect(mockModelInfo.path).toBe(modelPath);
  });

  // DEPRECATED: the KRISP_VIVA_MODEL_PATH environment variable fallback is a deprecated
  // upstream API (since 0.0.99) and is not ported (see the PORTING NOTES in the source).
  test.skip("test_initialization_with_deprecated_env_variable", () => {});

  test("test_initialization_without_model_path", () => {
    // Test filter initialization fails without model path.
    delete process.env.KRISP_VIVA_FILTER_MODEL_PATH;
    delete process.env.KRISP_VIVA_MODEL_PATH;
    delete process.env.KRISP_VIVA_TTS_MODEL_PATH;

    expect(() => newFilter()).toThrow(/Model path/);
    // The SDK is acquired in start(), so a failed constructor neither
    // acquires nor releases a reference.
    expect(acquireSpy).not.toHaveBeenCalled();
    expect(releaseSpy).not.toHaveBeenCalled();
  });

  test("test_initialization_with_invalid_extension", () => {
    // Test filter initialization fails with non-.kef file.
    const tmpPath = join(tempDir, "model.txt");
    writeFileSync(tmpPath, "dummy");

    expect(() => newFilter({ modelPath: tmpPath })).toThrow(/\.kef extension/);
    // The SDK is acquired in start(), so a failed constructor neither
    // acquires nor releases a reference.
    expect(acquireSpy).not.toHaveBeenCalled();
    expect(releaseSpy).not.toHaveBeenCalled();
  });

  test("test_initialization_with_nonexistent_file", () => {
    // Test filter initialization fails with non-existent model file.
    // (Python raises FileNotFoundError; the port raises an Error "Model file not found".)
    expect(() => newFilter({ modelPath: "/nonexistent/path/model.kef" })).toThrow(
      /Model file not found/,
    );

    // The SDK is acquired in start(), so a failed constructor neither
    // acquires nor releases a reference.
    expect(acquireSpy).not.toHaveBeenCalled();
    expect(releaseSpy).not.toHaveBeenCalled();
  });

  test("test_initialization_with_custom_noise_level", async () => {
    const filterInstance = newFilter({ modelPath, noiseSuppressionLevel: 50 });
    await filterInstance.start(16000);
    await filterInstance.filter(randomSamples(160));

    // _noise_suppression_level == 50
    expect(mockSession.process.mock.calls[0]?.[1]).toBe(50);
  });

  test("test_initialization_with_default_noise_level", async () => {
    const filterInstance = newFilter({ modelPath });
    await filterInstance.start(16000);
    await filterInstance.filter(randomSamples(160));

    // _noise_suppression_level == 100
    expect(mockSession.process.mock.calls[0]?.[1]).toBe(100);
  });

  test("test_start_with_supported_sample_rate", async () => {
    const filterInstance = newFilter({ modelPath });

    await filterInstance.start(16000);

    // Verify SDK was acquired during start()
    expect(acquireSpy).toHaveBeenCalledTimes(1);

    // Verify session was created (_session is not None)
    expect(ncCreateMock).toHaveBeenCalledTimes(1);
    // _samples_per_frame == 160 (16000 * 10ms / 1000): one 160-sample frame is processed.
    const output = await filterInstance.filter(randomSamples(160));
    expect(output.length).toBe(320);
    expect(mockSession.process).toHaveBeenCalledTimes(1);

    // Verify NcSessionConfig was created and configured
    // Note: Called once in start() (no preload session anymore)
    expect(ncSessionConfigMock).toHaveBeenCalledTimes(1);
    // Verify frame duration was set (hardcoded to 10ms in filter)
    expect(mockNcCfg.inputFrameDuration).toBe("10ms");
    // inputSampleRate and outputSampleRate are now set to the enum value
    // (_current_sample_rate == 16000 is observed through them)
    const expectedSampleRate = intToKrispSampleRate(16000);
    expect(mockNcCfg.inputSampleRate).toEqual(expectedSampleRate);
    expect(mockNcCfg.outputSampleRate).toEqual(expectedSampleRate);
  });

  test("test_start_with_unsupported_sample_rate", async () => {
    // Test starting filter with an unsupported sample rate raises an error.
    const filterInstance = newFilter({ modelPath });

    // Unsupported sample rate
    await expect(filterInstance.start(12000)).rejects.toThrow(/Unsupported sample rate/);
  });

  test("test_start_multiple_sample_rates", async () => {
    const filterInstance = newFilter({ modelPath });

    for (const sampleRate of [8000, 16000, 24000, 32000, 44100, 48000]) {
      // Reset mock config for each iteration to verify frame duration is always set
      const cfg: Record<string, unknown> = {};
      ncSessionConfigMock.mockImplementation(() => cfg);

      await filterInstance.start(sampleRate);
      expect(cfg.inputSampleRate).toBe(sampleRate); // _current_sample_rate
      const expectedSamples = Math.trunc((sampleRate * 10) / 1000);
      // _samples_per_frame: a frame of exactly this many samples is processed at once.
      const before = mockSession.process.mock.calls.length;
      const output = await filterInstance.filter(randomSamples(expectedSamples));
      expect(output.length).toBe(expectedSamples * 2);
      expect(mockSession.process.mock.calls.length).toBe(before + 1);

      // Verify frame duration is always set to 10ms (hardcoded in filter)
      expect(cfg.inputFrameDuration).toBe("10ms");
    }
  });

  test("test_stop", async () => {
    const filterInstance = newFilter({ modelPath });
    await filterInstance.start(16000);

    await filterInstance.stop();

    // Verify session was cleared: filter passes audio through unchanged
    const input = randomSamples(160);
    expect(await filterInstance.filter(input)).toEqual(input);
    expect(mockSession.process).not.toHaveBeenCalled();
  });

  test("test_process_frame_enable", async () => {
    const filterInstance = newFilter({ modelPath });
    await filterInstance.start(16000);
    // Disable filtering first
    await filterInstance.processFrame(new FilterEnableFrame({ enable: false }));
    const input = randomSamples(160);
    expect(await filterInstance.filter(input)).toEqual(input);
    expect(mockSession.process).not.toHaveBeenCalled();

    await filterInstance.processFrame(new FilterEnableFrame({ enable: true }));

    // _filtering is True again
    await filterInstance.filter(input);
    expect(mockSession.process).toHaveBeenCalledTimes(1);
  });

  test("test_process_frame_disable", async () => {
    const filterInstance = newFilter({ modelPath });
    await filterInstance.start(16000);
    // After start, filtering should be enabled
    await filterInstance.filter(randomSamples(160));
    expect(mockSession.process).toHaveBeenCalledTimes(1);

    await filterInstance.processFrame(new FilterEnableFrame({ enable: false }));

    // _filtering is False
    await filterInstance.filter(randomSamples(160));
    expect(mockSession.process).toHaveBeenCalledTimes(1);
  });

  test("test_filter_when_disabled", async () => {
    // Test that filter returns audio unchanged when filtering is disabled.
    const filterInstance = newFilter({ modelPath });
    await filterInstance.start(16000);
    // Disable filtering
    await filterInstance.processFrame(new FilterEnableFrame({ enable: false }));

    const inputAudio = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04, 0x05]);
    const outputAudio = await filterInstance.filter(inputAudio);

    expect(outputAudio).toEqual(inputAudio);
  });

  test("test_filter_with_complete_frame", async () => {
    const filterInstance = newFilter({ modelPath });
    await filterInstance.start(16000);

    // Create audio data for exactly one 10ms frame (160 samples = 320 bytes)
    const inputAudio = randomSamples(160);

    const outputAudio = await filterInstance.filter(inputAudio);

    // Verify audio was processed
    expect(outputAudio).toBeInstanceOf(Uint8Array);
    expect(outputAudio.length).toBe(inputAudio.length);

    // Verify session.process was called
    expect(mockSession.process).toHaveBeenCalled();
  });

  test("test_filter_with_multiple_frames", async () => {
    const filterInstance = newFilter({ modelPath });
    await filterInstance.start(16000);

    // Create audio data for 3 complete 10ms frames (480 samples = 960 bytes)
    const inputAudio = randomSamples(480);

    const outputAudio = await filterInstance.filter(inputAudio);

    // Verify audio was processed
    expect(outputAudio).toBeInstanceOf(Uint8Array);
    expect(outputAudio.length).toBe(inputAudio.length);

    // Verify session.process was called 3 times
    expect(mockSession.process).toHaveBeenCalledTimes(3);
  });

  test("test_filter_with_incomplete_frame", async () => {
    const filterInstance = newFilter({ modelPath });
    await filterInstance.start(16000);

    // Create audio data for less than one frame (100 samples = 200 bytes)
    const inputAudio = randomSamples(100);

    const outputAudio = await filterInstance.filter(inputAudio);

    // Should return empty bytes since no complete frame
    expect(outputAudio).toEqual(new Uint8Array(0));

    // Verify session.process was NOT called
    expect(mockSession.process).not.toHaveBeenCalled();
  });

  test("test_filter_with_buffering", async () => {
    // Test that filter properly buffers incomplete frames.
    const filterInstance = newFilter({ modelPath });
    await filterInstance.start(16000);

    // First call: Send 100 samples (incomplete frame)
    const outputAudio1 = await filterInstance.filter(randomSamples(100));

    // Should buffer and return empty
    expect(outputAudio1).toEqual(new Uint8Array(0));
    // (len(_audio_buffer) == 200 is proven by the next call completing a frame)

    // Second call: Send 60 more samples (now we have 160 total = 1 complete frame)
    const outputAudio2 = await filterInstance.filter(randomSamples(60));

    // Should process one frame and return 320 bytes
    expect(outputAudio2.length).toBe(320);
    // len(_audio_buffer) == 0: 159 more samples are still not a complete frame
    expect(await filterInstance.filter(randomSamples(159))).toEqual(new Uint8Array(0));
    expect(mockSession.process).toHaveBeenCalledTimes(1);
  });

  test("test_filter_with_partial_buffering", async () => {
    // Test that filter keeps remainder in buffer after processing.
    const filterInstance = newFilter({ modelPath });
    await filterInstance.start(16000);

    // Send 250 samples (1 complete frame + 90 samples remainder)
    const outputAudio = await filterInstance.filter(randomSamples(250));

    // Should process one frame (320 bytes)
    expect(outputAudio.length).toBe(320);

    // Should keep remainder (90 samples = 180 bytes) in buffer: 69 more samples are
    // still incomplete, 1 more completes a frame.
    expect(await filterInstance.filter(randomSamples(69))).toEqual(new Uint8Array(0));
    expect((await filterInstance.filter(randomSamples(1))).length).toBe(320);

    expect(mockSession.process).toHaveBeenCalledTimes(2);
  });

  test("test_filter_raises_processing_errors", async () => {
    // Test that a processing error is raised for the transport to report.
    const filterInstance = newFilter({ modelPath });
    await filterInstance.start(16000);

    // Make session.process raise an exception
    mockSession.process.mockImplementation(() => {
      throw new Error("Processing error");
    });

    // Create audio data for one complete frame
    const inputAudio = randomSamples(160);

    await expect(filterInstance.filter(inputAudio)).rejects.toThrow(Error);
  });

  test("test_filter_different_sample_rates", async () => {
    const filterInstance = newFilter({ modelPath });

    const testCases: Array<[number, number]> = [
      [8000, 80], // 8kHz: 80 samples per 10ms frame
      [16000, 160], // 16kHz: 160 samples per 10ms frame
      [48000, 480], // 48kHz: 480 samples per 10ms frame
    ];

    for (const [sampleRate, expectedSamples] of testCases) {
      await filterInstance.start(sampleRate);

      // Create audio data for exactly one frame
      const inputAudio = randomSamples(expectedSamples);

      const outputAudio = await filterInstance.filter(inputAudio);

      // Verify correct processing
      expect(outputAudio.length).toBe(inputAudio.length);
    }
  });

  test("test_stop_releases_sdk", async () => {
    // Test that stop() properly releases SDK reference.
    const filterInstance = newFilter({ modelPath });
    await filterInstance.start(16000);

    // Stop the filter
    await filterInstance.stop();

    // Verify SDK was released
    expect(releaseSpy).toHaveBeenCalledTimes(1);
  });

  test("test_int_to_sample_rate_conversion", () => {
    // Test sample rate conversion using the shared utility function.
    // Test valid sample rates - verify they return the correct enum values
    for (const rate of [8000, 16000, 24000, 32000, 44100, 48000]) {
      const result = intToKrispSampleRate(rate);
      // Check that result is from the KRISP_SAMPLE_RATES dict
      expect(result).toEqual(KRISP_SAMPLE_RATES.get(rate));
    }

    // Test invalid sample rate
    expect(() => intToKrispSampleRate(12000)).toThrow(/Unsupported sample rate/);
  });

  test("test_noise_suppression_level_applied", async () => {
    // Test that noise suppression level is passed to processing.
    const filterInstance = newFilter({ modelPath, noiseSuppressionLevel: 75 });
    await filterInstance.start(16000);

    // Create audio data for one frame
    await filterInstance.filter(randomSamples(160));

    // Verify noise suppression level was passed to process()
    const callArgs = mockSession.process.mock.lastCall as unknown[];
    // Second argument should be the level
    expect(callArgs[1]).toBe(75);
  });

  test("test_start_acquires_sdk", async () => {
    // Test that start() acquires SDK reference and creates session.
    const filterInstance = newFilter({ modelPath });

    // Verify no session exists before start
    expect(ncCreateMock).not.toHaveBeenCalled();
    const input = randomSamples(160);
    expect(await filterInstance.filter(input)).toEqual(input);

    // Start the filter
    await filterInstance.start(16000);

    // Verify SDK was acquired
    expect(acquireSpy).toHaveBeenCalledTimes(1);

    // Verify session was created
    expect(ncCreateMock).toHaveBeenCalledTimes(1);

    // Verify NcSessionConfig was created and frame duration was set
    expect(ncSessionConfigMock).toHaveBeenCalledTimes(1);
    // Verify frame duration was set to 10ms (hardcoded in filter)
    expect(mockNcCfg.inputFrameDuration).toBe("10ms");
  });

  test("test_filter_preserves_audio_data_integrity", async () => {
    // Test that filter processing preserves data integrity.
    // Make mock session return the same data
    mockSession.process.mockImplementation((x: Int16Array, _level: number) => x.slice());

    const filterInstance = newFilter({ modelPath });
    await filterInstance.start(16000);

    // Create deterministic audio data
    const samples = Int16Array.from({ length: 160 }, (_, i) => i);
    const inputAudio = new Uint8Array(samples.buffer);

    const outputAudio = await filterInstance.filter(inputAudio);

    // Verify output matches input (since mock returns same data)
    const outputSamples = new Int16Array(
      outputAudio.buffer,
      outputAudio.byteOffset,
      outputAudio.byteLength / 2,
    );
    expect(Array.from(outputSamples)).toEqual(Array.from(samples));
  });

  // ==================== Concurrency & Thread Safety Tests ====================

  test("test_concurrent_filter_calls", async () => {
    // Test that concurrent filter calls are handled safely.
    const filterInstance = newFilter({ modelPath });
    await filterInstance.start(16000);

    // Create audio data for one frame
    const inputAudio = randomSamples(160);

    // Create multiple concurrent filter calls
    const filterAudio = async () => await filterInstance.filter(inputAudio);

    // Run 10 concurrent filter operations
    const results = await Promise.all(Array.from({ length: 10 }, () => filterAudio()));

    // Verify all calls completed successfully
    expect(results.length).toBe(10);
    for (const result of results) {
      expect(result).toBeInstanceOf(Uint8Array);
      expect(result.length).toBe(inputAudio.length);
    }

    // Verify session.process was called for each frame
    expect(mockSession.process).toHaveBeenCalledTimes(10);
  });

  test("test_concurrent_enable_disable", async () => {
    // Test rapid enable/disable toggling during filtering.
    const filterInstance = newFilter({ modelPath });
    await filterInstance.start(16000);

    // Create audio data
    const inputAudio = randomSamples(160);

    // Concurrently toggle enable/disable while filtering
    const toggleAndFilter = async (toggleEnable: boolean) => {
      await filterInstance.processFrame(new FilterEnableFrame({ enable: toggleEnable }));
      return await filterInstance.filter(inputAudio);
    };

    // Run concurrent enable/disable operations
    const results = await Promise.all([
      toggleAndFilter(true),
      toggleAndFilter(false),
      toggleAndFilter(true),
      toggleAndFilter(false),
    ]);

    // Verify all operations completed
    expect(results.length).toBe(4);

    // Verify final state is consistent (last operation was disable)
    const input = randomSamples(160);
    const before = mockSession.process.mock.calls.length;
    expect(await filterInstance.filter(input)).toEqual(input);
    expect(mockSession.process.mock.calls.length).toBe(before);
  });

  test("test_concurrent_start_stop", async () => {
    // Test concurrent start/stop operations.
    const filterInstance = newFilter({ modelPath });

    const startFilter = async () => {
      await filterInstance.start(16000);
    };

    const stopFilter = async () => {
      await filterInstance.stop();
    };

    // Run start and stop concurrently
    await Promise.all([startFilter(), stopFilter()]);

    // Verify final state (stop should clear session)
    // Note: This tests that operations don't crash, final state may vary
    // depending on which completes first
  });

  test("test_concurrent_filter_with_state_changes", async () => {
    // Test filtering while state changes occur concurrently.
    const filterInstance = newFilter({ modelPath });
    await filterInstance.start(16000);

    const inputAudio = randomSamples(160);

    // Upstream reads `_filtering` to decide which way to toggle. It is private
    // here, so the toggle direction is tracked alongside it.
    let isFiltering = true;

    const filterOperation = async () => await filterInstance.filter(inputAudio);

    const toggleFiltering = async () => {
      // Toggle based on current filtering state
      const enableFrame = new FilterEnableFrame({ enable: !isFiltering });
      isFiltering = !isFiltering;
      await filterInstance.processFrame(enableFrame);
    };

    // Run filtering and toggling concurrently
    const filterTasks = Array.from({ length: 5 }, () => filterOperation());
    const toggleTasks = Array.from({ length: 3 }, () => toggleFiltering());

    const results = await Promise.all([...filterTasks, ...toggleTasks]);

    // Verify all operations completed without errors
    expect(results.length).toBe(8);
  });

  // ==================== State Transition Tests ====================

  test("test_multiple_start_stop_cycles", async () => {
    // Test multiple start/stop cycles.
    const filterInstance = newFilter({ modelPath });
    const input = randomSamples(160);

    // First cycle
    await filterInstance.start(16000);
    expect(mockNcCfg.inputSampleRate).toBe(16000);
    await filterInstance.filter(randomSamples(160));
    expect(mockSession.process).toHaveBeenCalledTimes(1); // _session is not None

    await filterInstance.stop();
    expect(await filterInstance.filter(input)).toEqual(input); // _session is None
    expect(mockSession.process).toHaveBeenCalledTimes(1);

    // Second cycle
    await filterInstance.start(24000);
    expect(mockNcCfg.inputSampleRate).toBe(24000);
    await filterInstance.filter(randomSamples(240));
    expect(mockSession.process).toHaveBeenCalledTimes(2);

    await filterInstance.stop();
    expect(await filterInstance.filter(input)).toEqual(input);
    expect(mockSession.process).toHaveBeenCalledTimes(2);

    // Third cycle
    await filterInstance.start(48000);
    expect(mockNcCfg.inputSampleRate).toBe(48000);
    await filterInstance.filter(randomSamples(480));
    expect(mockSession.process).toHaveBeenCalledTimes(3);

    await filterInstance.stop();
    expect(await filterInstance.filter(input)).toEqual(input);
    expect(mockSession.process).toHaveBeenCalledTimes(3);

    // Verify session was created multiple times
    expect(ncCreateMock.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  test("test_sample_rate_change_during_operation", async () => {
    // Test changing sample rate between start/stop cycles.
    const filterInstance = newFilter({ modelPath });

    // Start with 16kHz
    await filterInstance.start(16000);
    expect(mockNcCfg.inputSampleRate).toBe(16000);

    // Process some audio
    const output16k = await filterInstance.filter(randomSamples(160));
    expect(output16k.length).toBe(320); // 160 samples * 2 bytes

    // Stop and change to 48kHz
    await filterInstance.stop();
    await filterInstance.start(48000);
    expect(mockNcCfg.inputSampleRate).toBe(48000);

    // Process audio at new sample rate
    const output48k = await filterInstance.filter(randomSamples(480));
    expect(output48k.length).toBe(960); // 480 samples * 2 bytes

    await filterInstance.stop();
  });

  test("test_start_after_stop_with_different_sample_rate", async () => {
    // Test starting with different sample rate after stop.
    const filterInstance = newFilter({ modelPath });

    // Start with 8kHz
    await filterInstance.start(8000);
    expect(mockNcCfg.inputSampleRate).toBe(8000);
    await filterInstance.stop();

    // Start with 32kHz
    await filterInstance.start(32000);
    expect(mockNcCfg.inputSampleRate).toBe(32000);
    await filterInstance.stop();

    // Start with 44.1kHz
    await filterInstance.start(44100);
    expect(mockNcCfg.inputSampleRate).toBe(44100);
    await filterInstance.stop();
  });

  test("test_filter_state_persistence_across_start_stop", async () => {
    // Test that filtering state persists across start/stop cycles.
    const filterInstance = newFilter({ modelPath });
    const input = randomSamples(160);

    // Filter starts with filtering enabled; start the filter
    await filterInstance.start(16000);
    await filterInstance.filter(input);
    expect(mockSession.process).toHaveBeenCalledTimes(1);

    // Disable filtering
    await filterInstance.processFrame(new FilterEnableFrame({ enable: false }));
    expect(await filterInstance.filter(input)).toEqual(input);
    expect(mockSession.process).toHaveBeenCalledTimes(1);

    // Stop the filter (cleanup)
    await filterInstance.stop();

    // Enable filtering again
    await filterInstance.processFrame(new FilterEnableFrame({ enable: true }));

    // Start the filter again
    await filterInstance.start(16000);
    await filterInstance.filter(input);
    expect(mockSession.process).toHaveBeenCalledTimes(2); // _filtering and _session
  });

  test("test_noise_suppression_level_persistence", async () => {
    // Test that noise suppression level persists across start/stop.
    const filterInstance = newFilter({ modelPath, noiseSuppressionLevel: 75 });

    // Start and stop
    await filterInstance.start(16000);
    await filterInstance.stop();

    // Verify noise suppression level persisted
    await filterInstance.start(16000);
    await filterInstance.filter(randomSamples(160));
    expect(mockSession.process.mock.calls[0]?.[1]).toBe(75);
  });

  test("test_buffer_cleared_on_stop", async () => {
    // Test that audio buffer is cleared when stopping.
    const filterInstance = newFilter({ modelPath });
    await filterInstance.start(16000);

    // Add incomplete frame to buffer
    const inputAudio = randomSamples(100);
    await filterInstance.filter(inputAudio);

    // Stop should clear buffer (or at least not cause issues)
    await filterInstance.stop();

    // Buffer state after stop - verify no errors on next start
    await filterInstance.start(16000);
    // Should be able to filter after restart; the buffer was cleared, so 100
    // samples are again an incomplete frame
    const output = await filterInstance.filter(inputAudio);
    expect(output).toBeInstanceOf(Uint8Array);
    expect(output.length).toBe(0);
  });

  test("test_multiple_starts_without_stop", async () => {
    // Test behavior when start is called multiple times without stop.
    const filterInstance = newFilter({ modelPath });

    // First start
    await filterInstance.start(16000);
    expect(ncCreateMock).toHaveBeenCalledTimes(1);

    // Second start without stop (should replace session)
    await filterInstance.start(24000);
    expect(ncCreateMock).toHaveBeenCalledTimes(2);
    expect(mockNcCfg.inputSampleRate).toBe(24000);

    // Third start
    await filterInstance.start(48000);
    expect(ncCreateMock).toHaveBeenCalledTimes(3);
    expect(mockNcCfg.inputSampleRate).toBe(48000);

    await filterInstance.stop();
  });

  test("test_stop_without_start", async () => {
    // Test that stop can be called safely without start.
    const filterInstance = newFilter({ modelPath });

    // Stop without starting should not raise an error
    await filterInstance.stop();

    // Verify session is None
    const input = randomSamples(160);
    expect(await filterInstance.filter(input)).toEqual(input);

    // The SDK is acquired in start(), so there is nothing to release
    expect(releaseSpy).not.toHaveBeenCalled();

    // Should be able to start after stop without start
    await filterInstance.start(16000);
    expect((await filterInstance.filter(input)).length).toBe(320);
    expect(mockSession.process).toHaveBeenCalledTimes(1);
  });
});
