// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_heygen_tts.py

/**
 * Tests for HeyGenTTSService and HeyGenHttpTTSService.
 *
 * Porting notes:
 * - The fake HTTP server (upstream: `aiohttp.web` through `aiohttp_client`) and the fake
 *   WebSocket server (upstream: `websockets.asyncio.server.serve`) are `Bun.serve` servers on
 *   127.0.0.1. `process_request` hooks become a check at the top of `fetch`.
 * - `aiohttp_session` becomes the service's optional `fetch` (the global one here).
 * - `patch("...heygen.tts.logger")` becomes `spyOn(logger, "warning")`.
 * - `frame_processor_setup` (tests/frame_processor_helpers.py) is ported locally.
 * - The `asyncio.sleep` monkeypatch of the keepalive test wraps `_createKeepaliveTask`, which
 *   receives the interval.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  ErrorFrame,
  InterruptionFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
  TTSAudioRawFrame,
  TTSSpeakFrame,
  TTSStartedFrame,
  TTSStoppedFrame,
  TTSTextFrame,
  TTSUpdateSettingsFrame,
} from "@pipedog/core/frames/frames";
import {
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import { TextAggregationMode } from "@pipedog/core/services/tts_service";
import { ConnectionClosed } from "@pipedog/core/services/websocket_service";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import { type BaseTaskManager, TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { bytesToBase64 } from "@pipedog/core/utils/base64";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { logger } from "@pipedog/core/utils/logger";
import {
  HeyGenHttpTTSService,
  type HeyGenHttpTTSServiceOptions,
  HeyGenTTSService,
  type HeyGenTTSServiceOptions,
  languageToHeygenLanguage,
} from "../src/tts.ts";

type Dict = Record<string, any>;

const STREAM_PATH = "/v3/models/audio/tts/stream";
const DEFAULT_VOICE_ID = "83548de556df48ba8c09c42a57c51d85";
const _ENVELOPE =
  '{"error":{"code":"invalid_parameter","message":"Voice not found","request_id":"req-7"}}';

const sleepMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const nowS = () => performance.now() / 1000;

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function repeatBytes(bytes: number[], n: number): Uint8Array {
  const out = new Uint8Array(bytes.length * n);
  for (let i = 0; i < n; i++) out.set(bytes, i * bytes.length);
  return out;
}

/** Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`. */
function frameProcessorSetup(
  taskManager: BaseTaskManager,
  options: Partial<FrameProcessorSetupOptions> = {},
): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    ...options,
    taskManager,
  });
}

type FakeServer = ReturnType<typeof Bun.serve>;

const servers: FakeServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.stop(true);
  }
});

// --- HeyGenHttpTTSService ---

interface RecordedRequest {
  headers: Record<string, string>;
  body: Dict;
}

function _makeApp(
  requests: RecordedRequest[],
  audio: Uint8Array = new Uint8Array(0),
  status = 200,
  error = "",
): FakeServer {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== "POST" || url.pathname !== STREAM_PATH) {
        return new Response("not found", { status: 404 });
      }
      const headers: Record<string, string> = {};
      req.headers.forEach((value, key) => {
        headers[key] = value;
      });
      requests.push({ headers, body: await req.json() });
      if (status !== 200) {
        const envelope = {
          error: { code: "rate_limit_exceeded", message: error, request_id: "req-9" },
        };
        return Response.json(envelope, { status });
      }

      // Split mid-sample to check that emitted frames stay sample-aligned.
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(audio.slice(0, 2047));
          await sleepMs(10);
          controller.enqueue(audio.slice(2047));
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "audio/pcm", "X-Request-Id": "req-123" },
      });
    },
  });
  servers.push(server);
  return server;
}

function _httpTts(
  server: FakeServer,
  options: Partial<HeyGenHttpTTSServiceOptions> & { sampleRate?: number } = {},
): HeyGenHttpTTSService {
  return new HeyGenHttpTTSService({
    apiKey: "test-key",
    baseUrl: `http://127.0.0.1:${server.port}/`,
    ...options,
    sampleRate: options.sampleRate ?? 24000,
  });
}

describe("test_heygen_tts", () => {
  test("test_heygen_tts_streams_pcm", async () => {
    // The service sends the documented request and emits sample-aligned PCM frames.
    const requests: RecordedRequest[] = [];
    const pcmAudio = repeatBytes([0, 1, 2, 3], 1024);
    const server = _makeApp(requests, pcmAudio);

    const tts = _httpTts(server);
    const [downFrames] = await runTest(tts, {
      framesToSend: [new TTSSpeakFrame({ text: "Hello from HeyGen." })],
    });

    expect(downFrames.some((f) => f instanceof TTSStartedFrame)).toBe(true);
    expect(downFrames.some((f) => f instanceof TTSStoppedFrame)).toBe(true);

    const audioFrames = downFrames.filter((f) => f instanceof TTSAudioRawFrame);
    expect(audioFrames.length).toBeGreaterThan(0);
    expect(audioFrames.every((f) => f.sampleRate === 24000 && f.numChannels === 1)).toBe(true);
    expect(audioFrames.every((f) => f.audio.length % 2 === 0)).toBe(true);
    expect(concatBytes(audioFrames.map((f) => f.audio))).toEqual(pcmAudio);

    expect(requests.length).toBe(1);
    expect(requests[0]?.headers["x-api-key"]).toBe("test-key");
    expect(requests[0]?.body).toEqual({
      text: "Hello from HeyGen.",
      voice_id: DEFAULT_VOICE_ID,
      model: "heygen-voice-1-turbo",
      output_format: { encoding: "pcm", sample_rate_hertz: 24000 },
    });
  });

  test("test_heygen_tts_settings_in_body", async () => {
    // Voice, model and language settings reach the request body.
    const requests: RecordedRequest[] = [];
    const server = _makeApp(requests, new Uint8Array(4096));

    const tts = _httpTts(server, {
      sampleRate: 16000,
      settings: new HeyGenHttpTTSService.Settings({
        voice: "my-voice",
        model: "heygen-voice-1-turbo-free",
        language: Language.EN_US,
      }),
    });
    await runTest(tts, { framesToSend: [new TTSSpeakFrame({ text: "Hi." })] });

    const body = requests[0]?.body as Dict;
    expect(body.voice_id).toBe("my-voice");
    expect(body.model).toBe("heygen-voice-1-turbo-free");
    expect(body.language).toBe("en");
    expect(body.output_format.sample_rate_hertz).toBe(16000);
  });

  test("test_heygen_tts_unsupported_sample_rate_is_resampled", async () => {
    // A pipeline rate HeyGen doesn't offer requests 24 kHz, warns once and resamples.
    const requests: RecordedRequest[] = [];
    const server = _makeApp(requests, new Uint8Array(2 * 24000));

    const tts = _httpTts(server, { sampleRate: 32000 });
    const log = spyOn(logger, "warning").mockImplementation(() => {});
    let warnings: string[] = [];
    let downFrames: Awaited<ReturnType<typeof runTest>>[0];
    try {
      [downFrames] = await runTest(tts, {
        framesToSend: [new TTSSpeakFrame({ text: "Hi." }), new TTSSpeakFrame({ text: "Again." })],
      });
    } finally {
      warnings = log.mock.calls.map((c) => String(c[0]));
      log.mockRestore();
    }

    expect(requests.map((r) => r.body.output_format.sample_rate_hertz)).toEqual([24000, 24000]);
    expect(warnings.filter((w) => w.includes("32000 Hz")).length).toBe(1);
    const audioFrames = downFrames.filter((f) => f instanceof TTSAudioRawFrame);
    expect(audioFrames.length).toBeGreaterThan(0);
    expect(audioFrames.every((f) => f.sampleRate === 32000)).toBe(true);
  });

  test("test_heygen_tts_http_error", async () => {
    // A non-200 response produces an ErrorFrame with HeyGen's code, message and request ID.
    const requests: RecordedRequest[] = [];
    const server = _makeApp(requests, new Uint8Array(0), 429, "Request limit reached.");

    const tts = _httpTts(server);
    const [, upFrames] = await runTest(tts, {
      framesToSend: [new TTSSpeakFrame({ text: "Hi." })],
    });

    const errors = upFrames.filter((f) => f instanceof ErrorFrame);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]?.error).toContain("429");
    expect(errors[0]?.error).toContain("rate_limit_exceeded: Request limit reached.");
    expect(errors[0]?.error).toContain("req-9");
  });

  test("test_language_mapping", () => {
    // Regional variants resolve to HeyGen's base ISO 639-1 codes.
    expect(languageToHeygenLanguage(Language.EN)).toBe("en");
    expect(languageToHeygenLanguage(Language.EN_GB)).toBe("en");
    expect(languageToHeygenLanguage(Language.ZH_HK)).toBe("zh");
    expect(languageToHeygenLanguage(Language.PT_BR)).toBe("pt");
  });

  test("test_unsupported_language_is_logged", () => {
    // A language HeyGen doesn't support logs that it isn't applied.
    const log = spyOn(logger, "warning").mockImplementation(() => {});
    try {
      languageToHeygenLanguage(Language.EN);
      expect(log).not.toHaveBeenCalled();
      languageToHeygenLanguage(Language.NO);
      // Upstream patches only heygen.tts's logger. Here the logger is shared with core's
      // resolveLanguage, which also warns about an unverified code, so count HeyGen's warning.
      const applied = log.mock.calls
        .map((c) => String(c[0]))
        .filter((w) => w.includes("not applied"));
      expect(applied.length).toBe(1);
      expect(applied[0]).toContain("[no] not applied");
    } finally {
      log.mockRestore();
    }
  });
});

// --- HeyGenTTSService (WebSocket) ---

function _alignment(text: string): Dict {
  const chars = Array.from(text);
  return {
    chars,
    charStartTimesMs: chars.map((_, i) => i * 50),
  };
}

function _audioMessage(contextId: string, pcm: Uint8Array, text: string | null): string {
  return JSON.stringify({
    audio: bytesToBase64(pcm),
    alignment: text ? _alignment(text) : null,
    contextId,
    isFinal: null,
  });
}

interface FakeHeyGenOptions {
  refusedSockets?: number;
  closeCode?: number;
  finalDelay?: number;
  finalAfterText?: boolean;
  trimAlignment?: boolean;
  /** A `process_request` hook: a returned response refuses the handshake. */
  processRequest?: (req: Request) => Response | undefined;
}

interface SocketData {
  index: number;
  refused: boolean;
}

/**
 * A fake `multi-stream-input` socket: audio for each text, isFinal on close_context.
 *
 * Options:
 * - `refusedSockets`: How many sockets, in order, close with `closeCode` at their first
 *   text instead of speaking.
 * - `closeCode`: The close code of a refused socket.
 * - `finalDelay`: How long each isFinal is held back, as real synthesis takes time.
 * - `finalAfterText`: Whether a context ends itself after its first text, as HeyGen ends one
 *   left silent mid-turn.
 * - `trimAlignment`: Whether alignment leaves out trailing spaces.
 */
class FakeHeyGen {
  refusedSockets: number;
  closeCode: number;
  finalDelay: number;
  finalAfterText: boolean;
  trimAlignment: boolean;
  processRequest: ((req: Request) => Response | undefined) | undefined;
  audio = repeatBytes([0, 1], 2400);
  request: { path: string; headers: Headers } | null = null;
  sockets: Dict[][] = [];
  peakOpen = 0;
  stray: Dict[] = [];
  #openContexts = new Set<string>();
  #acceptingContexts = new Set<string>();
  server!: FakeServer;

  constructor(options: FakeHeyGenOptions = {}) {
    this.refusedSockets = options.refusedSockets ?? 0;
    this.closeCode = options.closeCode ?? 1013;
    this.finalDelay = options.finalDelay ?? 0.0;
    this.finalAfterText = options.finalAfterText ?? false;
    this.trimAlignment = options.trimAlignment ?? false;
    this.processRequest = options.processRequest;
  }

  get messages(): Dict[] {
    return this.sockets.flat();
  }

  /** Start the server. */
  start(): this {
    const self = this;
    this.server = Bun.serve<SocketData, never>({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        const url = new URL(req.url);
        const refusal = self.processRequest?.(req);
        if (refusal) return refusal;
        self.request = { path: url.pathname + url.search, headers: req.headers };
        const index = self.sockets.length;
        self.sockets.push([]);
        const refused = index < self.refusedSockets;
        if (srv.upgrade(req, { data: { index, refused } })) return undefined;
        return new Response("expected a websocket", { status: 400 });
      },
      websocket: {
        async message(ws, raw) {
          await self.#onMessage(ws, String(raw));
        },
      },
    });
    servers.push(this.server);
    return this;
  }

  async #final(ws: { send(m: string): unknown }, contextId: string): Promise<void> {
    this.#acceptingContexts.delete(contextId);
    await sleepMs(this.finalDelay * 1000);
    this.#openContexts.delete(contextId);
    ws.send(JSON.stringify({ isFinal: true, contextId }));
  }

  #speak(ws: { send(m: string): unknown }, contextId: string, text: string): void {
    const spoken = this.trimAlignment ? text.trimEnd() : text;
    ws.send(_audioMessage(contextId, this.audio, spoken));
  }

  async #onMessage(
    ws: {
      data: SocketData;
      send(m: string): unknown;
      close(code?: number, reason?: string): unknown;
    },
    raw: string,
  ): Promise<void> {
    const messages = this.sockets[ws.data.index] as Dict[];
    const message = JSON.parse(raw) as Dict;
    messages.push(message);
    const contextId = message.context_id as string;
    const text: string = message.text || "";
    if (text.trim()) {
      this.#openContexts.add(contextId);
      this.#acceptingContexts.add(contextId);
      this.peakOpen = Math.max(this.peakOpen, this.#openContexts.size);
    } else if (!this.#acceptingContexts.has(contextId) && !message.close_context) {
      this.stray.push(message);
    }
    if (text.trim() && ws.data.refused) {
      ws.send(
        JSON.stringify({
          message: "Free Turbo capacity is full.",
          error: {
            code: "rate_limit_exceeded",
            message: "Free Turbo capacity is full.",
            request_id: "req-123",
          },
        }),
      );
      ws.close(this.closeCode, "Free Turbo capacity is full");
      return;
    }
    if (text.trim()) {
      this.#speak(ws, contextId, text);
      if (this.finalAfterText) {
        await this.#final(ws, contextId);
      }
    }
    if (message.close_context) {
      void this.#final(ws, contextId);
    }
  }
}

function _service(
  server: FakeServer,
  options: Partial<HeyGenTTSServiceOptions> = {},
): HeyGenTTSService {
  return new HeyGenTTSService({
    apiKey: "test-key",
    url: `ws://127.0.0.1:${server.port}`,
    ...options,
    sampleRate: options.sampleRate ?? 24000,
  });
}

function parseQuery(path: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const search = new URLSearchParams(path.split("?")[1] ?? "");
  for (const [key, value] of search) {
    out[key] = [...(out[key] ?? []), value];
  }
  return out;
}

async function _connectionQuery(
  options: Partial<HeyGenTTSServiceOptions> = {},
): Promise<Record<string, string[]>> {
  const heygen = new FakeHeyGen().start();
  await runTest(_service(heygen.server, options), { framesToSend: [] });
  return parseQuery((heygen.request as { path: string }).path);
}

function _spokenContexts(heygen: FakeHeyGen): string[] {
  return heygen.messages.filter((m) => (m.text || "").trim()).map((m) => m.context_id);
}

function textFrames(frames: unknown[]): TTSTextFrame[] {
  return frames.filter((f): f is TTSTextFrame => f instanceof TTSTextFrame);
}

describe("test_heygen_tts websocket", () => {
  test("test_heygen_websocket_streams_audio_and_words", async () => {
    // The service connects with the v3 parameters and turns alignment into word frames.
    const heygen = new FakeHeyGen().start();

    const tts = _service(heygen.server, {
      settings: new HeyGenTTSService.Settings({ language: Language.EN_US }),
    });
    const [downFrames] = await runTest(tts, {
      framesToSend: [
        new TTSSpeakFrame({ text: "Hello from HeyGen." }),
        new SleepFrame({ sleep: 0.5 }),
      ],
    });

    const request = heygen.request as { path: string; headers: Headers };
    expect(request.headers.get("x-api-key")).toBe("test-key");
    expect(new URL(`http://x${request.path}`).pathname).toBe(
      "/v3/models/audio/tts/multi-stream-input",
    );
    expect(parseQuery(request.path)).toEqual({
      voice_id: [DEFAULT_VOICE_ID],
      model: ["heygen-voice-1-turbo"],
      output_format: ["pcm_24000"],
      auto_mode: ["true"],
      language: ["en"],
    });

    const sent = heygen.messages;
    const contextId = (sent[0] as Dict).context_id;
    expect(sent).toEqual([
      { text: "Hello from HeyGen. ", context_id: contextId },
      { flush: true, context_id: contextId },
      { close_context: true, context_id: contextId },
    ]);

    expect(downFrames.some((f) => f instanceof TTSStartedFrame)).toBe(true);
    expect(downFrames.some((f) => f instanceof TTSStoppedFrame)).toBe(true);
    const audioFrames = downFrames.filter((f) => f instanceof TTSAudioRawFrame);
    expect(concatBytes(audioFrames.map((f) => f.audio))).toEqual(heygen.audio);
    expect(textFrames(downFrames).map((f) => f.text)).toEqual(["Hello", "from", "HeyGen."]);
  });

  test("test_heygen_websocket_speaks_a_last_word_without_a_trailing_space", async () => {
    // A last word that no space ends still reaches the assistant when the context ends.
    const heygen = new FakeHeyGen({ trimAlignment: true }).start();

    const [downFrames] = await runTest(_service(heygen.server), {
      framesToSend: [new TTSSpeakFrame({ text: "Hello there." }), new SleepFrame({ sleep: 0.5 })],
    });

    expect(textFrames(downFrames).map((f) => f.text)).toEqual(["Hello", "there."]);
  });

  for (const closeCode of [1008, 1013]) {
    test(`test_heygen_websocket_refusal_loses_the_turn_not_the_service[${closeCode}]`, async () => {
      // HeyGen's error message becomes a recoverable ErrorFrame and the next turn still speaks.
      const heygen = new FakeHeyGen({ refusedSockets: 1, closeCode }).start();

      const tts = _service(heygen.server, {
        reconnectBackoffMinWait: 0.01,
        reconnectBackoffMaxWait: 0.01,
        settings: new HeyGenTTSService.Settings({ model: "heygen-voice-1-turbo-free" }),
      });
      const [downFrames, upFrames] = await runTest(tts, {
        framesToSend: [
          new TTSSpeakFrame({ text: "Lost." }),
          new SleepFrame({ sleep: 0.5 }),
          new TTSSpeakFrame({ text: "Spoken." }),
          new SleepFrame({ sleep: 0.5 }),
        ],
      });

      expect((heygen.request as { path: string }).path).toContain(
        "model=heygen-voice-1-turbo-free",
      );
      const errors = upFrames.filter((f) => f instanceof ErrorFrame);
      expect(errors[0]?.error).toContain("rate_limit_exceeded");
      expect(errors[0]?.error).toContain("req-123");
      expect(errors[0]?.category).toBe(ErrorCategory.RATE_LIMIT);
      expect(tts.isUsable).toBe(true);
      expect(heygen.sockets.length).toBe(2);
      expect(textFrames(downFrames).map((f) => f.text)).toEqual(["Spoken."]);
    });
  }

  // DIVERGENCE: a refused handshake's Retry-After header is not visible to the standard WebSocket (only InvalidStatus via fetch on Workers carries it).
  test.skip("test_heygen_websocket_reconnect_waits_as_long_as_a_refused_handshake_asks", async () => {
    // A handshake refused with Retry-After is retried once, after that wait.
    const handshakes: number[] = [];
    const heygen = new FakeHeyGen({
      refusedSockets: 1,
      closeCode: 1008,
      processRequest() {
        handshakes.push(nowS());
        if (handshakes.length === 2) {
          return new Response(_ENVELOPE, { status: 429, headers: { "Retry-After": "1" } });
        }
        return undefined;
      },
    }).start();

    const tts = _service(heygen.server, {
      reconnectBackoffMinWait: 0.01,
      reconnectBackoffMaxWait: 0.01,
    });
    const [downFrames] = await runTest(tts, {
      framesToSend: [
        new TTSSpeakFrame({ text: "Lost." }),
        new SleepFrame({ sleep: 0.2 }),
        new TTSSpeakFrame({ text: "Not connected." }),
        new SleepFrame({ sleep: 1.2 }),
        new TTSSpeakFrame({ text: "Spoken." }),
        new SleepFrame({ sleep: 0.5 }),
      ],
    });

    expect(tts.isUsable).toBe(true);
    expect(handshakes.length).toBe(3);
    expect((handshakes[2] as number) - (handshakes[1] as number)).toBeGreaterThanOrEqual(1.0);
    expect(textFrames(downFrames).map((f) => f.text)).toEqual(["Spoken."]);
  });

  // DIVERGENCE: a refused handshake's Retry-After header is not visible to the standard WebSocket (only InvalidStatus via fetch on Workers carries it).
  test.skip("test_heygen_websocket_on_demand_connect_waits_as_long_as_a_refused_handshake_asks", async () => {
    // After a refused first connect, turns make no handshake until the wait ends.
    //
    // A turn refused during the wait reports that the socket is not connected, and
    // its context still ends with a stop frame.
    const handshakes: number[] = [];
    const heygen = new FakeHeyGen({
      processRequest() {
        handshakes.push(nowS());
        if (handshakes.length === 1) {
          return new Response(_ENVELOPE, { status: 429, headers: { "Retry-After": "1" } });
        }
        return undefined;
      },
    }).start();

    const tts = _service(heygen.server);
    const [downFrames, upFrames] = await runTest(tts, {
      framesToSend: [
        new TTSSpeakFrame({ text: "Too soon." }),
        // Past the refused turn's audio context timeout.
        new SleepFrame({ sleep: 3.5 }),
        new TTSSpeakFrame({ text: "Spoken." }),
        new SleepFrame({ sleep: 0.5 }),
      ],
    });

    expect(handshakes.length).toBe(2);
    expect((handshakes[1] as number) - (handshakes[0] as number)).toBeGreaterThanOrEqual(1.0);
    expect(textFrames(downFrames).map((f) => f.text)).toEqual(["Spoken."]);
    const errors = upFrames.filter((f) => f instanceof ErrorFrame).map((f) => f.error);
    expect(errors.some((error) => error.includes("not connected"))).toBe(true);
    const started = downFrames.filter((f) => f instanceof TTSStartedFrame);
    const stopped = downFrames.filter((f) => f instanceof TTSStoppedFrame);
    expect(started.length).toBe(2);
    expect(stopped.length).toBe(2);
  });

  test("test_heygen_websocket_unsent_text_ends_its_context", async () => {
    // Text the socket fails to send reports an error and ends its context with a stop frame.
    const heygen = new FakeHeyGen().start();

    const tts = _service(heygen.server);
    // `patch.object(ClientConnection, "send", side_effect=ConnectionClosed)`: every
    // connection the service opens refuses to send.
    const connect = (tts as any)._websocketConnect.bind(tts);
    (tts as any)._websocketConnect = async (...args: unknown[]) => {
      const ws = await connect(...args);
      ws.send = async () => {
        throw new ConnectionClosed(null, "");
      };
      return ws;
    };
    const [downFrames, upFrames] = await runTest(tts, {
      framesToSend: [new TTSSpeakFrame({ text: "Never sent." }), new SleepFrame({ sleep: 0.5 })],
    });

    const errors = upFrames.filter((f) => f instanceof ErrorFrame).map((f) => f.error);
    expect(errors.some((error) => error.includes("Unknown error occurred"))).toBe(true);
    const started = downFrames.filter((f) => f instanceof TTSStartedFrame);
    const stopped = downFrames.filter((f) => f instanceof TTSStoppedFrame);
    expect(started.length).toBe(1);
    expect(stopped.length).toBe(1);
  });

  /** A fake socket that answers the first text with these (seconds, text) audio messages. */
  function _scriptedHeygen(...parts: [number, string | null][]): FakeServer {
    const server = Bun.serve<undefined, never>({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined;
        return new Response("expected a websocket", { status: 400 });
      },
      websocket: {
        message(ws, raw) {
          const message = JSON.parse(String(raw)) as Dict;
          const contextId = message.context_id;
          if ((message.text || "").trim()) {
            for (const [seconds, text] of parts) {
              const pcm = repeatBytes([0, 1], Math.trunc(24000 * seconds));
              ws.send(_audioMessage(contextId, pcm, text));
            }
          }
          if (message.close_context) {
            ws.send(JSON.stringify({ isFinal: true, contextId }));
          }
        },
      },
    });
    servers.push(server);
    return server;
  }

  test("test_heygen_websocket_word_times_count_audio_with_no_alignment", async () => {
    // Audio HeyGen could not time still moves later words, so a word is never early.
    const script = _scriptedHeygen([0.1, "One "], [1.0, null], [0.1, "two "]);

    const [downFrames] = await runTest(_service(script), {
      framesToSend: [new TTSSpeakFrame({ text: "One two." }), new SleepFrame({ sleep: 0.3 })],
    });

    const [first, second] = textFrames(downFrames) as [TTSTextFrame, TTSTextFrame];
    const delta = (second.pts as number) - (first.pts as number);
    expect(Math.abs(delta - 1.1e9)).toBeLessThanOrEqual(1.1e9 * 0.01);
  });

  test("test_heygen_websocket_times_chinese_character_by_character", async () => {
    // Chinese has no spaces, so words arrive as they are spoken, not at the context's end.
    const script = _scriptedHeygen([0.2, "你好。"]);

    const [downFrames] = await runTest(
      _service(script, { settings: new HeyGenTTSService.Settings({ language: Language.ZH }) }),
      {
        framesToSend: [new TTSSpeakFrame({ text: "你好。" }), new SleepFrame({ sleep: 0.3 })],
      },
    );

    const words = textFrames(downFrames);
    expect(words.map((f) => f.text)).toEqual(["你", "好。"]);
    expect(words.every((f) => f.includesInterFrameSpaces)).toBe(true);
  });

  test("test_heygen_websocket_settings_change_reconnects_with_the_new_settings", async () => {
    // Every setting is in the URL, so the next handshake carries the change.
    const heygen = new FakeHeyGen().start();

    await runTest(_service(heygen.server), {
      framesToSend: [
        new TTSUpdateSettingsFrame({
          delta: new HeyGenTTSService.Settings({ voice: "other-voice" }),
        }),
        new SleepFrame({ sleep: 0.2 }),
      ],
    });

    expect(heygen.sockets.length).toBe(2);
    expect(parseQuery((heygen.request as { path: string }).path).voice_id).toEqual(["other-voice"]);
  });

  test("test_heygen_websocket_never_reuses_a_context_after_its_final_message", async () => {
    // After HeyGen ends a context mid-turn, the turn's next sentence opens a new one.
    const heygen = new FakeHeyGen({ finalAfterText: true }).start();

    await runTest(_service(heygen.server), {
      framesToSend: [
        new LLMFullResponseStartFrame(),
        new LLMTextFrame({ text: "First sentence. " }),
        new LLMTextFrame({ text: "Next one." }),
        new SleepFrame({ sleep: 0.2 }),
        new LLMTextFrame({ text: " And the last." }),
        new SleepFrame({ sleep: 0.2 }),
        new LLMFullResponseEndFrame(),
        new SleepFrame({ sleep: 0.3 }),
      ],
    });

    const contexts = _spokenContexts(heygen);
    expect(contexts.length).toBe(3);
    expect(new Set(contexts).size).toBe(3);
  });

  test("test_heygen_websocket_interruption_closes_context_and_keeps_socket", async () => {
    // On barge-in the service closes the HeyGen context and keeps the socket open.
    const heygen = new FakeHeyGen().start();
    heygen.finalDelay = 5.0;

    await runTest(_service(heygen.server, { textAggregationMode: TextAggregationMode.TOKEN }), {
      framesToSend: [
        new LLMFullResponseStartFrame(),
        new LLMTextFrame({ text: "Still speaking" }),
        new SleepFrame({ sleep: 0.2 }),
        new InterruptionFrame(),
        new SleepFrame({ sleep: 0.2 }),
      ],
    });

    const contextId = (heygen.messages[0] as Dict).context_id;
    expect(heygen.messages).toContainEqual({ close_context: true, context_id: contextId });
    expect(heygen.sockets.length).toBe(1);
  });

  test("test_heygen_websocket_keepalive_never_names_a_closed_context", async () => {
    // Keepalives name only an open context; HeyGen opens a context for any other.
    const heygen = new FakeHeyGen({ finalDelay: 0.3 }).start();
    const shortened: number[] = [];

    const tts = _service(heygen.server, { textAggregationMode: TextAggregationMode.TOKEN });
    // Send the 10 s keepalives every 50 ms.
    const createKeepaliveTask = (tts as any)._createKeepaliveTask.bind(tts);
    (tts as any)._createKeepaliveTask = (interval: number) => {
      if (interval === 10) {
        shortened.push(interval);
        interval = 0.05;
      }
      createKeepaliveTask(interval);
    };

    await runTest(tts, {
      framesToSend: [
        new SleepFrame({ sleep: 0.2 }),
        new LLMFullResponseStartFrame(),
        new LLMTextFrame({ text: "Hello there. " }),
        new SleepFrame({ sleep: 0.2 }),
        new LLMFullResponseEndFrame(),
        new SleepFrame({ sleep: 0.5 }),
      ],
    });

    expect(shortened.length, "the keepalive interval is no longer 10 s").toBeGreaterThan(0);
    const contextId = _spokenContexts(heygen)[0];
    expect(heygen.messages).toContainEqual({ text: "", context_id: contextId });
    expect(heygen.messages.some((m) => m.close_context && m.context_id !== contextId)).toBe(true);
    expect(heygen.stray).toEqual([]);
  });

  test("test_heygen_websocket_turn_without_text_sends_nothing", async () => {
    // A turn that produced no speech, such as a tool call alone, opens no HeyGen context.
    const heygen = new FakeHeyGen().start();

    await runTest(_service(heygen.server), {
      framesToSend: [
        new LLMFullResponseStartFrame(),
        new LLMFullResponseEndFrame(),
        new SleepFrame({ sleep: 0.2 }),
      ],
    });

    expect(heygen.messages).toEqual([]);
  });

  test("test_heygen_websocket_flush_names_only_an_open_context", async () => {
    // Flushing a context the service never opened would open it at HeyGen.
    const heygen = new FakeHeyGen().start();

    const tts = _service(heygen.server);
    await tts.setup(frameProcessorSetup(new TaskManager()));
    try {
      await tts.flushAudio("never-opened");
      await sleepMs(100);
    } finally {
      await tts.cleanup();
    }

    expect(heygen.sockets.length).toBe(1);
    expect(heygen.messages).toEqual([]);
  });

  test("test_heygen_websocket_unsupported_sample_rate_is_resampled", async () => {
    // At a rate HeyGen doesn't offer, the socket asks for 24 kHz, warns once and resamples.
    const heygen = new FakeHeyGen().start();

    const log = spyOn(logger, "warning").mockImplementation(() => {});
    let warnings: string[] = [];
    let downFrames: Awaited<ReturnType<typeof runTest>>[0];
    try {
      [downFrames] = await runTest(_service(heygen.server, { sampleRate: 11025 }), {
        framesToSend: [new TTSSpeakFrame({ text: "Hello." }), new SleepFrame({ sleep: 0.5 })],
      });
    } finally {
      warnings = log.mock.calls.map((c) => String(c[0]));
      log.mockRestore();
    }

    expect(parseQuery((heygen.request as { path: string }).path).output_format).toEqual([
      "pcm_24000",
    ]);
    expect(warnings.filter((w) => w.includes("11025 Hz")).length).toBe(1);
    const audioFrames = downFrames.filter((f) => f instanceof TTSAudioRawFrame);
    expect(audioFrames.length).toBeGreaterThan(0);
    expect(audioFrames.every((f) => f.sampleRate === 11025)).toBe(true);
    const resampled = audioFrames.reduce((n, f) => n + f.audio.length, 0);
    // 24 kHz -> 11.025 kHz is about 0.46x the bytes
    expect(resampled).toBeLessThan(heygen.audio.length * 0.6);
  });

  test("test_heygen_websocket_url_options", async () => {
    // Connection options and settings reach the URL only when given.
    const plain = await _connectionQuery();
    for (const name of [
      "enable_logging",
      "enable_ssml_parsing",
      "end_user_id",
      "apply_text_normalization",
      "expressiveness_boost",
    ]) {
      expect(name in plain).toBe(false);
    }

    const query = await _connectionQuery({
      enableLogging: false,
      enableSsmlParsing: true,
      endUserId: "user-42",
      settings: new HeyGenTTSService.Settings({
        applyTextNormalization: "off",
        expressivenessBoost: 0.5,
      }),
    });
    expect(query.enable_logging).toEqual(["false"]);
    expect(query.enable_ssml_parsing).toEqual(["true"]);
    expect(query.end_user_id).toEqual(["user-42"]);
    expect(query.apply_text_normalization).toEqual(["off"]);
    expect(query.expressiveness_boost).toEqual(["0.5"]);
  });

  test("test_heygen_unsupported_language_is_not_sent", async () => {
    // A language HeyGen doesn't speak is left out, so HeyGen detects the language.
    const requests: RecordedRequest[] = [];
    const server = _makeApp(requests, new Uint8Array(4096));
    const httpTts = _httpTts(server, {
      settings: new HeyGenHttpTTSService.Settings({ language: Language.NO }),
    });
    await runTest(httpTts, { framesToSend: [new TTSSpeakFrame({ text: "Hei." })] });
    expect(Object.keys((requests[0] as RecordedRequest).body)).not.toContain("language");

    const query = await _connectionQuery({
      settings: new HeyGenTTSService.Settings({ language: Language.NO }),
    });
    expect("language" in query).toBe(false);
  });

  // DIVERGENCE: a refused handshake's response body (HeyGen's error envelope) is not available from the standard WebSocket, so the ErrorFrame carries no reason, request ID or INVALID_REQUEST category.
  test.skip("test_heygen_websocket_handshake_refusal_reports_reason", async () => {
    // A refused handshake reaches the ErrorFrame with HeyGen's reason and leaves the service unusable.
    const heygen = new FakeHeyGen({
      processRequest: () => new Response(_ENVELOPE, { status: 400 }),
    }).start();

    const tts = _service(heygen.server);
    const [, upFrames] = await runTest(tts, {
      framesToSend: [new TTSSpeakFrame({ text: "Hello." }), new SleepFrame({ sleep: 0.3 })],
    });

    const errors = upFrames.filter((f) => f instanceof ErrorFrame);
    expect(errors[0]?.error).toContain("Voice not found");
    expect(errors[0]?.error).toContain("req-7");
    expect(errors[0]?.category).toBe(ErrorCategory.INVALID_REQUEST);
    expect(tts.isUsable).toBe(false);
  });

  test("test_heygen_websocket_back_to_back_speech_stays_under_context_limit", async () => {
    // Seven queued sentences never hold more than HeyGen's 5 contexts open at once.
    const heygen = new FakeHeyGen({ finalDelay: 0.2 }).start();

    await runTest(_service(heygen.server), {
      framesToSend: [
        ...Array.from({ length: 7 }, (_, i) => new TTSSpeakFrame({ text: `Sentence ${i}.` })),
        new SleepFrame({ sleep: 2.5 }),
      ],
    });

    expect(new Set(_spokenContexts(heygen)).size).toBe(7);
    expect(heygen.peakOpen).toBeLessThanOrEqual(5);
  });
});
