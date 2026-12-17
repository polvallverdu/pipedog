// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_ttfb_metrics.py

/**
 * Tests for time-to-first-byte (TTFB) metrics.
 *
 * TTFB measures from a request to the first output answering it. Output that
 * predates the request cannot be that answer, and reporting the negative interval
 * it produces would put an impossible latency into a metrics stream. These tests
 * cover that boundary in the metrics themselves, and in the STT timeout path that
 * can reach it by measuring to a transcript from an earlier segment.
 */

import { describe, expect, test } from "bun:test";

import { time } from "@pipedog/asyncio";

import {
  type Frame,
  MetricsFrame,
  TranscriptionFrame,
  type TranscriptionFrameOptions,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "../src/frames/frames.ts";
import { TTFBMetricsData } from "../src/metrics/metrics.ts";
import { PipelineParams } from "../src/pipeline/worker.ts";
import { FrameProcessorMetrics } from "../src/processors/metrics/frame_processor_metrics.ts";
import { STTService } from "../src/services/stt_service.ts";
import { runTest, SleepFrame } from "../src/tests/utils.ts";

function _metrics(): FrameProcessorMetrics {
  const metrics = new FrameProcessorMetrics();
  metrics.setProcessorName("TestProcessor");
  return metrics;
}

describe("TestStopTTFBMetrics", () => {
  /** A response after the request reports the time between them. */
  test("test_reports_a_normal_interval", async () => {
    const metrics = _metrics();
    const start = time();
    await metrics.startTtfbMetrics({ startTime: start, reportOnlyInitialTtfb: false });

    const frame = await metrics.stopTtfbMetrics({ endTime: start + 0.25 });

    expect(frame).not.toBeNull();
    expect(frame!.data).toHaveLength(1);
    const [data] = frame!.data;
    expect(data).toBeInstanceOf(TTFBMetricsData);
    expect((data as TTFBMetricsData).value).toBeCloseTo(0.25, 6);
  });

  /** Output older than the measurement is not an answer to it. */
  test("test_does_not_report_output_that_predates_the_request", async () => {
    const metrics = _metrics();
    const start = time();
    await metrics.startTtfbMetrics({ startTime: start, reportOnlyInitialTtfb: false });

    expect(await metrics.stopTtfbMetrics({ endTime: start - 0.3 })).toBeNull();
  });

  /**
   * The refused measurement is closed, not left open for a later stop.
   *
   * Otherwise the next output to arrive would be measured against a start
   * time that has already been rejected once.
   */
  test("test_a_refused_measurement_does_not_linger", async () => {
    const metrics = _metrics();
    const start = time();
    await metrics.startTtfbMetrics({ startTime: start, reportOnlyInitialTtfb: false });

    await metrics.stopTtfbMetrics({ endTime: start - 0.3 });

    expect(await metrics.stopTtfbMetrics({ endTime: start + 0.5 })).toBeNull();
  });

  /** Stopping without a start is a no-op. */
  test("test_reports_nothing_when_no_measurement_is_running", async () => {
    expect(await _metrics().stopTtfbMetrics()).toBeNull();
  });
});

/** STT service whose transcripts are sent through it by the test. */
class TimeoutSTTService extends STTService {
  override canGenerateMetrics(): boolean {
    return true;
  }

  async *runStt(_audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {}
}

/** Run the frames through an STT service and return the TTFB values it reported. */
async function _sttTtfbValues(frames: Frame[]): Promise<number[]> {
  const service = new TimeoutSTTService({ sttTtfbTimeout: TTFB_TIMEOUT });
  const [down] = await runTest(service, {
    framesToSend: frames,
    pipelineParams: new PipelineParams({ enableMetrics: true }),
  });
  // The worker reports zeroed metrics on start.
  const [, ...reported] = down.filter((frame) => frame instanceof MetricsFrame) as MetricsFrame[];
  return reported.flatMap((frame) =>
    frame.data.filter((data) => data instanceof TTFBMetricsData).map((data) => data.value),
  );
}

function _transcript(options: Partial<TranscriptionFrameOptions> = {}): TranscriptionFrame {
  return new TranscriptionFrame({ text: "hello", userId: "user", timestamp: "", ...options });
}

const TTFB_TIMEOUT = 0.3;
const STOP_SECS = 0.2;

describe("TestSTTTTFBTimeout", () => {
  /** The transcript that arrived is what TTFB measures to, not the timeout. */
  test("test_measures_to_the_last_transcript", async () => {
    const values = await _sttTtfbValues([
      new VADUserStartedSpeakingFrame(),
      new VADUserStoppedSpeakingFrame({ stopSecs: STOP_SECS }),
      _transcript(),
      new SleepFrame({ sleep: TTFB_TIMEOUT + 0.2 }),
    ]);

    // Measured from the end of speech (STOP_SECS before the VAD stop) to
    // the transcript, which arrived right after the VAD stop. Measured to
    // the timeout, it would be at least STOP_SECS + TTFB_TIMEOUT.
    expect(values).toHaveLength(1);
    expect(values[0]!).toBeGreaterThanOrEqual(STOP_SECS);
    expect(values[0]!).toBeLessThan(STOP_SECS + TTFB_TIMEOUT);
  });

  /**
   * A transcript the service finalized earlier is not this utterance's.
   *
   * The service finalized an earlier segment on its own endpointing, and no
   * transcript arrived for the final segment at all. Measuring to it is
   * refused, and the measurement is closed rather than left open for a
   * later transcript.
   */
  test("test_a_transcript_from_before_speech_ended_reports_nothing", async () => {
    const values = await _sttTtfbValues([
      new VADUserStartedSpeakingFrame(),
      _transcript(),
      new SleepFrame({ sleep: 0.1 }),
      // Speech ended after the transcript arrived.
      new VADUserStoppedSpeakingFrame({ stopSecs: 0.01, timestamp: time() + 1.0 }),
      // A transcript after the end of speech, had the measurement
      // been left open, would be measured.
      new SleepFrame({ sleep: 1.2 }),
      _transcript({ finalized: true }),
    ]);

    expect(values).toEqual([]);
  });

  /** No transcript since the last VAD start means nothing to measure. */
  test("test_an_utterance_with_no_transcript_at_all_reports_nothing", async () => {
    const values = await _sttTtfbValues([
      new VADUserStartedSpeakingFrame(),
      new VADUserStoppedSpeakingFrame({ stopSecs: STOP_SECS }),
      new SleepFrame({ sleep: TTFB_TIMEOUT + 0.2 }),
    ]);

    expect(values).toEqual([]);
  });

  /**
   * An abandoned utterance cannot be measured against later.
   *
   * Leaving it open would let the next transcript -- which the service may
   * finalize on its own before the next VAD stop -- be measured from the
   * speech end of an utterance that never got an answer, reporting a large
   * and entirely fictional latency.
   */
  test("test_an_utterance_with_no_transcript_closes_the_measurement", async () => {
    const values = await _sttTtfbValues([
      new VADUserStartedSpeakingFrame(),
      new VADUserStoppedSpeakingFrame({ stopSecs: STOP_SECS }),
      new SleepFrame({ sleep: TTFB_TIMEOUT + 0.2 }),
      _transcript({ finalized: true }),
    ]);

    expect(values).toEqual([]);
  });
});
