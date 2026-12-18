// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_rime_realtime_playback.py

/**
 * Playback stops must preserve interruption reporting for later audio.
 *
 * Upstream skips this file without `rimelabs_sdk`. Every test drives the Rime
 * realtime service (`pipecat.services.rime.realtime.llm`, to be ported as
 * `packages/rime/src/realtime/llm.ts`) through the fake Rime peer in
 * `tests/rime_realtime_peer.py` (`conversation`, `until`) and the `sent` helper
 * from `tests/test_rime_realtime_service.py`. None of those is ported yet, so
 * each test is `test.todo` naming them.
 */

import { describe, test } from "bun:test";

const TODO =
  "unported modules: pipecat.services.rime.realtime.llm (packages/rime/src/realtime/llm.ts), " +
  "tests/rime_realtime_peer.py (conversation, until), tests/test_rime_realtime_service.py (sent)";

describe("test_rime_realtime_playback", () => {
  for (const generationEnded of [false, true]) {
    const param = generationEnded ? "True" : "False";
    test.todo(`test_stop_of_an_earlier_output_keeps_the_next_one_truncatable[${param}] (${TODO})`);
  }

  test.todo(`test_queued_output_playback_is_timed_from_the_earlier_stop (${TODO})`);

  test.todo(`test_interruption_during_an_earlier_output_truncates_it (${TODO})`);

  test.todo(`test_completed_output_is_not_truncated_by_a_later_interruption (${TODO})`);

  test.todo(`test_playback_stop_waits_for_the_transport_write (${TODO})`);
});
