// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_fal_stt.py

/**
 * Tests for the HTTP session lifecycle of FalSTTService.
 *
 * Porting notes:
 * - DIVERGENCE: upstream's `aiohttp_session` is an optional `fetch` here and
 *   there is no session to own or close. `patch.object(aiohttp, "ClientSession",
 *   ...)` becomes a patched `globalThis.fetch` (the default the service uses),
 *   and `FakeSession.post` a recording `fetch`. The `session.closed`
 *   assertions have no equivalent and are dropped; what remains is which
 *   `fetch` carried each request and that `cleanup()` leaves later requests
 *   working.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type Frame, TranscriptionFrame } from "@pipedog/core/frames/frames";
import { FalSTTService } from "../src/stt.ts";

function makeFetch(requests: string[]): typeof fetch {
  return (async (input: any) => {
    requests.push(typeof input === "string" ? input : (input.url ?? String(input)));
    return new Response(JSON.stringify({ text: "hello there" }), { status: 200 });
  }) as typeof fetch;
}

async function transcribe(service: FalSTTService): Promise<Frame[]> {
  const frames: Frame[] = [];
  for await (const frame of service.runStt(new Uint8Array(320))) {
    if (frame !== null) {
      frames.push(frame);
    }
  }
  return frames;
}

describe("test_fal_stt", () => {
  const originalFetch = globalThis.fetch;
  let globalRequests: string[];

  beforeEach(() => {
    globalRequests = [];
    globalThis.fetch = makeFetch(globalRequests);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("test_cleanup_closes_the_session_the_service_created", async () => {
    const service = new FalSTTService({ apiKey: "test-key" });

    const frames = await transcribe(service);

    expect(frames.some((frame) => frame instanceof TranscriptionFrame)).toBe(true);
    expect(globalRequests.length).toBe(1);

    await service.cleanup();

    // A later request still works after cleanup.
    await transcribe(service);
    expect(globalRequests.length).toBe(2);
  });

  test("test_cleanup_leaves_a_caller_provided_session_open", async () => {
    const requests: string[] = [];
    const service = new FalSTTService({ apiKey: "test-key", fetch: makeFetch(requests) });

    await transcribe(service);
    await service.cleanup();
    await transcribe(service);

    expect(requests.length).toBe(2);
    expect(globalRequests).toEqual([]);
  });

  test("test_cleanup_without_a_request_is_harmless", async () => {
    const service = new FalSTTService({ apiKey: "test-key" });

    await service.cleanup();

    expect(globalRequests).toEqual([]);
  });
});
