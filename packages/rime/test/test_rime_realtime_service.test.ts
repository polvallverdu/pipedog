// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_rime_realtime_service.py

/**
 * Prism protocol regressions through standard Pipecat aggregation and output.
 *
 * Upstream skips this file without `rimelabs_sdk`. Nearly every test drives
 * `RimeRealtimeLLMService` through the fake Rime peer in `tests/rime_realtime_peer.py`
 * (`Peer`, `conversation`, `until`) and a Rime client (`rimelabs_sdk.Rime`) that speaks the real
 * wire protocol. The peer module is not ported and `packages/rime/src/_sdk.ts` ships no default
 * client (`createRimeClient` throws "not ported yet"), so those tests are `test.todo`. The two
 * constructor-validation tests need no peer and are ported.
 */

import { describe, expect, test } from "bun:test";
import { TurnDetection, ValueError } from "../src/_sdk.ts";
import { RimeRealtimeLLMService } from "../src/realtime/llm.ts";

const TODO =
  "unported modules: tests/rime_realtime_peer.py (Peer, conversation, until), default Rime " +
  "client in packages/rime/src/_sdk.ts (rimelabs_sdk.Rime)";

describe("test_rime_realtime_service", () => {
  test.todo(`test_typed_text_uses_history_and_standard_output_without_receipts (${TODO})`);

  test.todo(`test_initial_history_import_starts_one_reply (${TODO})`);

  test.todo(`test_voice_transcript_and_reply_are_recorded_once_without_reimport (${TODO})`);

  test.todo(`test_interrupted_local_text_does_not_replace_provider_history (${TODO})`);

  test.todo(`test_append_is_written_at_once_and_replies_only_when_asked[False] (${TODO})`);

  test.todo(`test_append_is_written_at_once_and_replies_only_when_asked[True] (${TODO})`);

  test.todo(`test_context_replacement_leaves_provider_history (${TODO})`);

  test.todo(`test_append_during_reply_is_written_at_once (${TODO})`);

  test.todo(`test_rejected_history_edit_leaves_local_context_changed (${TODO})`);

  test.todo(`test_partial_append_failure_is_recoverable (${TODO})`);

  test.todo(`test_append_queued_with_the_opening_reaches_prism[False] (${TODO})`);

  test.todo(`test_append_queued_with_the_opening_reaches_prism[True] (${TODO})`);

  test.todo(`test_append_recorded_before_the_opening_is_written_once (${TODO})`);

  test.todo(`test_reply_held_while_the_bot_speaks_is_skipped_once_prism_answers[False] (${TODO})`);

  test.todo(`test_reply_held_while_the_bot_speaks_is_skipped_once_prism_answers[True] (${TODO})`);

  test.todo(`test_response_started_during_the_append_write_is_not_its_reply (${TODO})`);

  test.todo(`test_failed_append_keeps_the_reply_owed_to_an_earlier_one (${TODO})`);

  test.todo(`test_interruption_drops_a_held_reply (${TODO})`);

  test.todo(`test_settings_tools_fillers_truncation_and_metadata_update (${TODO})`);

  // Upstream: @pytest.mark.skip(reason="Flaky: asserts before the session update reaches the peer")
  test.skip("test_speed_and_interruption_rules_open_and_update (upstream skip: Flaky: asserts before the session update reaches the peer)", () => {});

  test.todo(`test_opening_turn_detection_rules_join_the_settings (${TODO})`);

  test("test_interruption_rule_set_twice_is_rejected", () => {
    expect(
      () =>
        new RimeRealtimeLLMService({
          turnDetection: new TurnDetection({ interruptMinWords: 3 }),
          settings: new RimeRealtimeLLMService.Settings({ interruptMinWords: 2 }),
        }),
    ).toThrow(/interrupt_min_words|interruptMinWords/);
  });

  const invalidSettings: [string, Record<string, unknown>][] = [
    ["settings0", { speed: 2.0 }],
    ["settings1", { speed: true }],
    ["settings2", { interruptMinWords: 0 }],
    ["settings3", { interruptPhrases: "stop" }],
    ["settings4", { acknowledgmentPhrases: [1] }],
  ];
  for (const [id, settings] of invalidSettings) {
    test(`test_invalid_speed_and_interruption_rules_are_rejected[${id}]`, () => {
      expect(
        () =>
          new RimeRealtimeLLMService({
            settings: new RimeRealtimeLLMService.Settings(settings as never),
          }),
      ).toThrow(ValueError);
    });
  }

  test.todo(`test_invalid_interruption_rule_update_is_rejected_without_a_write (${TODO})`);

  test.todo(`test_full_partial_transcripts_replace_earlier_partials (${TODO})`);

  test.todo(`test_long_history_message_is_left_to_prism (${TODO})`);

  test.todo(`test_rejected_settings_preserve_acknowledged_provider_settings (${TODO})`);

  test.todo(`test_runtime_instruction_keeps_the_composed_guidance (${TODO})`);

  test.todo(`test_tools_update_sends_cancel_tools_and_their_guidance (${TODO})`);

  test.todo(`test_refused_tools_update_restores_tools_and_instruction (${TODO})`);

  test.todo(`test_context_frame_during_tools_update_keeps_the_new_handlers (${TODO})`);

  // Upstream: @pytest.mark.skip(reason="Flaky: asserts before the session update reaches the peer")
  test.skip("test_update_without_instruction_or_tool_changes_sends_neither (upstream skip: Flaky: asserts before the session update reaches the peer)", () => {});

  // Upstream: @pytest.mark.skip(reason="Flaky: asserts before the session update reaches the peer")
  test.skip("test_settings_for_another_service_pass_through_unapplied (upstream skip: Flaky: asserts before the session update reaches the peer)", () => {});

  test.todo(`test_audio_and_events_continue_while_settings_acknowledgment_waits (${TODO})`);

  test.todo(`test_tool_result_continues_once_and_is_not_imported_on_next_turn (${TODO})`);

  test.todo(`test_microphone_pcm_formats[8000-1] (${TODO})`);

  test.todo(`test_microphone_pcm_formats[16000-2] (${TODO})`);

  test.todo(`test_microphone_pcm_formats[24000-1] (${TODO})`);

  test.todo(`test_microphone_pcm_formats[44100-2] (${TODO})`);

  test.todo(`test_microphone_pcm_formats[48000-3] (${TODO})`);

  test.todo(`test_interruption_cancels_reply_and_sends_estimated_position (${TODO})`);

  test.todo(`test_retained_text_event_is_forwarded_without_replacing_context[None] (${TODO})`);

  test.todo(`test_retained_text_event_is_forwarded_without_replacing_context[] (${TODO})`);

  test.todo(
    `test_retained_text_event_is_forwarded_without_replacing_context[Retained words] (${TODO})`,
  );

  test.todo(`test_prompt_truncation_summary_is_forwarded_without_deleting_history[None] (${TODO})`);

  test.todo(
    `test_prompt_truncation_summary_is_forwarded_without_deleting_history[summary1] (${TODO})`,
  );

  test.todo(
    `test_prompt_truncation_summary_is_forwarded_without_deleting_history[summary2] (${TODO})`,
  );

  test.todo(`test_unversioned_settings_changes_do_not_require_revision_tracking (${TODO})`);

  test.todo(`test_cleanup_leaves_no_owned_tasks (${TODO})`);

  test.todo(`test_system_append_without_inference_is_written_without_a_reply (${TODO})`);

  test.todo(`test_invalid_append_is_rejected_without_writes (${TODO})`);

  test.todo(`test_missing_request_acknowledgment_fails_without_replay (${TODO})`);

  test.todo(`test_text_only_output_survives_restoration_of_output_settings (${TODO})`);

  // Upstream: @pytest.mark.skip(reason="Flaky: the second call can arrive before the first reply request")
  test.skip("test_multiple_tool_results_start_one_continuation_after_generation_ends (upstream skip: Flaky: the second call can arrive before the first reply request)", () => {});

  test.todo(`test_removed_tool_uses_standard_missing_handler (${TODO})`);

  test.todo(`test_tool_result_encoding_matches_normal_context_aggregation[done] (${TODO})`);

  test.todo(`test_tool_result_encoding_matches_normal_context_aggregation[] (${TODO})`);

  test.todo(`test_tool_result_encoding_matches_normal_context_aggregation[None] (${TODO})`);

  test.todo(`test_tool_result_encoding_matches_normal_context_aggregation[False] (${TODO})`);

  test.todo(`test_tool_result_encoding_matches_normal_context_aggregation[0] (${TODO})`);

  test.todo(`test_tool_result_encoding_matches_normal_context_aggregation[result5] (${TODO})`);

  test.todo(`test_tool_result_encoding_matches_normal_context_aggregation[result6] (${TODO})`);

  test.todo(`test_async_final_result_envelope_does_not_duplicate_provider_history (${TODO})`);

  test.todo(`test_later_context_frames_do_not_reimport_history_or_reply (${TODO})`);

  test.todo(`test_late_transcript_is_flushed_before_the_assistant_record (${TODO})`);

  test.todo(`test_silent_progress_keeps_the_call_open_until_the_final_result (${TODO})`);

  test.todo(`test_tool_result_waits_for_the_bot_to_stop_speaking (${TODO})`);

  test.todo(`test_tool_result_frames_keep_their_reply_policy (${TODO})`);

  test.todo(`test_tool_result_deadline_is_quiet_while_the_tool_runs[True] (${TODO})`);

  test.todo(`test_tool_result_deadline_is_quiet_while_the_tool_runs[False] (${TODO})`);

  test.todo(`test_async_result_after_its_round_closed_is_reported[False] (${TODO})`);

  test.todo(`test_async_result_after_its_round_closed_is_reported[True] (${TODO})`);

  test.todo(`test_late_result_report_survives_an_interruption (${TODO})`);

  test.todo(`test_refused_late_result_report_is_requested_once_more (${TODO})`);

  test.todo(`test_server_playback_admission_wait_does_not_block_microphone_frames (${TODO})`);

  test.todo(`test_failed_startup_closes_session_but_preserves_injected_client (${TODO})`);

  test.todo(`test_completed_tool_history_import_does_not_execute_tools (${TODO})`);

  test.todo(`test_unexpected_connection_close_requires_explicit_recovery (${TODO})`);
});
