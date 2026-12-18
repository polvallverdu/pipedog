// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_zoom_ai_tts.py

/**
 * Unit tests for the Zoom TTS service, against a local HTTP server.
 *
 * Porting notes:
 * - aiohttp's `web` test server → `Bun.serve` on an ephemeral port; handlers return a
 *   `Response` whose body is a `ReadableStream`.
 * - `aiohttp_session=session` → the service's default `fetch`.
 * - `pytest.mark.parametrize` → one test per case, named with pytest's ids.
 * - A handler cancelled or failing on a closed connection → the body stream's `cancel()`.
 * - Cutting the connection mid-response → erroring the body stream, which Bun reports to
 *   the client as an aborted chunked response.
 */

import { expect, test } from "bun:test";
import { Event, sleep, waitFor } from "@pipedog/asyncio";
import {
  ErrorFrame,
  InterruptionFrame,
  TTSAudioRawFrame,
  TTSSpeakFrame,
} from "@pipedog/core/frames/frames";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { MAX_INPUT_CHARS, ZoomAIHttpTTSService } from "../src/tts.ts";

const PCM = new Uint8Array(4 * 2048);
for (let i = 0; i < PCM.length; i++) PCM[i] = (i % 4) + 1;

type Reply = (request: Request) => Response | Promise<Response>;

interface Recorded {
  headers: Record<string, string>;
  raw: Uint8Array;
}

/** A local stand-in for the Zoom TTS endpoint that records each request. */
class FakeZoomTTS {
  requests: Recorded[] = [];
  #reply: Reply;

  constructor(reply: Reply | null = null) {
    this.#reply = reply ?? FakeZoomTTS.#streamPcm;
  }

  async handler(request: Request): Promise<Response> {
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      headers[key] = value;
    });
    this.requests.push({ headers, raw: new Uint8Array(await request.arrayBuffer()) });
    return await this.#reply(request);
  }

  static #streamPcm(): Response {
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        // Split mid-sample, as network reads can.
        controller.enqueue(PCM.slice(0, 4095));
        await sleep(0.01);
        controller.enqueue(PCM.slice(4095));
        controller.close();
      },
    });
    return new Response(stream, { headers: { "Content-Type": "audio/pcm;rate=44100" } });
  }

  body(n = 0): Record<string, any> {
    return JSON.parse(new TextDecoder().decode(this.requests[n]!.raw));
  }
}

function jsonResponse(data: unknown, status: number, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

async function withServer<T>(fake: FakeZoomTTS, fn: (url: string) => Promise<T>): Promise<T> {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => fake.handler(request),
  });
  try {
    return await fn(`http://127.0.0.1:${server.port}/v2/aiservices/tts/synthesize`);
  } finally {
    await server.stop(true);
  }
}

async function run(
  fake: FakeZoomTTS,
  options: { text?: string; settings?: InstanceType<typeof ZoomAIHttpTTSService.Settings> } = {},
) {
  return await withServer(fake, async (url) => {
    const tts = new ZoomAIHttpTTSService({
      apiKey: "test-key",
      baseUrl: url,
      sampleRate: 44100,
      ...(options.settings ? { settings: options.settings } : {}),
    });
    const [down, up] = await runTest(tts, {
      framesToSend: [new TTSSpeakFrame({ text: options.text ?? "Hello from Zoom." })],
    });
    return { tts, down, up };
  });
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

test("test_streams_sample_aligned_audio_at_44100", async () => {
  const fake = new FakeZoomTTS();
  const { down, up } = await run(fake);

  const audio = down.filter((f): f is TTSAudioRawFrame => f instanceof TTSAudioRawFrame);
  expect(audio.length).toBeGreaterThan(0);
  expect(audio.every((f) => f.audio.length % 2 === 0)).toBe(true);
  expect(audio.every((f) => f.sampleRate === 44100)).toBe(true);
  expect(concat(audio.map((f) => f.audio))).toEqual(PCM);
  expect(up.filter((f) => f instanceof ErrorFrame)).toEqual([]);
});

test("test_request_carries_text_voice_and_auth", async () => {
  const fake = new FakeZoomTTS();
  await run(fake);

  expect(fake.body()).toEqual({
    input: "Hello from Zoom.",
    response_format: "pcm_44100",
    voice: "jenna",
  });
  const headers = fake.requests[0]!.headers;
  expect(headers.authorization).toBe("Bearer test-key");
  expect(headers["content-type"]).toBe("application/json");
  expect(headers["x-zm-trackingid"]!.startsWith("zoom_ai_community_pipecat_")).toBe(true);
});

test("test_settings_map_to_request_fields", async () => {
  const fake = new FakeZoomTTS();
  await run(fake, {
    settings: new ZoomAIHttpTTSService.Settings({ voice: "ava", speed: 1.2, volume: 0.8 }),
  });

  const body = fake.body();
  expect([body.voice, body.speed, body.volume]).toEqual(["ava", 1.2, 0.8]);
});

test("test_non_ascii_text_is_sent_as_utf8", async () => {
  // Unescaped UTF-8 keeps the longest input within the API's body limit.
  const fake = new FakeZoomTTS();
  await run(fake, { text: "Café crème." });

  const raw = new TextDecoder().decode(fake.requests[0]!.raw);
  expect(raw).toContain("Café crème.");
  expect(raw).not.toContain("\\u");
});

test("test_long_text_is_split_across_requests", async () => {
  const fake = new FakeZoomTTS();
  const text = "word ".repeat(Math.floor(MAX_INPUT_CHARS / 4)).trim();
  await run(fake, { text });

  const inputs = fake.requests.map((_, n) => fake.body(n).input as string);
  expect(inputs.length).toBe(2);
  expect(inputs.every((i) => Array.from(i).length <= MAX_INPUT_CHARS)).toBe(true);
  expect(inputs.join(" ")).toBe(text);
});

const SPLIT_POINTS: [string, string, string[]][] = [
  // Cut at the last space within the limit.
  [
    "at whitespace",
    `${"a".repeat(MAX_INPUT_CHARS - 2)} bbb`,
    ["a".repeat(MAX_INPUT_CHARS - 2), "bbb"],
  ],
  // Cut at the limit when there is no space to cut at.
  [
    "without whitespace",
    "a".repeat(MAX_INPUT_CHARS + 10),
    ["a".repeat(MAX_INPUT_CHARS), "a".repeat(10)],
  ],
];

for (const [id, text, inputs] of SPLIT_POINTS) {
  test(`test_long_text_split_points[${id}]`, async () => {
    const fake = new FakeZoomTTS();
    await run(fake, { text });

    expect(fake.requests.map((_, n) => fake.body(n).input)).toEqual(inputs);
  });
}

test("test_unsupported_voice_reports_zoom_reason_and_makes_the_service_unusable", async () => {
  const reject = () =>
    jsonResponse({ code: 400, reason: "UNSUPPORTED_VOICE", message: "Unsupported voice" }, 400);

  const { tts, down, up } = await run(new FakeZoomTTS(reject), {
    settings: new ZoomAIHttpTTSService.Settings({ voice: "nobody" }),
  });

  const errors = up.filter((f): f is ErrorFrame => f instanceof ErrorFrame);
  expect(errors.length).toBe(1);
  expect(errors[0]!.error).toContain("HTTP 400 UNSUPPORTED_VOICE Unsupported voice");
  expect(errors[0]!.error).toContain("x-zm-trackingid zoom_ai_community_pipecat_");
  expect(errors[0]!.category).toBe(ErrorCategory.INVALID_REQUEST);
  expect(down.filter((f) => f instanceof TTSAudioRawFrame)).toEqual([]);
  expect(tts.isUsable).toBe(false);
});

test("test_unavailable_service_leaves_the_service_usable", async () => {
  const unavailable = () =>
    jsonResponse({ code: 503, reason: "SERVICE_UNAVAILABLE", message: "Try again later" }, 503, {
      "Retry-After": "10",
    });

  const { tts, up } = await run(new FakeZoomTTS(unavailable));

  // The base service also reports the sentence that produced no audio.
  const errors = up.filter(
    (f): f is ErrorFrame => f instanceof ErrorFrame && f.error.includes("Zoom TTS"),
  );
  expect(errors.length).toBe(1);
  expect(errors[0]!.error).toContain("HTTP 503 SERVICE_UNAVAILABLE");
  expect(errors[0]!.category).toBe(ErrorCategory.SERVER);
  expect(tts.isUsable).toBe(true);
});

test("test_stream_that_ends_early_is_reported", async () => {
  // A synthesis failure after the 200 ends the chunked response without its last chunk.
  const cutOff = () => {
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(PCM.slice(0, 4096));
        await sleep(0.01);
        controller.error(new Error("connection closed"));
      },
    });
    return new Response(stream, { headers: { "Content-Type": "audio/pcm" } });
  };

  const { down, up } = await run(new FakeZoomTTS(cutOff));

  expect(down.filter((f) => f instanceof TTSAudioRawFrame).length).toBeGreaterThan(0);
  const errors = up.filter((f): f is ErrorFrame => f instanceof ErrorFrame);
  expect(errors.length).toBe(1);
  expect(errors[0]!.error).toContain("stream ended early");
});

test("test_interruption_closes_the_request", async () => {
  // Closing the request is how Zoom TTS is told to stop synthesizing.
  const closed = new Event();

  const slow = () => {
    let stopped = false;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for (let i = 0; i < 100 && !stopped; i++) {
            controller.enqueue(PCM.slice(0, 4096));
            await sleep(0.05);
          }
          controller.close();
        } catch {
          // the client went away
          closed.set();
        }
      },
      cancel() {
        // The client went away.
        stopped = true;
        closed.set();
      },
    });
    return new Response(stream, { headers: { "Content-Type": "audio/pcm" } });
  };

  await withServer(new FakeZoomTTS(slow), async (url) => {
    const tts = new ZoomAIHttpTTSService({ apiKey: "test-key", baseUrl: url, sampleRate: 44100 });
    await runTest(tts, {
      framesToSend: [
        new TTSSpeakFrame({ text: "A long reply the user talks over." }),
        new SleepFrame({ sleep: 0.3 }),
        new InterruptionFrame(),
        new SleepFrame({ sleep: 0.3 }),
      ],
    });
    await waitFor(closed.wait(), 1);
  });
});
