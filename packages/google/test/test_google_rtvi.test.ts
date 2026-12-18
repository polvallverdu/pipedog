// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_google_rtvi.py

/** Tests for the Google RTVI processor and observer. */

import { describe, expect, mock, test } from "bun:test";
import { LLMFullResponseStartFrame } from "@pipedog/core/frames/frames";
import { FramePushed } from "@pipedog/core/observers/base_observer";
import { FrameDirection, FrameProcessor } from "@pipedog/core/processors/frame_processor";
import { RTVIObserverParams } from "@pipedog/core/processors/frameworks/rtvi/observer";
import { GoogleRTVIObserver, GoogleRTVIProcessor } from "../src/rtvi.ts";

describe("TestGoogleRTVIProcessor", () => {
  test("test_observer_gets_the_params", async () => {
    // The observer sends bot LLM messages only when its params enable them.
    for (const enabled of [true, false]) {
      // subTest(bot_llm_enabled=enabled)
      const params = new RTVIObserverParams({ botLlmEnabled: enabled, metricsEnabled: false });
      const observer = new GoogleRTVIProcessor().createRtviObserver({ params });
      expect(observer).toBeInstanceOf(GoogleRTVIObserver);
      const sendRtviMessage = mock(async () => {});
      observer.sendRtviMessage = sendRtviMessage;
      const source = new FrameProcessor();

      await observer.onPushFrame(
        new FramePushed({
          source,
          destination: source,
          frame: new LLMFullResponseStartFrame(),
          direction: FrameDirection.DOWNSTREAM,
          timestamp: 0,
        }),
      );

      expect(sendRtviMessage.mock.calls.length).toBe(enabled ? 1 : 0);
    }
  });
});
