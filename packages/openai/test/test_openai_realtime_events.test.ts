// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_openai_realtime_events.py

import { expect, test } from "bun:test";

import { pyJsonDumps } from "@pipedog/core/utils/py_json";

import * as events from "../src/realtime/events.ts";

test("test_parse_server_event_returns_none_for_unmodeled_type", () => {
  const raw = pyJsonDumps({ event_id: "ev_1", type: "output_audio_buffer.cleared" });

  expect(events.parseServerEvent(raw)).toBeNull();
});

test("test_parse_response_done_with_only_status", () => {
  const raw = pyJsonDumps({
    event_id: "ev_1",
    type: "response.done",
    response: { status: "completed" },
  });

  const evt = events.parseServerEvent(raw);

  expect(evt).toBeInstanceOf(events.ResponseDone);
  const done = evt as events.ResponseDone;
  expect(done.response.usage).toBeNull();
  expect(done.response.statusDetails).toBeNull();
});

test("test_parse_session_updated_with_unmodeled_transcription_fields", () => {
  // The server echoes transcription fields Pipecat may not model; parsing ignores them.
  const transcription = {
    model: "gpt-live-transcribe",
    language: null,
    languages: ["en", "es"],
    prompt: null,
    a_field_openai_adds_later: true,
  };
  const raw = pyJsonDumps({
    event_id: "ev_1",
    type: "session.updated",
    session: { type: "realtime", audio: { input: { transcription } } },
  });

  const evt = events.parseServerEvent(raw);

  expect(evt).toBeInstanceOf(events.SessionUpdatedEvent);
  const parsed = (evt as events.SessionUpdatedEvent).session.audio!.input!.transcription as any;
  expect(parsed.model).toBe("gpt-live-transcribe");
  expect(parsed.languages).toEqual(["en", "es"]);
});

test("test_session_update_serializes_retention_ratio_truncation", () => {
  const session = new events.SessionProperties({
    truncation: new events.TruncationRetentionRatio({
      retentionRatio: 0.8,
      tokenLimits: new events.TruncationTokenLimits({ postInstructions: 8000 }),
    }),
  });

  const dump = new events.SessionUpdateEvent({ session }).modelDump({ excludeNone: true });

  expect(dump.session.truncation).toEqual({
    type: "retention_ratio",
    retention_ratio: 0.8,
    token_limits: { post_instructions: 8000 },
  });
});
