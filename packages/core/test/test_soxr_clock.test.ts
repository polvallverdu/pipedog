// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_soxr_clock.py

import { test } from "bun:test";

// Skipped: the test exercises `SOXRStreamAudioResampler`, deprecated upstream
// since 1.16.0 (removed in 2.0.0, replaced by `SincStreamAudioResampler`);
// deprecated APIs are not ported (see soxr_stream_resampler.ts).
test.skip.each([
  [3600, 0.05, false],
  [-3600, 0.3, true],
])(
  "test_resampler_idle_reset_uses_elapsed_time[%p-%p-%p]",
  async (_wallJump, _elapsed, _cleared) => {},
);
