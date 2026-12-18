// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_minimax_tts_text_normalization.py

/**
 * Tests for MiniMax TTS text normalization.
 *
 * Upstream records the request through a fake aiohttp session that rejects with 400; here a local
 * `Bun.serve` fake of the T2A endpoint records the JSON body and answers 400.
 */

import { describe, expect, test } from "bun:test";
import { TTSSpeakFrame } from "@pipedog/core/frames/frames";
import { runTest } from "@pipedog/core/tests/utils";
import { MiniMaxHttpTTSService } from "../src/tts.ts";

type Dict = Record<string, any>;

async function withRecorder<T>(fn: (baseUrl: string, payloads: Dict[]) => Promise<T>): Promise<T> {
  const payloads: Dict[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      payloads.push((await request.json()) as Dict);
      return new Response("rejected", { status: 400 });
    },
  });
  try {
    return await fn(`http://127.0.0.1:${server.port}/v1/t2a_v2`, payloads);
  } finally {
    server.stop(true);
  }
}

function service(baseUrl: string, settings: Dict = {}): MiniMaxHttpTTSService {
  return new MiniMaxHttpTTSService({
    apiKey: "key",
    groupId: "group",
    baseUrl,
    settings: new MiniMaxHttpTTSService.Settings(settings),
  });
}

async function request(settings: Dict = {}): Promise<Dict> {
  return withRecorder(async (baseUrl, payloads) => {
    await runTest(service(baseUrl, settings), {
      framesToSend: [new TTSSpeakFrame({ text: "Hello." })],
    });
    return payloads[0]!;
  });
}

describe("test_request_sends_the_text_normalization_mode", () => {
  test("test_request_sends_the_text_normalization_mode[settings0-None]", async () => {
    const req = await request({});
    expect(req.text_normalization_mode ?? null).toBe(null);
    expect("text_normalization" in req.voice_setting).toBe(false);
  });

  test("test_request_sends_the_text_normalization_mode[settings1-quality]", async () => {
    const req = await request({ textNormalizationMode: "quality" });
    expect(req.text_normalization_mode).toBe("quality");
    expect("text_normalization" in req.voice_setting).toBe(false);
  });

  // Skipped: these cases use only the deprecated `Settings.text_normalization` field, which is
  // not ported (use `textNormalizationMode: "basic"`).
  test.skip("test_request_sends_the_text_normalization_mode[settings2-basic]", () => {});
  test.skip("test_request_sends_the_text_normalization_mode[settings3-None]", () => {});
  test.skip("test_request_sends_the_text_normalization_mode[settings4-quality]", () => {});
});

// Skipped: asserts the DeprecationWarning of the deprecated `Settings.text_normalization`, not ported.
test.skip("test_text_normalization_setting_is_deprecated", () => {});

// Skipped: asserts the DeprecationWarning of the deprecated `Settings.text_normalization`, not ported.
test.skip("test_text_normalization_update_is_deprecated", () => {});
