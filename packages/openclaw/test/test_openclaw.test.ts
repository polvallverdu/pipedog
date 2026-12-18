// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_openclaw.py

/**
 * Tests for OpenClaw Gateway support.
 *
 * - `FakeGateway` (`openclaw_fake_gateway.ts`) is served by `Bun.serve` instead of `websockets`.
 * - `_connect` wraps the client's `_websocketConnect` (the service's websocket opener) in place
 *   of patching `websocket_service.websocket_connect`.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createTask, sleep, waitFor } from "@pipedog/asyncio";
import { ErrorFrame } from "@pipedog/core/frames/frames";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import {
  collectResult,
  OpenClawError,
  type OpenClawEvent,
  OpenClawGatewayClient,
  type OpenClawRun,
} from "../src/client.ts";
import {
  OpenClawAbortFrame,
  OpenClawEndFrame,
  OpenClawSendFrame,
  OpenClawStartedFrame,
  OpenClawSteerFrame,
  OpenClawTextFrame,
} from "../src/frames.ts";
import { OpenClawGatewayService } from "../src/gateway.ts";
import { FakeGateway } from "./openclaw_fake_gateway.ts";

type Dict = Record<string, any>;

/** Raised by `next` when the stream has ended, as `StopAsyncIteration` is in Python. */
class StopAsyncIteration extends Error {}

/** Connect `client`, and return the websocket it opened. */
async function connect(client: OpenClawGatewayClient): Promise<any> {
  const opened: any[] = [];
  const c = client as any;
  const websocketConnect = c._websocketConnect;
  c._websocketConnect = async (...args: any[]) => {
    opened.push(await websocketConnect.apply(c, args));
    return opened[opened.length - 1];
  };
  try {
    await client.connect();
  } finally {
    c._websocketConnect = websocketConnect;
  }
  return opened[0];
}

describe("TestOpenClawGatewayClient", () => {
  let gateway: FakeGateway;
  let client: OpenClawGatewayClient;
  let cleanups: (() => Promise<void>)[];

  beforeEach(async () => {
    gateway = await new FakeGateway().start();
    client = new OpenClawGatewayClient({ url: gateway.url, token: "test-token" });
    cleanups = [];
  });

  afterEach(async () => {
    await client.disconnect();
    await gateway.stop();
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  const addAsyncCleanup = (fn: () => Promise<void>) => cleanups.push(fn);

  async function next(
    events: AsyncGenerator<OpenClawEvent>,
    timeout = 2.0,
  ): Promise<OpenClawEvent> {
    const result = await waitFor(() => events.next(), timeout);
    if (result.done) throw new StopAsyncIteration();
    return result.value;
  }

  async function eventually(predicate: () => boolean, timeout = 2.0): Promise<void> {
    const wait = async () => {
      while (!predicate()) {
        await sleep(0.01);
      }
    };
    await waitFor(() => wait(), timeout);
  }

  //
  // Handshake
  //

  test("test_handshake_answers_the_challenge", async () => {
    // The client connects by answering connect.challenge, not by asking.
    await client.connect();

    const params = gateway.params("connect");
    expect(params.minProtocol).toEqual(4);
    expect(params.maxProtocol).toEqual(4);
    expect(params.auth).toEqual({ token: "test-token" });
  });

  test("test_the_client_identifies_as_one_the_gateway_knows", async () => {
    // The Gateway validates the client id against a closed set.
    await client.connect();

    const info = gateway.params("connect").client;
    expect(info.id).toEqual("gateway-client");
    expect(info.mode).toEqual("backend");
    expect(info.displayName).toEqual("pipecat");
  });

  test("test_a_rejected_token_fails_the_connection", async () => {
    gateway.errors.connect = { code: "unauthorized", message: "bad token" };

    let caught: any = null;
    try {
      await client.connect();
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(OpenClawError);
    expect(caught.code).toEqual("unauthorized");
  });

  //
  // Runs
  //

  test("test_the_message_is_sent_verbatim", async () => {
    // The client adds no framing of its own to what the caller sends.
    await client.start("What changed in the parser?");

    const params = gateway.params("chat.send");
    expect(params.message).toEqual("What changed in the parser?");
    expect(params.sessionKey).toEqual("agent:main:main");
  });

  test("test_a_run_streams_deltas_and_completes", async () => {
    const run = await client.start("hello");
    const events = client.events(run);

    await gateway.chat(run.runId, "delta", "one ");
    await gateway.chat(run.runId, "delta", "two");
    await gateway.chat(run.runId, "final", "one two");

    expect((await next(events)).text).toEqual("one ");
    expect((await next(events)).text).toEqual("two");
    const completed = await next(events);
    expect(completed.kind).toEqual("completed");
    await expect(next(events)).rejects.toBeInstanceOf(StopAsyncIteration);
  });

  test("test_collect_result_folds_a_run_into_one_answer", async () => {
    const run = await client.start("hello");
    const collected = createTask(() => collectResult(client.events(run)));
    await sleep(0);

    await gateway.chat(run.runId, "delta", "partial");
    await gateway.chat(run.runId, "final", "the answer");

    const result = await waitFor(collected, 2);
    expect(result.summary).toEqual("the answer");
    expect(result.status).toEqual("completed");
  });

  test("test_an_error_state_fails_the_run", async () => {
    const run = await client.start("hello");
    const events = client.events(run);

    await gateway.chat(run.runId, "error", null, { errorMessage: "the model is unavailable" });

    const event = await next(events);
    expect(event.kind).toEqual("failed");
    expect(event.text).toEqual("the model is unavailable");
  });

  test("test_a_dropped_connection_fails_the_run", async () => {
    // A socket that dies mid-run ends the stream instead of hanging.
    const run = await client.start("hello");
    const events = client.events(run);

    await gateway.drop();

    const event = await next(events);
    expect(event.kind).toEqual("failed");
    expect(event.text).toContain("closed");
  });

  test("test_the_socket_comes_back_after_a_drop", async () => {
    // A run cannot survive the drop, but the connection under it can.
    let run = await client.start("hello");
    let events = client.events(run);

    await gateway.drop();
    expect((await next(events)).kind).toEqual("failed");
    await eventually(() => gateway.count("connect") === 2);

    run = await client.start("again");
    events = client.events(run);
    await gateway.chat(run.runId, "final", "back");
    expect((await next(events)).text).toEqual("back");
  });

  test("test_frames_arriving_before_the_run_id_is_known_are_not_lost", async () => {
    // The Gateway can name a run something other than our idempotency key.
    //
    // Frames carrying that id can arrive before the response that names it,
    // so they are held and replayed rather than dropped.
    gateway.runId = "gateway-chose-this";

    gateway.onRequest = async (frame: Dict) => {
      if (frame.method === "chat.send") {
        await gateway.chat("gateway-chose-this", "delta", "early");
      }
    };

    const run = await client.start("hello");
    expect(run.runId).toEqual("gateway-chose-this");

    const events = client.events(run);
    expect((await next(events)).text).toEqual("early");
  });

  //
  // Steering
  //

  test("test_steering_follows_the_replacement_run", async () => {
    // A steer aborts the live run and starts a new one carrying the follow-up.
    //
    // The old run's aborted frame can arrive after the steer. If the stream
    // still answered to it, the caller would be told their task was cancelled
    // while the replacement carried on unwatched.
    const run = await client.start("research NVFP4");
    const firstRunId = run.runId;
    const events = client.events(run);

    await client.steer(run, "actually, compare it to FP8");
    expect(run.runId).not.toEqual(firstRunId);
    expect(gateway.params("sessions.steer").message.startsWith("actually")).toBe(true);

    await gateway.chat(firstRunId, "aborted", "interrupted");
    await gateway.chat(run.runId, "delta", "comparing");
    await gateway.chat(run.runId, "final", "FP8 wins on throughput");

    expect((await next(events)).text).toEqual("comparing");
    const completed = await next(events);
    expect(completed.kind).toEqual("completed");
    expect(completed.text).toEqual("FP8 wins on throughput");
  });

  test("test_a_failed_steer_leaves_the_run_reachable", async () => {
    // The run keeps answering to its own ids when a steer does not land.
    //
    // The steer rekeys the run onto the replacement before asking for it. If
    // the request fails, the run the Gateway is still executing has to be
    // routable again, or its terminal event would arrive for nobody and the
    // stream would never end.
    const run = await client.start("research NVFP4");
    const firstRunId = run.runId;
    const events = client.events(run);
    gateway.errors["sessions.steer"] = { code: "busy", message: "session is busy" };

    await expect(client.steer(run, "actually, compare it to FP8")).rejects.toBeInstanceOf(
      OpenClawError,
    );
    expect(run.runId).toEqual(firstRunId);

    await gateway.chat(firstRunId, "final", "NVFP4 halves the footprint");
    const completed = await next(events);
    expect(completed.kind).toEqual("completed");
    expect(completed.text).toEqual("NVFP4 halves the footprint");
  });

  //
  // Aborting
  //

  test("test_abort_reports_that_a_run_was_stopped", async () => {
    const run = await client.start("hello");
    gateway.aborted = true;

    expect(await client.abort(run, "the user said stop")).toBe(true);
    expect(gateway.params("chat.abort").runId).toEqual(run.runId);
  });

  test("test_abort_reports_nothing_to_stop_rather_than_failing", async () => {
    // `aborted: false` is the routine race, not an error.
    //
    // The Gateway answers both a finished run and an unknown one this way.
    const run = await client.start("hello");
    gateway.aborted = false;

    expect(await client.abort(run)).toBe(false);
  });

  test("test_abort_works_after_the_stream_has_ended", async () => {
    // Cancellation reaches abort by way of the finished event stream.
    //
    // The connection outlives the run for exactly this reason: a request on a
    // socket whose reader has stopped never gets a reply.
    const run = await client.start("hello");
    const events = client.events(run);
    await gateway.chat(run.runId, "final", "done");
    await next(events);
    await expect(next(events)).rejects.toBeInstanceOf(StopAsyncIteration);

    gateway.aborted = false;
    expect(await waitFor(() => client.abort(run), 2)).toBe(false);
  });

  test("test_a_gateway_error_is_raised", async () => {
    gateway.errors["chat.send"] = { code: "busy", message: "session is busy" };

    let caught: any = null;
    try {
      await client.start("hello");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(OpenClawError);
    expect(caught.code).toEqual("busy");
    expect(String(caught.message)).toContain("session is busy");
  });

  test("test_one_connection_serves_every_run", async () => {
    // Runs reuse the connection instead of opening one each.
    for (let i = 0; i < 3; i++) {
      const run = await client.start("hello");
      const events = client.events(run);
      await gateway.chat(run.runId, "final", "done");
      await next(events);
    }

    expect(gateway.count("connect")).toEqual(1);
    expect(gateway.count("chat.send")).toEqual(3);
  });

  test("test_a_run_fails_when_the_reader_gives_up", async () => {
    // A client that will not reconnect still ends its runs.
    //
    // The receive loop stops without closing the socket itself when
    // reconnection is disabled, so the runs waiting on it are failed as the
    // loop exits rather than left waiting for events that cannot arrive.
    const other = new OpenClawGatewayClient({ url: gateway.url, reconnectOnError: false });
    addAsyncCleanup(() => other.disconnect());
    const run = await other.start("hello");
    const events = other.events(run);

    await gateway.drop();

    expect((await next(events)).kind).toEqual("failed");
  });

  test("test_the_connection_comes_back_after_the_reader_gives_up", async () => {
    // The dead reader is not left in place, so the next run reconnects.
    const other = new OpenClawGatewayClient({ url: gateway.url, reconnectOnError: false });
    addAsyncCleanup(() => other.disconnect());
    let run: OpenClawRun = await other.start("hello");
    let events = other.events(run);
    await gateway.drop();
    await next(events);

    run = await waitFor(() => other.start("again"), 2);
    events = other.events(run);
    await gateway.chat(run.runId, "final", "back");
    expect((await next(events)).text).toEqual("back");
  });

  test("test_websocket_settings_apply_to_the_connection", async () => {
    // The websocket timeouts passed to the client bound its socket.
    const other = new OpenClawGatewayClient({
      url: gateway.url,
      token: "test-token",
      wsCloseTimeout: 0.5,
      wsSendTimeout: 1.5,
    });
    addAsyncCleanup(() => other.disconnect());
    const websocket = await connect(other);

    expect(websocket.closeTimeout).toEqual(0.5);
    expect(websocket.sendTimeout).toEqual(1.5);
  });

  test("test_a_request_that_never_leaves_is_not_left_waiting", async () => {
    // A send that fails settles the request instead of stranding it.
    const send = async (_: unknown) => {
      throw new Error("the socket is gone");
    };

    const websocket = await connect(client);
    websocket.send = send;

    await expect(waitFor(() => client.start("hello"), 2)).rejects.toThrow("the socket is gone");
  });
});

describe("TestOpenClawGatewayService", () => {
  let gateway: FakeGateway;
  let processor: OpenClawGatewayService;

  beforeEach(async () => {
    gateway = await new FakeGateway().start();
    processor = new OpenClawGatewayService({ url: gateway.url, token: "test-token" });
  });

  afterEach(async () => {
    await gateway.stop();
  });

  /** Answer the gateway's requests by pushing chat frames. */
  function stream(handler: (method: string | undefined, params: Dict) => Promise<void>) {
    gateway.onRequest = async (request: Dict) => {
      await handler(request.method, request.params ?? {});
    };
  }

  test("test_a_run_becomes_frames", async () => {
    stream(async (method, params) => {
      if (method === "chat.send") {
        const runId = params.idempotencyKey;
        await gateway.chat(runId, "delta", "one ");
        await gateway.chat(runId, "delta", "two");
        await gateway.chat(runId, "final", "one two");
      }
    });

    const [received] = await runTest(processor, {
      framesToSend: [new OpenClawSendFrame({ message: "hello" }), new SleepFrame()],
      expectedDownFrames: [
        OpenClawStartedFrame,
        OpenClawTextFrame,
        OpenClawTextFrame,
        OpenClawEndFrame,
      ],
    });
    expect(gateway.params("chat.send").message).toEqual("hello");
    const last = received[received.length - 1] as OpenClawEndFrame;
    expect(last.status).toEqual("completed");
    expect(last.text).toEqual("one two");
  });

  test("test_an_abort_ends_the_run_as_cancelled", async () => {
    stream(async (method, params) => {
      if (method === "chat.send") {
        await gateway.chat(params.idempotencyKey, "delta", "thinking");
      } else if (method === "chat.abort") {
        await gateway.chat(params.runId, "aborted", "stopped");
      }
    });

    const [received] = await runTest(processor, {
      framesToSend: [
        new OpenClawSendFrame({ message: "hello" }),
        new SleepFrame(),
        new OpenClawAbortFrame({ reason: "the user said stop" }),
        new SleepFrame(),
      ],
      expectedDownFrames: [OpenClawStartedFrame, OpenClawTextFrame, OpenClawEndFrame],
    });
    expect((received[received.length - 1] as OpenClawEndFrame).status).toEqual("cancelled");
  });

  test("test_a_steer_keeps_streaming_the_same_run", async () => {
    // Steering starts a new run on the Gateway, and one stream downstream.
    stream(async (method, params) => {
      if (method === "chat.send") {
        await gateway.chat(params.idempotencyKey, "delta", "researching");
      } else if (method === "sessions.steer") {
        const runId = params.idempotencyKey;
        await gateway.chat(runId, "delta", "comparing");
        await gateway.chat(runId, "final", "FP8 wins on throughput");
      }
    });

    const [received] = await runTest(processor, {
      framesToSend: [
        new OpenClawSendFrame({ message: "research NVFP4" }),
        new SleepFrame(),
        new OpenClawSteerFrame({ message: "compare it to FP8" }),
        new SleepFrame(),
      ],
      expectedDownFrames: [
        OpenClawStartedFrame,
        OpenClawTextFrame,
        OpenClawTextFrame,
        OpenClawEndFrame,
      ],
    });
    expect((received[received.length - 1] as OpenClawEndFrame).text).toEqual(
      "FP8 wins on throughput",
    );
  });

  test("test_a_second_run_ends_the_first_one", async () => {
    // A session runs one turn at a time, so every start frame gets an end.
    stream(async (method, params) => {
      if (method === "chat.send" && params.message === "second") {
        await gateway.chat(params.idempotencyKey, "final", "done");
      }
    });

    await runTest(processor, {
      framesToSend: [
        new OpenClawSendFrame({ message: "first" }),
        new SleepFrame(),
        new OpenClawSendFrame({ message: "second" }),
        new SleepFrame(),
      ],
      expectedDownFrames: [
        OpenClawStartedFrame,
        OpenClawEndFrame,
        OpenClawStartedFrame,
        OpenClawEndFrame,
      ],
    });
  });

  test("test_a_steer_after_the_run_finished_is_ignored", async () => {
    // A finished run is not steered.
    //
    // Steering a run the Gateway has already completed would start a
    // replacement with nothing streaming it, so its output would never
    // reach the pipeline.
    stream(async (method, params) => {
      if (method === "chat.send") {
        await gateway.chat(params.idempotencyKey, "final", "done");
      }
    });

    await runTest(processor, {
      framesToSend: [
        new OpenClawSendFrame({ message: "hello" }),
        new SleepFrame(),
        new OpenClawSteerFrame({ message: "actually, do this instead" }),
        new SleepFrame(),
      ],
      expectedDownFrames: [OpenClawStartedFrame, OpenClawEndFrame],
    });
    expect(gateway.count("sessions.steer")).toEqual(0);
  });

  test("test_a_failed_run_is_reported_upstream", async () => {
    // A run the Gateway gave up on ends the stream and raises an error.
    stream(async (method, params) => {
      if (method === "chat.send") {
        await gateway.chat(params.idempotencyKey, "error", null, {
          errorMessage: "the model is unavailable",
        });
      }
    });

    const [received] = await runTest(processor, {
      framesToSend: [new OpenClawSendFrame({ message: "hello" }), new SleepFrame()],
      expectedDownFrames: [OpenClawStartedFrame, OpenClawEndFrame],
      expectedUpFrames: [ErrorFrame],
    });
    const last = received[received.length - 1] as OpenClawEndFrame;
    expect(last.status).toEqual("failed");
    expect(last.text).toContain("the model is unavailable");
  });

  test("test_an_unreachable_gateway_is_reported_upstream", async () => {
    await gateway.stop();

    await runTest(new OpenClawGatewayService({ url: gateway.url, connectTimeout: 1.0 }), {
      framesToSend: [new SleepFrame()],
      expectedDownFrames: [],
      expectedUpFrames: [ErrorFrame],
    });
  });
});
