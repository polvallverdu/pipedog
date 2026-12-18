// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_gradium_stt.py

/**
 * Tests for the Gradium STT service: turn detection from the end-pointing
 * signal, flush handling, reconnects and audio chunking, run against a fake
 * Gradium connection that the test drives as the server.
 *
 * Porting notes:
 * - The `connections` fixture (a `monkeypatch` of the websocket connect
 *   function) becomes an override of the service's `_websocketConnect`.
 * - `monkeypatch.setattr(gradium_stt, "TRANSCRIPT_AGGREGATION_DELAY", 0)`
 *   becomes setting the service's `_transcriptAggregationDelay` (an ES module
 *   export is read-only; see the DIVERGENCE note in `src/stt.ts`).
 * - `frame_processor_setup` (tests/frame_processor_helpers.py) is ported
 *   locally.
 * - `asyncio.Queue` / `asyncio.Event` become a small promise queue.
 */

import { describe, expect, test } from "bun:test";
import { Event, Queue, sleep, waitFor } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  type Frame,
  InputAudioRawFrame,
  InterimTranscriptionFrame,
  InterruptionFrame,
  ProposedUserStartedSpeakingFrame,
  ProposedUserStoppedSpeakingFrame,
  STTUpdateSettingsFrame,
  StartFrame,
  TranscriptionFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import {
  FrameDirection,
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import { State } from "@pipedog/core/services/websocket_service";
import { ExternalUserTurnStrategies } from "@pipedog/core/turns/user_turn_strategies";
import { type BaseTaskManager, TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { base64ToBytes } from "@pipedog/core/utils/base64";
import {
  _gradiumPcmSampleRate,
  GradiumSTTService,
  type GradiumSTTServiceOptions,
} from "../src/stt.ts";

type Dict = Record<string, any>;

/** Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`. */
function frameProcessorSetup(
  taskManager: BaseTaskManager,
  options: Partial<FrameProcessorSetupOptions> = {},
): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    ...options,
    taskManager,
  });
}

/**
 * A Gradium connection that records what the service sends.
 *
 * The test plays the server: it feeds the messages the service receives, or
 * closes the connection from the server side.
 */
class FakeGradiumConnection {
  state: State = State.OPEN;
  sent: Dict[] = [];
  incoming = new Queue<string | null>();
  idle = new Event();

  async send(message: string): Promise<void> {
    this.sent.push(JSON.parse(message));
  }

  async recv(): Promise<string> {
    return JSON.stringify({ type: "ready" });
  }

  async ping(): Promise<void> {}

  async close(): Promise<void> {
    this.state = State.CLOSED;
    this.incoming.putNowait(null);
  }

  /** Deliver server messages and wait until the service has handled them. */
  async feed(...messages: Dict[]): Promise<void> {
    this.idle.clear();
    for (const message of messages) this.incoming.putNowait(JSON.stringify(message));
    await waitFor(this.idle.wait(), 1.0);
  }

  closeFromServer(): void {
    this.incoming.putNowait(null);
  }

  sentOfType(type: string): Dict[] {
    return this.sent.filter((message) => message.type === type);
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: async () => {
        if (this.incoming.empty()) this.idle.set();
        const message = await this.incoming.get();
        if (message === null) return { done: true, value: undefined };
        return { done: false, value: message };
      },
    };
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function _service(
  options: Partial<GradiumSTTServiceOptions> & { enableTurnDetection?: boolean } = {},
  connections?: FakeGradiumConnection[],
): any {
  const service: any = new GradiumSTTService({
    apiKey: "test-key",
    sampleRate: 16000,
    enableTurnDetection: true,
    ...options,
  });
  if (connections) _openWith(service, connections);
  return service;
}

function _openWith(service: any, opened: FakeGradiumConnection[]): void {
  service._websocketConnect = async () => {
    const connection = new FakeGradiumConnection();
    opened.push(connection);
    return connection;
  };
}

/** Record the frames the service pushes and broadcasts, each broadcast once. */
function _record(service: any): Frame[] {
  const frames: Frame[] = [];
  service.broadcastFrame = async (frameCls: new (options?: any) => Frame, options?: any) => {
    frames.push(new frameCls(options));
  };
  service.eventHandler("on_after_push_frame", async (_processor: any, frame: Frame) => {
    frames.push(frame);
  });
  return frames;
}

function _ofType<T extends Frame>(
  frames: Frame[],
  ...types: (abstract new (
    ...args: any[]
  ) => T)[]
): T[] {
  return frames.filter((frame): frame is T => types.some((type) => frame instanceof type));
}

async function _waitUntil(predicate: () => unknown): Promise<void> {
  const deadline = Date.now() + 1000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await sleep(0.005);
  }
}

async function _running(
  service: any,
  body: () => Promise<void>,
  options: { sampleRate?: number } = {},
): Promise<void> {
  const sampleRate = options.sampleRate ?? 16000;
  await service.setup(frameProcessorSetup(new TaskManager(), { audioInSampleRate: sampleRate }));
  try {
    await service.processFrame(
      new StartFrame({ audioInSampleRate: sampleRate }),
      FrameDirection.DOWNSTREAM,
    );
    await body();
  } finally {
    await service.cleanup();
  }
}

function _step(inactivity: number, horizon = 3.0): Dict {
  return { type: "step", vad: [{ horizon_s: horizon, inactivity_prob: inactivity }] };
}

test("test_gradium_recommends_external_strategies_only_with_turn_detection", () => {
  expect(_service().serviceMetadataFrame().userTurnStrategies).toBeInstanceOf(
    ExternalUserTurnStrategies,
  );
  expect(_service({ enableTurnDetection: false }).serviceMetadataFrame().userTurnStrategies).toBe(
    null,
  );
});

test("test_gradium_turn_detection_settings_are_set_only_with_turn_detection", () => {
  const on = _service().settings;
  const off = _service({ enableTurnDetection: false }).settings;

  expect([on.eotHorizonS, on.eotThreshold, on.postFlushCooldownFrames]).toEqual([3.0, 0.5, 8]);
  expect([off.eotHorizonS, off.eotThreshold, off.postFlushCooldownFrames]).toEqual([
    null,
    null,
    null,
  ]);
});

test("test_gradium_turn_detection_settings_passed_in_win_over_the_defaults", () => {
  const settings = _service({
    settings: new GradiumSTTService.Settings({ eotThreshold: 0.7 }),
  }).settings;

  expect(settings.eotThreshold).toBe(0.7);
  expect(settings.eotHorizonS).toBe(3.0);
});

test("test_gradium_update_reconnects_only_for_connection_bound_settings", async () => {
  for (const [delta, opened] of [
    [new GradiumSTTService.Settings({ eotThreshold: 0.7 }), 1],
    [new GradiumSTTService.Settings({ delayInFrames: 8 }), 2],
  ] as const) {
    const connections: FakeGradiumConnection[] = [];
    const service = _service({}, connections);
    await _running(service, async () => {
      await service.processFrame(new STTUpdateSettingsFrame({ delta }), FrameDirection.DOWNSTREAM);

      expect(connections.length).toBe(opened);
      const setup = connections.at(-1)!.sentOfType("setup")[0]!;
      expect(setup.json_config.delay_in_frames).toBe(service.settings.delayInFrames);
    });
  }
});

test("test_gradium_supports_ttfs_only_without_turn_detection", () => {
  expect(_service().supportsTtfs).toBe(false);
  expect(_service({ enableTurnDetection: false }).supportsTtfs).toBe(true);
});

test("test_gradium_a_vad_stop_flushes_only_without_turn_detection", async () => {
  for (const [enableTurnDetection, flushes] of [
    [false, 1],
    [true, 0],
  ] as const) {
    const connections: FakeGradiumConnection[] = [];
    const service = _service({ enableTurnDetection }, connections);
    await _running(service, async () => {
      await service.processFrame(new VADUserStoppedSpeakingFrame(), FrameDirection.DOWNSTREAM);

      expect(connections[0]!.sentOfType("flush").length).toBe(flushes);
    });
  }
});

test("test_gradium_a_vad_stop_transcript_is_finalized_by_its_flush_ack", async () => {
  const connections: FakeGradiumConnection[] = [];
  const service = _service({ enableTurnDetection: false }, connections);
  service._transcriptAggregationDelay = 0;
  const frames = _record(service);
  await _running(service, async () => {
    const connection = connections[0]!;
    await service.processFrame(new VADUserStoppedSpeakingFrame(), FrameDirection.DOWNSTREAM);
    expect(connection.sentOfType("flush")).toEqual([{ type: "flush", flush_id: "1" }]);

    // The server returns the id as a number.
    await connection.feed({ type: "text", text: "hello" }, { type: "flushed", flush_id: 1 });
    await _waitUntil(() => _ofType(frames, TranscriptionFrame).length);
  });

  const [transcription] = _ofType(frames, TranscriptionFrame);
  expect(_ofType(frames, TranscriptionFrame).length).toBe(1);
  expect(transcription!.text).toBe("hello");
  expect(transcription!.finalized).toBeTruthy();
});

test("test_gradium_the_ack_of_an_earlier_flush_does_not_finalize_the_transcript", async () => {
  const connections: FakeGradiumConnection[] = [];
  const service = _service({ enableTurnDetection: false }, connections);
  service._transcriptAggregationDelay = 0;
  const frames = _record(service);
  await _running(service, async () => {
    const connection = connections[0]!;
    // Two VAD stops in a row: the first flush's ack arrives after the second flush.
    await service.processFrame(new VADUserStoppedSpeakingFrame(), FrameDirection.DOWNSTREAM);
    await service.processFrame(new VADUserStoppedSpeakingFrame(), FrameDirection.DOWNSTREAM);

    await connection.feed({ type: "text", text: "hello" }, { type: "flushed", flush_id: 1 });
    await _waitUntil(() => _ofType(frames, TranscriptionFrame).length === 1);
    await connection.feed({ type: "text", text: "world" }, { type: "flushed", flush_id: 2 });
    await _waitUntil(() => _ofType(frames, TranscriptionFrame).length === 2);
  });

  expect(_ofType(frames, TranscriptionFrame).map((f) => [f.text, f.finalized])).toEqual([
    ["hello", false],
    ["world", true],
  ]);
});

test("test_gradium_a_vad_stop_with_no_connection_requests_no_finalization", async () => {
  const connections: FakeGradiumConnection[] = [];
  const service = _service({ enableTurnDetection: false }, connections);
  service._transcriptAggregationDelay = 0;
  const frames = _record(service);
  await _running(service, async () => {
    const connection = connections[0]!;
    connection.state = State.CLOSED;

    await service.processFrame(new VADUserStoppedSpeakingFrame(), FrameDirection.DOWNSTREAM);
    expect(connection.sentOfType("flush").length).toBe(0);

    // An ack carrying the current flush count confirms a requested finalization.
    await connection.feed({ type: "text", text: "hello" }, { type: "flushed", flush_id: 0 });
    await _waitUntil(() => _ofType(frames, TranscriptionFrame).length);
  });

  expect(_ofType(frames, TranscriptionFrame)[0]!.finalized).toBeFalsy();
});

test("test_gradium_turn_detection_the_signal_falling_below_the_threshold_proposes_a_turn_start", async () => {
  const connections: FakeGradiumConnection[] = [];
  const service = _service({}, connections);
  const frames = _record(service);
  await _running(service, async () => {
    await connections[0]!.feed(_step(0.9), _step(0.2));
  });

  expect(_ofType(frames, ProposedUserStartedSpeakingFrame).length).toBe(1);
  // The strategies own the interruption; the service only proposes.
  expect(_ofType(frames, InterruptionFrame).length).toBe(0);
});

test("test_gradium_turn_detection_a_signal_that_starts_low_opens_nothing", async () => {
  // With nothing heard yet the estimate starts low and climbs; that is not
  // speech. Only a dip after the signal has read inactive is.
  const connections: FakeGradiumConnection[] = [];
  const service = _service({}, connections);
  const frames = _record(service);
  await _running(service, async () => {
    await connections[0]!.feed(_step(0.1), _step(0.3), _step(0.45));
  });

  expect(_ofType(frames, ProposedUserStartedSpeakingFrame).length).toBe(0);
});

test("test_gradium_turn_detection_watches_the_horizon_closest_to_the_setting", async () => {
  const connections: FakeGradiumConnection[] = [];
  const service = _service(
    { settings: new GradiumSTTService.Settings({ eotHorizonS: 1.0 }) },
    connections,
  );
  const frames = _record(service);

  const step = (oneSecond: number, threeSeconds: number): Dict => ({
    type: "step",
    vad: [
      { horizon_s: 1.0, inactivity_prob: oneSecond },
      { horizon_s: 3.0, inactivity_prob: threeSeconds },
    ],
  });

  await _running(service, async () => {
    await connections[0]!.feed(step(0.9, 0.1), step(0.2, 0.1));
  });

  expect(_ofType(frames, ProposedUserStartedSpeakingFrame).length).toBe(1);
});

test("test_gradium_turn_detection_a_step_at_the_threshold_ends_an_open_turn_with_a_flush", async () => {
  const connections: FakeGradiumConnection[] = [];
  const service = _service({}, connections);
  const frames = _record(service);
  await _running(service, async () => {
    const connection = connections[0]!;
    await connection.feed(_step(0.9), _step(0.2));

    await connection.feed(_step(0.5));

    expect(connection.sentOfType("flush").length).toBe(1);
  });
  expect(frames.at(-1)).toBeInstanceOf(ProposedUserStoppedSpeakingFrame);
});

test("test_gradium_turn_detection_the_flush_ack_holds_the_ending_phase_until_the_transcript", async () => {
  // The turn's transcript is still aggregating, so no new turn may start yet.
  const connections: FakeGradiumConnection[] = [];
  const service = _service(
    { settings: new GradiumSTTService.Settings({ postFlushCooldownFrames: 0 }) },
    connections,
  );
  const frames = _record(service);
  await _running(service, async () => {
    const connection = connections[0]!;
    await connection.feed(_step(0.9), _step(0.2), { type: "text", text: "hi" }, _step(0.9));

    await connection.feed({ type: "flushed", flush_id: 1 }, _step(0.9), _step(0.2));

    expect(_ofType(frames, ProposedUserStartedSpeakingFrame).length).toBe(1);
    await _waitUntil(() => _ofType(frames, TranscriptionFrame).length);
  });
});

test("test_gradium_turn_detection_speech_continuing_through_a_flush_opens_a_turn", async () => {
  // After a flush the signal follows the audio: a user who keeps talking
  // reads low straight away, without first reading inactive.
  const connections: FakeGradiumConnection[] = [];
  const service = _service(
    { settings: new GradiumSTTService.Settings({ postFlushCooldownFrames: 2 }) },
    connections,
  );
  service._transcriptAggregationDelay = 0;
  const frames = _record(service);
  await _running(service, async () => {
    const connection = connections[0]!;
    await connection.feed(
      _step(0.9),
      _step(0.2),
      { type: "text", text: "I'd like to book a" },
      _step(0.9),
    );
    await connection.feed({ type: "flushed", flush_id: 1 });
    await _waitUntil(() => _ofType(frames, TranscriptionFrame).length);

    await connection.feed(_step(0.1), _step(0.1), _step(0.1));
  });

  expect(_ofType(frames, TranscriptionFrame)[0]!.text).toBe("I'd like to book a");
  expect(_ofType(frames, ProposedUserStartedSpeakingFrame).length).toBe(2);
  expect(frames.at(-1)).toBeInstanceOf(ProposedUserStartedSpeakingFrame);
});

test("test_gradium_turn_detection_an_empty_turn_still_arms_the_next_turn", async () => {
  const connections: FakeGradiumConnection[] = [];
  const service = _service(
    { settings: new GradiumSTTService.Settings({ postFlushCooldownFrames: 0 }) },
    connections,
  );
  service._transcriptAggregationDelay = 0;
  const frames = _record(service);
  await _running(service, async () => {
    const connection = connections[0]!;
    await connection.feed(_step(0.9), _step(0.2), _step(0.9), { type: "flushed" });
    // Let the transcript aggregation, which has nothing to push, finish.
    await sleep(0.05);

    await connection.feed(_step(0.2));
  });

  expect(_ofType(frames, TranscriptionFrame).length).toBe(0);
  expect(_ofType(frames, ProposedUserStartedSpeakingFrame).length).toBe(2);
});

test("test_gradium_turn_detection_no_start_before_the_previous_transcript_is_pushed", async () => {
  // With no cooldown, steps after the flush ack are read at once; the turn's
  // transcript must still go out before the next start proposal.
  const connections: FakeGradiumConnection[] = [];
  const service = _service(
    { settings: new GradiumSTTService.Settings({ postFlushCooldownFrames: 0 }) },
    connections,
  );
  service._transcriptAggregationDelay = 0;
  const frames = _record(service);
  await _running(service, async () => {
    const connection = connections[0]!;
    await connection.feed(_step(0.9), _step(0.2), { type: "text", text: "first turn" }, _step(0.9));

    await connection.feed({ type: "flushed", flush_id: 1 }, _step(0.1));
    expect(_ofType(frames, ProposedUserStartedSpeakingFrame).length).toBe(1);

    await _waitUntil(() => _ofType(frames, TranscriptionFrame).length);
    await connection.feed(_step(0.1));
  });

  expect(_ofType(frames, TranscriptionFrame)[0]!.text).toBe("first turn");
  expect(_ofType(frames, ProposedUserStartedSpeakingFrame).length).toBe(2);
  expect(frames.at(-1)).toBeInstanceOf(ProposedUserStartedSpeakingFrame);
});

test("test_gradium_without_turn_detection_a_flush_ack_leaves_turns_alone", async () => {
  const connections: FakeGradiumConnection[] = [];
  const service = _service({ enableTurnDetection: false }, connections);
  service._transcriptAggregationDelay = 0;
  const frames = _record(service);
  await _running(service, async () => {
    await connections[0]!.feed(
      { type: "text", text: "hello" },
      { type: "flushed" },
      _step(0.9),
      _step(0.1),
    );
    await _waitUntil(() => _ofType(frames, TranscriptionFrame).length);
  });

  expect(_ofType(frames, TranscriptionFrame)[0]!.text).toBe("hello");
  expect(
    _ofType(frames, ProposedUserStartedSpeakingFrame, ProposedUserStoppedSpeakingFrame).length,
  ).toBe(0);
});

test("test_gradium_turn_detection_a_failed_transcript_push_still_arms_the_next_turn", async () => {
  const connections: FakeGradiumConnection[] = [];
  const service = _service(
    { settings: new GradiumSTTService.Settings({ postFlushCooldownFrames: 0 }) },
    connections,
  );
  service._transcriptAggregationDelay = 0;
  const frames = _record(service);
  let failed!: () => void;
  const failedPromise = new Promise<void>((resolve) => {
    failed = resolve;
  });

  service.emitSttUsageMetrics = async () => {
    failed();
    throw new Error("push failed");
  };
  await _running(service, async () => {
    const connection = connections[0]!;
    await connection.feed(_step(0.9), _step(0.2), { type: "text", text: "lost" }, _step(0.9), {
      type: "flushed",
    });
    await withTimeout(failedPromise, 1000);
    // Let the failed transcript aggregation finish.
    await sleep(0.05);

    await connection.feed(_step(0.2));
  });

  expect(_ofType(frames, TranscriptionFrame).length).toBe(0);
  expect(_ofType(frames, ProposedUserStartedSpeakingFrame).length).toBe(2);
});

test("test_gradium_turn_detection_the_transcript_finalizes_on_the_spot_when_the_flush_cannot_be_sent", async () => {
  // The connection isn't open, so no "flushed" acknowledgment is coming to finalize it.
  const connections: FakeGradiumConnection[] = [];
  const service = _service({}, connections);
  const frames = _record(service);
  await _running(service, async () => {
    const connection = connections[0]!;
    await connection.feed(_step(0.9), _step(0.2), { type: "text", text: "so far" });
    connection.state = State.CLOSED;

    await connection.feed(_step(0.9));

    expect(connection.sentOfType("flush").length).toBe(0);
    expect(_ofType(frames, TranscriptionFrame)[0]!.text).toBe("so far");
    expect(_ofType(frames, ProposedUserStoppedSpeakingFrame).length).toBe(1);

    // Turn detection starts over: a dip opens a turn only after an inactive reading.
    await connection.feed(_step(0.2));
    expect(_ofType(frames, ProposedUserStartedSpeakingFrame).length).toBe(1);
    await connection.feed(_step(0.9), _step(0.2));
    expect(_ofType(frames, ProposedUserStartedSpeakingFrame).length).toBe(2);
  });
});

test("test_gradium_turn_detection_ignores_the_signal_during_the_post_flush_cooldown", async () => {
  // The steps right after a flush can read as speech resuming; none of them
  // may open a turn, and the first one past the cooldown may.
  const connections: FakeGradiumConnection[] = [];
  const service = _service(
    { settings: new GradiumSTTService.Settings({ postFlushCooldownFrames: 2 }) },
    connections,
  );
  service._transcriptAggregationDelay = 0;
  const frames = _record(service);
  await _running(service, async () => {
    const connection = connections[0]!;
    await connection.feed(_step(0.9), _step(0.2), { type: "text", text: "hi" }, _step(0.9), {
      type: "flushed",
    });
    await _waitUntil(() => _ofType(frames, TranscriptionFrame).length);

    // Neither an inactive reading nor the dip after it counts while cooling down.
    await connection.feed(_step(0.9), _step(0.2));
    expect(_ofType(frames, ProposedUserStartedSpeakingFrame).length).toBe(1);

    await connection.feed(_step(0.9), _step(0.2));
    expect(_ofType(frames, ProposedUserStartedSpeakingFrame).length).toBe(2);
  });
});

test("test_gradium_turn_detection_no_new_start_while_the_flush_is_unacknowledged", async () => {
  const connections: FakeGradiumConnection[] = [];
  const service = _service({}, connections);
  const frames = _record(service);
  await _running(service, async () => {
    await connections[0]!.feed(_step(0.9), _step(0.2), _step(0.9), _step(0.2));
  });

  expect(_ofType(frames, ProposedUserStartedSpeakingFrame).length).toBe(1);
});

test("test_gradium_a_reconnect_pushes_the_text_so_far_and_keeps_an_open_turn_open", async () => {
  // The user may still be speaking; the new connection's signal ends the turn.
  const connections: FakeGradiumConnection[] = [];
  const service = _service(
    { settings: new GradiumSTTService.Settings({ postFlushCooldownFrames: 0 }) },
    connections,
  );
  service._transcriptAggregationDelay = 0;
  const frames = _record(service);
  await _running(service, async () => {
    const first = connections[0]!;
    // A first turn, so the second turn's flush would count past 1.
    await first.feed(_step(0.9), _step(0.2), { type: "text", text: "hi" }, _step(0.9));
    await first.feed({ type: "flushed", flush_id: 1 });
    await _waitUntil(() => _ofType(frames, TranscriptionFrame).length);
    await first.feed(_step(0.2), { type: "text", text: "book a table" });

    first.closeFromServer();
    await _waitUntil(() => connections.length === 2);
    const second = connections[1]!;

    const transcriptions = _ofType(frames, TranscriptionFrame);
    expect(transcriptions.map((f) => f.text)).toEqual(["hi", "book a table"]);
    expect(_ofType(frames, ProposedUserStoppedSpeakingFrame).length).toBe(1);

    // The turn is still open, and the new connection counts flushes from 1.
    await second.feed(_step(0.9));
    expect(_ofType(frames, ProposedUserStoppedSpeakingFrame).length).toBe(2);
    expect(second.sentOfType("flush")).toEqual([{ type: "flush", flush_id: "1" }]);
  });
});

test("test_gradium_a_reconnect_clears_the_post_flush_cooldown", async () => {
  const connections: FakeGradiumConnection[] = [];
  const service = _service({}, connections);
  service._transcriptAggregationDelay = 0;
  const frames = _record(service);
  await _running(service, async () => {
    const first = connections[0]!;
    await first.feed(_step(0.9), _step(0.2), { type: "text", text: "hi" }, _step(0.9));
    await first.feed({ type: "flushed", flush_id: 1 });
    await _waitUntil(() => _ofType(frames, TranscriptionFrame).length);

    first.closeFromServer();
    await _waitUntil(() => connections.length === 2);

    await connections[1]!.feed(_step(0.9), _step(0.2));
  });

  expect(_ofType(frames, ProposedUserStartedSpeakingFrame).length).toBe(2);
});

test("test_gradium_a_reconnect_while_ending_pushes_the_transcript_without_a_second_stop", async () => {
  const connections: FakeGradiumConnection[] = [];
  const service = _service({}, connections);
  const frames = _record(service);
  await _running(service, async () => {
    const first = connections[0]!;
    await first.feed(_step(0.9), _step(0.2), { type: "text", text: "the tail" }, _step(0.9));

    first.closeFromServer();
    await _waitUntil(() => connections.length === 2);
    const second = connections[1]!;

    expect(_ofType(frames, TranscriptionFrame)[0]!.text).toBe("the tail");
    expect(_ofType(frames, ProposedUserStoppedSpeakingFrame).length).toBe(1);

    // Turn detection starts over: a dip opens a turn only after an inactive reading.
    await second.feed(_step(0.2));
    expect(_ofType(frames, ProposedUserStartedSpeakingFrame).length).toBe(1);
    await second.feed(_step(0.9), _step(0.2));
    expect(_ofType(frames, ProposedUserStartedSpeakingFrame).length).toBe(2);
  });
});

test("test_gradium_a_failed_first_connect_still_starts_the_receive_loop", async () => {
  // The receive loop is what retries the connection.
  const opened: FakeGradiumConnection[] = [];
  const service = _service({ enableTurnDetection: false });
  service._websocketConnect = async () => {
    if (opened.length === 0) {
      opened.push(new FakeGradiumConnection());
      throw new Error("server not ready");
    }
    const connection = new FakeGradiumConnection();
    opened.push(connection);
    return connection;
  };
  const frames = _record(service);
  await _running(service, async () => {
    await _waitUntil(() => opened.length === 2);

    await opened[1]!.feed({ type: "text", text: "hello" });
  });

  expect(_ofType(frames, InterimTranscriptionFrame)[0]!.text).toBe("hello");
});

describe("test_gradium_pcm_input_is_sent_at_a_rate_gradium_accepts", () => {
  for (const [pipelineRate, sentRate] of [
    [8000, 8000],
    [16000, 16000],
    [24000, 24000],
    [11025, 16000],
    [22050, 24000],
    [48000, 24000],
  ] as const) {
    test(`${pipelineRate} -> ${sentRate}`, async () => {
      expect(_gradiumPcmSampleRate(pipelineRate)).toBe(sentRate);
      const connections: FakeGradiumConnection[] = [];
      const service: any = new GradiumSTTService({ apiKey: "test-key" });
      _openWith(service, connections);
      await _running(
        service,
        async () => {
          expect(service.sendSampleRate).toBe(sentRate);
          expect(connections[0]!.sentOfType("setup")[0]!.input_format).toBe(`pcm_${sentRate}`);
        },
        { sampleRate: pipelineRate },
      );
    });
  }
});

test("test_gradium_audio_at_an_unsupported_rate_is_resampled_before_chunking", async () => {
  const connections: FakeGradiumConnection[] = [];
  const service: any = new GradiumSTTService({ apiKey: "test-key" });
  _openWith(service, connections);
  const frame = new InputAudioRawFrame({
    audio: new Uint8Array(2 * 48000),
    sampleRate: 48000,
    numChannels: 1,
  });
  let chunks: Uint8Array[] = [];
  await _running(
    service,
    async () => {
      await service.processAudioFrame(frame, FrameDirection.DOWNSTREAM);

      chunks = connections[0]!.sentOfType("audio").map((m) => base64ToBytes(m.audio));
    },
    { sampleRate: 48000 },
  );

  // One second at 48 kHz is one second at 24 kHz, sent in 80 ms chunks: 12 of
  // them, or 11 if the resampler holds some samples back.
  expect(chunks.every((chunk) => chunk.length === Math.trunc((80 * 24000 * 2) / 1000))).toBe(true);
  expect(chunks.length).toBeGreaterThanOrEqual(11);
  expect(chunks.length).toBeLessThanOrEqual(12);
});
