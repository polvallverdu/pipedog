// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_rime_realtime_parity.py

/**
 * Prism SDK-main workflows through the public pipeline and real SDK wire protocol.
 *
 * Upstream skips this file without `rimelabs_sdk`. Every test drives `RimeRealtimeLLMService`
 * (`packages/rime/src/realtime/llm.ts`) through the fake Rime peer in `tests/rime_realtime_peer.py`
 * (`Peer`, `conversation`, `until`, `short_shutdown`), the `answer` and `sent` helpers from
 * `tests/test_rime_realtime_service.py`, and a Rime client (`rimelabs_sdk.Rime`) that speaks the
 * real wire protocol to a local websocket server. The peer and helper modules are not ported, and
 * `packages/rime/src/_sdk.ts` ships no default client (`createRimeClient` throws "not ported
 * yet"). So each test is `test.todo` naming them.
 */

import { describe, test } from "bun:test";

const TODO =
  "unported modules: tests/rime_realtime_peer.py (Peer, conversation, until, short_shutdown), " +
  "tests/test_rime_realtime_service.py (answer, sent), default Rime client in " +
  "packages/rime/src/_sdk.ts (rimelabs_sdk.Rime)";

describe("test_rime_realtime_parity", () => {
  test.todo(`test_refused_reply_allows_next_turn (${TODO})`);

  // Upstream: @pytest.mark.skip(reason="Flaky: asserts before the peer applies the last update")
  test.skip("test_prompt_clear_and_filler_survives_tool_handoff (upstream skip: Flaky: asserts before the peer applies the last update)", () => {});

  test.todo(`test_tool_suppression_acknowledges_then_restores (${TODO})`);

  test.todo(`test_discard_receipt_orders_next_admission_and_suppresses_speech_audio (${TODO})`);

  test.todo(`test_pending_tool_survives_more_than_128_completed_responses (${TODO})`);

  for (const status of [408, 429, 500, 502, 503, 504, 401]) {
    test.todo(`test_startup_http_refusal_policy[${status}] (${TODO})`);
  }

  for (const status of ["completed", "cancelled"]) {
    test.todo(`test_usage_once_for_terminal_response_with_raw_diagnostics[${status}] (${TODO})`);
  }

  for (const progressRun of ["True", "False"]) {
    for (const finalRun of ["True", "False"]) {
      test.todo(
        `test_progress_then_final_respects_reply_policy[${progressRun}-${finalRun}] (${TODO})`,
      );
    }
  }

  for (const mode of ["exception", "timeout"]) {
    test.todo(`test_tool_failure_settles_once_without_repeat_execution[${mode}] (${TODO})`);
  }

  test.todo(`test_history_acknowledgment_timeout_is_terminal (${TODO})`);

  test.todo(`test_settings_confirmation_survives_rejected_label_update (${TODO})`);

  test.todo(`test_discard_orders_out_of_order_completions (${TODO})`);

  test.todo(`test_protected_response_limit_fails_without_eviction (${TODO})`);

  for (const retryAfter of ["0", "0.02", "bad", "None"]) {
    test.todo(`test_startup_retry_exhaustion_and_diagnostics[${retryAfter}] (${TODO})`);
  }

  test.todo(`test_interruption_before_creation_cancels_late_reply (${TODO})`);

  test.todo(`test_refused_final_tool_output_ends_unsettled_conversation (${TODO})`);

  test.todo(`test_suppression_restore_failure_is_terminal (${TODO})`);
});
