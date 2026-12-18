// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_amazon_connect_helpers.py

import { describe, expect, test } from "bun:test";
import { historyToMessages, isInitSession } from "../src/amazon_connect.ts";

describe("TestHelpers", () => {
  test("test_history_is_converted_to_llm_messages", () => {
    const history = [
      { role: "ROLE_USER", parts: [{ text: "hi " }, { text: "there" }] },
      { role: "ROLE_AGENT", parts: [{ text: "hello" }] },
      { role: "ROLE_AGENT", parts: [{ data: {} }] },
    ];
    expect(historyToMessages(history)).toEqual([
      { role: "user", content: "hi there" },
      { role: "assistant", content: "hello" },
    ]);
  });
});

describe("TestIsInitSession", () => {
  const EVENT = "https://docs.aws.amazon.com/connect/a2a/ext/v1/eventType";

  const message = (parts: unknown[], event = "INIT_SESSION") => ({
    method: "SendMessage",
    params: { message: { parts, metadata: { [EVENT]: event } } },
  });

  test("test_a_complete_init_session_is_recognized", () => {
    const parts = [{ data: { initSession: {} } }];
    expect(isInitSession(message(parts))).toBeTruthy();
  });

  const others: Record<string, unknown>[] = [
    {},
    { method: "SendMessage", params: {} },
    { method: "GetTask", params: { message: { parts: [], metadata: {} } } },
  ];
  others.forEach((m, i) => {
    test(`test_other_messages_are_not[${i}]`, () => {
      expect(isInitSession(m)).toBeFalsy();
    });
  });

  const incomplete: unknown[][] = [[], [{}], [{ data: {} }], [{ data: { initSession: 1 } }]];
  incomplete.forEach((parts, i) => {
    test(`test_an_incomplete_init_session_is_not[${i}]`, () => {
      expect(isInitSession(message(parts))).toBeFalsy();
    });
  });

  test("test_another_event_is_not", () => {
    const parts = [{ data: { initSession: {} } }];
    expect(isInitSession(message(parts, "CHANNEL_STATE"))).toBeFalsy();
  });
});
