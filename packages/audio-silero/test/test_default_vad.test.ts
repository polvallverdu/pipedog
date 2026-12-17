// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_default_vad.py

/** Tests for the user aggregator's default VAD analyzer. */

import { describe, expect, test } from "bun:test";
import { VADParams } from "@pipedog/core/audio/vad/vad_analyzer";
import {
  type Frame,
  SpeechControlParamsFrame,
  STTMetadataFrame,
  VADParamsUpdateFrame,
} from "@pipedog/core/frames/frames";
import { Pipeline } from "@pipedog/core/pipeline/pipeline";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import {
  LLMUserAggregator,
  LLMUserAggregatorParams,
} from "@pipedog/core/processors/aggregators/llm_response_universal";
import { runTest } from "@pipedog/core/tests/utils";
import {
  ExternalUserTurnStrategies,
  UserTurnStrategies,
} from "@pipedog/core/turns/user_turn_strategies";
import { SileroVADAnalyzer } from "../src/silero.ts";

/** The VAD params a running VAD analyzer announced, in order. */
function vadParamsAnnounced(frames: Frame[]): VADParams[] {
  return frames
    .filter((f): f is SpeechControlParamsFrame => f instanceof SpeechControlParamsFrame)
    .filter((f) => f.vadParams)
    .map((f) => f.vadParams as VADParams);
}

function externalTurnsMetadata(): STTMetadataFrame {
  return new STTMetadataFrame({
    serviceName: "some-stt",
    ttfsP99Latency: 0.0,
    userTurnStrategies: new ExternalUserTurnStrategies(),
  });
}

describe("TestDefaultVAD", () => {
  test("test_default_strategies_require_vad", () => {
    expect(new UserTurnStrategies().requiresVad).toBe(true);
  });

  test("test_external_strategies_do_not_require_vad", () => {
    expect(new ExternalUserTurnStrategies().requiresVad).toBe(false);
  });

  test("test_silero_used_when_no_analyzer_given", async () => {
    const aggregator = new LLMUserAggregator(new LLMContext());
    const [down] = await runTest(new Pipeline([aggregator]), { framesToSend: [] });
    expect(vadParamsAnnounced(down)).toEqual([new SileroVADAnalyzer().params]);
  });

  test("test_no_default_vad_at_a_sample_rate_silero_does_not_support", async () => {
    const aggregator = new LLMUserAggregator(new LLMContext());
    const [down] = await runTest(new Pipeline([aggregator]), {
      framesToSend: [],
      pipelineParams: new PipelineParams({ audioInSampleRate: 24000 }),
    });
    expect(vadParamsAnnounced(down)).toEqual([]);
  });

  test("test_users_analyzer_kept", async () => {
    const analyzer = new SileroVADAnalyzer({ params: new VADParams({ stopSecs: 0.5 }) });
    const aggregator = new LLMUserAggregator(new LLMContext(), {
      params: new LLMUserAggregatorParams({ vadAnalyzer: analyzer }),
    });
    const [down] = await runTest(new Pipeline([aggregator]), { framesToSend: [] });
    expect(vadParamsAnnounced(down)).toEqual([analyzer.params]);
  });

  test("test_no_default_vad_for_strategies_without_vad", async () => {
    const aggregator = new LLMUserAggregator(new LLMContext(), {
      params: new LLMUserAggregatorParams({
        userTurnStrategies: new ExternalUserTurnStrategies(),
      }),
    });
    const [down] = await runTest(new Pipeline([aggregator]), { framesToSend: [] });
    expect(vadParamsAnnounced(down)).toEqual([]);
  });

  test("test_default_vad_stops_when_service_recommends_external_turns", async () => {
    const aggregator = new LLMUserAggregator(new LLMContext());
    const update = new VADParamsUpdateFrame({ params: new VADParams({ stopSecs: 0.3 }) });
    const [down] = await runTest(new Pipeline([aggregator]), {
      framesToSend: [externalTurnsMetadata(), update],
    });
    // The analyzer announced its params on start, then stopped handling frames.
    expect(vadParamsAnnounced(down)).toEqual([new SileroVADAnalyzer().params]);
  });

  test("test_users_vad_keeps_running_when_service_recommends_external_turns", async () => {
    const aggregator = new LLMUserAggregator(new LLMContext(), {
      params: new LLMUserAggregatorParams({ vadAnalyzer: new SileroVADAnalyzer() }),
    });
    const update = new VADParamsUpdateFrame({ params: new VADParams({ stopSecs: 0.3 }) });
    const [down] = await runTest(new Pipeline([aggregator]), {
      framesToSend: [externalTurnsMetadata(), update],
    });
    expect(vadParamsAnnounced(down).at(-1)).toEqual(update.params);
  });
});
