// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_runner_daily_start.py

// Tests for the development runner's `/start` route with the Daily transport.
//
// Upstream skips these unless daily-python is installed
// (`@unittest.skipUnless(DAILY_AVAILABLE, "needs daily-python")`). In pipedog
// the runner's Daily module (`@pipedog/runner/daily`) is not ported, so the
// runner never starts Daily sessions (see the DIVERGENCE in `run.ts`'s
// `/start` route) and these tests cannot pass yet.

import { describe, test } from "bun:test";

// Without `createDailyRoom` or `DAILY_ROOM_URL`, the bot starts with no room.
describe("TestDailyStartWithoutARoom", () => {
  test.todo("test_start_returns_the_bots_session_id (needs unported module @pipedog/runner/daily)");

  test.todo(
    "test_start_advertises_the_sessions_upload_route (needs unported module @pipedog/runner/daily)",
  );
});
