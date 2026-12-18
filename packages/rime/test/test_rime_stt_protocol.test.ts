// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_rime_stt_protocol.py

/**
 * Real SDK, protobuf and gRPC behavior through Pipecat workers.
 *
 * Porting notes: upstream drives the real `rimelabs_sdk` against a local gRPC peer
 * (`tests/rime_stt_peer.py`, built on `grpc`). There is no JavaScript `rimelabs_sdk` (see
 * `src/_sdk.ts`: `createRimeClient` is "not ported yet") and no gRPC peer harness, so none of
 * these tests can run yet. Each upstream test is kept by name as a `test.todo`; the assertions
 * are not weakened or replaced.
 */

import { describe, test } from "bun:test";

const SDK =
  "unported: rimelabs_sdk JS client (src/_sdk.ts createRimeClient) and tests/rime_stt_peer gRPC peer";

describe("test_rime_stt_protocol", () => {
  for (const contract of ["revised_hypotheses", "append_fragments"]) {
    for (const rate of [8000, 16000, 24000, 48000]) {
      test.todo(`test_streaming_config_pcm_and_transcript_contract[${rate}-${contract}] (${SDK})`);
    }
  }

  test.todo(`test_later_reply_waits_for_the_earlier_final (${SDK})`);

  for (const [code, category, usable] of [
    ["UNAUTHENTICATED", "AUTHENTICATION", false],
    ["PERMISSION_DENIED", "AUTHORIZATION", false],
    ["INVALID_ARGUMENT", "INVALID_REQUEST", false],
    ["RESOURCE_EXHAUSTED", "UNKNOWN", true],
    ["UNAVAILABLE", "CONNECTIVITY", true],
    ["DEADLINE_EXCEEDED", "CONNECTIVITY", true],
    ["INTERNAL", "UNKNOWN", true],
  ] as const) {
    test.todo(`test_grpc_failure_category_and_request_id[${code}-${category}-${usable}] (${SDK})`);
  }

  for (const malformed of ["missing_final", "mismatched_final"]) {
    test.todo(`test_invalid_completion_reports_an_error_without_a_final[${malformed}] (${SDK})`);
  }

  test.todo(`test_cleanup_closes_the_sdk_client (${SDK})`);
});
