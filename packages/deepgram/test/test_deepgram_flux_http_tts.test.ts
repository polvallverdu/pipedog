// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_deepgram_flux_http_tts.py

/** Tests for DeepgramFluxHttpTTSService. */

import { afterEach, expect, test } from "bun:test";
import { sleep } from "@pipedog/asyncio";
import {
  ErrorFrame,
  TTSAudioRawFrame,
  TTSSpeakFrame,
  TTSUpdateSettingsFrame,
} from "@pipedog/core/frames/frames";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { runTest } from "@pipedog/core/tests/utils";
import type { Server } from "bun";

import { DeepgramFluxHttpTTSService } from "../src/flux/tts.ts";

const PCM_AUDIO = new Uint8Array(4096).map((_, i) => i % 4);

interface Captured {
  query: URLSearchParams;
  auth_header: string | null;
  body: any;
}

const servers: Server<any>[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop(true);
});

function _start(handler: (req: Request) => Response | Promise<Response>): string {
  const server = Bun.serve({ port: 0, fetch: handler });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

/** Start a fake Flux TTS batch endpoint that records each request it gets. */
function _fluxHttpClient(captured: Captured[]): string {
  return _start(async (request) => {
    const url = new URL(request.url);
    if (url.pathname !== "/v2/speak" || request.method !== "POST") {
      return new Response("not found", { status: 404 });
    }
    captured.push({
      query: url.searchParams,
      auth_header: request.headers.get("Authorization"),
      body: await request.json(),
    });
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        // Split mid-sample, the way an HTTP stream may.
        controller.enqueue(PCM_AUDIO.slice(0, 2047));
        await sleep(0.01);
        controller.enqueue(PCM_AUDIO.slice(2047));
        controller.close();
      },
    });
    return new Response(stream, { headers: { "Content-Type": "audio/l16;rate=24000" } });
  });
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

test("test_flux_http_tts_requests_raw_pcm_from_v2_speak", async () => {
  // The text goes to /v2/speak and the audio comes back as whole 16-bit samples.
  const captured: Captured[] = [];
  const baseUrl = _fluxHttpClient(captured);

  const ttsService = new DeepgramFluxHttpTTSService({
    apiKey: "test-key",
    baseUrl,
    sampleRate: 24000,
    settings: new DeepgramFluxHttpTTSService.Settings({ voice: "flux-anjali-hi" }),
  });

  // Metrics on: the TTFA scan reads the audio as 16-bit samples.
  const [downFrames, upFrames] = await runTest(ttsService, {
    framesToSend: [new TTSSpeakFrame({ text: "Hello from Flux." })],
    pipelineParams: new PipelineParams({ enableMetrics: true }),
  });

  expect([...downFrames, ...upFrames].some((f) => f instanceof ErrorFrame)).toBe(false);

  expect(captured.length).toBe(1);
  const request = captured[0]!;
  expect(request.auth_header).toBe("Token test-key");
  expect(request.body).toEqual({ text: "Hello from Flux." });
  expect(Object.fromEntries(request.query)).toEqual({
    model: "flux-anjali-hi",
    encoding: "linear16",
    sample_rate: "24000",
    container: "none",
  });

  const audioFrames = downFrames.filter((f) => f instanceof TTSAudioRawFrame) as TTSAudioRawFrame[];
  expect(audioFrames.length).toBeGreaterThan(0);
  expect(audioFrames.every((f) => f.sampleRate === 24000)).toBe(true);
  expect(audioFrames.every((f) => f.audio.length % 2 === 0)).toBe(true);
  expect(concat(audioFrames.map((f) => f.audio))).toEqual(PCM_AUDIO);
});

test("test_flux_http_tts_sends_settings_as_query_parameters", async () => {
  const captured: Captured[] = [];
  const baseUrl = _fluxHttpClient(captured);

  const ttsService = new DeepgramFluxHttpTTSService({
    apiKey: "test-key",
    baseUrl,
    sampleRate: 16000,
    mipOptOut: true,
    tag: ["evals", "caller voice"],
    settings: new DeepgramFluxHttpTTSService.Settings({
      voice: "flux-alexis-en",
      speed: 1.1,
      expressivity: -1,
      normalizeVolume: false,
    }),
  });

  await runTest(ttsService, { framesToSend: [new TTSSpeakFrame({ text: "Hello." })] });

  const query = captured[0]!.query;
  expect(query.get("model")).toBe("flux-alexis-en");
  expect(query.get("sample_rate")).toBe("16000");
  expect(query.get("speed")).toBe("1.1");
  expect(query.get("expressivity")).toBe("-1");
  expect(query.get("normalize_volume")).toBe("false");
  expect(query.get("mip_opt_out")).toBe("true");
  expect(query.getAll("tag")).toEqual(["evals", "caller voice"]);
});

test("test_flux_http_tts_settings_update_applies_to_the_next_request", async () => {
  const captured: Captured[] = [];
  const baseUrl = _fluxHttpClient(captured);

  const ttsService = new DeepgramFluxHttpTTSService({
    apiKey: "test-key",
    baseUrl,
    sampleRate: 24000,
  });
  expect((ttsService as any).settings.model).toBe("flux-heather-en");

  await runTest(ttsService, {
    framesToSend: [
      new TTSSpeakFrame({ text: "First." }),
      new TTSUpdateSettingsFrame({
        delta: new DeepgramFluxHttpTTSService.Settings({ voice: "flux-anjali-hi", speed: 0.9 }),
      }),
      new TTSSpeakFrame({ text: "Second." }),
    ],
  });

  expect(captured.map((r) => r.query.get("model"))).toEqual(["flux-heather-en", "flux-anjali-hi"]);
  expect(captured[0]!.query.has("speed")).toBe(false);
  expect(captured[1]!.query.get("speed")).toBe("0.9");
  // Deepgram's `model` parameter is the voice, so metrics report the new voice.
  expect((ttsService as any).settings.model).toBe("flux-anjali-hi");
});

test("test_flux_http_tts_reports_a_refused_request", async () => {
  // Deepgram's reason for refusing a request reaches the error frame.
  const refusal =
    '{"err_code":"EXPRESSIVITY_OUT_OF_RANGE",' +
    '"err_msg":"\'expressivity\' must be between -2 and 2. Got: 5."}';

  const baseUrl = _start(
    () => new Response(refusal, { status: 400, headers: { "Content-Type": "application/json" } }),
  );

  const ttsService = new DeepgramFluxHttpTTSService({
    apiKey: "test-key",
    baseUrl,
    sampleRate: 24000,
  });

  const [downFrames, upFrames] = await runTest(ttsService, {
    framesToSend: [new TTSSpeakFrame({ text: "Hello." })],
  });

  const errors = [...downFrames, ...upFrames]
    .filter((f): f is ErrorFrame => f instanceof ErrorFrame)
    .map((f) => f.error);
  expect(errors).toContain(`Error getting audio: HTTP 400: ${refusal}`);
  expect(downFrames.some((f) => f instanceof TTSAudioRawFrame)).toBe(false);
});
