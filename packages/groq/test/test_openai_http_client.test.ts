// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_openai_http_client.py

/**
 * Unit tests for custom http_client support in OpenAI TTS and Whisper-based STT
 * services.
 *
 * Porting notes:
 * - `http_client` (an httpx client) is `httpClient`, a custom `fetch` that the
 *   OpenAI JS SDK stores as `client.fetch`. `assertIs(service._client._client,
 *   http_client)` → `expect(service._client.fetch).toBe(httpClient)`.
 * - DIVERGENCE: `fetch` has no timeout object, so the `timeout` assertions
 *   (`request.extensions["timeout"]`) are dropped. The tests instead check which
 *   `fetch` sent the request. `patch.object(ASYNC_CLIENT, "send")` becomes a
 *   recording `fetch` (the custom client) or a patched `globalThis.fetch` (the
 *   SDK default).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { OpenAISTTService } from "@pipedog/openai/stt";
import { OpenAITTSService } from "@pipedog/openai/tts";
import { GroqSTTService } from "../src/stt.ts";

type Sent = { client: unknown; request: Request };

/**
 * Record a request unless it is the runtime's own `data:` probe, which the SDK
 * issues through its fetch and which is not an API request.
 */
function record(sent: Sent[], client: unknown, request: Request) {
  if (request.url.startsWith("data:")) return;
  sent.push({ client, request });
}

function makeHttpClient(sent: Sent[]): typeof fetch {
  const client = async (input: any, init?: any) => {
    const request = new Request(input, init);
    record(sent, client, request);
    return respond(request);
  };
  return client as unknown as typeof fetch;
}

function respond(request: Request): Response {
  if (new URL(request.url).pathname.endsWith("/audio/speech")) {
    return new Response(new Uint8Array(200), { status: 200 });
  }
  return Response.json({ text: "hello" });
}

describe("TestOpenAIHttpClient", () => {
  // Every request the SDK sends, with the HTTP client that sent it.
  let sent: Sent[];
  const realFetch = globalThis.fetch;
  let sdkClient: unknown;

  beforeEach(() => {
    sent = [];
    const patched = async (input: any, init?: any) => {
      const request = new Request(input, init);
      record(sent, sdkClient, request);
      return respond(request);
    };
    sdkClient = patched;
    globalThis.fetch = patched as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  async function synthesize(service: OpenAITTSService) {
    for await (const _ of service.runTts("hello", "context-1")) {
      // drain
    }
  }

  async function transcribe(service: OpenAISTTService | GroqSTTService) {
    for await (const _ of service.runStt(new TextEncoder().encode("audio"))) {
      // drain
    }
  }

  function assertSentWith(client: unknown) {
    expect(sent.length).toBe(1);
    expect(sent[0]!.client).toBe(client);
  }

  function assertSentWithSdkClient() {
    expect(sent.length).toBe(1);
    expect(sent[0]!.client).toBe(sdkClient);
  }

  test("test_openai_tts_uses_custom_http_client", async () => {
    const httpClient = makeHttpClient(sent);
    const service = new OpenAITTSService({ apiKey: "test-key", httpClient });
    await synthesize(service);
    assertSentWith(httpClient);
  });

  test("test_openai_stt_uses_custom_http_client", async () => {
    const httpClient = makeHttpClient(sent);
    const service = new OpenAISTTService({ apiKey: "test-key", httpClient });
    await transcribe(service);
    assertSentWith(httpClient);
  });

  test("test_groq_stt_uses_custom_http_client", async () => {
    const httpClient = makeHttpClient(sent);
    const service = new GroqSTTService({ apiKey: "test-key", httpClient });
    await transcribe(service);
    assertSentWith(httpClient);
  });

  test("test_openai_tts_defaults_to_sdk_client", async () => {
    const service = new OpenAITTSService({ apiKey: "test-key" });
    await synthesize(service);
    assertSentWithSdkClient();
  });

  test("test_openai_stt_defaults_to_sdk_client", async () => {
    const service = new OpenAISTTService({ apiKey: "test-key" });
    await transcribe(service);
    assertSentWithSdkClient();
  });
});
