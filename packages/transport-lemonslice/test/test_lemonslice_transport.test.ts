// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_lemonslice_transport.py

/**
 * Tests for the LemonSlice transport.
 *
 * Porting notes:
 * - `frame_processor_setup` (tests/frame_processor_helpers.py) is ported
 *   locally.
 * - Upstream monkeypatches the module's `DailyTransportClient` and the
 *   client's `_initialize` / `_api`. ES module bindings and `#` privates can't
 *   be patched, so `DailyTransportClient` is replaced with `mock.module`, and
 *   the API is faked through the `session` (fetch) option: it answers the
 *   create-session request and records / fails the end-session (control URL)
 *   requests. `_initialize` then runs for real.
 */

import { afterAll, describe, expect, mock, test } from "bun:test";
import { gather } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import { StartFrame } from "@pipedog/core/frames/frames";
import {
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import * as realDaily from "@pipedog/transport-daily/transport";

const CONTROL_URL = "https://example.com/control";

/** Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`. */
function frameProcessorSetup(
  taskManager: TaskManager,
  options: Partial<FrameProcessorSetupOptions> = {},
): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    ...options,
    taskManager,
  });
}

const calls: string[] = [];
const daily = {
  setup: mock(async (..._args: any[]) => {}),
  join: mock(async () => {}),
  leave: mock(async () => {
    calls.push("leave");
  }),
  cleanup: mock(async () => {}),
};

mock.module("@pipedog/transport-daily/transport", () => ({
  ...realDaily,
  DailyTransportClient: function DailyTransportClient() {
    return daily;
  },
}));
const { LemonSliceCallbacks, LemonSliceNewSessionRequest, LemonSliceTransportClient } =
  await import("../src/transport.ts");

afterAll(() => {
  mock.restore();
});

/** Set up and start a client the way an input and an output transport do. */
async function startSharedClient() {
  calls.length = 0;
  for (const m of [daily.setup, daily.join, daily.leave, daily.cleanup]) m.mockClear();

  // What the fake API does with each end-session request, in order.
  const endSessionOutcomes: (Error | null)[] = [];
  let endSessionCalls = 0;
  const session = (async (url: string | URL | Request, _init?: RequestInit) => {
    if (String(url) === CONTROL_URL) {
      endSessionCalls++;
      calls.push("end_session");
      const outcome = endSessionOutcomes.shift() ?? null;
      if (outcome) throw outcome;
      return new Response("{}", { status: 200 });
    }
    return Response.json({
      session_id: "session-1",
      control_url: CONTROL_URL,
      room_url: "https://example.daily.co/room",
    });
  }) as typeof fetch;

  const client = new LemonSliceTransportClient({
    botName: "Pipecat",
    callbacks: new LemonSliceCallbacks({
      onParticipantJoined: async () => {},
      onParticipantLeft: async () => {},
    }),
    apiKey: "test-key",
    sessionRequest: new LemonSliceNewSessionRequest({ agentId: "agent" }),
    session,
  });

  const setup = frameProcessorSetup(new TaskManager());
  await gather(client.setup(setup), client.setup(setup));
  await client.start(new StartFrame());
  await client.start(new StartFrame());
  return { client, endSessionOutcomes, endSessionCalls: () => endSessionCalls };
}

describe("lemonslice transport", () => {
  test("test_the_session_outlives_the_first_transport_to_stop", async () => {
    // The input and output transports share one client, and both start it.
    //
    // The input transport stops first, while the output still has audio to
    // flush, so leaving the room and then ending the session wait for the
    // output too.
    const { client } = await startSharedClient();

    await client.stop();
    expect(calls).toEqual([]);

    await client.stop();
    expect(calls).toEqual(["leave", "end_session"]);
  });

  test("test_a_session_that_fails_to_end_is_ended_at_cleanup", async () => {
    // stop() logs a failure to end the session instead of raising; cleanup()
    // tries again.
    const { client, endSessionOutcomes, endSessionCalls } = await startSharedClient();
    endSessionOutcomes.push(new Error("unavailable"), null);

    await client.stop();
    await client.stop();
    await gather(client.cleanup(), client.cleanup());
    expect(endSessionCalls()).toBe(2);
  });
});
