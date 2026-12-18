// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_daily_sip_clients.py

/** Tests for the Daily SIP client REST helpers. */

import { describe, expect, test } from "bun:test";

import { DailyRESTHelper, DailySIPClientParams } from "../src/utils";

const API_URL = "https://api.daily.co/v1";

const CLIENT_RESPONSE = {
  username: "support.1",
  domain: "mydomain.sip-us.daily.co",
  sip_uri: "sip:support.1@mydomain.sip-us.daily.co",
  expires_at: null,
};

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  json: unknown;
}

/**
 * Records requests and plays back a canned response (fetch-style).
 * DIVERGENCE: upstream passes `params=` to aiohttp; here query params are part of the URL.
 */
class FakeSession {
  requests: RecordedRequest[] = [];
  fetch: typeof fetch;

  constructor(status = 200, payload: unknown = null, text = "") {
    this.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      this.requests.push({
        method: init?.method ?? "GET",
        url: String(url),
        headers: (init?.headers ?? {}) as Record<string, string>,
        json: init?.body !== undefined ? JSON.parse(init.body as string) : undefined,
      });
      return new Response(payload !== null ? JSON.stringify(payload) : text, { status });
    }) as typeof fetch;
  }
}

function makeHelper(options: {
  status?: number;
  payload?: unknown;
  text?: string;
}): [DailyRESTHelper, FakeSession] {
  const session = new FakeSession(options.status, options.payload ?? null, options.text);
  const helper = new DailyRESTHelper({
    dailyApiKey: "test-key",
    dailyApiUrl: API_URL,
    fetch: session.fetch,
  });
  return [helper, session];
}

describe("TestCreateSIPClient", () => {
  test("test_create_returns_password", async () => {
    const payload = { ...CLIENT_RESPONSE, password: "s3cretpass12" };
    const [helper, session] = makeHelper({ payload });

    const client = await helper.createSipClient(
      new DailySIPClientParams({ username: "support.1" }),
    );

    const request = session.requests[0];
    expect(request.method).toBe("POST");
    expect(request.url).toBe(`${API_URL}/sip-clients`);
    // Content-Type is set explicitly by the helper (aiohttp's json= does it upstream).
    expect(request.headers).toEqual({
      Authorization: "Bearer test-key",
      "Content-Type": "application/json",
    });
    // Unset optionals must not reach the wire.
    expect(request.json).toEqual({ username: "support.1" });
    expect(client.password).toBe("s3cretpass12");
    expect(client.sipUri).toBe("sip:support.1@mydomain.sip-us.daily.co");
  });

  test("test_create_sends_password_and_ttl", async () => {
    const payload = { ...CLIENT_RESPONSE, password: "chosenpass12" };
    const [helper, session] = makeHelper({ payload });

    await helper.createSipClient(
      new DailySIPClientParams({
        username: "support.1",
        password: "chosenpass12",
        expiresInSeconds: 3600,
      }),
    );

    expect(session.requests[0].json).toEqual({
      username: "support.1",
      password: "chosenpass12",
      expires_in_seconds: 3600,
    });
  });

  test("test_create_error_surfaces_body_text", async () => {
    const [helper] = makeHelper({ status: 403, text: "SIP client limit reached" });

    const err = await helper
      .createSipClient(new DailySIPClientParams({ username: "support.1" }))
      .then(
        () => null,
        (e: Error) => e,
      );

    expect(err).toBeInstanceOf(Error);
    expect(String(err?.message)).toContain("403");
    expect(String(err?.message)).toContain("SIP client limit reached");
  });
});

describe("TestGetAndListSIPClients", () => {
  test("test_get_has_no_password", async () => {
    const [helper, session] = makeHelper({ payload: CLIENT_RESPONSE });

    const client = await helper.getSipClient("support.1");

    const request = session.requests[0];
    expect(request.method).toBe("GET");
    expect(request.url).toBe(`${API_URL}/sip-clients/support.1`);
    expect(client.password).toBeNull();
  });

  test("test_get_missing_raises", async () => {
    const [helper] = makeHelper({ status: 404, text: "not found" });

    await expect(helper.getSipClient("ghost")).rejects.toThrow("404");
  });

  test("test_list_returns_page", async () => {
    const payload = { sip_clients: [CLIENT_RESPONSE], total: 1, limit: 50, offset: 0 };
    const [helper, session] = makeHelper({ payload });

    const page = await helper.listSipClients();

    // No query params (upstream: params == {}).
    expect(session.requests[0].url).toBe(`${API_URL}/sip-clients`);
    expect(page.total).toBe(1);
    expect(page.sipClients[0].username).toBe("support.1");
    expect(page.sipClients[0].password).toBeNull();
  });

  test("test_list_passes_pagination", async () => {
    const payload = { sip_clients: [], total: 0, limit: 10, offset: 20 };
    const [helper, session] = makeHelper({ payload });

    await helper.listSipClients({ limit: 10, offset: 20 });

    const url = new URL(session.requests[0].url);
    expect(Object.fromEntries(url.searchParams)).toEqual({ limit: "10", offset: "20" });
  });
});

describe("TestDeleteSIPClient", () => {
  test("test_delete_ok", async () => {
    const [helper, session] = makeHelper({ payload: { status: "ok" } });

    expect(await helper.deleteSipClient("support.1")).toBe(true);
    const request = session.requests[0];
    expect(request.method).toBe("DELETE");
    expect(request.url).toBe(`${API_URL}/sip-clients/support.1`);
  });

  test("test_delete_tolerates_404", async () => {
    const [helper] = makeHelper({ status: 404, text: "not found" });

    expect(await helper.deleteSipClient("ghost")).toBe(true);
  });

  test("test_delete_other_error_raises", async () => {
    const [helper] = makeHelper({ status: 500, text: "boom" });

    await expect(helper.deleteSipClient("support.1")).rejects.toThrow("500");
  });
});

describe("TestRotateSIPClientPassword", () => {
  test("test_rotate_returns_new_password", async () => {
    const payload = { ...CLIENT_RESPONSE, password: "newpass12345" };
    const [helper, session] = makeHelper({ payload });

    const client = await helper.rotateSipClientPassword("support.1");

    const request = session.requests[0];
    expect(request.url).toBe(`${API_URL}/sip-clients/support.1/rotate`);
    expect(request.json).toEqual({});
    expect(client.password).toBe("newpass12345");
  });

  test("test_rotate_sends_chosen_password", async () => {
    const payload = { ...CLIENT_RESPONSE, password: "chosenpass12" };
    const [helper, session] = makeHelper({ payload });

    await helper.rotateSipClientPassword("support.1", "chosenpass12");

    expect(session.requests[0].json).toEqual({ password: "chosenpass12" });
  });

  test("test_rotate_missing_raises", async () => {
    const [helper] = makeHelper({ status: 404, text: "not found" });

    await expect(helper.rotateSipClientPassword("ghost")).rejects.toThrow("404");
  });
});
