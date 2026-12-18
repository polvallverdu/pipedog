// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_inworld_tts_auto_mode.py

/** Tests for the Inworld WebSocket TTS auto-mode strategy. */

import { afterEach, expect, test } from "bun:test";
import { TTSSpeakFrame } from "@pipedog/core/frames/frames";
import { TextAggregationMode } from "@pipedog/core/services/tts_service";
import { runTest } from "@pipedog/core/tests/utils";

import { InworldTTSService, InworldTTSSettings } from "../src/tts.ts";
import { fakeInworld, restoreInworld } from "./inworld_tts_helpers.ts";

afterEach(() => restoreInworld());

/** The configuration the service creates its context with. */
async function _createConfig(
  options: {
    model?: string;
    textAggregationMode?: TextAggregationMode;
    bufferCharThreshold?: number;
    maxBufferDelayMs?: number;
    autoMode?: boolean;
  } = {},
): Promise<Record<string, any>> {
  const sent = fakeInworld();
  const { model = "inworld-tts-2", ...kwargs } = options;
  const service = new InworldTTSService({
    apiKey: "test",
    settings: new InworldTTSSettings({ model }),
    ...kwargs,
  });
  await runTest(service, { framesToSend: [new TTSSpeakFrame({ text: "Hello there." })] });
  return sent[0]!.create;
}

test("test_token_mode_uses_sentence_boundary", async () => {
  const config = await _createConfig({ textAggregationMode: TextAggregationMode.TOKEN });
  expect(config.autoMode).toBe(true);
  expect(config.autoModeStrategy).toBe("SENTENCE_BOUNDARY");
  expect("bufferCharThreshold" in config).toBe(false);
});

test("test_sentence_boundary_sends_a_set_buffer_char_threshold", async () => {
  const config = await _createConfig({
    textAggregationMode: TextAggregationMode.TOKEN,
    bufferCharThreshold: 400,
  });
  expect(config.autoModeStrategy).toBe("SENTENCE_BOUNDARY");
  expect(config.bufferCharThreshold).toBe(400);
});

// Deprecated upstream: exercises only the deprecated `params=InputParams(...)` argument, which is not ported.
test.skip("test_buffer_args_override_params", () => {});

// Deprecated upstream: exercises only the deprecated `params=InputParams(...)` argument, which is not ported.
test.skip("test_buffer_params_apply_without_args", () => {});

const NOT_REQUESTED: [string, Parameters<typeof _createConfig>[0]][] = [
  ["sentence", { textAggregationMode: TextAggregationMode.SENTENCE }],
  ["other_model", { textAggregationMode: TextAggregationMode.TOKEN, model: "inworld-tts-1.5-max" }],
  ["auto_mode_off", { textAggregationMode: TextAggregationMode.TOKEN, autoMode: false }],
];

for (const [name, options] of NOT_REQUESTED) {
  test(`test_sentence_boundary_not_requested[${name}]`, async () => {
    const config = await _createConfig(options);
    expect("autoModeStrategy" in config).toBe(false);
    expect(config.bufferCharThreshold).toBe(250);
  });
}
