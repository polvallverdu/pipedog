// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_openai_realtime_tts.py

/** Tests for how OpenAIRealtimeTTSService maps Realtime responses to audio contexts. */

import { afterEach, expect, test } from "bun:test";
import { abortable } from "@pipedog/asyncio";
import {
  ErrorFrame,
  type Frame,
  InterruptionFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
  TTSAudioRawFrame,
  TTSSpeakFrame,
  TTSStoppedFrame,
  TTSUpdateSettingsFrame,
} from "@pipedog/core/frames/frames";
import { BaseObserver, type FramePushed } from "@pipedog/core/observers/base_observer";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { State } from "@pipedog/core/services/websocket_service";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";

import { OpenAIRealtimeTTSService } from "../src/tts.ts";

type Dict = Record<string, any>;

const TEST_TIMEOUT_MS = 15000;

// 0.1 s of 24 kHz audio.
const AUDIO = Uint8Array.from({ length: 4800 }, (_, i) => (i % 2 === 0 ? 1 : 2));

function repeatPair(a: number, b: number, count: number): Uint8Array {
  return Uint8Array.from({ length: count * 2 }, (_, i) => (i % 2 === 0 ? a : b));
}

function b64encode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function _created(contextId: string, responseId: string): Dict {
  return {
    type: "response.created",
    response: { id: responseId, metadata: { context_id: contextId } },
  };
}

function _done(responseId: string, status = "completed"): Dict {
  return { type: "response.done", response: { id: responseId, status } };
}

function _delta(responseId: string, audio: Uint8Array): Dict {
  return {
    type: "response.output_audio.delta",
    response_id: responseId,
    delta: b64encode(audio),
  };
}

type Respond = (message: Dict, responseId: string, ws: FakeRealtimeWebsocket) => void;

/**
 * A Realtime API connection that records what the service sends.
 *
 * `respond` is called with each `response.create` message, its response
 * ID and the connection, and feeds the server's events back.
 */
class FakeRealtimeWebsocket {
  state: State = State.OPEN;
  sent: Dict[] = [];
  #respond: Respond;
  #incoming: string[] = [];
  #waiters: ((value: string) => void)[] = [];

  constructor(respond: Respond) {
    this.#respond = respond;
  }

  get responses(): Dict[] {
    return this.sent.filter((m) => m.type === "response.create").map((m) => m.response);
  }

  feed(event: Dict): void {
    const text = JSON.stringify(event);
    const waiter = this.#waiters.shift();
    if (waiter) waiter(text);
    else this.#incoming.push(text);
  }

  async send(data: string): Promise<void> {
    const message = JSON.parse(data) as Dict;
    this.sent.push(message);
    if (message.type === "response.create") {
      this.#respond(message, `resp-${this.responses.length}`, this);
    }
  }

  async close(): Promise<void> {
    this.state = State.CLOSED;
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<string> {
    while (true) {
      const next = this.#incoming.shift();
      if (next !== undefined) {
        yield next;
      } else {
        // Like `await queue.get()`, the wait is a cancellation point.
        yield await abortable(new Promise<string>((resolve) => this.#waiters.push(resolve)));
      }
    }
  }
}

/** Answer a response.create with one chunk of audio. */
function speak(message: Dict, responseId: string, ws: FakeRealtimeWebsocket): void {
  ws.feed(_created(message.response.metadata.context_id, responseId));
  ws.feed(_delta(responseId, AUDIO));
  ws.feed(_done(responseId));
}

/** Leave a response.create unanswered. */
function staySilent(_message: Dict, _responseId: string, _ws: FakeRealtimeWebsocket): void {}

const proto = OpenAIRealtimeTTSService.prototype as unknown as Dict;
const hadOwnConnect = Object.hasOwn(proto, "_websocketConnect");
const originalConnect = proto._websocketConnect;

afterEach(() => {
  // Undo the patch of `_websocketConnect` that FakeRealtime installs.
  if (hadOwnConnect) proto._websocketConnect = originalConnect;
  else delete proto._websocketConnect;
});

/**
 * Opens a FakeRealtimeWebsocket for each connection the service makes.
 *
 * Upstream monkeypatches `pipecat.services.websocket_service.websocket_connect`;
 * here the service's `_websocketConnect` (the mixin's wrapper around it) is
 * replaced on the service class for the length of the test.
 */
class FakeRealtime {
  uris: string[] = [];
  connections: FakeRealtimeWebsocket[] = [];
  #respond: Respond;

  constructor(respond: Respond = speak) {
    this.#respond = respond;
    proto._websocketConnect = (uri: string, _options?: unknown) => this.connect(uri);
  }

  async connect(uri: string): Promise<FakeRealtimeWebsocket> {
    this.uris.push(uri);
    this.connections.push(new FakeRealtimeWebsocket(this.#respond));
    return this.connections[this.connections.length - 1] as FakeRealtimeWebsocket;
  }

  get responses(): Dict[] {
    return this.connections.flatMap((ws) => ws.responses);
  }

  get sent(): Dict[] {
    return this.connections.flatMap((ws) => ws.sent);
  }
}

function _service(settings: Dict = {}): OpenAIRealtimeTTSService {
  return new OpenAIRealtimeTTSService({
    apiKey: "test-key",
    settings: new OpenAIRealtimeTTSService.Settings(settings),
  });
}

function _audioByContext(frames: Frame[]): Map<string, Uint8Array> {
  const audio = new Map<string, Uint8Array>();
  for (const frame of frames) {
    if (frame instanceof TTSAudioRawFrame) {
      const prev = audio.get(frame.contextId as string) ?? new Uint8Array(0);
      const merged = new Uint8Array(prev.length + frame.audio.length);
      merged.set(prev);
      merged.set(frame.audio, prev.length);
      audio.set(frame.contextId as string, merged);
    }
  }
  return audio;
}

async function _run(
  service: OpenAIRealtimeTTSService,
  frames: Frame[],
  options: { pipelineParams?: PipelineParams; observers?: BaseObserver[] } = {},
): Promise<[Frame[], Frame[]]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), 10000);
  });
  try {
    return await Promise.race([
      runTest(service, {
        framesToSend: frames,
        pipelineParams: options.pipelineParams ?? new PipelineParams({ audioOutSampleRate: 24000 }),
        observers: options.observers,
      }),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test(
  "test_each_sentence_gets_its_own_audio_context",
  async () => {
    // Responses run in parallel, so sentences sharing a context would interleave.
    const server = new FakeRealtime();

    const [down] = await _run(_service(), [
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Hello there. " }),
      new LLMTextFrame({ text: "Goodbye now." }),
      new LLMFullResponseEndFrame(),
    ]);

    const contextIds = server.responses.map((r) => r.metadata.context_id as string);
    expect(contextIds.length).toBe(2);
    expect(new Set(contextIds).size).toBe(2);
    expect(new Set(_audioByContext(down).keys())).toEqual(new Set(contextIds));
  },
  TEST_TIMEOUT_MS,
);

test(
  "test_response_is_out_of_band_and_names_its_context",
  async () => {
    const server = new FakeRealtime();

    const [down] = await _run(_service({ voice: "cedar", instructions: "Speak slowly." }), [
      new TTSSpeakFrame({ text: "Hello." }),
    ]);

    expect(server.responses.length).toBe(1);
    const response = server.responses[0] as Dict;
    const contextIds = [..._audioByContext(down).keys()];
    expect(contextIds.length).toBe(1);
    expect(response.conversation).toBe("none");
    expect(response.metadata).toEqual({ context_id: contextIds[0] });
    expect(response.input[0].content[0].text).toBe("Hello.");
    expect(response.audio.output.voice).toBe("cedar");
    expect(response.instructions).toContain("Speak slowly.");
  },
  TEST_TIMEOUT_MS,
);

test(
  "test_parallel_responses_append_to_their_own_contexts",
  async () => {
    const first = repeatPair(1, 2, 480);
    const second = repeatPair(3, 4, 480);
    const pending: string[] = [];

    const respondOnceBothAreRequested: Respond = (message, _responseId, ws) => {
      pending.push(message.response.metadata.context_id);
      if (pending.length < 2) return;
      ws.feed(_created(pending[0] as string, "resp-a"));
      ws.feed(_created(pending[1] as string, "resp-b"));
      ws.feed(_delta("resp-b", second));
      ws.feed(_delta("resp-a", first));
      ws.feed(_delta("resp-unknown", repeatPair(5, 6, 480)));
      ws.feed(_done("resp-a"));
      ws.feed(_done("resp-b"));
    };

    new FakeRealtime(respondOnceBothAreRequested);

    const [down] = await _run(_service(), [
      new TTSSpeakFrame({ text: "Hello." }),
      new TTSSpeakFrame({ text: "Goodbye." }),
    ]);

    expect(_audioByContext(down)).toEqual(
      new Map([
        [pending[0] as string, first],
        [pending[1] as string, second],
      ]),
    );
  },
  TEST_TIMEOUT_MS,
);

test(
  "test_audio_is_resampled_from_the_sessions_24khz_rate",
  async () => {
    // The base class resamples to the pipeline's rate only when the label differs.
    new FakeRealtime();

    const [down] = await _run(_service(), [new TTSSpeakFrame({ text: "Hello." })], {
      pipelineParams: new PipelineParams({ audioOutSampleRate: 8000 }),
    });

    const audioFrames = down.filter((f): f is TTSAudioRawFrame => f instanceof TTSAudioRawFrame);
    expect(audioFrames.length).toBeGreaterThan(0);
    expect(audioFrames.every((f) => f.sampleRate === 8000)).toBe(true);
    // 0.1 s at 8 kHz is 1600 bytes (plus the resampler's tail); unresampled
    // 24 kHz audio would be 4800.
    const total = audioFrames.reduce((n, f) => n + f.audio.length, 0);
    expect(Math.abs(total - 1600)).toBeLessThanOrEqual(1600 * 0.1);
  },
  TEST_TIMEOUT_MS,
);

test(
  "test_response_done_closes_its_context",
  async () => {
    new FakeRealtime();
    // A context left open would only end after this timeout.
    const service = new OpenAIRealtimeTTSService({ apiKey: "test-key", stopFrameTimeoutS: 30 });

    const [down] = await _run(service, [new TTSSpeakFrame({ text: "Hello." })]);

    const contextIds = [..._audioByContext(down).keys()];
    expect(contextIds.length).toBe(1);
    const stopped = down.filter((f): f is TTSStoppedFrame => f instanceof TTSStoppedFrame);
    expect(stopped.map((f) => f.contextId)).toEqual(contextIds);
  },
  TEST_TIMEOUT_MS,
);

/** Answer a response.create with its response.created event only. */
function createdOnly(message: Dict, responseId: string, ws: FakeRealtimeWebsocket): void {
  ws.feed(_created(message.response.metadata.context_id, responseId));
}

/** Calls `callback` once the service has pushed an interruption on. */
class OnInterruption extends BaseObserver {
  #service: OpenAIRealtimeTTSService;
  #callback: () => void;

  constructor(service: OpenAIRealtimeTTSService, callback: () => void) {
    super();
    this.#service = service;
    this.#callback = callback;
  }

  override async onPushFrame(data: FramePushed): Promise<void> {
    if (data.frame instanceof InterruptionFrame && data.source === this.#service) {
      this.#callback();
    }
  }
}

test(
  "test_interruption_cancels_the_contexts_response",
  async () => {
    const late = repeatPair(7, 8, 480);

    const silentThenSpeak: Respond = (message, responseId, ws) => {
      if (responseId === "resp-1") {
        createdOnly(message, responseId, ws);
        return;
      }
      // The cancelled response's audio keeps arriving among the next one's.
      ws.feed(_created(message.response.metadata.context_id, responseId));
      ws.feed(_delta("resp-1", late));
      ws.feed(_delta(responseId, AUDIO));
      ws.feed(_done(responseId));
    };

    const server = new FakeRealtime(silentThenSpeak);
    const service = _service();

    const sendLateAudio = () => {
      (server.connections[0] as FakeRealtimeWebsocket).feed(_delta("resp-1", late));
    };

    const [down] = await _run(
      service,
      [
        new TTSSpeakFrame({ text: "Hello." }),
        new SleepFrame({ sleep: 0.2 }),
        new InterruptionFrame(),
        new SleepFrame({ sleep: 0.2 }),
        new TTSSpeakFrame({ text: "Again." }),
      ],
      { observers: [new OnInterruption(service, sendLateAudio)] },
    );

    const cancels = server.sent.filter((m) => m.type === "response.cancel");
    expect(cancels).toEqual([{ type: "response.cancel", response_id: "resp-1" }]);
    // Only the cancelled response's audio is dropped; the next turn's plays.
    const nextContext = (server.responses[1] as Dict).metadata.context_id as string;
    expect(_audioByContext(down)).toEqual(new Map([[nextContext, AUDIO]]));
  },
  TEST_TIMEOUT_MS,
);

test(
  "test_response_for_an_interrupted_context_is_cancelled_when_created",
  async () => {
    const server = new FakeRealtime(staySilent);
    const service = _service();

    const createTheResponse = () => {
      const contextId = (server.responses[0] as Dict).metadata.context_id as string;
      (server.connections[server.connections.length - 1] as FakeRealtimeWebsocket).feed(
        _created(contextId, "resp-late"),
      );
    };

    await _run(
      service,
      [
        new TTSSpeakFrame({ text: "Hello." }),
        new SleepFrame({ sleep: 0.2 }),
        new InterruptionFrame(),
        new SleepFrame({ sleep: 0.2 }),
      ],
      { observers: [new OnInterruption(service, createTheResponse)] },
    );

    const cancels = server.sent.filter((m) => m.type === "response.cancel");
    expect(cancels).toEqual([{ type: "response.cancel", response_id: "resp-late" }]);
  },
  TEST_TIMEOUT_MS,
);

test(
  "test_error_events_are_reported_without_closing_the_session",
  async () => {
    const failThenSpeak: Respond = (message, responseId, ws) => {
      ws.feed({ type: "error", error: { code: "invalid_value" } });
      ws.feed({ type: "error", error: { code: "response_cancel_not_active" } });
      speak(message, responseId, ws);
    };

    const server = new FakeRealtime(failThenSpeak);

    const [down, up] = await _run(_service(), [new TTSSpeakFrame({ text: "Hello." })]);

    expect(up.filter((f) => f instanceof ErrorFrame).length).toBe(1);
    expect(server.connections.length).toBe(1);
    expect(_audioByContext(down).size).toBeGreaterThan(0);
  },
  TEST_TIMEOUT_MS,
);

const REASONING_CASES: [string, Dict | null][] = [
  ["gpt-realtime-2.1-mini", { effort: "minimal" }],
  ["gpt-realtime-2", { effort: "minimal" }],
  ["gpt-realtime-mini", null],
  ["gpt-realtime-2025-08-28", null],
];

for (const [model, expected] of REASONING_CASES) {
  test(
    `test_reasoning_is_sent_only_to_reasoning_models[${model}-${JSON.stringify(expected)}]`,
    async () => {
      const server = new FakeRealtime();

      await _run(_service({ model }), [new TTSSpeakFrame({ text: "Hello." })]);

      const last = server.responses[server.responses.length - 1] as Dict;
      // `dict.get("reasoning")` is None when the key is missing.
      expect(last.reasoning ?? null).toEqual(expected);
    },
    TEST_TIMEOUT_MS,
  );
}

function _sessionUpdates(ws: FakeRealtimeWebsocket): Dict[] {
  return ws.sent.filter((m) => m.type === "session.update").map((m) => m.session);
}

test(
  "test_model_change_reconnects_and_speed_change_updates_the_session",
  async () => {
    const server = new FakeRealtime();

    await _run(_service(), [
      new TTSUpdateSettingsFrame({
        delta: new OpenAIRealtimeTTSService.Settings({ speed: 1.2 }),
      }),
      new SleepFrame({ sleep: 0.1 }),
      new TTSUpdateSettingsFrame({
        delta: new OpenAIRealtimeTTSService.Settings({ model: "gpt-realtime-2.1" }),
      }),
    ]);

    const first = server.connections[0] as FakeRealtimeWebsocket;
    const updates = _sessionUpdates(first);
    expect((updates[updates.length - 1] as Dict).audio.output.speed).toBe(1.2);
    expect(updates.length).toBe(2);
    expect(server.uris.length).toBe(2);
    expect((server.uris[1] as string).endsWith("?model=gpt-realtime-2.1")).toBe(true);
  },
  TEST_TIMEOUT_MS,
);

test(
  "test_clearing_speed_resets_the_session_to_normal_speed",
  async () => {
    // session.update keeps fields it leaves out, so a cleared speed must be sent.
    const server = new FakeRealtime();

    await _run(_service({ speed: 1.5 }), [
      new TTSUpdateSettingsFrame({
        delta: new OpenAIRealtimeTTSService.Settings({ speed: null }),
      }),
    ]);

    const updates = _sessionUpdates(server.connections[0] as FakeRealtimeWebsocket);
    expect(updates.length).toBe(2);
    const [initial, cleared] = updates as [Dict, Dict];
    expect(initial.audio.output.speed).toBe(1.5);
    expect(cleared.audio.output.speed).toBe(1.0);
  },
  TEST_TIMEOUT_MS,
);
