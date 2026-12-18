// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_elevenlabs_tts.py

/**
 * Tests for the ElevenLabs TTS services.
 *
 * Porting notes:
 * - `monkeypatch.setattr("...websocket_connect", connect)` assigns the
 *   service instance's `_websocketConnect`.
 * - The fake `aiohttp_session` becomes a `fetch` option.
 * - `fast_keepalive` patches `sleep` of `@pipedog/asyncio` with `mock.module`.
 * - Upstream tests that need the deprecated `PronunciationDictionaryLocator`
 *   are `test.skip` (the class is not ported).
 */

import { afterEach, describe, expect, mock, test } from "bun:test";
import * as asyncioModule from "@pipedog/asyncio";
import { Queue, timeout } from "@pipedog/asyncio";
import { BaseExpressionAdapter } from "@pipedog/core/adapters/tts/base_expression_adapter";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  ErrorFrame,
  type Frame,
  InterruptionFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
  TTSAudioRawFrame,
  TTSMetadataFrame,
  TTSSpeakFrame,
  TTSTextFrame,
  TTSUpdateSettingsFrame,
} from "@pipedog/core/frames/frames";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { ConnectionClosedOK, State } from "@pipedog/core/services/websocket_service";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { bytesToBase64 } from "@pipedog/core/utils/base64";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";
import { concatenateAggregatedText, TextPartForConcatenation } from "@pipedog/core/utils/string";
import { ElevenLabsAudioTagExpressionAdapter } from "../src/elevenlabs_adapter.ts";
import {
  calculateWordTimes,
  ElevenLabsHttpTTSService,
  ElevenLabsTTSService,
  type ElevenLabsTTSServiceOptions,
} from "../src/tts.ts";
import {
  ELEVENLABS_MODEL_LANGUAGES,
  ELEVENLABS_V2_5_LANGUAGES,
  ELEVENLABS_V3_LANGUAGES,
  ELEVENLABS_V4_LANGUAGES,
  elevenlabsLanguageCode,
  languageToElevenlabsLanguage,
} from "../src/tts_base.ts";

// Tests reach into protected members.
type Any = any;
type Dict = Record<string, any>;

const originalAsyncioModule = { ...asyncioModule };

afterEach(() => {
  mock.module("@pipedog/asyncio", () => originalAsyncioModule);
});

/** 0.1s of 24 kHz silence, base64-encoded as the server sends audio. */
const _AUDIO = bytesToBase64(new Uint8Array(2400 * 2));

/** A websocket alignment chunk giving each character `ms` milliseconds. */
function _chunk(text: string, ms = 100): Record<string, any[]> {
  const chars = Array.from(text);
  return {
    chars,
    charStartTimesMs: chars.map((_, i) => i * ms),
    charDurationsMs: chars.map(() => ms),
  };
}

function _alignments(...texts: string[]): Dict[] {
  return texts.map((text) => ({ alignment: _chunk(text) }));
}

/**
 * Stands in for the ElevenLabs multi-stream websocket.
 *
 * Records what the service sends and answers each message with
 * `repliesTo()`: by default, a closed context gets its isFinal.
 */
class _FakeWebSocket {
  state: State = State.OPEN;
  sent: Dict[] = [];
  #incoming = new Queue<string>();
  /** The underlying socket `wait_closed` listens on. */
  webSocket = new EventTarget();

  async send(data: string): Promise<void> {
    const message = pyJsonLoads(data) as Dict;
    this.sent.push(message);
    for (const reply of this.repliesTo(message)) {
      this.receive(reply);
    }
    if (message.close_socket) {
      // wait_closed() returns at once upstream.
      setTimeout(() => this.webSocket.dispatchEvent(new Event("close")), 0);
    }
  }

  repliesTo(message: Dict): Dict[] {
    if (message.close_context) {
      return [{ contextId: message.context_id, isFinal: true }];
    }
    return [];
  }

  receive(message: Dict): void {
    this.#incoming.putNowait(pyJsonDumps(message));
  }

  async close(): Promise<void> {
    this.state = State.CLOSED;
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<string, void, unknown> {
    while (true) {
      yield await this.#incoming.get();
    }
  }
}

/** Answers each text with audio, one message per entry of `alignments`. */
class _SpeakingWebSocket extends _FakeWebSocket {
  _alignments: Dict[];

  constructor(alignments: Dict[]) {
    super();
    this._alignments = alignments;
  }

  override repliesTo(message: Dict): Dict[] {
    if (String(message.text ?? "").trim()) {
      const contextId = message.context_id;
      return this._alignments.map((alignment) => ({ contextId, audio: _AUDIO, ...alignment }));
    }
    return super.repliesTo(message);
  }
}

/** Connect the service to fake websockets; returns the URLs it connects to. */
function _serve(service: Any, websocketFactory: () => _FakeWebSocket): string[] {
  const urls: string[] = [];
  service._websocketConnect = async (uri: string, _options?: unknown) => {
    urls.push(uri);
    return websocketFactory();
  };
  return urls;
}

function _makeService(extra: Partial<ElevenLabsTTSServiceOptions> = {}): ElevenLabsTTSService {
  return new ElevenLabsTTSService({
    apiKey: "test-key",
    settings: new ElevenLabsTTSService.Settings({
      voice: "test-voice",
      stability: 0.55,
      similarityBoost: 0.85,
      useSpeakerBoost: true,
      speed: 0.81,
    }),
    ...extra,
  });
}

function _textFrames(frames: readonly Frame[]): TTSTextFrame[] {
  return frames.filter((f) => f instanceof TTSTextFrame) as TTSTextFrame[];
}

function _words(frames: readonly Frame[]): string[] {
  return _textFrames(frames).map((f) => f.text);
}

/** Each word's start, in seconds from the first word's. */
function _starts(frames: readonly Frame[]): Record<string, number> {
  const textFrames = _textFrames(frames);
  const first = textFrames[0]!.pts!;
  const starts: Record<string, number> = {};
  for (const f of textFrames) {
    starts[f.text] = (f.pts! - first) / 1e9;
  }
  return starts;
}

/**
 * Speak `text` to a server that answers with `alignments`; returns the words.
 *
 * Words the alignment doesn't time come last, as one frame of the text left.
 */
async function _speak(
  text: string,
  alignments: Dict[],
  options: { service?: ElevenLabsTTSService } = {},
): Promise<TTSTextFrame[]> {
  const service = options.service ?? _makeService();
  _serve(service, () => new _SpeakingWebSocket(alignments));
  const [down] = await runTest(service, { framesToSend: [new TTSSpeakFrame({ text })] });
  return _textFrames(down);
}

function _concatenate(frames: TTSTextFrame[]): string {
  return concatenateAggregatedText(
    frames.map(
      (f) =>
        new TextPartForConcatenation({
          text: f.text,
          includesInterPartSpaces: f.includesInterFrameSpaces,
        }),
    ),
  );
}

/** Python `a < b` on sets: proper subset. */
function isProperSubset(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size >= b.size) return false;
  for (const x of a) {
    if (!b.has(x)) return false;
  }
  return true;
}

function _serviceIn(language: Language): ElevenLabsTTSService {
  return new ElevenLabsTTSService({
    apiKey: "test-key",
    settings: new ElevenLabsTTSService.Settings({ voice: "test-voice", language }),
  });
}

/** Python `pytest.approx` (relative 1e-6, absolute 1e-12). */
function approx(actual: number, expected: number): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(
    Math.max(1e-6 * Math.abs(expected), 1e-12),
  );
}

// "Hello there." is timed 0.6s in by the original alignment and 1.2s in by
// the normalized one.
const _ORIGINAL = _chunk("Hello there. ");
const _NORMALIZED = _chunk("Hello there. ", 200);

/** When "there." starts, or null when no alignment timed it. */
async function _thereStart(message: Dict, service: ElevenLabsTTSService): Promise<number | null> {
  const frames = await _speak("Hello there.", [message], { service });
  if (JSON.stringify(_words(frames)) === JSON.stringify(["Hello there."])) {
    return null;
  }
  return _starts(frames)["there."]!;
}

function _isKeepalive(message: Dict): boolean {
  return message.text === "";
}

/**
 * Send the service's 10-second keepalive every 20ms.
 *
 * Upstream's fixture, as a wrapper: patches `sleep` for the run of `fn`.
 */
async function _withFastKeepalive<T>(fn: () => Promise<T>): Promise<T> {
  const shortened: number[] = [];
  const sleep = originalAsyncioModule.sleep;
  const fastSleep = async (delay: number, ...args: any[]) => {
    if (delay === 10) {
      shortened.push(delay);
      delay = 0.02;
    }
    return await (sleep as Any)(delay, ...args);
  };
  mock.module("@pipedog/asyncio", () => ({ ...originalAsyncioModule, sleep: fastSleep }));
  try {
    const result = await fn();
    expect(shortened.length > 0).toBe(true); // the keepalive interval is no longer 10 s
    return result;
  } finally {
    mock.module("@pipedog/asyncio", () => originalAsyncioModule);
  }
}

/**
 * Run `frames`; returns the keepalives sent before and after the
 * context-init, and the context it opened.
 */
async function _keepalives(frames: Frame[]): Promise<[Dict[], Dict[], string]> {
  const websocket = new _SpeakingWebSocket(_alignments("Hello there. "));
  const service = _makeService();
  _serve(service, () => websocket);
  await runTest(service, { framesToSend: frames });

  const n = websocket.sent.length;
  let init = websocket.sent.findIndex((m) => "voice_settings" in m);
  if (init === -1) init = n;
  const contextId = init < n ? websocket.sent[init]!.context_id : "";
  const before = websocket.sent.slice(0, init).filter(_isKeepalive);
  const after = websocket.sent.slice(init).filter(_isKeepalive);
  return [before, after, contextId];
}

/** A 200 `fetch` response streaming the given JSON lines. */
class _FakeHttpSession {
  payloads: Dict[] = [];
  params: Dict[] = [];
  #lines: Dict[];

  constructor(lines: Dict[] | null = null) {
    this.#lines = lines ?? [];
  }

  fetch: typeof fetch = (async (url: unknown, init?: RequestInit) => {
    this.payloads.push(pyJsonLoads(String(init?.body)) as Dict);
    this.params.push(Object.fromEntries(new URL(String(url)).searchParams));
    return new Response(this.#lines.map((line) => `${pyJsonDumps(line)}\n`).join(""), {
      status: 200,
    });
  }) as unknown as typeof fetch;
}

/** The payloads of a two-sentence turn. */
async function _httpPayloadsForModel(model: string): Promise<Dict[]> {
  const session = new _FakeHttpSession([{ audio_base64: _AUDIO }]);
  const service = new ElevenLabsHttpTTSService({
    apiKey: "test-key",
    fetch: session.fetch,
    settings: new ElevenLabsHttpTTSService.Settings({ voice: "test-voice", model }),
  });
  await runTest(service, {
    framesToSend: [
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Hello! " }),
      new LLMTextFrame({ text: "How can I assist you today?" }),
      new LLMFullResponseEndFrame(),
    ],
  });
  return session.payloads;
}

/** A websocket the server has closed: asking it to close fails with a normal close. */
class _ClosedByServerWebSocket extends _FakeWebSocket {
  override async send(data: string): Promise<void> {
    await super.send(data);
    if (this.sent.at(-1)!.close_socket) {
      throw new ConnectionClosedOK(1001, "going away");
    }
  }
}

function _httpChunk(text: string): Dict {
  const chars = Array.from(text);
  return {
    alignment: {
      characters: chars,
      character_start_times_seconds: chars.map((_, i) => i * 0.1),
      character_end_times_seconds: chars.map((_, i) => (i + 1) * 0.1),
    },
  };
}

/** The words runTts reports for `text`. */
async function _httpReportedWords(
  service: ElevenLabsHttpTTSService,
  text: string,
  options: { expressive: boolean },
): Promise<string[]> {
  const reported: string[] = [];

  (service as Any).addWordTimestamps = async (
    wordTimes: [string, ...unknown[]][],
    ..._args: unknown[]
  ) => {
    reported.push(...wordTimes.map(([word]) => word));
  };
  await service.setup(
    new FrameProcessorSetup({
      clock: new SystemClock(),
      taskManager: new TaskManager(),
      pipelineWorker: {} as Any,
      enableExpressiveConversation: options.expressive,
    }),
  );
  for await (const _ of (service as Any).runTts(text, "ctx-1")) {
    // drain
  }
  return reported;
}

function _httpService(
  session: _FakeHttpSession,
  _extra: Record<string, unknown> = {},
): ElevenLabsHttpTTSService {
  return new ElevenLabsHttpTTSService({
    apiKey: "test-key",
    fetch: session.fetch,
    settings: new ElevenLabsHttpTTSService.Settings({ voice: "test-voice", model: "eleven_v3" }),
  });
}

/** Holds back the first context's isFinal; logs what goes each way.
 *
 * With `untilSecond`, the isFinal waits for "Second." to arrive, so the
 * service sends it while the first context is still open. Without it, the
 * isFinal comes a moment after the context closes.
 */
class _HeldFinalWebSocket extends _SpeakingWebSocket {
  log: [string, Dict][] = [];
  #untilSecond: boolean;
  #held: Dict | null = null;
  #firstClosed = false;

  constructor(untilSecond: boolean) {
    super(_alignments("Hi "));
    this.#untilSecond = untilSecond;
  }

  override async send(data: string): Promise<void> {
    this.log.push(["sent", pyJsonLoads(data) as Dict]);
    await super.send(data);
  }

  override repliesTo(message: Dict): Dict[] {
    if (message.text === "Second." && this.#held) {
      this.receive(this.#held);
      this.#held = null;
    }
    if (message.close_context && !this.#firstClosed) {
      this.#firstClosed = true;
      const final = { contextId: message.context_id, isFinal: true };
      if (this.#untilSecond) {
        this.#held = final;
      } else {
        setTimeout(() => this.receive(final), 100);
      }
      return [];
    }
    return super.repliesTo(message);
  }

  override receive(message: Dict): void {
    this.log.push(["received", message]);
    super.receive(message);
  }
}

/**
 * Answers once two contexts have sent text, interleaving their alignment.
 *
 * Each entry of `script` is the index of a context, in the order its text
 * arrived, and an alignment chunk for it.
 */
class _TwoContextWebSocket extends _FakeWebSocket {
  #script: [number, string][];
  #contexts: string[] = [];
  #closed: string[] = [];

  constructor(script: [number, string][]) {
    super();
    this.#script = script;
  }

  override repliesTo(message: Dict): Dict[] {
    if (message.close_context) {
      this.#closed.push(message.context_id);
    } else if (String(message.text ?? "").trim()) {
      this.#contexts.push(message.context_id);
    }
    if (this.#contexts.length < 2) {
      return [];
    }
    const replies: Dict[] = this.#script.map(([index, text]) => ({
      contextId: this.#contexts[index],
      audio: _AUDIO,
      alignment: _chunk(text),
    }));
    for (const contextId of this.#closed) {
      replies.push({ contextId, isFinal: true });
    }
    this.#script = [];
    this.#closed = [];
    return replies;
  }
}

/** Keeps sending a context's alignment after the service closes it again. */
class _LateAlignmentWebSocket extends _SpeakingWebSocket {
  #closes = 0;

  constructor() {
    super(_alignments("Hello "));
  }

  override repliesTo(message: Dict): Dict[] {
    if (!message.close_context) {
      return super.repliesTo(message);
    }
    this.#closes += 1;
    if (this.#closes < 2) {
      return [];
    }
    const contextId = message.context_id;
    return [
      { contextId, alignment: _chunk("there wor") },
      { contextId, alignment: _chunk("ld ") },
      { contextId, isFinal: true },
    ];
  }
}

describe("test_elevenlabs_tts", () => {
  test("test_elevenlabs_flash_alignment_preserves_inter_word_chunk_space", async () => {
    const frames = await _speak(
      "Why did the math book look so sad? Because it had too many problems.",
      _alignments(
        " Why did the math book",
        " look so sad? ",
        " Because it had too m",
        "any problems. ",
      ),
    );

    expect(frames.map((f) => f.text)).toEqual([
      "Why",
      "did",
      "the",
      "math",
      "book",
      "look",
      "so",
      "sad?",
      "Because",
      "it",
      "had",
      "too",
      "many",
      "problems.",
    ]);
  });

  test("test_elevenlabs_japanese_timestamp_chunks_reassemble_without_spaces", async () => {
    const frames = await _speak(
      "どんなことでも気軽に相談してくださいね。",
      _alignments("どんなことでも気 ", "軽に相談してくださいね。 "),
      { service: _serviceIn(Language.JA) },
    );

    expect(frames.map((f) => f.text)).toEqual(["どんなことでも気", "軽に相談してくださいね。"]);
    expect(_concatenate(frames)).toBe("どんなことでも気軽に相談してくださいね。");
  });

  test("test_elevenlabs_chinese_timestamp_chunks_reassemble_without_spaces", async () => {
    const frames = await _speak(
      "你好，我是你的智能助手。",
      _alignments("你好，我是 ", "你的智能助手。 "),
      { service: _serviceIn(Language.ZH_CN) },
    );

    expect(frames.map((f) => f.text)).toEqual(["你好，我是", "你的智能助手。"]);
    expect(_concatenate(frames)).toBe("你好，我是你的智能助手。");
  });

  test("test_elevenlabs_english_timestamp_chunks_reassemble_with_spaces", async () => {
    const frames = await _speak("Hello world.", _alignments("Hello world. "), {
      service: _serviceIn(Language.EN),
    });

    expect(_concatenate(frames)).toBe("Hello world.");
  });

  for (const [language, includesSpaces] of [
    [Language.JA, true],
    [Language.ZH_CN, true],
    [Language.YUE, true],
    [Language.EN, false],
  ] as const) {
    test(`test_elevenlabs_timestamp_spacing_languages[${language}-${includesSpaces}]`, async () => {
      const frames = await _speak("Hi", _alignments("Hi "), { service: _serviceIn(language) });

      expect(frames.map((f) => f.includesInterFrameSpaces)).toEqual([includesSpaces]);
    });
  }

  test("test_elevenlabs_alignment_strips_only_utterance_leading_spaces", async () => {
    // A space leading a later chunk separates the word cut off before it.
    const frames = await _speak("Hello world", _alignments("  Hello", " world"));

    expect(frames.map((f) => f.text)).toEqual(["Hello", "world"]);
  });

  for (const [id, message, expected] of [
    ["prefers-original", { alignment: _ORIGINAL, normalizedAlignment: _NORMALIZED }, 0.6],
    ["missing", { normalizedAlignment: _NORMALIZED }, 1.2],
    ["null", { alignment: null, normalizedAlignment: _NORMALIZED }, 1.2],
    ["both-missing", {}, null],
  ] as [string, Dict, number | null][]) {
    test(`test_alignment_choice_by_default[${id}]`, async () => {
      // The original alignment is used, falling back to the normalized one.
      const start = await _thereStart(message, _makeService());

      if (expected === null) {
        expect(start).toBeNull();
      } else {
        approx(start!, expected);
      }
    });
  }

  for (const id of ["prefers-normalized", "missing", "both-null"]) {
    // A pronunciation dictionary makes the normalized alignment the one used.
    test.skip(`test_alignment_choice_with_a_pronunciation_dictionary[${id}]`, () => {
      // DIVERGENCE: needs the deprecated `PronunciationDictionaryLocator` and
      // `pronunciation_dictionary_locators` (deprecated since 1.6.0), which are not ported.
    });
  }

  // ---------------------------------------------------------------------------
  // Keepalive vs context-init race
  //
  // The keepalive must only stamp a context_id once its context-init (carrying
  // voice_settings) has been sent. Stamping it earlier makes the keepalive the
  // context's first message, with no voice_settings, and ElevenLabs rejects the
  // later context-init with a 1008 policy violation.
  // ---------------------------------------------------------------------------

  test("test_keepalive_does_not_stamp_context_before_init", async () => {
    // During the pre-init window the keepalive must not stamp the new context_id.
    await _withFastKeepalive(async () => {
      // The turn's context exists from the start of the LLM response, before any
      // text opens it on the server.
      const [before] = await _keepalives([
        new LLMFullResponseStartFrame(),
        new SleepFrame({ sleep: 0.2 }),
        new LLMFullResponseEndFrame(),
      ]);

      expect(before.length > 0).toBe(true);
      expect(before.every((m) => JSON.stringify(m) === JSON.stringify({ text: "" }))).toBe(true);
    });
  });

  test("test_keepalive_stamps_context_after_init", async () => {
    // Once the context-init has been sent, the keepalive targets that context.
    await _withFastKeepalive(async () => {
      const [, after, contextId] = await _keepalives([
        new LLMFullResponseStartFrame(),
        // The first sentence goes out once the next one starts.
        new LLMTextFrame({ text: "Hello there. Bye" }),
        new SleepFrame({ sleep: 0.2 }),
        new LLMFullResponseEndFrame(),
      ]);

      expect(after.length > 0).toBe(true);
      expect(after[0]).toEqual({ text: "", context_id: contextId });
    });
  });

  test("test_keepalive_without_active_context_sends_empty", async () => {
    // With no active context, the keepalive sends a plain empty message.
    await _withFastKeepalive(async () => {
      const [before, after] = await _keepalives([new SleepFrame({ sleep: 0.2 })]);

      expect(before.length > 0).toBe(true);
      expect(after).toEqual([]);
      expect(before.every((m) => JSON.stringify(m) === JSON.stringify({ text: "" }))).toBe(true);
    });
  });

  test("test_http_payload_includes_previous_text_when_supported", async () => {
    const payloads = await _httpPayloadsForModel("eleven_flash_v2_5");
    expect("previous_text" in payloads[0]!).toBe(false);
    expect(payloads[1]!.previous_text).toBe("Hello!");
  });

  for (const model of ["eleven_v3", "eleven_v3_conversational"]) {
    test(`test_http_payload_omits_previous_text_for_eleven_v3_models[${model}]`, async () => {
      const payloads = await _httpPayloadsForModel(model);
      expect(payloads.length).toBe(2);
      expect(payloads.every((payload) => !("previous_text" in payload))).toBe(true);
    });
  }

  // ---------------------------------------------------------------------------
  // Disconnect vs server-initiated close race
  //
  // When the server closes the websocket first (normal during teardown), the
  // close-handshake send on disconnect raises ConnectionClosed. That must not be
  // reported as a pipeline error: a non-fatal ErrorFrame here can e.g. trigger a
  // spurious ServiceSwitcherStrategyFailover switch on shutdown.
  // ---------------------------------------------------------------------------

  test("test_disconnect_does_not_push_error_when_server_closed_first", async () => {
    // A ConnectionClosed during the disconnect handshake is not a pipeline error.
    const websocket = new _ClosedByServerWebSocket();
    const service = _makeService();
    _serve(service, () => websocket);

    const [, up] = await runTest(service, { framesToSend: [] });

    expect(websocket.sent).toContainEqual({ close_socket: true });
    expect(up.filter((f) => f instanceof ErrorFrame)).toEqual([]);
  });

  test("test_text_normalization_change_reconnects", async () => {
    // applyTextNormalization is a query parameter of the websocket URL.
    const service = _makeService();
    const urls = _serve(service, () => new _FakeWebSocket());

    await runTest(service, {
      framesToSend: [
        new TTSUpdateSettingsFrame({
          delta: new ElevenLabsTTSService.Settings({ applyTextNormalization: "on" }),
        }),
      ],
    });

    expect(urls.length).toBe(2);
    expect(urls[0]).not.toContain("apply_text_normalization");
    expect(urls[1]).toContain("apply_text_normalization=on");
  });

  test("test_v3_language_set_extends_the_v2_5_set", () => {
    // Eleven v3 adds languages; it never drops one Flash and Turbo support.
    expect(isProperSubset(ELEVENLABS_V2_5_LANGUAGES, ELEVENLABS_V3_LANGUAGES)).toBe(true);
    expect(ELEVENLABS_V2_5_LANGUAGES.size).toBe(32);
    expect(ELEVENLABS_V3_LANGUAGES.size).toBe(74);
  });

  test("test_v4_language_set_extends_the_v3_set", () => {
    // Eleven v4 adds languages; it never drops one Eleven v3 supports.
    expect(isProperSubset(ELEVENLABS_V3_LANGUAGES, ELEVENLABS_V4_LANGUAGES)).toBe(true);
    expect(ELEVENLABS_V4_LANGUAGES.size).toBe(84);
  });

  test("test_language_code_is_gated_by_model", () => {
    // A language the model doesn't cover is dropped rather than sent.
    // Welsh is v3-only.
    expect(elevenlabsLanguageCode("eleven_v3_conversational", "cy")).toBe("cy");
    expect(elevenlabsLanguageCode("eleven_flash_v2_5", "cy")).toBeNull();
    // German is common to both.
    expect(elevenlabsLanguageCode("eleven_flash_v2_5", "de")).toBe("de");
    expect(elevenlabsLanguageCode("eleven_v3", "de")).toBe("de");
    // Cantonese is v4-only.
    expect(elevenlabsLanguageCode("eleven_v4_turbo", "yue")).toBe("yue");
    expect(elevenlabsLanguageCode("eleven_v4", "yue")).toBe("yue");
    expect(elevenlabsLanguageCode("eleven_v3", "yue")).toBeNull();
  });

  test("test_models_without_language_support_send_no_code", () => {
    // Models absent from the mapping take no language code at all.
    expect("eleven_multilingual_v2" in ELEVENLABS_MODEL_LANGUAGES).toBe(false);
    expect(elevenlabsLanguageCode("eleven_multilingual_v2", "de")).toBeNull();
    expect(elevenlabsLanguageCode(null, "de")).toBeNull();
  });

  test("test_no_language_requested_is_not_a_warning_case", () => {
    // Omitting a language is normal, not a mismatch.
    expect(elevenlabsLanguageCode("eleven_v3", null)).toBeNull();
    expect(elevenlabsLanguageCode("eleven_v3", "")).toBeNull();
  });

  test("test_every_mapped_language_is_accepted_by_some_model", () => {
    // The enum map and the per-model sets can't drift apart.
    for (const language of new Set(Object.values(Language))) {
      const code = languageToElevenlabsLanguage(language);
      if (ELEVENLABS_V3_LANGUAGES.has(code)) {
        expect(elevenlabsLanguageCode("eleven_v3", code)).toBe(code);
      }
      if (ELEVENLABS_V4_LANGUAGES.has(code)) {
        expect(elevenlabsLanguageCode("eleven_v4_turbo", code)).toBe(code);
      }
    }
  });

  for (const model of ["eleven_v3", "eleven_v4_turbo"]) {
    test(`test_websocket_service_warns_on_v3_v4_models[${model}]`, () => {
      // The multi-stream TTS endpoint serves no v3/v4 model; the handshake
      // rejects one with a 400 that leaves the processor unusable, so a clear
      // warning with a pointer to the classes that do serve them beats it.
      const warnings: string[] = [];
      const remove = logger.addSink((record) => {
        if (record.level === "WARNING" || record.level === "ERROR") warnings.push(record.message);
      });
      let service: Any;
      try {
        service = new ElevenLabsTTSService({
          apiKey: "test-key",
          settings: new ElevenLabsTTSService.Settings({ voice: "test-voice", model }),
        });
      } finally {
        remove();
      }

      expect(service.settings.model).toBe(model);
      expect(
        warnings.some((w) => w.includes(model) && w.includes("ElevenLabsDialogueTTSService")),
      ).toBe(true);
    });
  }

  test("test_websocket_service_accepts_flash_models_without_a_warning", () => {
    const warnings: string[] = [];
    const remove = logger.addSink((record) => {
      if (record.level === "WARNING" || record.level === "ERROR") warnings.push(record.message);
    });
    try {
      new ElevenLabsTTSService({
        apiKey: "test-key",
        settings: new ElevenLabsTTSService.Settings({
          voice: "test-voice",
          model: "eleven_flash_v2_5",
        }),
      });
    } finally {
      remove();
    }

    expect(warnings.filter((w) => w.includes("v3/v4") || w.includes("does not serve"))).toEqual([]);
  });

  test("test_wordless_alignment_still_advances_the_clock", async () => {
    // Trailing punctuation can arrive on its own; its span must not be dropped.
    const frames = await _speak("Hi there! Bye", _alignments("Hi there", "!", " Bye "));

    expect(frames.map((f) => f.text)).toEqual(["Hi", "there!", "Bye"]);
    // "Bye" starts after the 8 characters of the first chunk, the "!", and its space.
    approx(_starts(frames).Bye!, 0.8 + 0.1 + 0.1);
  });

  test("test_word_ends_run_to_the_end_of_the_following_space", () => {
    // A word ends where the space after it ends, even when it spans two chunks.
    const [first, partial, start] = calculateWordTimes(_chunk("Hi the"), 0.0, "", 0.0, {
      wordEnds: true,
    });
    expect(first.length).toBe(1);
    expect(first[0]![0]).toBe("Hi");
    expect(first[0]![1]).toBe(0.0);
    approx(first[0]![2] as number, 0.3);

    const [second] = calculateWordTimes(_chunk("re "), 0.6, partial, start, { wordEnds: true });
    // "re " starts 0.6s in; its space starts 0.2s later and lasts 0.1s.
    expect(second.length).toBe(1);
    expect(second[0]![0]).toBe("there");
    approx(second[0]![1], 0.3);
    approx(second[0]![2] as number, 0.9);
  });

  for (const pause of [false, true]) {
    test(`test_pause_frame_processing_is_configurable[${pause}]`, async () => {
      // Contexts overlap by default; turning the pause on holds frames per turn.
      // Unpaused, "Second." has to go out while the first context is open. A
      // service that pauses waits for the context to end, which the long stop
      // frame timeout puts past the test's own.
      const websocket = new _HeldFinalWebSocket(!pause);
      const service = _makeService({ pauseFrameProcessing: pause, stopFrameTimeoutS: 10 });
      _serve(service, () => websocket);

      await timeout(5, async () => {
        await runTest(service, {
          framesToSend: [
            new TTSSpeakFrame({ text: "First." }),
            new TTSSpeakFrame({ text: "Second." }),
          ],
        });
      });

      const firstFinal = websocket.log.findIndex(([way, m]) => way === "received" && m.isFinal);
      const secondText = websocket.log.findIndex(
        ([way, m]) => way === "sent" && m.text === "Second.",
      );
      expect(firstFinal).not.toBe(-1);
      expect(secondText).not.toBe(-1);
      expect(secondText > firstFinal).toBe(pause);
    });
  }

  test("test_interleaved_contexts_align_words_independently", async () => {
    // Alignment for concurrent contexts arrives interleaved on one socket; a word
    // split across one context's chunks must not pick up another context's
    // characters or clock.
    const websocket = new _TwoContextWebSocket([
      [0, "Hello wor"],
      [1, "Good mor"],
      [0, "ld "],
      [1, "ning "],
    ]);
    const service = _makeService();
    _serve(service, () => websocket);

    const [down] = await runTest(service, {
      framesToSend: [
        new TTSSpeakFrame({ text: "Hello world." }),
        new TTSSpeakFrame({ text: "Good morning." }),
      ],
    });

    const frames = _textFrames(down);
    expect(frames.map((f) => f.text)).toEqual(["Hello", "world", "Good", "morning"]);
    // "world" starts at "wor" in the first context's first chunk; "morning" at
    // "mor" in the second's.
    approx(_starts(frames.slice(0, 2)).world!, 0.6);
    approx(_starts(frames.slice(2)).morning!, 0.5);
  });

  test("test_interrupted_context_late_alignment_is_ignored", async () => {
    // Alignment the server sends after an interruption must not bring back the
    // context's word clock, which nothing would remove again.
    const websocket = new _LateAlignmentWebSocket();
    const service: Any = _makeService();
    _serve(service, () => websocket);

    const [down] = await runTest(service, {
      framesToSend: [
        new TTSSpeakFrame({ text: "Hello there world." }),
        new SleepFrame({ sleep: 0.2 }),
        new InterruptionFrame(),
        new SleepFrame({ sleep: 0.2 }),
      ],
    });

    expect(_words(down)).toEqual(["Hello"]);
    // Word clocks aren't public; a late chunk re-creating one would leak it.
    // late alignment re-created the word clock
    expect(service._wordClocks.size).toBe(0);
  });

  for (const [model, adapter] of [
    ["eleven_flash_v2_5", BaseExpressionAdapter],
    ["eleven_multilingual_v2", BaseExpressionAdapter],
    ["eleven_v3", ElevenLabsAudioTagExpressionAdapter],
    ["eleven_v4_turbo", ElevenLabsAudioTagExpressionAdapter],
  ] as const) {
    test(`test_http_expression_adapter_follows_the_model[${model}-${adapter.name}]`, () => {
      const service = new ElevenLabsHttpTTSService({
        apiKey: "test-key",
        fetch: new _FakeHttpSession().fetch,
        settings: new ElevenLabsHttpTTSService.Settings({ voice: "test-voice", model }),
      });
      // Python `type(x) is C`: the exact class, not a subclass.
      expect(Object.getPrototypeOf(service.getExpressionAdapter()).constructor).toBe(adapter);
    });
  }

  test("test_http_model_change_to_one_without_audio_tags_is_broadcast", async () => {
    const service = new ElevenLabsHttpTTSService({
      apiKey: "test-key",
      fetch: new _FakeHttpSession().fetch,
      settings: new ElevenLabsHttpTTSService.Settings({ voice: "test-voice", model: "eleven_v3" }),
    });

    const [, up] = await runTest(service, {
      framesToSend: [
        new TTSUpdateSettingsFrame({
          delta: new ElevenLabsHttpTTSService.Settings({ model: "eleven_flash_v2_5" }),
        }),
      ],
      pipelineParams: new PipelineParams({ enableExpressiveConversation: true }),
    });

    const metadata = up.filter((f) => f instanceof TTSMetadataFrame) as TTSMetadataFrame[];
    expect(metadata[0]!.expression).not.toBeNull();
    expect(metadata.at(-1)!.expression).toBeNull();
  });

  test("test_http_word_timestamps_report_audio_tags_as_words", async () => {
    const chunks = ["It's ", "[excited]", " back [sh", "ort pause] up."];
    const service = _httpService(new _FakeHttpSession(chunks.map((c) => _httpChunk(c))));

    const reported = await _httpReportedWords(service, "It's [excited] back [short pause] up.", {
      expressive: true,
    });

    expect(reported.slice(0, 4)).toEqual(["It's", "[excited]", "back", "[short pause]"]);
  });

  test("test_http_audio_tag_ending_the_reply_is_reported_whole", async () => {
    const chunks = ["Thanks. [inhales ", "deeply]"];
    const service = _httpService(new _FakeHttpSession(chunks.map((c) => _httpChunk(c))));

    const reported = await _httpReportedWords(service, "Thanks. [inhales deeply]", {
      expressive: true,
    });

    expect(reported).toEqual(["Thanks.", "[inhales deeply]"]);
  });

  test("test_http_alignment_is_left_as_is_without_expressive_conversation", async () => {
    const service = _httpService(
      new _FakeHttpSession([_httpChunk("Press [ to open the menu now.")]),
    );

    const reported = await _httpReportedWords(service, "Press [ to open the menu now.", {
      expressive: false,
    });

    expect(reported).toEqual(["Press", "[", "to", "open", "the", "menu", "now."]);
  });

  test("test_http_alignment_choice[False-Hi]", async () => {
    // The HTTP stream's alignment fields are chosen the same way as the websocket's.
    const session = new _FakeHttpSession([
      { ..._httpChunk("Hi "), normalized_alignment: _httpChunk("Hola ").alignment },
    ]);
    const service = _httpService(session);

    const reported = await _httpReportedWords(service, "Hi", { expressive: false });

    expect(reported).toEqual(["Hi"]);
  });

  test.skip("test_http_alignment_choice[True-Hola]", () => {
    // DIVERGENCE: needs the deprecated `PronunciationDictionaryLocator` and
    // `pronunciation_dictionary_locators` (deprecated since 1.6.0), which are not ported.
  });

  test("test_http_audio_at_unsupported_rate_is_resampled_to_the_pipeline_rate", async () => {
    // ElevenLabs has no pcm_12000, so it synthesizes at 24 kHz. That audio must be
    // labeled 24 kHz so it gets resampled, not played as 12 kHz (at half speed).
    const session = new _FakeHttpSession([{ audio_base64: _AUDIO }]);
    const service = new ElevenLabsHttpTTSService({
      apiKey: "test-key",
      fetch: session.fetch,
      settings: new ElevenLabsHttpTTSService.Settings({ voice: "test-voice" }),
    });

    const [down] = await runTest(service, {
      framesToSend: [new TTSSpeakFrame({ text: "Hello there." })],
      pipelineParams: new PipelineParams({ audioOutSampleRate: 12000 }),
    });

    expect(session.params[0]!.output_format).toBe("pcm_24000");
    const audioFrames = down.filter((f) => f instanceof TTSAudioRawFrame) as TTSAudioRawFrame[];
    expect(audioFrames.length > 0).toBe(true);
    expect(audioFrames.every((f) => f.sampleRate === 12000)).toBe(true);
    // 0.1s at 12 kHz is 2400 bytes (plus the resampler's tail); unresampled
    // 24 kHz audio would be 4800.
    const total = audioFrames.reduce((n, f) => n + f.audio.length, 0);
    expect(Math.abs(total - 2400)).toBeLessThanOrEqual(0.1 * 2400);
  });

  test("test_websocket_audio_at_unsupported_rate_is_resampled_to_the_pipeline_rate", async () => {
    // The websocket service must label its audio with the rate it asked ElevenLabs
    // for, so the base class resamples it to the pipeline's rate.
    const service = _makeService();
    const urls = _serve(service, () => new _SpeakingWebSocket([{}]));

    const [down] = await runTest(service, {
      framesToSend: [new TTSSpeakFrame({ text: "Hello there." })],
      pipelineParams: new PipelineParams({ audioOutSampleRate: 12000 }),
    });

    expect(urls[0]).toContain("output_format=pcm_24000");
    const audioFrames = down.filter((f) => f instanceof TTSAudioRawFrame) as TTSAudioRawFrame[];
    expect(audioFrames.length > 0).toBe(true);
    expect(audioFrames.every((f) => f.sampleRate === 12000)).toBe(true);
    // 0.1s at 12 kHz is 2400 bytes (plus the resampler's tail).
    const total = audioFrames.reduce((n, f) => n + f.audio.length, 0);
    expect(Math.abs(total - 2400)).toBeLessThanOrEqual(0.1 * 2400);
  });
});
