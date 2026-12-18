// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_assemblyai_tts.py

/**
 * Tests for AssemblyAITTSService against a fake Streaming TTS server.
 *
 * Porting notes:
 * - The fake server (upstream: `websockets.asyncio.server.serve`) is a
 *   `Bun.serve` websocket server on 127.0.0.1.
 * - `monkeypatch.setattr(assemblyai_tts, "_WORD_BOUNDARIES_GRACE_S", x)` and
 *   `"_KEEPALIVE_INTERVAL_S"` → the service's `_wordBoundariesGraceS` /
 *   `_keepaliveIntervalS` instance fields (ES module exports are read-only).
 */

import { describe, expect, test } from "bun:test";
import {
  BotStoppedSpeakingFrame,
  ErrorFrame,
  type Frame,
  InterruptionFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
  TTSAudioRawFrame,
  TTSSpeakFrame,
  TTSStartedFrame,
  TTSStoppedFrame,
  TTSTextFrame,
} from "@pipedog/core/frames/frames";
import { TextAggregationMode } from "@pipedog/core/services/tts_service";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import { bytesToBase64 } from "@pipedog/core/utils/base64";
import {
  AssemblyAITTSService,
  type AssemblyAITTSServiceOptions,
  languageToAssemblyaiTtsLanguage,
} from "../src/tts.ts";

type Dict = Record<string, any>;

// 80 ms of 24 kHz 16-bit mono audio per Audio frame, two frames per request.
const AUDIO_CHUNK = repeatBytes(new Uint8Array([0x01, 0x02]), 1920);
const CHUNK_MS = 80;
const WORD_MS = 50;
// Montgomery, the voice the service sends when no voice is set and the language is English or unset.
const MONTGOMERY_VOICE_ID = "aai-montgomery";

function repeatBytes(bytes: Uint8Array, n: number): Uint8Array {
  const out = new Uint8Array(bytes.length * n);
  for (let i = 0; i < n; i++) out.set(bytes, i * bytes.length);
  return out;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

interface Captured {
  messages: Dict[];
  connections?: number;
  connect_times?: number[];
  path?: string;
  auth?: string | null;
}

interface ServerOptions {
  word_boundaries?: boolean;
  stall_first_flush?: boolean;
  error_after_begin?: Dict | null;
  error_before_begin?: Dict | null;
  error_once?: boolean;
  configuration?: Dict | null;
  expires_in?: number;
  split_words?: (text: string) => string[];
}

interface ConnState {
  path: string;
  auth: string | null;
  flushId: number;
  sessionMs: number;
  buffer: string;
  stalled: boolean;
  closed: boolean;
}

type FakeServer = ReturnType<typeof Bun.serve>;

/**
 * Build a fake server following the documented Streaming TTS protocol.
 *
 * Each Flush is answered with two Audio frames, a FlushDone and (unless
 * `word_boundaries` is false) a WordBoundaries frame placing the request's
 * words on the session timeline. With `stall_first_flush` the first request
 * sends one Audio frame and then waits, so it is still in flight when the
 * client cancels it. `error_after_begin` ends every session (or only the
 * first, with `error_once`) with that Error; `error_before_begin` refuses
 * every session with it in place of Begin. `configuration` adds keys to
 * Begin's configuration, and `expires_in` sets the first session's
 * expires_at; later sessions last an hour. `split_words` splits a request's
 * text into the units WordBoundaries lists.
 */
function serve(captured: Captured, options: ServerOptions = {}): FakeServer {
  const wordBoundaries = options.word_boundaries ?? true;
  const expiresIn = options.expires_in ?? 3600;
  const splitWords =
    options.split_words ?? ((text: string) => text.split(/\s+/).filter((w) => w.length > 0));
  return Bun.serve<ConnState, never>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      const data: ConnState = {
        path: url.pathname + url.search,
        auth: req.headers.get("authorization"),
        flushId: 0,
        sessionMs: 0,
        buffer: "",
        stalled: options.stall_first_flush ?? false,
        closed: false,
      };
      if (srv.upgrade(req, { data })) return undefined;
      return new Response("expected a websocket", { status: 400 });
    },
    websocket: {
      open(ws) {
        captured.connections = (captured.connections ?? 0) + 1;
        captured.connect_times ??= [];
        captured.connect_times.push(performance.now() / 1000);
        captured.path = ws.data.path;
        captured.auth = ws.data.auth;
        const send = (m: Dict) => ws.send(JSON.stringify(m));
        const errorBeforeBegin = options.error_before_begin;
        if (errorBeforeBegin) {
          send({ type: "Error", ...errorBeforeBegin });
          ws.data.closed = true;
          ws.close(errorBeforeBegin.error_code, "See Error message for details");
          return;
        }
        send({
          type: "Begin",
          id: `session-${captured.connections}`,
          expires_at: Date.now() / 1000 + (captured.connections === 1 ? expiresIn : 3600),
          configuration: {
            voice: "jane",
            word_boundaries: wordBoundaries,
            ...(options.configuration ?? {}),
          },
        });
        const errorAfterBegin = options.error_after_begin;
        if (errorAfterBegin && !(options.error_once && captured.connections > 1)) {
          send({ type: "Error", ...errorAfterBegin });
          ws.data.closed = true;
          ws.close(errorAfterBegin.error_code, "See Error message for details");
        }
      },
      message(ws, raw) {
        if (ws.data.closed) return;
        const state = ws.data;
        const send = (m: Dict) => ws.send(JSON.stringify(m));
        const msg = JSON.parse(
          typeof raw === "string" ? raw : new TextDecoder().decode(raw),
        ) as Dict;
        captured.messages.push(msg);
        if (msg.type === "Generate") {
          state.buffer += msg.text;
        } else if (msg.type === "Flush") {
          const audio = bytesToBase64(AUDIO_CHUNK);
          const frame = { type: "Audio", audio, flush_id: state.flushId };
          if (state.stalled) {
            state.stalled = false;
            send(frame);
            // Cancelled audio still holds its place on the timeline.
            state.sessionMs += CHUNK_MS;
            state.flushId += 1;
            state.buffer = "";
            return;
          }
          send(frame);
          send(frame);
          const duration = 2 * CHUNK_MS;
          send({ type: "FlushDone", flush_id: state.flushId, audio_duration_ms: duration });
          if (wordBoundaries) {
            const words = splitWords(state.buffer).map((word, i) => ({
              word,
              start: state.sessionMs + i * WORD_MS,
              end: state.sessionMs + (i + 1) * WORD_MS,
              confidence: 0.9,
            }));
            send({
              type: "WordBoundaries",
              flush_id: state.flushId,
              audio_start_ms: state.sessionMs,
              words,
            });
          }
          state.sessionMs += duration;
          state.flushId += 1;
          state.buffer = "";
        } else if (msg.type === "Cancel") {
          send({ type: "Cancelled", audio_duration_seconds: 0.08 });
          state.flushId += 1;
          state.buffer = "";
        } else if (msg.type === "Terminate") {
          send({
            type: "Termination",
            session_duration_seconds: 0,
            total_input_char_length: 0,
            audio_duration_seconds: 0.0,
          });
          state.closed = true;
          ws.close(1000, "Session ended");
        }
      },
    },
  });
}

async function withServer<T>(server: FakeServer, fn: (server: FakeServer) => Promise<T>) {
  try {
    return await fn(server);
  } finally {
    server.stop(true);
  }
}

function _service(
  server: FakeServer,
  options: Partial<AssemblyAITTSServiceOptions> = {},
): AssemblyAITTSService {
  const port = server.port;
  return new AssemblyAITTSService({
    apiKey: "test-key",
    url: `ws://127.0.0.1:${port}/v1/ws`,
    sampleRate: 24000,
    ...options,
  });
}

function _sent(captured: Captured, msgType: string): Dict[] {
  return captured.messages.filter((m) => m.type === msgType);
}

const count = (frames: Frame[], cls: abstract new (...args: any[]) => Frame) =>
  frames.filter((f) => f instanceof cls).length;

function withTimeout<T>(promise: Promise<T>, seconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), seconds * 1000);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const TEST_TIMEOUT_MS = 15000;

for (const protectedSpeech of [false, true]) {
  for (const fillers of [1, 2]) {
    test(
      `test_token_speak_frame_preserves_unflushed_llm_request[protected=${protectedSpeech}-fillers=${fillers}]`,
      async () => {
        // Filler speech does not steal an LLM turn's unflushed request.
        const captured: Captured = { messages: [] };
        const requests: [string, string][] = [];
        const frames: Frame[] = [
          new LLMFullResponseStartFrame(),
          new LLMTextFrame({ text: "Before " }),
        ];
        for (let number = 0; number < fillers; number++) {
          if (number) frames.push(new LLMTextFrame({ text: "Middle " }));
          const speech = new TTSSpeakFrame({ text: `Filler ${number}.`, appendToContext: false });
          speech.interruptible = !protectedSpeech;
          frames.push(speech);
        }
        frames.push(
          new LLMTextFrame({ text: "after." }),
          new LLMFullResponseEndFrame(),
          new SleepFrame({ sleep: 0.6 }),
          new BotStoppedSpeakingFrame(),
        );
        const server = serve(captured);
        const [down, up] = await withServer(server, async (server) => {
          const service = _service(server, {
            textAggregationMode: TextAggregationMode.TOKEN,
            stopFrameTimeoutS: 0.3,
          });
          service.eventHandler(
            "on_tts_request",
            async (_s: any, contextId: string, text: string) => {
              requests.push([contextId, text]);
            },
          );
          return await withTimeout(runTest(service, { framesToSend: frames }), 5);
        });
        const groups: string[] = [];
        let buffer = "";
        for (const msg of captured.messages) {
          if (msg.type === "Generate") buffer += msg.text;
          else if (msg.type === "Flush") {
            groups.push(buffer);
            buffer = "";
          }
        }
        const audio = down.filter((f) => f instanceof TTSAudioRawFrame) as TTSAudioRawFrame[];
        const llmId = requests[0]?.[0] as string;
        const byContext: Record<string, number> = {};
        for (const [cid] of requests) {
          byContext[cid] = audio
            .filter((f) => f.contextId === cid)
            .reduce((n, f) => n + f.audio.length, 0);
        }
        const expectedGroups = ["Before "];
        for (let number = 0; number < fillers; number++) {
          if (number) expectedGroups.push("Middle ");
          expectedGroups.push(`Filler ${number}.`);
        }
        expectedGroups.push("after.");
        expect(groups).toEqual(expectedGroups);
        expect(byContext[llmId]).toEqual(AUDIO_CHUNK.length * 2 * (fillers + 1));
        for (const [cid, text] of requests) {
          if (text.startsWith("Filler")) {
            expect(byContext[cid]).toEqual(AUDIO_CHUNK.length * 2);
            expect(
              audio
                .filter((f) => f.contextId === cid)
                .every((f) => f.interruptible === !protectedSpeech),
            ).toBe(true);
          }
        }
        expect(audio.filter((f) => f.contextId === llmId).every((f) => f.interruptible)).toBe(true);
        expect(up.some((f) => f instanceof ErrorFrame)).toBe(false);
        expect(captured.connections).toEqual(1);
      },
      TEST_TIMEOUT_MS,
    );
  }
}

/** A Cancel may advance the server's next ID by more than one. */
function skippingCancelServer(
  captured: Captured,
  skip: number,
  options: { empty_first?: boolean; cancel_delay?: number } = {},
): FakeServer {
  const emptyFirst = options.empty_first ?? false;
  const cancelDelay = options.cancel_delay ?? 0;
  interface SkipState {
    flushId: number;
    sessionMs: number;
    buffer: string;
    emptyDue: boolean;
    queue: Promise<void>;
  }
  return Bun.serve<SkipState, never>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const data: SkipState = {
        flushId: 0,
        sessionMs: 0,
        buffer: "",
        emptyDue: false,
        queue: Promise.resolve(),
      };
      if (srv.upgrade(req, { data })) return undefined;
      return new Response("expected a websocket", { status: 400 });
    },
    websocket: {
      open(ws) {
        captured.connections = (captured.connections ?? 0) + 1;
        ws.send(
          JSON.stringify({
            type: "Begin",
            id: "skipping",
            expires_at: Date.now() / 1000 + 3600,
            configuration: { word_boundaries: true },
          }),
        );
      },
      message(ws, raw) {
        // Messages are handled one at a time, in order.
        const state = ws.data;
        state.queue = state.queue.then(async () => {
          const send = (m: Dict) => ws.send(JSON.stringify(m));
          const msg = JSON.parse(
            typeof raw === "string" ? raw : new TextDecoder().decode(raw),
          ) as Dict;
          captured.messages.push(msg);
          if (msg.type === "Generate") {
            state.buffer += msg.text;
          } else if (msg.type === "Cancel") {
            // A tail already in transit belongs to an old request.
            send({
              type: "Audio",
              audio: bytesToBase64(AUDIO_CHUNK),
              flush_id: Math.max(0, state.flushId - 1),
            });
            state.flushId += skip;
            state.buffer = "";
            state.emptyDue = emptyFirst;
            await new Promise((r) => setTimeout(r, cancelDelay * 1000));
            send({ type: "Cancelled", audio_duration_seconds: 0.08 });
          } else if (msg.type === "Flush") {
            const text = state.buffer;
            state.buffer = "";
            const interrupted = text.startsWith("Interrupted");
            const duration = state.emptyDue ? 0 : CHUNK_MS;
            if (duration) {
              send({ type: "Audio", audio: bytesToBase64(AUDIO_CHUNK), flush_id: state.flushId });
            }
            if (!interrupted) {
              send({ type: "FlushDone", flush_id: state.flushId, audio_duration_ms: duration });
              if (duration) {
                send({
                  type: "WordBoundaries",
                  flush_id: state.flushId,
                  audio_start_ms: state.sessionMs,
                  words: text
                    .split(/\s+/)
                    .filter((w) => w.length > 0)
                    .map((word, i) => ({
                      word,
                      start: state.sessionMs + i * 10,
                      end: state.sessionMs + (i + 1) * 10,
                    })),
                });
              }
            }
            state.emptyDue = false;
            state.sessionMs += duration;
            state.flushId += 1;
          }
        });
      },
    },
  });
}

for (const skip of [1, 4, 9]) {
  for (const tokenMode of [false, true]) {
    test(
      `test_repeated_interruptions_follow_server_flush_ids[skip=${skip}-token_mode=${tokenMode}]`,
      async () => {
        // New replies survive skipped IDs, queued requests and repeated barge-in.
        const captured: Captured = { messages: [] };
        const mode = tokenMode ? TextAggregationMode.TOKEN : TextAggregationMode.SENTENCE;
        const frames: Frame[] = [];
        for (let number = 0; number < 2; number++) {
          frames.push(
            new LLMFullResponseStartFrame(),
            new LLMTextFrame({ text: `Interrupted ${number}. ` }),
            new LLMTextFrame({ text: "Interrupted tail. " }),
            new LLMFullResponseEndFrame(),
            new SleepFrame({ sleep: 0.1 }),
            new InterruptionFrame(),
            new SleepFrame({ sleep: 0.05 }),
            new TTSSpeakFrame({ text: `Recovered ${number}.` }),
            new SleepFrame({ sleep: 0.15 }),
            new BotStoppedSpeakingFrame(),
          );
        }
        let service!: AssemblyAITTSService;
        const [down, up] = await withServer(skippingCancelServer(captured, skip), (server) => {
          service = _service(server, { textAggregationMode: mode, stopFrameTimeoutS: 0.3 });
          return withTimeout(runTest(service, { framesToSend: frames }), 5);
        });
        const words = down.filter((f) => f instanceof TTSTextFrame).map((f) => f.text);
        expect(words).toEqual(["Recovered", "0.", "Recovered", "1."]);
        expect(_sent(captured, "Cancel").length).toEqual(2);
        expect(captured.connections).toEqual(1);
        expect(up.some((f) => f instanceof ErrorFrame)).toBe(false);
        expect(service.getAudioContexts().length).toEqual(0);
      },
      TEST_TIMEOUT_MS,
    );
  }
}

test(
  "test_empty_flush_done_after_cancel_anchors_next_audio_request",
  async () => {
    // An empty request's FlushDone establishes the ID before the next Audio.
    const captured: Captured = { messages: [] };
    const [down] = await withServer(
      skippingCancelServer(captured, 7, { empty_first: true }),
      (server) =>
        withTimeout(
          runTest(_service(server, { stopFrameTimeoutS: 0.3 }), {
            framesToSend: [
              new TTSSpeakFrame({ text: "Interrupted reply." }),
              new SleepFrame({ sleep: 0.1 }),
              new InterruptionFrame(),
              new SleepFrame({ sleep: 0.05 }),
              new TTSSpeakFrame({ text: "Silent." }),
              new SleepFrame({ sleep: 0.4 }),
              new TTSSpeakFrame({ text: "Recovered audio." }),
              new SleepFrame({ sleep: 0.2 }),
            ],
          }),
          5,
        ),
    );
    const words = down.filter((f) => f instanceof TTSTextFrame).map((f) => f.text);
    expect(words).toEqual(["Recovered", "audio."]);
  },
  TEST_TIMEOUT_MS,
);

test(
  "test_queued_replies_after_overlapping_cancel_acknowledgments",
  async () => {
    // Two outstanding Cancels gate stale audio before rebasing queued new requests.
    const captured: Captured = { messages: [] };
    let service!: AssemblyAITTSService;
    const [down, up] = await withServer(
      skippingCancelServer(captured, 5, { cancel_delay: 0.1 }),
      (server) => {
        service = _service(server, { stopFrameTimeoutS: 0.5 });
        return withTimeout(
          runTest(service, {
            framesToSend: [
              new TTSSpeakFrame({ text: "Interrupted first." }),
              new SleepFrame({ sleep: 0.03 }),
              new InterruptionFrame(),
              new SleepFrame({ sleep: 0.02 }),
              new TTSSpeakFrame({ text: "Interrupted second." }),
              new SleepFrame({ sleep: 0.02 }),
              new InterruptionFrame(),
              new SleepFrame({ sleep: 0.02 }),
              new LLMFullResponseStartFrame(),
              new LLMTextFrame({ text: "Recovered first. " }),
              new LLMTextFrame({ text: "Recovered second." }),
              new LLMFullResponseEndFrame(),
              new SleepFrame({ sleep: 0.4 }),
            ],
          }),
          5,
        );
      },
    );
    const words = down.filter((f) => f instanceof TTSTextFrame).map((f) => f.text);
    expect(words).toEqual(["Recovered", "first.", "Recovered", "second."]);
    const recovered = new Set(
      down.filter((f) => f instanceof TTSTextFrame).map((f) => (f as TTSTextFrame).contextId),
    );
    const audio = concatBytes(
      down
        .filter((f) => f instanceof TTSAudioRawFrame && recovered.has(f.contextId))
        .map((f) => (f as TTSAudioRawFrame).audio),
    );
    expect(audio).toEqual(concatBytes([AUDIO_CHUNK, AUDIO_CHUNK]));
    expect(_sent(captured, "Cancel").length).toEqual(2);
    expect(up.some((f) => f instanceof ErrorFrame)).toBe(false);
    expect(service.getAudioContexts().length).toEqual(0);
    expect(captured.connections).toEqual(1);
  },
  TEST_TIMEOUT_MS,
);

test("test_speak_streams_audio_and_words", async () => {
  // A TTSSpeakFrame is sent as one flushed request and its audio and words come back.
  const captured: Captured = { messages: [] };
  const [downFrames, upFrames] = await withServer(serve(captured), (server) =>
    runTest(_service(server), {
      framesToSend: [
        new TTSSpeakFrame({ text: "Hello from AssemblyAI." }),
        new SleepFrame({ sleep: 0.3 }),
        new BotStoppedSpeakingFrame(),
      ],
    }),
  );

  expect([...downFrames, ...upFrames].some((f) => f instanceof ErrorFrame)).toBe(false);
  expect(count(downFrames, TTSStartedFrame)).toEqual(1);
  expect(count(downFrames, TTSStoppedFrame)).toEqual(1);
  const audio = concatBytes(
    downFrames.filter((f) => f instanceof TTSAudioRawFrame).map((f) => f.audio),
  );
  expect(audio).toEqual(concatBytes([AUDIO_CHUNK, AUDIO_CHUNK]));
  const words = downFrames.filter((f) => f instanceof TTSTextFrame).map((f) => f.text);
  expect(words).toEqual(["Hello", "from", "AssemblyAI."]);

  // The key goes in the header raw, and the session is configured in the URL.
  expect(captured.auth).toEqual("test-key");
  const query = new URL(captured.path as string, "ws://x").searchParams;
  expect(query.getAll("sample_rate")).toEqual(["24000"]);
  expect(query.getAll("encoding")).toEqual(["pcm_s16le"]);
  expect(captured.messages.map((m) => m.type)).toEqual(["Generate", "Flush"]);
  expect(captured.connections).toEqual(1);
});

test("test_llm_turn_flushes_each_sentence_into_one_context", async () => {
  // Each sentence is its own request, and the turn's words stay in order.
  const captured: Captured = { messages: [] };
  const tokens = "Hi there! Thanks for calling. How can I help?".split(" ");
  const [downFrames] = await withServer(serve(captured), (server) =>
    runTest(_service(server), {
      framesToSend: [
        new LLMFullResponseStartFrame(),
        ...tokens.map((token) => new LLMTextFrame({ text: `${token} ` })),
        new LLMFullResponseEndFrame(),
        new SleepFrame({ sleep: 0.3 }),
        new BotStoppedSpeakingFrame(),
      ],
    }),
  );

  const generates = _sent(captured, "Generate").map((m) => m.text);
  expect(generates).toEqual(["Hi there!", "Thanks for calling.", "How can I help?"]);
  expect(_sent(captured, "Flush").length).toEqual(3);

  expect(count(downFrames, TTSStartedFrame)).toEqual(1);
  expect(count(downFrames, TTSStoppedFrame)).toEqual(1);
  const wordFrames = downFrames.filter((f) => f instanceof TTSTextFrame);
  expect(wordFrames.map((f) => f.text)).toEqual(tokens);
  // Word times are on the session's timeline, measured from the turn's first audio.
  const pts = wordFrames.map((f) => f.pts as number);
  expect(pts).toEqual([...pts].sort((a, b) => a - b));
  expect((pts[2] as number) - (pts[0] as number)).toEqual(CHUNK_MS * 2 * 1_000_000);
});

// Units as the server lists them in Japanese, Chinese and Cantonese: each Han or
// kana character, with the punctuation around it, and each run of other letters
// and numbers.
const _CJK = "぀-ヿ一-鿿";
const _CJK_PUNCT = "、。，！？「」";
const _CJK_UNITS = new RegExp(
  `[「]*[${_CJK}][${_CJK_PUNCT}]*|[^\\s${_CJK}${_CJK_PUNCT}]+[${_CJK_PUNCT}]*`,
  "g",
);

function _cjkUnits(text: string): string[] {
  return text.match(_CJK_UNITS) ?? [];
}

test("test_japanese_words_keep_the_text_spacing", async () => {
  // Character units are not words: the transcript keeps the text's own spacing.
  const captured: Captured = { messages: [] };
  const text = "私はiPhone 15で写真を撮りました。";
  const [downFrames] = await withServer(serve(captured, { split_words: _cjkUnits }), (server) => {
    const service = _service(server, {
      settings: new AssemblyAITTSService.Settings({ language: Language.JA }),
    });
    return runTest(service, {
      framesToSend: [
        new TTSSpeakFrame({ text }),
        new SleepFrame({ sleep: 0.3 }),
        new BotStoppedSpeakingFrame(),
      ],
    });
  });

  const wordFrames = downFrames.filter((f) => f instanceof TTSTextFrame);
  expect(wordFrames.length).toEqual(_cjkUnits(text).length);
  expect(wordFrames.every((f) => f.includesInterFrameSpaces)).toBe(true);
  expect(wordFrames.map((f) => f.text).join("")).toEqual(text);
});

test("test_voice_language_reported_by_begin_decides_word_spacing", async () => {
  // Without a language set, the session speaks the voice's own, as Begin reports it.
  const captured: Captured = { messages: [] };
  const text = "こんにちは、元気ですか？";
  const [downFrames] = await withServer(
    serve(captured, { split_words: _cjkUnits, configuration: { language: "japanese" } }),
    (server) => {
      const service = _service(server, {
        settings: new AssemblyAITTSService.Settings({ voice: "aai-kanon" }),
      });
      return runTest(service, {
        framesToSend: [
          new TTSSpeakFrame({ text }),
          new SleepFrame({ sleep: 0.3 }),
          new BotStoppedSpeakingFrame(),
        ],
      });
    },
  );

  const wordFrames = downFrames.filter((f) => f instanceof TTSTextFrame);
  expect(wordFrames.every((f) => f.includesInterFrameSpaces)).toBe(true);
  expect(wordFrames.map((f) => f.text).join("")).toEqual(text);
});

test("test_chinese_turn_has_no_space_between_sentences", async () => {
  // A Chinese reply's sentences join as written, without a space added between them.
  const captured: Captured = { messages: [] };
  const sentences = ["我用iPhone15拍照。", "「你好」，他说。"];
  const text = sentences.join("");
  const [downFrames] = await withServer(serve(captured, { split_words: _cjkUnits }), (server) => {
    const service = _service(server, {
      settings: new AssemblyAITTSService.Settings({ language: Language.ZH }),
    });
    return runTest(service, {
      framesToSend: [
        new LLMFullResponseStartFrame(),
        ...Array.from(text).map((ch) => new LLMTextFrame({ text: ch })),
        new LLMFullResponseEndFrame(),
        new SleepFrame({ sleep: 0.3 }),
        new BotStoppedSpeakingFrame(),
      ],
    });
  });

  const generates = _sent(captured, "Generate").map((m) => m.text);
  expect(generates).toEqual(sentences);
  const wordFrames = downFrames.filter((f) => f instanceof TTSTextFrame);
  expect(wordFrames.every((f) => f.includesInterFrameSpaces)).toBe(true);
  expect(wordFrames.map((f) => f.text).join("")).toEqual(text);
});

test("test_missing_word_boundaries_still_close_the_context", async () => {
  // Without WordBoundaries the context closes after the grace period and keeps its text.
  const captured: Captured = { messages: [] };
  // Begin promises WordBoundaries, but none ever arrive.
  const [downFrames] = await withServer(
    serve(captured, { word_boundaries: false, configuration: { word_boundaries: true } }),
    (server) =>
      runTest(_service(server), {
        framesToSend: [
          new TTSSpeakFrame({ text: "Hello from AssemblyAI." }),
          // The grace period for WordBoundaries is a second.
          new SleepFrame({ sleep: 1.5 }),
          new BotStoppedSpeakingFrame(),
        ],
      }),
  );

  expect(count(downFrames, TTSStoppedFrame)).toEqual(1);
  // The context closes within the sleep, ahead of the frame sent after it.
  const types = downFrames.map((f) => f.constructor);
  expect(types.indexOf(TTSStoppedFrame)).toBeLessThan(types.indexOf(BotStoppedSpeakingFrame));
  const text = downFrames
    .filter((f) => f instanceof TTSTextFrame)
    .map((f) => f.text)
    .join(" ");
  expect(text).toEqual("Hello from AssemblyAI.");
});

test("test_interruption_cancels_without_reconnecting", async () => {
  // An interruption sends Cancel, drops the cancelled audio and reuses the session.
  const captured: Captured = { messages: [] };
  let service!: AssemblyAITTSService;
  const [downFrames] = await withServer(serve(captured, { stall_first_flush: true }), (server) => {
    service = _service(server);
    return runTest(service, {
      framesToSend: [
        new TTSSpeakFrame({ text: "This reply gets cut off." }),
        new SleepFrame({ sleep: 0.2 }),
        new InterruptionFrame(),
        new SleepFrame({ sleep: 0.1 }),
        new TTSSpeakFrame({ text: "Go ahead." }),
        new SleepFrame({ sleep: 0.3 }),
        new BotStoppedSpeakingFrame(),
      ],
    });
  });

  expect(_sent(captured, "Cancel").length).toEqual(1);
  expect(captured.connections).toEqual(1);
  const words = downFrames.filter((f) => f instanceof TTSTextFrame).map((f) => f.text);
  expect(words.slice(-2)).toEqual(["Go", "ahead."]);
  expect(service.getAudioContexts().length).toEqual(0);
});

test("test_interruption_after_synthesis_finished_sends_no_cancel", async () => {
  // Once every request has been answered there is nothing to cancel on the server.
  const captured: Captured = { messages: [] };
  await withServer(serve(captured), (server) =>
    runTest(_service(server), {
      framesToSend: [
        new TTSSpeakFrame({ text: "Hello from AssemblyAI." }),
        new SleepFrame({ sleep: 0.3 }),
        new InterruptionFrame(),
        new SleepFrame({ sleep: 0.1 }),
      ],
    }),
  );

  expect(_sent(captured, "Cancel").length).toEqual(0);
});

function _error(code: number, errorType: string | null, text: string, fields: Dict = {}): Dict {
  const error: Dict = { error_code: code, error: text };
  if (errorType) {
    Object.assign(error, { error_type: errorType, retryable: false, param: null });
  }
  Object.assign(error, fields);
  return error;
}

const errorTexts = (frames: Frame[]) =>
  frames.filter((f) => f instanceof ErrorFrame).map((f) => f.error);

test("test_missing_voice_makes_the_service_unusable", async () => {
  // A voice that can't be found fails the same way on every retry.
  const captured: Captured = { messages: [] };
  const error = _error(3012, "voice_not_found", "The requested voice was not found.", {
    param: "voice_id",
  });
  let service!: AssemblyAITTSService;
  const [, upFrames] = await withServer(
    serve(captured, { error_before_begin: error }),
    (server) => {
      service = _service(server, {
        settings: new AssemblyAITTSService.Settings({ voice: "nobody" }),
      });
      return runTest(service, { framesToSend: [new SleepFrame({ sleep: 0.3 })] });
    },
  );

  expect(service.isUsable).toBe(false);
  expect(errorTexts(upFrames).some((e) => e.includes("3012 voice_not_found"))).toBe(true);
  expect(captured.connections).toEqual(1);
});

for (const model of [null, "assemblyai-tts-1-1"]) {
  test(`test_unpaired_voice_suggests_naming_the_model_without_one[${model}]`, async () => {
    // A custom voice ready only on an older model is refused by the default model.
    const captured: Captured = { messages: [] };
    const error = _error(
      3014,
      "voice_not_paired",
      "Voice is not ready on model assemblyai-tts-1-1.",
      {
        param: "voice_id",
      },
    );
    const [, upFrames] = await withServer(
      serve(captured, { error_before_begin: error }),
      (server) => {
        const service = _service(server, {
          settings: new AssemblyAITTSService.Settings({ voice: "my-clone", model }),
        });
        return runTest(service, { framesToSend: [new SleepFrame({ sleep: 0.3 })] });
      },
    );

    const errors = errorTexts(upFrames);
    expect(errors.some((e) => e.includes("3014 voice_not_paired"))).toBe(true);
    const hinted = errors.some((e) => e.includes('model="assemblyai-tts-1"'));
    expect(hinted).toBe(model === null);
  });
}

test("test_unspeakable_text_is_not_permanent", async () => {
  // A text the server can't split fails that text only; the service reconnects.
  const captured: Captured = { messages: [] };
  const error = _error(
    3006,
    "invalid_request",
    "Text contains a 900-character segment too long to synthesize. Add spaces or punctuation.",
  );
  let service!: AssemblyAITTSService;
  const [, upFrames] = await withServer(
    serve(captured, { error_after_begin: error, error_once: true }),
    (server) => {
      service = _service(server, { reconnectBackoffMinWait: 0, reconnectBackoffMaxWait: 0 });
      return runTest(service, { framesToSend: [new SleepFrame({ sleep: 0.3 })] });
    },
  );

  expect(service.isUsable).toBe(true);
  expect(upFrames.some((f) => f instanceof ErrorFrame)).toBe(true);
  expect(captured.connections).toEqual(2);
});

test("test_rejected_key_makes_the_service_unusable", async () => {
  // A credential refused before Begin fails the same way on every retry.
  const captured: Captured = { messages: [] };
  const error = _error(1008, "unauthorized", "Unauthorized: Invalid API key");
  let service!: AssemblyAITTSService;
  const [, upFrames] = await withServer(
    serve(captured, { error_before_begin: error }),
    (server) => {
      service = _service(server);
      return runTest(service, { framesToSend: [new SleepFrame({ sleep: 0.3 })] });
    },
  );

  expect(service.isUsable).toBe(false);
  expect(errorTexts(upFrames).some((e) => e.includes("1008 unauthorized"))).toBe(true);
  expect(captured.connections).toEqual(1);
});

test("test_error_without_error_type_after_begin_is_not_permanent", async () => {
  // An error after Begin is reported but left to the reconnect to settle.
  const captured: Captured = { messages: [] };
  const error = _error(3006, null, "Unsupported preset voice 'nobody'.");
  let service!: AssemblyAITTSService;
  const [, upFrames] = await withServer(
    serve(captured, { error_after_begin: error, error_once: true }),
    (server) => {
      service = _service(server);
      return runTest(service, { framesToSend: [new SleepFrame({ sleep: 0.3 })] });
    },
  );

  expect(service.isUsable).toBe(true);
  expect(errorTexts(upFrames).some((e) => e.includes("error 3006: Unsupported"))).toBe(true);
  expect(captured.connections).toEqual(2);
});

test("test_routine_session_end_is_not_an_error", async () => {
  // An expired session reconnects without reporting an error.
  const captured: Captured = { messages: [] };
  const error = _error(
    3008,
    "session_expired",
    "Session reached its maximum duration; open a new connection to continue",
    { retryable: true },
  );
  const [, upFrames] = await withServer(
    serve(captured, { error_after_begin: error, error_once: true }),
    (server) => runTest(_service(server), { framesToSend: [new SleepFrame({ sleep: 0.3 })] }),
  );

  expect(upFrames.some((f) => f instanceof ErrorFrame)).toBe(false);
  expect(captured.connections).toEqual(2);
});

test("test_reconnect_waits_for_retry_after_seconds", async () => {
  // A retryable refusal is retried no sooner than the server asks.
  const captured: Captured = { messages: [] };
  const error = _error(
    3005,
    "at_capacity",
    "The TTS service is at capacity; please retry in 1 seconds.",
    { retryable: true, retry_after_seconds: 0.4 },
  );
  let service!: AssemblyAITTSService;
  await withServer(serve(captured, { error_after_begin: error, error_once: true }), (server) => {
    service = _service(server);
    return runTest(service, { framesToSend: [new SleepFrame({ sleep: 1.5 })] });
  });

  expect(service.isUsable).toBe(true);
  expect(captured.connect_times?.length).toEqual(2);
  const [first, second] = captured.connect_times as [number, number];
  expect(second - first).toBeGreaterThanOrEqual(0.4);
});

test("test_begin_limits_size_generate_messages", async () => {
  // Generate texts are split at the limit Begin reports and joined as sent.
  const captured: Captured = { messages: [] };
  const limits = { limits: { max_generate_text_length: 8 } };
  await withServer(serve(captured, { configuration: limits }), (server) =>
    runTest(_service(server), {
      framesToSend: [
        new SleepFrame({ sleep: 0.1 }),
        new TTSSpeakFrame({ text: "Hello from AssemblyAI." }),
        new SleepFrame({ sleep: 0.3 }),
        new BotStoppedSpeakingFrame(),
      ],
    }),
  );

  const generates: string[] = _sent(captured, "Generate").map((m) => m.text);
  expect(generates.every((text) => text.length <= 8)).toBe(true);
  expect(generates.join("")).toEqual("Hello from AssemblyAI.");
});

test("test_idle_session_is_kept_alive", async () => {
  // An idle session sends KeepAlive, since the server closes sessions that go quiet.
  const captured: Captured = { messages: [] };
  await withServer(serve(captured), (server) => {
    const service = _service(server);
    (service as any)._keepaliveIntervalS = 0.1;
    return runTest(service, { framesToSend: [new SleepFrame({ sleep: 0.35 })] });
  });

  expect(_sent(captured, "KeepAlive").length).toBeGreaterThanOrEqual(2);
});

test("test_expiring_session_is_renewed_between_requests", async () => {
  // A session near expires_at is replaced before the next request, keeping the turn.
  const captured: Captured = { messages: [] };
  const [downFrames] = await withServer(serve(captured, { expires_in: 1.0 }), (server) =>
    runTest(_service(server), {
      framesToSend: [
        new TTSSpeakFrame({ text: "First reply." }),
        new SleepFrame({ sleep: 0.8 }),
        new BotStoppedSpeakingFrame(),
        new TTSSpeakFrame({ text: "Second reply." }),
        new SleepFrame({ sleep: 0.3 }),
        new BotStoppedSpeakingFrame(),
      ],
    }),
  );

  expect(captured.connections).toEqual(2);
  const words = downFrames.filter((f) => f instanceof TTSTextFrame).map((f) => f.text);
  expect(words).toEqual(["First", "reply.", "Second", "reply."]);
});

test("test_session_renewed_mid_turn_keeps_word_times", async () => {
  // A turn that spans a renewal keeps its word times measured from its first audio.
  const captured: Captured = { messages: [] };
  const tokens = ["Hi ", "there! ", "Thanks ", "for ", "calling. ", "Bye."];
  const [downFrames] = await withServer(serve(captured, { expires_in: 1.0 }), (server) =>
    runTest(_service(server), {
      framesToSend: [
        new LLMFullResponseStartFrame(),
        ...tokens.slice(0, 3).map((token) => new LLMTextFrame({ text: token })),
        // The first sentence is spoken and the session nears expires_at.
        new SleepFrame({ sleep: 0.8 }),
        ...tokens.slice(3).map((token) => new LLMTextFrame({ text: token })),
        new LLMFullResponseEndFrame(),
        new SleepFrame({ sleep: 0.3 }),
        new BotStoppedSpeakingFrame(),
      ],
    }),
  );

  expect(captured.connections).toEqual(2);
  const wordFrames = downFrames.filter((f) => f instanceof TTSTextFrame);
  expect(wordFrames.map((f) => f.text)).toEqual(tokens.map((token) => token.trim()));
  // Each sentence's words follow the audio of the sentences before it.
  const start = wordFrames[0]?.pts as number;
  const offsetsMs = wordFrames.map((f) => Math.floor(((f.pts as number) - start) / 1_000_000));
  expect(offsetsMs).toEqual([
    0,
    WORD_MS,
    2 * CHUNK_MS,
    2 * CHUNK_MS + WORD_MS,
    2 * CHUNK_MS + 2 * WORD_MS,
    4 * CHUNK_MS,
  ]);
});

test("test_context_recreated_after_quiet_timeout_restarts_word_times", async () => {
  // Words after a context times out mid-turn are timed from the recreated context's audio.
  const captured: Captured = { messages: [] };
  const wordTimes: (readonly [string, number])[] = [];
  const [downFrames] = await withServer(serve(captured), (server) => {
    const service = _service(server, { stopFrameTimeoutS: 0.3 });
    const addWordTimestamps = service.addWordTimestamps.bind(service);
    service.addWordTimestamps = async (times, contextId = null, options = {}) => {
      wordTimes.push(...times);
      await addWordTimestamps(times, contextId, options);
    };
    return runTest(service, {
      framesToSend: [
        new LLMFullResponseStartFrame(),
        new LLMTextFrame({ text: "Hi there! " }),
        new LLMTextFrame({ text: "Thanks " }),
        // The turn goes quiet for longer than stop_frame_timeout_s.
        new SleepFrame({ sleep: 0.8 }),
        new LLMTextFrame({ text: "for calling. " }),
        new LLMTextFrame({ text: "Bye." }),
        new LLMFullResponseEndFrame(),
        new SleepFrame({ sleep: 0.3 }),
        new BotStoppedSpeakingFrame(),
      ],
    });
  });

  expect(count(downFrames, TTSStartedFrame)).toEqual(2);
  expect(wordTimes.map(([word]) => word)).toEqual([
    "Hi",
    "there!",
    "Thanks",
    "for",
    "calling.",
    "Bye.",
  ]);
  // The recreated context's words start again from zero.
  const offsetsMs = wordTimes.map(([, time]) => Math.round(time * 1000));
  expect(offsetsMs).toEqual([0, WORD_MS, 0, WORD_MS, 2 * WORD_MS, 2 * CHUNK_MS]);
});

async function _connectQuery(
  settings: InstanceType<typeof AssemblyAITTSService.Settings> | null = null,
  sampleRate = 24000,
): Promise<URLSearchParams> {
  // Connect to the fake server and return the connect URL's query.
  const captured: Captured = { messages: [] };
  return await withServer(serve(captured), async (server) => {
    const service = new AssemblyAITTSService({
      apiKey: "test-key",
      url: `ws://127.0.0.1:${server.port}/v1/ws`,
      sampleRate,
      settings,
    });
    await runTest(service, { framesToSend: [] });
    return new URL(captured.path as string, "ws://x").searchParams;
  });
}

test("test_language_is_sent_when_set", async () => {
  const query = await _connectQuery(
    new AssemblyAITTSService.Settings({ voice: "aai-jane", language: Language.ES }),
    16000,
  );
  expect(query.getAll("voice_id")).toEqual(["aai-jane"]);
  expect(query.getAll("language")).toEqual(["spanish"]);
  expect(query.getAll("sample_rate")).toEqual(["16000"]);
});

test("test_language_enum_maps_to_language_name", () => {
  const service = new AssemblyAITTSService({
    apiKey: "test-key",
    settings: new AssemblyAITTSService.Settings({ language: Language.DE_DE }),
  });
  expect(service.settings.language).toEqual("german");
});

test("test_default_voice_is_sent_and_language_is_left_to_the_server", async () => {
  const query = await _connectQuery();
  expect(query.getAll("voice_id")).toEqual([MONTGOMERY_VOICE_ID]);
  expect(query.has("language")).toBe(false);
});

for (const language of [null, Language.EN, Language.EN_GB, "english"] as const) {
  test(`test_montgomery_speaks_english_without_a_voice[${language}]`, async () => {
    const query = await _connectQuery(
      new AssemblyAITTSService.Settings({ voice: null, language: language as any }),
    );
    expect(query.getAll("voice_id")).toEqual([MONTGOMERY_VOICE_ID]);
  });
}

for (const language of [Language.JA, Language.ES, "korean"] as const) {
  test(`test_other_languages_without_a_voice_use_the_language_default_voice[${language}]`, async () => {
    const query = await _connectQuery(
      new AssemblyAITTSService.Settings({ language: language as any }),
    );
    expect(query.has("voice_id")).toBe(false);
  });
}

test("test_voice_is_sent_in_any_language", async () => {
  const query = await _connectQuery(
    new AssemblyAITTSService.Settings({ voice: "aai-jane", language: Language.JA }),
  );
  expect(query.getAll("voice_id")).toEqual(["aai-jane"]);
  expect(query.getAll("language")).toEqual(["japanese"]);
});

const TTS_1_1_LANGUAGES: [Language, string][] = [
  [Language.AF, "afrikaans"],
  [Language.AR_EG, "arabic"],
  [Language.CA, "catalan"],
  [Language.DA, "danish"],
  [Language.NL_BE, "dutch"],
  [Language.FI, "finnish"],
  [Language.HE, "hebrew"],
  [Language.HI, "hindi"],
  [Language.JA_JP, "japanese"],
  [Language.KO, "korean"],
  [Language.RO, "romanian"],
  [Language.RU, "russian"],
  [Language.SV, "swedish"],
  [Language.TR, "turkish"],
  [Language.UR_PK, "urdu"],
  [Language.VI, "vietnamese"],
  // Mandarin
  [Language.ZH, "chinese"],
  [Language.ZH_CN, "chinese"],
  [Language.ZH_TW, "chinese"],
  [Language.CMN, "chinese"],
  [Language.CMN_CN, "chinese"],
  // Cantonese, including Hong Kong Chinese
  [Language.YUE, "cantonese"],
  [Language.YUE_CN, "cantonese"],
  [Language.ZH_HK, "cantonese"],
  // Bokmål, the only Norwegian the API speaks
  [Language.NO, "norwegian"],
  [Language.NB_NO, "norwegian"],
  [Language.NN, "norwegian"],
];
for (const [language, name] of TTS_1_1_LANGUAGES) {
  test(`test_assemblyai_tts_1_1_languages_map_to_language_names[${language}-${name}]`, () => {
    expect(languageToAssemblyaiTtsLanguage(language)).toEqual(name);
  });
}

test("test_cloned_voice_and_model_are_sent", async () => {
  const query = await _connectQuery(
    new AssemblyAITTSService.Settings({
      voice: "01a142a4-66f3-7315-b15f-668b6edfb595",
      model: "assemblyai-tts-1",
    }),
  );
  expect(query.getAll("voice_id")).toEqual(["01a142a4-66f3-7315-b15f-668b6edfb595"]);
  expect(query.getAll("model_id")).toEqual(["assemblyai-tts-1"]);
  expect(query.has("voice")).toBe(false);
  expect(query.has("language")).toBe(false);
});

describe("sync", () => {
  test("test_voice_id_key_sets_the_voice", () => {
    // A settings update keyed `voice_id`, as other services take it, sets the voice.
    const delta = AssemblyAITTSService.Settings.fromMapping({ voice_id: "aai-mary" });
    expect(delta.voice).toEqual("aai-mary");
  });
});
