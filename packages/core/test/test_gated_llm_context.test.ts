// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_gated_llm_context.py

/** Tests for `GatedLLMContextAggregator` (issue #6864 regression). */

import { test } from "bun:test";

import { StartFrame, TextFrame } from "../src/frames/frames.ts";
import { GatedLLMContextAggregator } from "../src/processors/aggregators/gated_llm_context.ts";
import { runTest } from "../src/tests/utils.ts";
import { EventNotifier } from "../src/utils/sync/event_notifier.ts";

test("test_start_frame_is_pushed_downstream_once", async () => {
  // A StartFrame handled by the first branch must not also fall through to
  // the default branch and be pushed a second time (issue #6864).
  await runTest(new GatedLLMContextAggregator({ notifier: new EventNotifier() }), {
    framesToSend: [new TextFrame({ text: "Hello" })],
    expectedDownFrames: [StartFrame, TextFrame],
    ignoreStart: false,
  });
});
