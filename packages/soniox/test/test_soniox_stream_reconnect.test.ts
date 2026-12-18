// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_soniox_stream_reconnect.py

/**
 * Tests for the Soniox stream reconnect tracker and websocket.
 *
 * Porting notes:
 * - `transport.abort()` upstream is `abort()` on the fake connection.
 * - `pytest.mark.parametrize` becomes `test.each`.
 * - Python's `ConnectionError` is `SonioxReconnectError`.
 */

import { describe, expect, test } from "bun:test";
import { Queue, TimeoutError, waitFor } from "@pipedog/asyncio";
import {
  ConnectionClosedError,
  ConnectionClosedOK,
  State,
} from "@pipedog/core/services/websocket_service";
import {
  SonioxReconnectError,
  SonioxReconnectRefusedError,
  SonioxReconnectTracker,
  SonioxWebSocket,
} from "../src/stream_reconnect.ts";

type Dict = Record<string, any>;

const RECONNECT_OFFER = {
  type: "reconnect",
  reconnect_url: "wss://soniox/r",
  reconnect_token: "t1",
};

class Clock {
  now = 0.0;

  call = (): number => this.now;
}

function trackerWithOffer(clock?: Clock): SonioxReconnectTracker {
  const tracker = new SonioxReconnectTracker({ clock: (clock ?? new Clock()).call });
  expect(tracker.handleServerMessage(RECONNECT_OFFER)).toBeTruthy();
  return tracker;
}

function pong(ping: string): Dict {
  return { type: "pong", id: JSON.parse(ping).id };
}

describe("tracker", () => {
  test("test_can_reconnect_once_soniox_offers_a_reconnect", () => {
    const tracker = new SonioxReconnectTracker();
    expect(tracker.canReconnect).toBe(false);

    tracker.handleServerMessage(RECONNECT_OFFER);

    expect(tracker.canReconnect).toBe(true);
    expect(tracker.reconnectUrl).toBe("wss://soniox/r");
  });

  test("test_a_response_before_any_offer_disables_reconnect", () => {
    const tracker = new SonioxReconnectTracker();
    tracker.trackSent(new TextEncoder().encode("audio"));

    expect(tracker.handleServerMessage({ tokens: [] })).toBe(false);
    tracker.trackSent(new TextEncoder().encode("audio"));

    expect(tracker.canReconnect).toBe(false);
    expect(tracker.unacknowledgedAfter(0)).toEqual([]);
  });

  test("test_a_seq_response_before_any_offer_disables_reconnect", () => {
    const tracker = new SonioxReconnectTracker();

    tracker.handleServerMessage({ tokens: [], seq: 1 });
    tracker.trackSent(b("audio"));

    expect(tracker.unacknowledgedAfter(0)).toEqual([]);
  });

  test.each([
    [{ tokens: [], error_code: 408, error_type: "request_timeout", seq: 2 }],
    [{ tokens: [], finished: true, seq: 2 }],
  ])("test_an_ended_stream_cannot_be_reconnected %#", (response) => {
    const tracker = trackerWithOffer();

    expect(tracker.handleServerMessage(response)).toBe(false);

    expect(tracker.canReconnect).toBe(false);
  });

  test("test_a_refused_reconnect_disables_reconnect", () => {
    const tracker = trackerWithOffer();

    expect(() =>
      tracker.handleReconnectReply({ tokens: [], error_type: "reconnect_failed" }),
    ).toThrow(SonioxReconnectRefusedError);

    expect(tracker.canReconnect).toBe(false);
  });

  test("test_sent_messages_are_numbered_from_one_in_send_order", () => {
    const tracker = trackerWithOffer();

    for (const message of [b("a"), '{"type": "finalize"}', b("b")]) {
      tracker.trackSent(message);
    }

    expect(tracker.unacknowledgedAfter(1)).toEqual([
      [2, '{"type": "finalize"}'],
      [3, b("b")],
    ]);
  });

  test("test_a_pong_acknowledges_the_messages_sent_before_its_ping", () => {
    const tracker = trackerWithOffer();
    tracker.trackSent(b("a"));
    tracker.trackSent(b("b"));
    const ping = tracker.createPing();
    tracker.trackSent(b("c"));

    expect(tracker.handleServerMessage(pong(ping))).toBeTruthy();

    expect(tracker.unacknowledgedAfter(0)).toEqual([[3, b("c")]]);
  });

  test("test_a_pong_also_answers_earlier_pings", () => {
    const clock = new Clock();
    const tracker = trackerWithOffer(clock);
    tracker.createPing();
    clock.now = 1;
    const later = tracker.createPing();

    tracker.handleServerMessage(pong(later));
    clock.now = 10;

    expect(tracker.isPongOverdue(5)).toBe(false);
  });

  test("test_pong_is_overdue_after_the_timeout", () => {
    const clock = new Clock();
    const tracker = trackerWithOffer(clock);
    tracker.createPing();

    clock.now = 4.9;
    expect(tracker.isPongOverdue(5)).toBe(false);
    clock.now = 5;
    expect(tracker.isPongOverdue(5)).toBe(true);
  });

  test("test_reconnect_request_carries_the_newest_token_and_last_seq", () => {
    const tracker = trackerWithOffer();
    tracker.handleServerMessage({ tokens: [], seq: 7 });

    expect(JSON.parse(tracker.createReconnectRequest())).toEqual({
      type: "reconnect",
      reconnect_token: "t1",
      last_seq: 7,
    });
  });

  test("test_reconnect_reply_acknowledges_received_messages_and_updates_the_token", () => {
    const tracker = trackerWithOffer();
    for (const message of [b("a"), b("b"), b("c")]) {
      tracker.trackSent(message);
    }

    const receivedCount = tracker.handleReconnectReply({
      type: "reconnected",
      reconnect_token: "t2",
      last_request: 2,
    });

    expect(receivedCount).toBe(2);
    expect(tracker.unacknowledgedAfter(0)).toEqual([[3, b("c")]]);
    expect(JSON.parse(tracker.createReconnectRequest()).reconnect_token).toBe("t2");
  });

  test("test_reconnect_reply_clears_pending_pings", () => {
    const clock = new Clock();
    const tracker = trackerWithOffer(clock);
    tracker.createPing();

    tracker.handleReconnectReply({
      type: "reconnected",
      reconnect_token: "t2",
      last_request: 0,
    });
    clock.now = 10;

    expect(tracker.isPongOverdue(5)).toBe(false);
  });

  test.each([
    [{ error_type: "reconnect_failed", error_code: 400 }, SonioxReconnectRefusedError],
    [{ error_type: "service_unavailable", error_code: 503 }, SonioxReconnectError],
  ])("test_failed_reconnect_reply_raises %#", (reply, error) => {
    const tracker = trackerWithOffer();

    expect(() => tracker.handleReconnectReply({ tokens: [], ...reply })).toThrow(error);
  });

  test("test_reconnect_is_disabled_after_the_window_expires", () => {
    const clock = new Clock();
    const tracker = trackerWithOffer(clock);
    tracker.trackSent(b("a"));
    tracker.markDisconnected();

    clock.now = 20;
    expect(tracker.canReconnect).toBe(true);
    clock.now = 20.1;
    tracker.trackSent(b("b"));

    expect(tracker.canReconnect).toBe(false);
    expect(tracker.unacknowledgedAfter(0)).toEqual([]);
  });

  test("test_reconnect_window_starts_at_the_first_disconnect", () => {
    const clock = new Clock();
    const tracker = trackerWithOffer(clock);
    tracker.markDisconnected();
    clock.now = 15;
    tracker.markDisconnected();
    clock.now = 21;

    expect(tracker.canReconnect).toBe(false);
  });

  test("test_the_reconnect_window_stays_open_until_the_reconnect_completes", () => {
    const clock = new Clock();
    const tracker = trackerWithOffer(clock);
    tracker.markDisconnected();
    tracker.handleReconnectReply({
      type: "reconnected",
      reconnect_token: "t2",
      last_request: 0,
    });

    clock.now = 21;
    expect(tracker.canReconnect).toBe(false);
  });

  test("test_a_completed_reconnect_ends_the_reconnect_window", () => {
    const clock = new Clock();
    const tracker = trackerWithOffer(clock);
    tracker.markDisconnected();
    tracker.markReconnected();

    clock.now = 21;
    expect(tracker.canReconnect).toBe(true);
  });
});

function b(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

const DROPPED = Symbol("dropped");
const CLOSED = Symbol("closed");

/** A websocket connection whose responses a test feeds, and that can drop. */
class FakeConnection {
  state: State = State.OPEN;
  sent: (string | Uint8Array)[] = [];
  #queue = new Queue<string | Uint8Array | symbol>();
  abortCalls = 0;

  constructor(...responses: (Dict | string)[]) {
    for (const response of responses) {
      this.feed(response);
    }
  }

  feed(response: Dict | string): void {
    this.#queue.putNowait(typeof response === "string" ? response : JSON.stringify(response));
  }

  drop = (): void => {
    if (this.state === State.OPEN) {
      this.state = State.CLOSED;
      this.#queue.putNowait(DROPPED);
    }
  };

  abort(): void {
    this.abortCalls += 1;
    this.drop();
  }

  async send(message: string | Uint8Array): Promise<void> {
    if (this.state !== State.OPEN) {
      throw new ConnectionClosedError(null, "");
    }
    this.sent.push(message);
  }

  async recv(): Promise<string | Uint8Array> {
    const message = await this.#queue.get();
    if (message === DROPPED) {
      this.#queue.putNowait(DROPPED);
      throw new ConnectionClosedError(null, "");
    }
    if (message === CLOSED) {
      this.#queue.putNowait(CLOSED);
      throw new ConnectionClosedOK(1000, "");
    }
    return message as string | Uint8Array;
  }

  async close(): Promise<void> {
    this.state = State.CLOSED;
    this.#queue.putNowait(CLOSED);
  }

  async ping(): Promise<unknown> {
    return undefined;
  }

  async waitClosed(): Promise<void> {}
}

function reconnected(lastRequest: number, token = "t2"): Dict {
  return { type: "reconnected", reconnect_token: token, last_request: lastRequest };
}

/** A stream on `first` that Soniox offered a reconnect, and its reconnect URLs. */
function sonioxWebsocket(
  first: FakeConnection,
  reconnects: (FakeConnection | Error)[],
  options: { pingInterval?: number; reconnectTimeout?: number; retryDelay?: number } = {},
): [SonioxWebSocket, string[]] {
  const urls: string[] = [];
  const remaining = [...reconnects];

  async function connect(url: string): Promise<any> {
    urls.push(url);
    const connection = remaining.shift();
    if (connection instanceof Error) {
      throw connection;
    }
    return connection;
  }

  first.feed(RECONNECT_OFFER);
  return [
    new SonioxWebSocket(first as any, connect, {
      pingInterval: options.pingInterval ?? 60,
      retryDelay: options.retryDelay ?? 0,
      reconnectTimeout: options.reconnectTimeout,
    }),
    urls,
  ];
}

async function recv(websocket: SonioxWebSocket): Promise<string | Uint8Array> {
  return await waitFor(websocket.recv(), 1);
}

async function recvNothing(websocket: SonioxWebSocket): Promise<void> {
  // Let the receive side take the pending reconnect offer.
  await expect(waitFor(websocket.recv(), 0.01)).rejects.toThrow(TimeoutError);
}

describe("websocket", () => {
  test("test_reconnect_messages_never_reach_the_caller", async () => {
    const first = new FakeConnection();
    const [websocket] = sonioxWebsocket(first, []);
    first.feed({ type: "pong", id: 1 });
    first.feed({ tokens: [], seq: 1 });

    expect(JSON.parse((await recv(websocket)) as string)).toEqual({ tokens: [], seq: 1 });
  });

  test("test_a_dropped_connection_reconnects_and_resends_the_missing_messages", async () => {
    const first = new FakeConnection();
    const second = new FakeConnection(reconnected(1));
    const [websocket, urls] = sonioxWebsocket(first, [second]);
    first.feed({ tokens: [], seq: 1 });
    expect(JSON.parse((await recv(websocket)) as string).seq).toBe(1);
    for (const message of [b("a"), b("b"), b("c")]) {
      await websocket.send(message);
    }

    first.drop();
    second.feed({ tokens: [], seq: 2 });

    expect(JSON.parse((await recv(websocket)) as string).seq).toBe(2);
    expect(urls).toEqual(["wss://soniox/r"]);
    const [request, ...resent] = second.sent;
    expect(JSON.parse(request as string)).toEqual({
      type: "reconnect",
      reconnect_token: "t1",
      last_seq: 1,
    });
    expect(resent).toEqual([b("b"), b("c")]);
  });

  test("test_messages_sent_while_reconnecting_follow_the_resent_ones", async () => {
    const first = new FakeConnection();
    const second = new FakeConnection(reconnected(0));
    const [websocket] = sonioxWebsocket(first, [second]);
    await websocket.send(b("a"));
    const originalSend = second.send.bind(second);

    second.send = async (message) => {
      await originalSend(message);
      if (typeof message !== "string" && new TextDecoder().decode(message) === "a") {
        await websocket.send(b("b"));
      }
    };

    first.drop();
    second.feed({ tokens: [] });
    await recv(websocket);

    expect(second.sent.slice(1)).toEqual([b("a"), b("b")]);
  });

  test("test_state_stays_open_while_a_dropped_connection_waits_to_reconnect", async () => {
    const first = new FakeConnection();
    const [websocket] = sonioxWebsocket(first, []);
    await recvNothing(websocket);

    first.drop();

    expect(websocket.state).toBe(State.OPEN);
    await websocket.send(b("kept"));
  });

  test("test_a_failed_reconnect_attempt_is_retried", async () => {
    const first = new FakeConnection();
    const second = new FakeConnection(reconnected(0));
    const [websocket, urls] = sonioxWebsocket(first, [new Error("unreachable"), second]);

    first.drop();
    second.feed({ tokens: [] });
    await recv(websocket);

    expect(urls).toEqual(["wss://soniox/r", "wss://soniox/r"]);
  });

  test("test_a_refused_reconnect_raises_the_drop_and_closes", async () => {
    const first = new FakeConnection();
    const refusing = new FakeConnection({
      tokens: [],
      error_code: 400,
      error_type: "reconnect_failed",
    });
    const [websocket] = sonioxWebsocket(first, [refusing]);

    first.drop();

    await expect(recv(websocket)).rejects.toThrow(ConnectionClosedError);
    expect(refusing.abortCalls).toBe(1);
    expect(websocket.state).toBe(State.CLOSED);
  });

  test("test_a_drop_after_the_stream_finished_is_not_reconnected", async () => {
    const first = new FakeConnection();
    const [websocket, urls] = sonioxWebsocket(first, []);
    first.feed({ tokens: [], finished: true, seq: 1 });
    await recv(websocket);

    first.drop();

    await expect(recv(websocket)).rejects.toThrow(ConnectionClosedError);
    expect(urls).toEqual([]);
  });

  test("test_a_late_pong_drops_the_connection_and_reconnects", async () => {
    const first = new FakeConnection();
    const second = new FakeConnection(reconnected(0));
    const [websocket, urls] = sonioxWebsocket(first, [second], {
      pingInterval: 0.01,
      reconnectTimeout: 0.02,
    });
    second.feed({ tokens: [] });

    await recv(websocket);

    expect(first.sent.some((message) => JSON.parse(message as string).type === "ping")).toBe(true);
    expect(first.state).toBe(State.CLOSED);
    expect(urls).toEqual(["wss://soniox/r"]);
  });

  test("test_iteration_stops_when_the_stream_is_closed", async () => {
    const first = new FakeConnection();
    const [websocket, urls] = sonioxWebsocket(first, []);
    first.feed({ tokens: [], seq: 1 });

    await websocket.close();
    const received: unknown[] = [];
    for await (const message of websocket) {
      received.push(message);
    }

    expect(websocket.state).toBe(State.CLOSED);
    expect(urls).toEqual([]);
    expect(received.length).toBe(1);
  });

  test("test_a_reconnect_that_drops_while_resending_still_ends_with_the_window", async () => {
    const clock = new Clock();
    const first = new FakeConnection(RECONNECT_OFFER);
    const second = new FakeConnection(reconnected(0));

    second.send = async (message) => {
      if (typeof message !== "string" && new TextDecoder().decode(message) === "a") {
        second.drop();
        throw new ConnectionClosedError(null, "");
      }
      second.sent.push(message);
    };
    const attempts = [second];

    async function connect(_url: string): Promise<any> {
      clock.now += 10;
      const connection = attempts.shift();
      if (connection === undefined) {
        throw new Error("unreachable");
      }
      return connection;
    }

    const websocket = new SonioxWebSocket(first as any, connect, {
      pingInterval: 60,
      retryDelay: 0,
      clock: clock.call,
    });
    await websocket.send(b("a"));

    first.drop();

    await expect(recv(websocket)).rejects.toThrow(ConnectionClosedError);
  });
});
