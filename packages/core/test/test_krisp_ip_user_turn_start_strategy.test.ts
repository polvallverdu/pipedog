// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_krisp_ip_user_turn_start_strategy.py

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as krispInstance from "../src/audio/krisp_instance.ts";
import {
  type KrispAudioSdk,
  type KrispSdkVersion,
  KrispVivaSDKManager,
  setKrispAudioSdk,
} from "../src/audio/krisp_instance.ts";
import { SystemClock } from "../src/clocks/system_clock.ts";
import {
  BotStartedSpeakingFrame,
  BotStoppedSpeakingFrame,
  type Frame,
  InputAudioRawFrame,
  TranscriptionFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "../src/frames/frames.ts";
import {
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "../src/processors/frame_processor.ts";
import { BaseUserTurnStartStrategy } from "../src/turns/user_start/index.ts";
import {
  type KrispIpSession,
  KrispVivaIPUserTurnStartStrategy,
  type KrispVivaIPUserTurnStartStrategyOptions,
} from "../src/turns/user_start/krisp_viva_ip_user_turn_start_strategy.ts";
import { ExternalUserTurnStopStrategy } from "../src/turns/user_stop/index.ts";
import { UserTurnController } from "../src/turns/user_turn_controller.ts";
import { UserTurnStrategies } from "../src/turns/user_turn_strategies.ts";
import { type BaseTaskManager, TaskManager } from "../src/utils/asyncio/task_manager.ts";

/**
 * Build a setup configuration for a processor used outside a pipeline.
 *
 * Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`.
 */
function frameProcessorSetup(
  taskManager: BaseTaskManager | null = null,
  options: Partial<FrameProcessorSetupOptions> = {},
): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    ...options,
    taskManager: taskManager as BaseTaskManager,
  });
}

// Upstream patches `krisp_sdk_ip_accepts_bot_speaking` in the strategy module.
// ES module bindings cannot be patched, so the port installs a fake SDK whose
// `getVersion()` the real `krispSdkIpAcceptsBotSpeaking()` consults: 1.14.0
// accepts the bot-speaking flag, 1.13.3 does not.
const IP_BOT_SPEAKING_VERSION: KrispSdkVersion = { major: 1, minor: 14, patch: 0 };
const OLD_IP_VERSION: KrispSdkVersion = { major: 1, minor: 13, patch: 3 };
const fakeKrispAudio = {
  SamplingRate: {
    Sr8000Hz: "Sr8000Hz",
    Sr16000Hz: "Sr16000Hz",
    Sr24000Hz: "Sr24000Hz",
    Sr32000Hz: "Sr32000Hz",
    Sr44100Hz: "Sr44100Hz",
    Sr48000Hz: "Sr48000Hz",
  },
  FrameDuration: {
    Fd10ms: "Fd10ms",
    Fd15ms: "Fd15ms",
    Fd20ms: "Fd20ms",
    Fd30ms: "Fd30ms",
    Fd32ms: "Fd32ms",
  },
  LogLevel: { Off: "Off" },
  getVersion: mock((): KrispSdkVersion => IP_BOT_SPEAKING_VERSION),
  globalInit: mock((..._args: unknown[]) => {}),
} satisfies KrispAudioSdk;
const mockIpAcceptsBotSpeaking = {
  set returnValue(value: boolean) {
    fakeKrispAudio.getVersion.mockImplementation(() =>
      value ? IP_BOT_SPEAKING_VERSION : OLD_IP_VERSION,
    );
  },
};

// Upstream mocks the `krisp_audio` module and patches `krisp_audio.IpFloat.create`
// to return a mock session. The TS port isolates SDK session creation in
// `_createIpSession()`, so the mock is installed by overriding that hook.
const mockIpFloat = {
  create: mock((_sampleRate: number): KrispIpSession => mockIpSession),
};
let mockIpSession: { process: ReturnType<typeof mock<KrispIpSession["process"]>> };

class MockedKrispVivaIPUserTurnStartStrategy extends KrispVivaIPUserTurnStartStrategy {
  protected override _createIpSession(sampleRate: number): KrispIpSession {
    return mockIpFloat.create(sampleRate);
  }
}

// Internal state, accessed as upstream does.
type StrategyInternals = {
  _audioBuffer: Uint8Array;
  _speechActive: boolean;
  _decisionMade: boolean;
  _ipSession: KrispIpSession | null;
  _sdkAcquired: boolean;
  _modelPath: string;
};
const internals = (s: KrispVivaIPUserTurnStartStrategy) => s as unknown as StrategyInternals;

function _int16Silence(numSamples: number): Uint8Array {
  return new Uint8Array(numSamples * 2);
}

describe("TestKrispVivaIPUserTurnStartStrategy", () => {
  let tempDir: string;
  let modelPath: string;
  let mockSdkManager: {
    acquire: ReturnType<typeof spyOn>;
    release: ReturnType<typeof spyOn>;
  };

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "krisp-ip-"));
    modelPath = join(tempDir, "model.kef");
    writeFileSync(modelPath, "dummy");

    mockIpSession = { process: mock((_frame: Float32Array, _speechActive: boolean) => 0) };
    mockIpFloat.create.mockReset();
    mockIpFloat.create.mockImplementation((_sampleRate: number) => mockIpSession);

    setKrispAudioSdk(fakeKrispAudio);
    mockIpAcceptsBotSpeaking.returnValue = true;

    mockSdkManager = {
      acquire: spyOn(KrispVivaSDKManager, "acquire").mockImplementation(() => {}),
      release: spyOn(KrispVivaSDKManager, "release").mockImplementation(() => {}),
    };
  });

  afterEach(() => {
    mockSdkManager.acquire.mockRestore();
    mockSdkManager.release.mockRestore();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function _makeStrategy(
    options: { threshold?: number; frameDurationMs?: number } = {},
  ): MockedKrispVivaIPUserTurnStartStrategy {
    return new MockedKrispVivaIPUserTurnStartStrategy({
      modelPath,
      threshold: options.threshold ?? 0.5,
      frameDurationMs: options.frameDurationMs ?? 20,
      apiKey: "test-key",
    });
  }

  function _audioFrame(
    options: { sampleRate?: number; frameDurationMs?: number; numSamples?: number | null } = {},
  ): InputAudioRawFrame {
    const sampleRate = options.sampleRate ?? 16000;
    const frameDurationMs = options.frameDurationMs ?? 20;
    const samples =
      options.numSamples != null
        ? options.numSamples
        : Math.trunc((sampleRate * frameDurationMs) / 1000);
    return new InputAudioRawFrame({
      audio: _int16Silence(samples),
      sampleRate,
      numChannels: 1,
    });
  }

  test("test_interruption_detected_emits_turn_and_stop", async () => {
    mockIpSession.process = mock(() => 0.87);

    const strategy = _makeStrategy({ threshold: 0.5 });
    try {
      let fired = false;

      strategy.eventHandler("on_user_turn_started", async (_strategy, _params) => {
        fired = true;
      });

      await strategy.processFrame(new BotStartedSpeakingFrame());
      await strategy.processFrame(new VADUserStartedSpeakingFrame());
      await strategy.processFrame(_audioFrame());

      expect(fired).toBe(true);
      expect(mockIpSession.process).toHaveBeenCalled();
    } finally {
      await strategy.cleanup();
    }
  });

  test("test_backchannel_suppressed_no_event_continue", async () => {
    mockIpSession.process = mock(() => 0.23);

    const strategy = _makeStrategy({ threshold: 0.5 });
    try {
      let fired = false;

      strategy.eventHandler("on_user_turn_started", async (_strategy, _params) => {
        fired = true;
      });

      await strategy.processFrame(new BotStartedSpeakingFrame());
      await strategy.processFrame(new VADUserStartedSpeakingFrame());
      await strategy.processFrame(_audioFrame());

      expect(fired).toBe(false);
    } finally {
      await strategy.cleanup();
    }
  });

  test("test_reset_on_vad_stopped_clears_state", async () => {
    mockIpSession.process = mock(() => 0.1);

    const strategy = _makeStrategy({ threshold: 0.5 });
    try {
      await strategy.processFrame(new BotStartedSpeakingFrame());
      await strategy.processFrame(new VADUserStartedSpeakingFrame());
      await strategy.processFrame(_audioFrame());
      mockIpSession.process.mockClear();

      await strategy.processFrame(new VADUserStoppedSpeakingFrame());
      await strategy.processFrame(_audioFrame());
      // process() is still called (continuous state), but with speech_active=False
      expect(mockIpSession.process).toHaveBeenCalled();
      const args = mockIpSession.process.mock.lastCall as unknown[];
      expect(args[1]).toBeFalsy(); // speech_active should be False
    } finally {
      await strategy.cleanup();
    }
  });

  test("test_reset_on_bot_stopped_clears_state", async () => {
    mockIpSession.process = mock(() => 0.1);

    const strategy = _makeStrategy({ threshold: 0.5 });
    try {
      await strategy.processFrame(new BotStartedSpeakingFrame());
      await strategy.processFrame(new VADUserStartedSpeakingFrame());
      await strategy.processFrame(_audioFrame());
      mockIpSession.process.mockClear();

      await strategy.processFrame(new BotStoppedSpeakingFrame());
      // The user turn controller resets the strategy once the turn starts.
      await strategy.handleUserTurnStarted();
      await strategy.processFrame(_audioFrame());
      // process() is still called (continuous state), but with speech_active=False
      expect(mockIpSession.process).toHaveBeenCalled();
      const args = mockIpSession.process.mock.lastCall as unknown[];
      expect(args[1]).toBeFalsy(); // speech_active should be False
    } finally {
      await strategy.cleanup();
    }
  });

  test("test_no_op_before_vad_start", async () => {
    mockIpSession.process = mock(() => 0.99);

    const strategy = _makeStrategy();
    try {
      await strategy.processFrame(_audioFrame());
      // process() is called (continuous state) even before VAD start,
      // but _speech_active=False prevents triggering despite high prob
      expect(mockIpSession.process).toHaveBeenCalled();
      const args = mockIpSession.process.mock.lastCall as unknown[];
      expect(args[1]).toBeFalsy(); // speech_active should be False
    } finally {
      await strategy.cleanup();
    }
  });

  test("test_bot_speaking_flag_is_forwarded_to_model", async () => {
    mockIpSession.process = mock(() => 0.1);

    const strategy = _makeStrategy();
    try {
      await strategy.processFrame(_audioFrame());
      expect((mockIpSession.process.mock.lastCall as unknown[])[2]).toBeFalsy();

      await strategy.processFrame(new BotStartedSpeakingFrame());
      await strategy.processFrame(_audioFrame());
      expect((mockIpSession.process.mock.lastCall as unknown[])[2]).toBeTruthy();

      await strategy.processFrame(new BotStoppedSpeakingFrame());
      await strategy.processFrame(_audioFrame());
      expect((mockIpSession.process.mock.lastCall as unknown[])[2]).toBeFalsy();
    } finally {
      await strategy.cleanup();
    }
  });

  test("test_vad_start_while_bot_silent_triggers_turn_immediately", async () => {
    const strategy = _makeStrategy();
    try {
      let fired = false;

      strategy.eventHandler("on_user_turn_started", async (_strategy, _params) => {
        fired = true;
      });

      await strategy.processFrame(new VADUserStartedSpeakingFrame());

      expect(fired).toBe(true);
      expect(mockIpSession.process).not.toHaveBeenCalled();
    } finally {
      await strategy.cleanup();
    }
  });

  test("test_silent_bot_turn_does_not_trigger_twice", async () => {
    mockIpSession.process = mock(() => 0.99);

    const strategy = _makeStrategy();
    try {
      let count = 0;

      strategy.eventHandler("on_user_turn_started", async (_strategy, _params) => {
        count += 1;
      });

      await strategy.processFrame(new VADUserStartedSpeakingFrame());
      await strategy.processFrame(_audioFrame());

      expect(count).toEqual(1);
    } finally {
      await strategy.cleanup();
    }
  });

  test("test_old_ip_api_calls_process_without_bot_speaking", async () => {
    mockIpAcceptsBotSpeaking.returnValue = false;
    mockIpSession.process = mock(() => 0.0);

    const strategy = _makeStrategy();
    try {
      await strategy.processFrame(new BotStartedSpeakingFrame());
      await strategy.processFrame(new VADUserStartedSpeakingFrame());
      await strategy.processFrame(_audioFrame());

      const args = mockIpSession.process.mock.lastCall as unknown[];
      expect(args.length).toEqual(2);
      expect(args[1]).toBeTruthy();
    } finally {
      await strategy.cleanup();
    }
  });

  test("test_old_ip_api_silent_bot_still_classifies_with_model", async () => {
    mockIpAcceptsBotSpeaking.returnValue = false;
    mockIpSession.process = mock(() => 0.1);

    const strategy = _makeStrategy({ threshold: 0.5 });
    try {
      let fired = false;

      strategy.eventHandler("on_user_turn_started", async (_strategy, _params) => {
        fired = true;
      });

      await strategy.processFrame(new VADUserStartedSpeakingFrame());
      expect(fired).toBe(false);
      await strategy.processFrame(_audioFrame());
      expect(fired).toBe(false);

      mockIpSession.process = mock(() => 0.9);
      await strategy.processFrame(_audioFrame());
      expect(fired).toBe(true);
    } finally {
      await strategy.cleanup();
    }
  });

  test("test_old_ip_api_bot_stop_only_resets", async () => {
    mockIpAcceptsBotSpeaking.returnValue = false;
    mockIpSession.process = mock(() => 0.1);

    const strategy = _makeStrategy();
    try {
      let fired = false;

      strategy.eventHandler("on_user_turn_started", async (_strategy, _params) => {
        fired = true;
      });

      await strategy.processFrame(new VADUserStartedSpeakingFrame());
      await strategy.processFrame(new BotStoppedSpeakingFrame());
      expect(fired).toBe(false);
    } finally {
      await strategy.cleanup();
    }
  });

  test("test_new_ip_api_version_gate", async () => {
    const cases: Array<[[number, number, number], boolean]> = [
      [[1, 13, 3], false],
      [[1, 14, 0], true],
      [[2, 0, 0], true],
    ];
    for (const [version, expected] of cases) {
      const sdkVersion = { major: version[0], minor: version[1], patch: version[2] };
      const getVersion = spyOn(fakeKrispAudio, "getVersion").mockImplementation(() => sdkVersion);
      try {
        expect(krispInstance.krispSdkIpAcceptsBotSpeaking()).toEqual(expected);
      } finally {
        getVersion.mockRestore();
      }
    }
  });

  test("test_bot_stops_while_user_still_speaking_triggers_turn", async () => {
    mockIpSession.process = mock(() => 0.1);

    const strategy = _makeStrategy();
    try {
      let count = 0;

      strategy.eventHandler("on_user_turn_started", async (_strategy, _params) => {
        count += 1;
      });

      await strategy.processFrame(new BotStartedSpeakingFrame());
      await strategy.processFrame(new VADUserStartedSpeakingFrame());
      await strategy.processFrame(_audioFrame());
      expect(count).toEqual(0);

      await strategy.processFrame(new BotStoppedSpeakingFrame());

      expect(count).toEqual(1);
    } finally {
      await strategy.cleanup();
    }
  });

  test("test_bot_stopped_reaches_strategies_after_it", async () => {
    mockIpSession.process = mock(() => 0.1);
    const seen: Frame[] = [];

    class RecordingStrategy extends BaseUserTurnStartStrategy {
      override async processFrame(frame: Frame): Promise<void> {
        seen.push(frame);
      }
    }

    const controller = new UserTurnController({
      userTurnStrategies: new UserTurnStrategies({
        start: [_makeStrategy(), new RecordingStrategy()],
        stop: [new ExternalUserTurnStopStrategy()],
      }),
    });
    await controller.setup(frameProcessorSetup(new TaskManager()));
    await controller.start();
    try {
      let turns = 0;

      controller.eventHandler("on_user_turn_started", async (_controller, _strategy, _params) => {
        turns += 1;
      });

      await controller.processFrame(new BotStartedSpeakingFrame());
      await controller.processFrame(new VADUserStartedSpeakingFrame());
      await controller.processFrame(_audioFrame());
      const botStopped = new BotStoppedSpeakingFrame();
      await controller.processFrame(botStopped);

      expect(turns).toEqual(1);
      expect(seen).toContain(botStopped);
    } finally {
      await controller.cleanup();
    }
  });

  test("test_bot_stops_after_interruption_does_not_trigger_twice", async () => {
    mockIpSession.process = mock(() => 0.9);

    const strategy = _makeStrategy();
    try {
      let count = 0;

      strategy.eventHandler("on_user_turn_started", async (_strategy, _params) => {
        count += 1;
      });

      await strategy.processFrame(new BotStartedSpeakingFrame());
      await strategy.processFrame(new VADUserStartedSpeakingFrame());
      await strategy.processFrame(_audioFrame());
      await strategy.processFrame(new BotStoppedSpeakingFrame());

      expect(count).toEqual(1);
    } finally {
      await strategy.cleanup();
    }
  });

  test("test_bot_stops_without_user_speech_does_not_trigger", async () => {
    const strategy = _makeStrategy();
    try {
      let fired = false;

      strategy.eventHandler("on_user_turn_started", async (_strategy, _params) => {
        fired = true;
      });

      await strategy.processFrame(new BotStartedSpeakingFrame());
      await strategy.processFrame(new BotStoppedSpeakingFrame());
      expect(fired).toBe(false);
    } finally {
      await strategy.cleanup();
    }
  });

  test("test_decision_sticks_no_double_trigger", async () => {
    mockIpSession.process = mock(() => 0.9);

    const strategy = _makeStrategy({ threshold: 0.5 });
    try {
      let count = 0;

      strategy.eventHandler("on_user_turn_started", async (_strategy, _params) => {
        count += 1;
      });

      await strategy.processFrame(new BotStartedSpeakingFrame());
      await strategy.processFrame(new VADUserStartedSpeakingFrame());
      await strategy.processFrame(_audioFrame());
      await strategy.processFrame(_audioFrame());
      expect(count).toEqual(1);
    } finally {
      await strategy.cleanup();
    }
  });

  test("test_reset_clears_audio_buffer", async () => {
    mockIpSession.process = mock(() => 0.1);

    const strategy = _makeStrategy({ threshold: 0.5 });
    try {
      await strategy.processFrame(new BotStartedSpeakingFrame());
      await strategy.processFrame(new VADUserStartedSpeakingFrame());
      // Feed a partial frame (smaller than samples_per_frame) so it stays in buffer
      await strategy.processFrame(_audioFrame({ numSamples: 10 }));
      expect(internals(strategy)._audioBuffer.length).toBeGreaterThan(0);

      await strategy.processFrame(new VADUserStoppedSpeakingFrame());
      expect(internals(strategy)._audioBuffer.length).toEqual(0);
    } finally {
      await strategy.cleanup();
    }
  });

  test("test_unrelated_frames_continue", async () => {
    const strategy = _makeStrategy();
    try {
      await strategy.processFrame(new BotStartedSpeakingFrame());
      await strategy.processFrame(
        new TranscriptionFrame({ text: "hi", userId: "", timestamp: "" }),
      );
    } finally {
      await strategy.cleanup();
    }
  });

  test("test_handle_user_turn_started_clears_state", async () => {
    mockIpSession.process = mock(() => 0.1);

    const strategy = _makeStrategy({ threshold: 0.5 });
    try {
      await strategy.processFrame(new BotStartedSpeakingFrame());
      await strategy.processFrame(new VADUserStartedSpeakingFrame());
      await strategy.processFrame(_audioFrame({ numSamples: 10 }));
      expect(internals(strategy)._speechActive).toBe(true);
      expect(internals(strategy)._audioBuffer.length).toBeGreaterThan(0);

      await strategy.handleUserTurnStarted();

      expect(internals(strategy)._speechActive).toBe(false);
      expect(internals(strategy)._audioBuffer.length).toEqual(0);
      expect(internals(strategy)._decisionMade).toBe(false);
    } finally {
      await strategy.cleanup();
    }
  });

  test("test_cleanup_releases_sdk", async () => {
    const strategy = _makeStrategy();

    await strategy.cleanup();

    expect(mockSdkManager.release).toHaveBeenCalledTimes(1);
    expect(internals(strategy)._ipSession).toBeNull();
    expect(internals(strategy)._sdkAcquired).toBe(false);
  });

  test("test_init_raises_if_no_model_path", () => {
    // Cleared, since the constructor falls back to KRISP_VIVA_IP_MODEL_PATH
    // and an ambient value would satisfy it.
    const saved = process.env.KRISP_VIVA_IP_MODEL_PATH;
    delete process.env.KRISP_VIVA_IP_MODEL_PATH;
    try {
      expect(() => new KrispVivaIPUserTurnStartStrategy({ apiKey: "test-key" })).toThrow(Error);
    } finally {
      if (saved !== undefined) process.env.KRISP_VIVA_IP_MODEL_PATH = saved;
    }
  });

  test("test_init_raises_if_wrong_extension", () => {
    expect(
      () =>
        new KrispVivaIPUserTurnStartStrategy({
          modelPath: "/some/model.bin",
          apiKey: "test-key",
        } satisfies KrispVivaIPUserTurnStartStrategyOptions),
    ).toThrow(Error);
  });

  // DIVERGENCE: upstream raises FileNotFoundError when the model file does not
  // exist. @pipedog/core has no filesystem access, so the constructor does
  // not check file existence; the Krisp runtime that loads the model does.
  test.skip("test_init_raises_if_file_not_found", () => {
    expect(
      () =>
        new KrispVivaIPUserTurnStartStrategy({
          modelPath: "/nonexistent/model.kef",
          apiKey: "test-key",
        }),
    ).toThrow(Error);
  });

  test("test_init_raises_if_sdk_fails", () => {
    mockSdkManager.acquire.mockImplementation(() => {
      throw new Error("SDK error");
    });
    expect(() => new KrispVivaIPUserTurnStartStrategy({ modelPath, apiKey: "test-key" })).toThrow(
      Error,
    );
  });

  test("test_init_uses_env_var_for_model_path", () => {
    const saved = process.env.KRISP_VIVA_IP_MODEL_PATH;
    process.env.KRISP_VIVA_IP_MODEL_PATH = modelPath;
    try {
      const strategy = new KrispVivaIPUserTurnStartStrategy({ apiKey: "test-key" });
      expect(internals(strategy)._modelPath).toEqual(modelPath);
    } finally {
      if (saved !== undefined) process.env.KRISP_VIVA_IP_MODEL_PATH = saved;
      else delete process.env.KRISP_VIVA_IP_MODEL_PATH;
    }
  });

  test("test_vad_stopped_when_speech_inactive_is_no_op", async () => {
    const strategy = _makeStrategy();
    try {
      await strategy.processFrame(new VADUserStoppedSpeakingFrame());
      expect(internals(strategy)._speechActive).toBe(false);
    } finally {
      await strategy.cleanup();
    }
  });

  test("test_interruption_at_exact_threshold_triggers", async () => {
    const threshold = 0.5;
    mockIpSession.process = mock(() => threshold);

    const strategy = _makeStrategy({ threshold });
    try {
      let fired = false;

      strategy.eventHandler("on_user_turn_started", async (_strategy, _params) => {
        fired = true;
      });

      await strategy.processFrame(new BotStartedSpeakingFrame());
      await strategy.processFrame(new VADUserStartedSpeakingFrame());
      await strategy.processFrame(_audioFrame());

      expect(fired).toBe(true);
    } finally {
      await strategy.cleanup();
    }
  });
});
