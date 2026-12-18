// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_tts_usage_metrics.py

import { expect, test } from "bun:test";

import {
  CancelFrame,
  type Frame,
  InterruptionFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
  MetricsFrame,
  TTSSpeakFrame,
} from "../src/frames/frames.ts";
import { TTSUsageMetricsData } from "../src/metrics/metrics.ts";
import { PipelineParams } from "../src/pipeline/worker.ts";
import { TTSSettings } from "../src/services/settings.ts";
import { TextAggregationMode, TTSService } from "../src/services/tts_service.ts";
import { runTest, SleepFrame } from "../src/tests/utils.ts";

const GREETING = "Thanks for calling. How can I help?";

/** TTS service that streams tokens and reports usage as real services do. */
class FakeTTSService extends TTSService {
  constructor() {
    super({
      textAggregationMode: TextAggregationMode.TOKEN,
      settings: new TTSSettings({ model: null, voice: null, language: null }),
    });
  }

  override canGenerateMetrics(): boolean {
    return true;
  }

  override async *runTts(text: string, _contextId: string): AsyncGenerator<Frame | null, void> {
    await this.startTtsUsageMetrics(text);
    yield null;
  }
}

async function reportedCharacters(frames: Frame[]): Promise<number[]> {
  const [receivedDown] = await runTest(new FakeTTSService(), {
    framesToSend: frames,
    pipelineParams: new PipelineParams({ enableUsageMetrics: true }),
    sendEndFrame: false,
  });
  const values: number[] = [];
  for (const frame of receivedDown) {
    if (!(frame instanceof MetricsFrame)) continue;
    for (const data of frame.data) {
      if (data instanceof TTSUsageMetricsData) values.push(data.value);
    }
  }
  return values;
}

test("test_interrupted_text_usage_is_reported_once", async () => {
  const characters = await reportedCharacters([
    new TTSSpeakFrame({ text: GREETING }),
    new SleepFrame({ sleep: 0.1 }),
    new InterruptionFrame(),
    new SleepFrame({ sleep: 0.1 }),
    new LLMFullResponseStartFrame(),
    new LLMTextFrame({ text: "Sure, " }),
    new SleepFrame({ sleep: 0.1 }),
    new InterruptionFrame(),
    new SleepFrame({ sleep: 0.1 }),
    new CancelFrame(),
  ]);

  expect(characters).toEqual([GREETING.length, "Sure, ".length]);
});

test("test_cancelled_text_usage_is_reported", async () => {
  const characters = await reportedCharacters([
    new TTSSpeakFrame({ text: GREETING }),
    new SleepFrame({ sleep: 0.1 }),
    new CancelFrame(),
  ]);

  expect(characters).toEqual([GREETING.length]);
});
