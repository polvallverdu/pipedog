// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_daily_rest_helper.py

/** Tests for the Daily REST helper. */

import { describe, expect, mock, test } from "bun:test";

import {
  DailyMeetingTokenParams,
  DailyMeetingTokenProperties,
  DailyRESTHelper,
} from "../src/utils";

const ROOM_URL = "https://example.daily.co/test-room";

type Props = Record<string, unknown>;

/** Return a fake fetch whose calls yield a 200 token response. */
function makeSession(token = "test-token") {
  return mock(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify({ token }), { status: 200 }),
  );
}

function makeHelper(session: ReturnType<typeof makeSession>): DailyRESTHelper {
  return new DailyRESTHelper({
    dailyApiKey: "key",
    fetch: session as unknown as typeof fetch,
  });
}

function bodyProperties(call: unknown[]): Props {
  const init = call[1] as RequestInit;
  return (JSON.parse(init.body as string) as { properties: Props }).properties;
}

/** Return the `properties` object from the JSON body posted to /meeting-tokens. */
function postedProperties(session: ReturnType<typeof makeSession>): Props {
  expect(session).toHaveBeenCalledTimes(1);
  const call = session.mock.calls[0] as unknown[];
  expect(String(call[0]).endsWith("/meeting-tokens")).toBe(true);
  return bodyProperties(call);
}

describe("test_daily_rest_helper", () => {
  test("test_get_token_default_leaves_eject_at_token_exp_unset", async () => {
    const session = makeSession();
    const helper = makeHelper(session);

    const token = await helper.getToken(ROOM_URL);

    expect(token).toBe("test-token");
    const properties = postedProperties(session);
    expect("eject_at_token_exp" in properties).toBe(false);
    expect(properties.room_name).toBe("test-room");
    expect(properties.is_owner).toBe(true);
    expect("exp" in properties).toBe(true);
  });

  test("test_get_token_eject_true_is_sent", async () => {
    const session = makeSession();
    const helper = makeHelper(session);

    await helper.getToken(ROOM_URL, { ejectAtTokenExp: true });

    expect(postedProperties(session).eject_at_token_exp).toBe(true);
  });

  test("test_get_token_eject_false_is_sent", async () => {
    const session = makeSession();
    const helper = makeHelper(session);

    await helper.getToken(ROOM_URL, { ejectAtTokenExp: false });

    expect(postedProperties(session).eject_at_token_exp).toBe(false);
  });

  test("test_get_token_keeps_eject_from_params_when_arg_unset", async () => {
    const session = makeSession();
    const helper = makeHelper(session);
    const params = new DailyMeetingTokenParams({
      properties: new DailyMeetingTokenProperties({ ejectAtTokenExp: true, userName: "bot" }),
    });

    await helper.getToken(ROOM_URL, { params });

    const properties = postedProperties(session);
    expect(properties.eject_at_token_exp).toBe(true);
    expect(properties.user_name).toBe("bot");
    expect(properties.room_name).toBe("test-room");
    expect(properties.is_owner).toBe(true);
    expect("exp" in properties).toBe(true);
  });

  test("test_get_token_default_sends_owner_and_one_hour_exp", async () => {
    const session = makeSession();
    const helper = makeHelper(session);

    const before = Date.now() / 1000;
    await helper.getToken(ROOM_URL);
    const after = Date.now() / 1000;

    const properties = postedProperties(session);
    expect(properties.is_owner).toBe(true);
    expect(properties.exp as number).toBeGreaterThanOrEqual(Math.trunc(before + 3600));
    expect(properties.exp as number).toBeLessThanOrEqual(Math.trunc(after + 3600));
  });

  test("test_get_token_keeps_exp_from_params", async () => {
    const session = makeSession();
    const helper = makeHelper(session);
    const params = new DailyMeetingTokenParams({
      properties: new DailyMeetingTokenProperties({ exp: 1234567890 }),
    });

    await helper.getToken(ROOM_URL, { expiryTime: 60, params });

    expect(postedProperties(session).exp).toBe(1234567890);
  });

  test("test_get_token_uses_expiry_time_when_params_has_no_exp", async () => {
    const session = makeSession();
    const helper = makeHelper(session);
    const params = new DailyMeetingTokenParams({
      properties: new DailyMeetingTokenProperties({ userName: "bot" }),
    });

    const before = Date.now() / 1000;
    await helper.getToken(ROOM_URL, { expiryTime: 60, params });
    const after = Date.now() / 1000;

    const exp = postedProperties(session).exp as number;
    expect(exp).toBeGreaterThanOrEqual(Math.trunc(before + 60));
    expect(exp).toBeLessThanOrEqual(Math.trunc(after + 60));
  });

  test("test_get_token_keeps_is_owner_from_params", async () => {
    const session = makeSession();
    const helper = makeHelper(session);
    const params = new DailyMeetingTokenParams({
      properties: new DailyMeetingTokenProperties({ isOwner: false }),
    });

    await helper.getToken(ROOM_URL, { owner: true, params });

    expect(postedProperties(session).is_owner).toBe(false);
  });

  test("test_get_token_uses_owner_when_params_has_no_is_owner", async () => {
    const session = makeSession();
    const helper = makeHelper(session);
    const params = new DailyMeetingTokenParams({
      properties: new DailyMeetingTokenProperties({ userName: "bot" }),
    });

    await helper.getToken(ROOM_URL, { owner: false, params });

    expect(postedProperties(session).is_owner).toBe(false);
  });

  test("test_get_token_does_not_change_the_params_it_is_given", async () => {
    const session = makeSession();
    const helper = makeHelper(session);
    const params = new DailyMeetingTokenParams({
      properties: new DailyMeetingTokenProperties({ userName: "bot" }),
    });

    await helper.getToken(ROOM_URL, { ejectAtTokenExp: true, params });

    expect(params.properties.modelDump()).toEqual({ user_name: "bot" });
  });

  test("test_get_token_reusing_params_takes_each_calls_arguments", async () => {
    const session = makeSession();
    const helper = makeHelper(session);
    const params = new DailyMeetingTokenParams({
      properties: new DailyMeetingTokenProperties({ userName: "bot" }),
    });

    await helper.getToken(ROOM_URL, { expiryTime: 60, owner: true, params });
    const before = Math.trunc(Date.now() / 1000);
    await helper.getToken(ROOM_URL, { expiryTime: 7200, owner: false, params });

    const [first, second] = session.mock.calls.map((c) => bodyProperties(c as unknown[]));
    expect(first?.is_owner).toBe(true);
    expect(second?.is_owner).toBe(false);
    expect(second?.exp as number).toBeGreaterThanOrEqual(before + 7200);
    expect("eject_at_token_exp" in (second as Props)).toBe(false);
  });
});
