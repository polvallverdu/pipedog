// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_gradium_server_logs.py

/**
 * Gradium server log messages: asked for with `logLevel`, logged at their level.
 *
 * Porting notes:
 * - The loguru `logged` fixture becomes a helper over `logger.addSink`, with the
 *   logger level lowered to DEBUG (loguru's default sink level) for the test.
 * - `_Socket` plays back messages to `recv()` and async iteration.
 * - Protected members are reached through a cast, as Python has no access control.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { State } from "@pipedog/core/services/websocket_service";
import { logger } from "@pipedog/core/utils/logger";
import { GradiumSTTService } from "../src/stt.ts";
import { GradiumTTSService } from "../src/tts.ts";
import { logServerMessage } from "../src/utils.ts";

const LOG = { type: "log", level: "warning", message: "unused json_config keys: tmep" };

let records: [string, string][] = [];
let removeSink: (() => void) | null = null;

beforeEach(() => {
  records = [];
  logger.setLevel("DEBUG");
  removeSink = logger.addSink((r) => {
    records.push([r.level, r.message]);
  });
});

afterEach(() => {
  removeSink?.();
  removeSink = null;
});

/** A websocket that plays back `messages` to both recv() and iteration. */
class FakeSocket {
  state = State.OPEN;
  #messages: string[];
  send = mock(async (_data: unknown) => {});

  constructor(messages: Record<string, unknown>[]) {
    this.#messages = messages.map((m) => JSON.stringify(m));
  }

  async recv(): Promise<string> {
    return this.#messages.shift() as string;
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: async () => {
        if (this.#messages.length === 0) return { done: true, value: undefined };
        return { done: false, value: this.#messages.shift() as string };
      },
    };
  }
}

type Any = any;

describe("test_a_server_log_is_logged_at_its_own_level", () => {
  for (const [level, expected] of [
    ["debug", "DEBUG"],
    ["info", "INFO"],
    ["warning", "WARNING"],
    ["error", "ERROR"],
    ["unheard-of", "WARNING"],
  ] as const) {
    test(`${level}`, () => {
      logServerMessage({ type: "log", level, message: "m" });

      expect(records).toEqual([[expected, `Gradium ${expected.toLowerCase()}: m`]]);
    });
  }
});

describe("test_stt_asks_for_server_logs_only_when_enabled", () => {
  for (const [logLevel, expected] of [
    [null, undefined],
    ["warning", "warning"],
  ] as const) {
    test(`${logLevel}`, async () => {
      const service = new GradiumSTTService({
        apiKey: "test-key",
        sampleRate: 16000,
        logLevel,
      }) as Any;
      const socket = new FakeSocket([LOG, { type: "ready" }]);
      service._websocketConnect = mock(async () => socket);
      service._callEventHandler = mock(async () => {});

      await service._connectWebsocket();

      const setup = JSON.parse(socket.send.mock.calls[0]?.[0] as string);
      expect(setup.log_level).toBe(expected);
      // a log that comes before `ready` is logged, and the connection still completes
      expect(service._websocket).toBe(socket);
      expect(records).toContainEqual(["WARNING", "Gradium warning: unused json_config keys: tmep"]);
    });
  }
});

test("test_stt_logs_a_server_log_received_during_the_session", async () => {
  const service = new GradiumSTTService({
    apiKey: "test-key",
    sampleRate: 16000,
    logLevel: "warning",
  }) as Any;
  service.pushError = mock(async () => {});
  service._websocket = new FakeSocket([LOG, { type: "end_of_stream" }]);

  await service._receiveMessages();

  expect(records).toContainEqual(["WARNING", "Gradium warning: unused json_config keys: tmep"]);
  expect(service.pushError).not.toHaveBeenCalled();
});

describe("test_tts_asks_for_server_logs_only_when_enabled", () => {
  for (const [logLevel, expected] of [
    [null, undefined],
    ["error", "error"],
  ] as const) {
    test(`${logLevel}`, () => {
      const service = new GradiumTTSService({ apiKey: "test-key", logLevel }) as Any;

      expect(service._buildSetupMsg("ctx").log_level).toBe(expected);
    });
  }
});

test("test_tts_logs_a_server_log_received_during_the_session", async () => {
  const service = new GradiumTTSService({ apiKey: "test-key", logLevel: "warning" }) as Any;
  service.pushError = mock(async () => {});
  service.pushFrame = mock(async () => {});
  service._websocket = new FakeSocket([{ ...LOG, client_req_id: "ctx" }, { type: "ready" }]);

  await service._receiveMessages();

  expect(records).toContainEqual(["WARNING", "Gradium warning: unused json_config keys: tmep"]);
  expect(service.pushError).not.toHaveBeenCalled();
  expect(service.pushFrame).not.toHaveBeenCalled();
});
