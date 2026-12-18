// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_nova_sonic_usage_metrics.py

// AWS Nova Sonic reports token usage from its `usageEvent` stream events.
//
// Nova Sonic emits a `usageEvent` whose `details.delta` carries the tokens
// consumed since the previous event, split into speech/text buckets for input and
// output. The service collapses those buckets into the modality-agnostic
// `LLMTokenUsage` (`promptTokens` / `completionTokens`) and reports the
// *delta* -- not the cumulative `details.total` -- so usage stays incremental per
// event, matching the other speech-to-speech services.

import { describe, expect, test } from "bun:test";
import { Queue } from "@pipedog/asyncio";
import { ErrorFrame, LLMContextFrame, MetricsFrame } from "@pipedog/core/frames/frames";
import { type LLMTokenUsage, LLMUsageMetricsData } from "@pipedog/core/metrics/metrics";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import type { BidirectionalStream } from "../src/bidirectional_stream.ts";
import { AWSNovaSonicLLMService, type NovaSonicStreamClient } from "../src/nova_sonic/llm.ts";

type Dict = Record<string, any>;

/** A bidirectional stream that answers with the given server events. */
class FakeNovaSonicStream implements BidirectionalStream {
  readonly received = new Queue<Uint8Array | null>();

  constructor(events: Dict[]) {
    for (const event of events) {
      this.received.putNowait(new TextEncoder().encode(JSON.stringify({ event })));
    }
  }

  async send(_chunk: Uint8Array): Promise<void> {}

  async receive(): Promise<Uint8Array | null> {
    return await this.received.get();
  }

  async closeInput(): Promise<void> {}

  async close(): Promise<void> {
    this.received.putNowait(null);
  }
}

function service(stream: FakeNovaSonicStream): AWSNovaSonicLLMService {
  const client: NovaSonicStreamClient = {
    invokeModelWithBidirectionalStream: async () => stream,
  };
  return new AWSNovaSonicLLMService({
    secretAccessKey: "test",
    accessKeyId: "test",
    region: "us-east-1",
    clientFactory: () => client,
  });
}

/** Run a session that receives the events; return the token usage it reported. */
async function reportedUsage(events: Dict[]): Promise<LLMTokenUsage[]> {
  const svc = service(new FakeNovaSonicStream(events));
  const [frames, upFrames] = await runTest(svc, {
    framesToSend: [
      new LLMContextFrame({ context: new LLMContext() }),
      new SleepFrame({ sleep: 0.1 }),
    ],
    pipelineParams: new PipelineParams({ enableMetrics: true, enableUsageMetrics: true }),
  });
  expect(upFrames.some((f) => f instanceof ErrorFrame)).toBe(false);
  return frames
    .filter((f): f is MetricsFrame => f instanceof MetricsFrame)
    .flatMap((f) => f.data)
    .filter((d): d is LLMUsageMetricsData => d instanceof LLMUsageMetricsData)
    .map((d) => d.value);
}

function usageEvent(inputText: number, outputSpeech: number): Dict {
  return {
    usageEvent: {
      details: {
        delta: {
          input: { speechTokens: 0, textTokens: inputText },
          output: { speechTokens: outputSpeech, textTokens: 0 },
        },
      },
    },
  };
}

describe("nova sonic usage metrics", () => {
  test("test_can_generate_metrics", () => {
    // Without this, startLlmUsageMetrics is a no-op and nothing is emitted.
    const svc = service(new FakeNovaSonicStream([]));
    expect(svc.canGenerateMetrics()).toBe(true);
  });

  test("test_usage_event_reports_collapsed_delta", async () => {
    // A real usageEvent: delta is the increment for this event, total is the
    // cumulative session count. We report the delta, collapsing speech + text.
    const usage = await reportedUsage([
      {
        usageEvent: {
          details: {
            delta: {
              input: { speechTokens: 0, textTokens: 3 },
              output: { speechTokens: 20, textTokens: 0 },
            },
            total: {
              input: { speechTokens: 288, textTokens: 3443 },
              output: { speechTokens: 694, textTokens: 203 },
            },
          },
        },
      },
    ]);

    expect(usage.length).toBe(1);
    const tokens = usage[0] as LLMTokenUsage;
    expect(tokens.promptTokens).toBe(3); // 0 speech + 3 text
    expect(tokens.completionTokens).toBe(20); // 20 speech + 0 text
    expect(tokens.totalTokens).toBe(23);
  });

  test("test_usage_event_with_no_tokens_is_skipped", async () => {
    // A zero-token delta (e.g. an event carrying no new usage) must not emit
    // an empty metrics frame. The event after it shows it was read.
    const usage = await reportedUsage([usageEvent(0, 0), usageEvent(1, 2)]);

    expect(usage.map((u) => [u.promptTokens, u.completionTokens])).toEqual([[1, 2]]);
  });

  test("test_usage_event_with_missing_details_is_safe", async () => {
    // A malformed/partial usageEvent must not raise and must not emit. The
    // event after it shows the stream is still being read.
    const usage = await reportedUsage([{ usageEvent: {} }, usageEvent(1, 2)]);

    expect(usage.map((u) => [u.promptTokens, u.completionTokens])).toEqual([[1, 2]]);
  });
});
