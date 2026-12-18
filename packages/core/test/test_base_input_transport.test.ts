// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_base_input_transport.py

/** Tests for frame-based audio handling in `BaseInputTransport`. */

import { describe, expect, mock, test } from "bun:test";

import { sleep, waitFor } from "@pipedog/asyncio";
import type { BaseAudioFilter } from "../src/audio/filters/base_audio_filter.ts";
import { SystemClock } from "../src/clocks/system_clock.ts";
import {
  ErrorFrame,
  FilterEnableFrame,
  FilterUpdateSettingsFrame,
  type Frame,
  InputAudioRawFrame,
  InputTransportStartAudioStreamingFrame,
  StartFrame,
} from "../src/frames/frames.ts";
import { FrameDirection, FrameProcessorSetup } from "../src/processors/frame_processor.ts";
import { BaseInputTransport } from "../src/transports/base_input.ts";
import { TransportParams } from "../src/transports/base_transport.ts";
import { TaskManager } from "../src/utils/asyncio/task_manager.ts";

// Lets tests replace methods (including protected ones) with mocks, as
// upstream does by assigning AsyncMock attributes.
type Patchable = any;

const asyncMock = () => mock(async (..._args: unknown[]) => {});

/** Equivalent of `AsyncMock(spec=BaseAudioFilter)`. */
type MockAudioFilter = BaseAudioFilter & {
  start: ReturnType<typeof mock>;
  stop: ReturnType<typeof mock>;
  processFrame: ReturnType<typeof mock>;
  filter: ReturnType<typeof mock>;
};

const mockAudioFilter = (
  overrides: {
    start?: () => Promise<void>;
    filter?: (audio: Uint8Array) => Promise<Uint8Array>;
  } = {},
): MockAudioFilter =>
  ({
    start: mock(overrides.start ?? (async (_sampleRate: number) => {})),
    stop: asyncMock(),
    processFrame: asyncMock(),
    filter: mock(overrides.filter ?? (async (_audio: Uint8Array) => undefined)),
  }) as unknown as MockAudioFilter;

/** Input transport that counts the times it is asked to start streaming audio. */
class _StreamingInputTransport extends BaseInputTransport {
  streamingStarts = 0;

  protected override async _startAudioInStreaming(): Promise<void> {
    this.streamingStarts += 1;
  }
}

describe("TestBaseInputTransportFrameAudio", () => {
  const _transport = (): _StreamingInputTransport =>
    new _StreamingInputTransport(new TransportParams({ audioInEnabled: true }));

  test("test_incoming_audio_frame_routed_to_push_audio_frame", async () => {
    const transport: Patchable = _transport();
    transport.pushAudioFrame = asyncMock();
    transport.pushFrame = asyncMock();
    const frame = new InputAudioRawFrame({
      audio: new Uint8Array([0x00, 0x00]),
      sampleRate: 16000,
      numChannels: 1,
    });
    await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
    // Fed into the VAD path, not forwarded as a plain frame.
    expect(transport.pushAudioFrame).toHaveBeenCalledTimes(1);
    expect(transport.pushAudioFrame).toHaveBeenCalledWith(frame);
  });

  test("test_start_audio_streaming_frame_triggers_streaming", async () => {
    const transport = _transport();
    await transport.processFrame(
      new InputTransportStartAudioStreamingFrame(),
      FrameDirection.DOWNSTREAM,
    );
    expect(transport.streamingStarts).toEqual(1);
  });

  // Skipped: `start_audio_in_streaming()` is a deprecated public alias of
  // `_start_audio_in_streaming()` upstream; deprecated APIs are not ported.
  test.skip("test_start_audio_in_streaming_method_is_deprecated", async () => {});
});

describe("TestBaseInputTransportFilterFrames", () => {
  test("test_filter_control_frames_go_to_input_filter", async () => {
    for (const frame of [
      new FilterEnableFrame({ enable: false }),
      new FilterUpdateSettingsFrame({ settings: {} }),
    ]) {
      // subTest(frame=frame.name)
      const audioInFilter = mockAudioFilter();
      const transport: Patchable = new BaseInputTransport(new TransportParams({ audioInFilter }));
      transport.pushFrame = asyncMock();
      await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
      expect(audioInFilter.processFrame).toHaveBeenCalledTimes(1);
      expect(audioInFilter.processFrame).toHaveBeenCalledWith(frame);
      expect(transport.pushFrame).not.toHaveBeenCalled();
    }
  });

  test("test_set_audio_in_filter_replaces_the_filter", async () => {
    const transport: Patchable = new BaseInputTransport(
      new TransportParams({ audioInFilter: mockAudioFilter() }),
    );
    const audioFilter = mockAudioFilter();
    transport.setAudioInFilter(audioFilter);
    expect(transport.audioInFilter).toBe(audioFilter);
    transport.pushFrame = asyncMock();
    const frame = new FilterEnableFrame({ enable: false });
    await transport.processFrame(frame, FrameDirection.DOWNSTREAM);
    expect(audioFilter.processFrame).toHaveBeenCalledTimes(1);
    expect(audioFilter.processFrame).toHaveBeenCalledWith(frame);
  });
});

/** The input filter processes audio; a failing one is reported once and bypassed. */
describe("TestBaseInputTransportAudioFilter", () => {
  const _transport = async (
    audioInFilter: BaseAudioFilter | null,
    { setAfterInit = false }: { setAfterInit?: boolean } = {},
  ): Promise<Patchable> => {
    const transport: Patchable = new BaseInputTransport(
      new TransportParams({
        audioInEnabled: true,
        audioInFilter: setAfterInit ? null : audioInFilter,
      }),
    );
    if (setAfterInit) {
      transport.setAudioInFilter(audioInFilter);
    }
    transport.pushFrame = asyncMock();
    await transport.setup(
      new FrameProcessorSetup({
        clock: new SystemClock(),
        taskManager: new TaskManager(),
        pipelineWorker: { appResources: null } as never,
      }),
    );
    return transport;
  };

  const _pushed = <T extends Frame>(
    transport: Patchable,
    direction: FrameDirection,
    frameType: abstract new (...args: never[]) => T,
  ): T[] => {
    const pushed: T[] = [];
    for (const [frame, ...rest] of transport.pushFrame.mock.calls as unknown[][]) {
      if (frame instanceof frameType && (rest[0] ?? FrameDirection.DOWNSTREAM) === direction) {
        pushed.push(frame);
      }
    }
    return pushed;
  };

  /** Push the chunks and wait until the transport has pushed each one downstream. */
  const _sendAudio = async (transport: Patchable, chunks: Uint8Array[]): Promise<void> => {
    await transport.setTransportReady(new StartFrame());
    for (const audio of chunks) {
      const frame = new InputAudioRawFrame({ audio, sampleRate: 16000, numChannels: 1 });
      await transport.pushAudioFrame(frame);
    }

    const allPushed = async (): Promise<void> => {
      let pushed = _pushed(transport, FrameDirection.DOWNSTREAM, InputAudioRawFrame);
      while (pushed.length < chunks.length) {
        await sleep(0.01);
        pushed = _pushed(transport, FrameDirection.DOWNSTREAM, InputAudioRawFrame);
      }
    };

    await waitFor(allPushed(), 1);
  };

  /** `bytes * n`. */
  const repeat = (bytes: number[], n: number): Uint8Array =>
    new Uint8Array(Array.from({ length: n }, () => bytes).flat());

  test("test_filter_set_after_construction_filters_audio", async () => {
    const audioInFilter = mockAudioFilter({
      filter: async (audio) => audio.map((b) => (b === 0x01 ? 0x09 : b)),
    });
    const transport = await _transport(audioInFilter, { setAfterInit: true });
    try {
      await _sendAudio(transport, [repeat([0x01, 0x00], 160)]);

      expect(audioInFilter.start).toHaveBeenCalledTimes(1);
      const pushed = _pushed(transport, FrameDirection.DOWNSTREAM, InputAudioRawFrame);
      expect(pushed.map((frame) => frame.audio)).toEqual([repeat([0x09, 0x00], 160)]);
      expect(transport.audioInFilter).toBe(audioInFilter);
    } finally {
      await transport.cleanup();
    }
    expect(audioInFilter.stop).toHaveBeenCalledTimes(1);
  });

  test("test_failing_filter_is_reported_and_audio_passes_through", async () => {
    const audioInFilter = mockAudioFilter({
      filter: async () => {
        throw new Error("license rejected");
      },
    });
    const transport = await _transport(audioInFilter);
    try {
      const chunks = [repeat([0x01, 0x00], 160), repeat([0x02, 0x00], 160)];
      await _sendAudio(transport, chunks);

      expect(audioInFilter.filter).toHaveBeenCalledTimes(1);
      const pushed = _pushed(transport, FrameDirection.DOWNSTREAM, InputAudioRawFrame);
      expect(pushed.map((frame) => frame.audio)).toEqual(chunks);
      const errors = _pushed(transport, FrameDirection.UPSTREAM, ErrorFrame);
      expect(errors.length).toEqual(1);
      expect(errors[0]!.exception).toBeInstanceOf(Error);
      expect(transport.isUsable).toBe(true);
      expect(transport.audioInFilter).toBeNull();
    } finally {
      await transport.cleanup();
    }
  });

  test("test_filter_that_fails_to_start_is_reported_and_never_used", async () => {
    const audioInFilter = mockAudioFilter({
      start: async () => {
        throw new Error("license rejected");
      },
    });
    const transport = await _transport(audioInFilter);
    try {
      expect(_pushed(transport, FrameDirection.UPSTREAM, ErrorFrame).length).toEqual(1);
      expect(transport.isUsable).toBe(true);

      const chunks = [repeat([0x01, 0x00], 160)];
      await _sendAudio(transport, chunks);
      await transport.processFrame(
        new FilterEnableFrame({ enable: true }),
        FrameDirection.DOWNSTREAM,
      );

      expect(audioInFilter.filter).not.toHaveBeenCalled();
      expect(audioInFilter.processFrame).not.toHaveBeenCalled();
      const pushed = _pushed(transport, FrameDirection.DOWNSTREAM, InputAudioRawFrame);
      expect(pushed.map((frame) => frame.audio)).toEqual(chunks);
    } finally {
      await transport.cleanup();
    }
    // Stopped anyway, to release whatever start() acquired before failing.
    expect(audioInFilter.stop).toHaveBeenCalledTimes(1);
  });
});
