// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_gladia_stt.py

/**
 * Tests for the Gladia STT service.
 *
 * Porting notes:
 * - `frame_processor_setup` (tests/frame_processor_helpers.py) is ported
 *   locally.
 * - `monkeypatch.setattr(aiohttp, "ClientSession", ...)` becomes the
 *   service's injectable `fetch` option; `monkeypatch.setattr(
 *   "...websocket_connect", ...)` assigns the instance's `_websocketConnect`.
 * - `pytest.warns(DeprecationWarning)` tests are skipped: the deprecated
 *   `region` argument and config fields are not ported.
 * - Also holds the Gladia case of `test_failed_connect_starts_the_receive_loop`
 *   (tests/test_websocket_stt_connect_failure.py), because core cannot import
 *   provider packages.
 */

import { expect, test } from "bun:test";
import { abortable } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  CancelFrame,
  EndFrame,
  ErrorFrame,
  type Frame,
  InputAudioRawFrame,
  StartFrame,
  TranscriptionFinalizedFrame,
  TranscriptionFrame,
  TranslationFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import {
  FrameDirection,
  FrameProcessor,
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import { State } from "@pipedog/core/services/websocket_service";
import { type BaseTaskManager, TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { GladiaSTTService, type GladiaSTTServiceOptions } from "../src/stt.ts";

type Dict = Record<string, any>;
type Ctor<T> = abstract new (...args: any[]) => T;

const sleep = (seconds: number) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

/** Poll until `predicate` holds, failing after two seconds (`asyncio.timeout(2)`). */
async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("timed out");
    }
    await sleep(0.01);
  }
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

/** A Gladia socket that records what is sent and plays the messages it is given. */
class FakeWebsocket {
  state: State = State.OPEN;
  sent: (Uint8Array | Dict)[] = [];
  messages: (string | null)[] = [];
  #waiter: (() => void) | null = null;

  async send(payload: string | Uint8Array): Promise<void> {
    this.sent.push(typeof payload === "string" ? JSON.parse(payload) : payload);
  }

  async close(): Promise<void> {
    this.state = State.CLOSED;
    this.#put(null);
  }

  receive(message: Dict): void {
    this.#put(JSON.stringify(message));
  }

  #put(message: string | null): void {
    this.messages.push(message);
    const waiter = this.#waiter;
    this.#waiter = null;
    waiter?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<string, void, unknown> {
    while (true) {
      while (this.messages.length === 0) {
        // Cancelling the receive task interrupts the wait, like `Queue.get()`.
        await abortable(
          new Promise<void>((resolve) => {
            this.#waiter = resolve;
          }),
        );
      }
      const message = this.messages.shift() as string | null;
      if (message === null) {
        return;
      }
      yield message;
    }
  }
}

interface SessionRequest {
  url: string;
  body: Dict;
  params: Dict;
}

/** A Gladia HTTP session that records each init request. */
class FakeClientSession {
  response: { status: number; text: string };
  requests: SessionRequest[] = [];

  constructor(response: { status: number; text?: string } = { status: 201 }) {
    this.response = { status: response.status, text: response.text ?? "" };
  }

  fetch: typeof fetch = (async (input: string, init: RequestInit = {}) => {
    const parsed = new URL(input);
    const params: Dict = Object.fromEntries(parsed.searchParams);
    parsed.search = "";
    this.requests.push({
      url: parsed.toString(),
      body: init.body ? JSON.parse(init.body as string) : {},
      params,
    });
    if (this.response.status < 400) {
      return new Response(JSON.stringify({ url: "wss://gladia.test/session", id: "session-1" }), {
        status: this.response.status,
      });
    }
    return new Response(this.response.text, { status: this.response.status });
  }) as unknown as typeof fetch;
}

class Capture extends FrameProcessor {
  frames: Frame[] = [];

  constructor() {
    super({ enableDirectMode: true });
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    this.frames.push(frame);
    await this.pushFrame(frame, direction);
  }

  async waitFor<T extends Frame>(cls: Ctor<T>, count = 1): Promise<T[]> {
    await waitUntil(() => this.of(cls).length >= count);
    return this.of(cls);
  }

  of<T extends Frame>(cls: Ctor<T>): T[] {
    return this.frames.filter((frame): frame is T => frame instanceof cls);
  }
}

type Connected = [GladiaSTTService, FakeWebsocket, Capture, Capture];

/** A started service connected to a fake Gladia session and socket. */
async function withConnectedService(
  options: { session?: FakeClientSession } & Partial<GladiaSTTServiceOptions>,
  body: (connected: Connected) => Promise<void>,
): Promise<void> {
  const { session: givenSession, ...serviceOptions } = options;
  const websocket = new FakeWebsocket();
  const session = givenSession ?? new FakeClientSession();

  const service = new GladiaSTTService({
    apiKey: "test-key",
    fetch: session.fetch,
    ...serviceOptions,
  });
  (service as any)._websocketConnect = async () => websocket;
  const upstream = new Capture();
  const downstream = new Capture();
  upstream.link(service);
  service.link(downstream);
  const manager = new TaskManager();
  const processors = [upstream, service, downstream];
  try {
    for (const processor of processors) {
      await processor.setup(frameProcessorSetup(manager));
    }
    await upstream.processFrame(new StartFrame(), FrameDirection.DOWNSTREAM);
    await downstream.waitFor(StartFrame);
    await body([service, websocket, upstream, downstream]);
  } finally {
    await service.cancel(new CancelFrame());
    for (const processor of processors) {
      await processor.cleanup();
    }
  }
}

function messageTypes(websocket: FakeWebsocket): string[] {
  return websocket.sent
    .filter((message): message is Dict => !(message instanceof Uint8Array))
    .map((message) => message.type);
}

/** Wait for the service, which handles frames on its own task, to send to the socket. */
async function waitUntilSent(websocket: FakeWebsocket, count = 1): Promise<void> {
  await waitUntil(() => websocket.sent.length >= count);
}

test("test_stop_sends_stop_recording_while_the_socket_is_open", async () => {
  await withConnectedService({}, async ([service, websocket]) => {
    await service.stop(new EndFrame());

    expect(messageTypes(websocket)).toEqual(["stop_recording"]);
    expect(websocket.state).toBe(State.CLOSED);
  });
});

test("test_stop_disconnects_once", async () => {
  await withConnectedService({}, async ([service]) => {
    const disconnects: unknown[] = [];

    service.eventHandler("on_disconnected", async (svc) => {
      disconnects.push(svc);
    });

    await service.stop(new EndFrame());
    // Event handlers run in their own tasks.
    await sleep(0.05);

    expect(disconnects).toHaveLength(1);
  });
});

test("test_cancel_does_not_send_stop_recording", async () => {
  await withConnectedService({}, async ([service, websocket]) => {
    await service.cancel(new CancelFrame());

    expect(messageTypes(websocket)).toEqual([]);
    expect(websocket.state).toBe(State.CLOSED);
  });
});

test("test_audio_chunk_not_acknowledged_reports_error", async () => {
  // A rejected audio_chunk carries an `error` and no `acknowledged: true`.
  // The rejection is reported upstream as an error.
  await withConnectedService({}, async ([, websocket, upstream]) => {
    websocket.receive({
      type: "audio_chunk",
      acknowledged: false,
      error: { message: "quota exceeded" },
      data: null,
    });

    const errors = await upstream.waitFor(ErrorFrame);

    expect(errors).toHaveLength(1);
    expect(errors[0]?.error).toContain("quota exceeded");
  });
});

test("test_translation_addon_error_reports_error_instead_of_crashing", async () => {
  // A failed translation addon call arrives with `error` set and `data: null`.
  // The failure is reported upstream as an error and the receive loop keeps
  // running, so the connection is not torn down.
  await withConnectedService({}, async ([, websocket, upstream, downstream]) => {
    websocket.receive({
      type: "translation",
      error: { message: "translation addon failed" },
      data: null,
    });

    const errors = await upstream.waitFor(ErrorFrame);

    expect(errors).toHaveLength(1);
    expect(errors[0]?.error).toContain("translation addon failed");
    expect(downstream.of(TranslationFrame)).toHaveLength(0);

    websocket.receive({
      type: "translation",
      error: null,
      data: {
        original_language: "en",
        translated_utterance: { language: "fr", text: "Bonjour" },
      },
    });

    const translations = await downstream.waitFor(TranslationFrame);

    expect(translations.map((frame) => frame.text)).toEqual(["Bonjour"]);
  });
});

test("test_translation_without_error_still_pushes_translation_frame", async () => {
  // A translation with `error: null` pushes a `TranslationFrame`.
  await withConnectedService({}, async ([, websocket, upstream, downstream]) => {
    websocket.receive({
      type: "translation",
      error: null,
      data: {
        original_language: "en",
        translated_utterance: { language: "fr", text: "Bonjour" },
      },
    });

    const translations = await downstream.waitFor(TranslationFrame);

    expect(translations.map((frame) => frame.text)).toEqual(["Bonjour"]);
    expect(upstream.of(ErrorFrame)).toHaveLength(0);
  });
});

function finalTranscript(words: [string, number | null][]): Dict {
  return {
    type: "transcript",
    data: {
      id: "00_00000000",
      is_final: true,
      utterance: {
        text: words
          .map(([word]) => word)
          .join("")
          .trim(),
        language: "en",
        words: words.map(([word, speaker]) => ({ word, speaker })),
      },
    },
  };
}

test("test_diarized_final_transcript_is_pushed_per_speaker_run", async () => {
  const settings = new GladiaSTTService.Settings({
    diarization: true,
    speakerFormat: "{speaker}: {text}",
  });
  await withConnectedService({ settings }, async ([, websocket, , downstream]) => {
    websocket.receive(
      finalTranscript([
        ["Hello", 0],
        [" there.", 0],
        [" Hi.", 1],
      ]),
    );

    const frames = await downstream.waitFor(TranscriptionFrame, 2);

    expect(frames.map((frame) => [frame.text, frame.speaker ? frame.speaker.label : null])).toEqual(
      [
        ["0: Hello there.", "0"],
        ["1: Hi.", "1"],
      ],
    );
  });
});

test("test_final_transcript_without_diarization_is_one_frame", async () => {
  await withConnectedService({}, async ([, websocket, , downstream]) => {
    websocket.receive(
      finalTranscript([
        ["Hello", 0],
        [" there.", 0],
        [" Hi.", 1],
      ]),
    );

    const frames = await downstream.waitFor(TranscriptionFrame);

    expect(frames.map((frame) => [frame.text, frame.speaker])).toEqual([
      ["Hello there. Hi.", null],
    ]);
  });
});

async function initRequest(
  options: Partial<GladiaSTTServiceOptions> = {},
): Promise<SessionRequest> {
  const session = new FakeClientSession();
  await withConnectedService({ session, ...options }, async () => {});
  return session.requests[0] as SessionRequest;
}

test("test_init_requests_solaria_3_at_gladia_connect_eu_by_default", async () => {
  const request = await initRequest();

  expect(request.url).toBe("https://eu.api.gladia.io/v2/live");
  expect(request.body.model).toBe("solaria-3");
  expect(request.params).toEqual({});
});

test("test_init_omits_model_set_to_none", async () => {
  // With no model, Gladia uses the account's default model.
  const request = await initRequest({ settings: new GladiaSTTService.Settings({ model: null }) });

  expect("model" in request.body).toBe(false);
});

test("test_init_sends_profile_and_diarization", async () => {
  const request = await initRequest({
    settings: new GladiaSTTService.Settings({ profile: "fast", diarization: true }),
  });

  expect(request.body.profile).toBe("fast");
  expect(request.body.diarization).toBe(true);
});

// DIVERGENCE: the deprecated `region` argument is not ported; use `url`.
for (const [region, url] of [
  ["eu-west", "https://eu.api.gladia.io/v2/live"],
  ["us-west", "https://us.api.gladia.io/v2/live"],
]) {
  test.skip(`test_deprecated_region_picks_its_gladia_connect_address[${region}-${url}]`, () => {});
}

// DIVERGENCE: the deprecated `region` argument is not ported; use `url`.
test.skip("test_deprecated_region_is_sent_as_query_parameter_to_a_set_url", () => {});

for (const [url, hint] of [
  ["https://eu.api.gladia.io/v2/live", "url='https://us.api.gladia.io/v2/live'"],
  ["https://us.api.gladia.io/v2/live", "url='https://eu.api.gladia.io/v2/live'"],
  ["https://api.gladia.io/v2/live", "url='https://eu.api.gladia.io/v2/live'"],
] as const) {
  test(`test_unauthorized_init_names_where_the_key_may_belong[${url}-${hint}]`, async () => {
    const session = new FakeClientSession({ status: 401, text: "invalid or missing gladia key" });

    await expect(withConnectedService({ session, url }, async () => {})).rejects.toThrow(
      new RegExp(hint.replaceAll(".", "\\.")),
    );
  });
}

// DIVERGENCE: the config fields Gladia Connect ignores (deprecated since 1.19.0)
// are not ported, so there is nothing that warns.
for (const fieldName of [
  "words_accurate_timestamps",
  "lipsync",
  "match_original_utterances",
  "language",
]) {
  test.skip(`test_fields_gladia_connect_ignores_are_deprecated[${fieldName}]`, () => {});
}

test("test_audio_is_sent_as_binary_frames", async () => {
  await withConnectedService({}, async ([, websocket, upstream]) => {
    const audio = new Uint8Array(160 * 2).map((_, i) => (i % 2 === 0 ? 1 : 2));
    await upstream.processFrame(
      new InputAudioRawFrame({ audio, sampleRate: 16000, numChannels: 1 }),
      FrameDirection.DOWNSTREAM,
    );
    await waitUntilSent(websocket);

    expect(websocket.sent).toEqual([audio]);
  });
});

function transcript(text: string, options: { fromFinalize?: boolean | null } = {}): Dict {
  const message = finalTranscript([[text, null]]);
  if (options.fromFinalize !== undefined && options.fromFinalize !== null) {
    message.data.from_finalize = options.fromFinalize;
  }
  return message;
}

/** Signal that the user stopped speaking, and wait for the finalize it sends. */
async function stopSpeaking(upstream: Capture, websocket: FakeWebsocket): Promise<void> {
  await upstream.processFrame(new VADUserStoppedSpeakingFrame(), FrameDirection.DOWNSTREAM);
  await waitUntilSent(websocket, websocket.sent.length + 1);
}

test("test_user_stopped_speaking_sends_finalize", async () => {
  await withConnectedService({}, async ([, websocket, upstream]) => {
    await stopSpeaking(upstream, websocket);

    expect(messageTypes(websocket)).toEqual(["finalize"]);
  });
});

test("test_transcript_from_finalize_is_finalized", async () => {
  await withConnectedService({}, async ([, websocket, upstream, downstream]) => {
    await stopSpeaking(upstream, websocket);
    websocket.receive(transcript("Hello there.", { fromFinalize: true }));
    websocket.receive({ type: "finalize", data: { channel: 0, finalized: true } });

    const frames = await downstream.waitFor(TranscriptionFrame);
    await sleep(0.05);

    expect(frames.map((frame) => [frame.text, frame.finalized])).toEqual([["Hello there.", true]]);
    expect(downstream.of(TranscriptionFinalizedFrame)).toHaveLength(0);
  });
});

test("test_endpointed_transcript_is_not_finalized", async () => {
  await withConnectedService({}, async ([, websocket, upstream, downstream]) => {
    await stopSpeaking(upstream, websocket);
    websocket.receive(transcript("Hello there."));

    const frames = await downstream.waitFor(TranscriptionFrame);

    expect(frames.map((frame) => frame.finalized)).toEqual([false]);
  });
});

test("test_finalize_with_nothing_open_finalizes_earlier_transcripts", async () => {
  // Gladia's endpointing already sent the final, so the ack carries `finalized: false`.
  await withConnectedService({}, async ([, websocket, upstream, downstream]) => {
    websocket.receive(transcript("Hello there."));
    await downstream.waitFor(TranscriptionFrame);
    await stopSpeaking(upstream, websocket);
    websocket.receive({ type: "finalize", data: { channel: 0, finalized: false } });

    expect((await downstream.waitFor(TranscriptionFinalizedFrame)).length).toBeGreaterThan(0);
  });
});

for (const error of ["cannot change during a session: model", { message: "model_substituted" }]) {
  test(`test_error_message_reports_error[${typeof error === "string" ? error : JSON.stringify(error)}]`, async () => {
    // Gladia sends `error` as a string or as an object with a `message`.
    await withConnectedService({}, async ([, websocket, upstream]) => {
      websocket.receive({ type: "error", error });

      const errors = await upstream.waitFor(ErrorFrame);

      const text = typeof error === "string" ? error : error.message;
      expect(errors.map((frame) => frame.error.includes(text))).toEqual([true]);
    });
  });
}

// Gladia case of test_websocket_stt_connect_failure.py::test_failed_connect_starts_the_receive_loop.
test("test_failed_connect_starts_the_receive_loop[gladia.stt-GladiaSTTService]", async () => {
  // The receive loop is what retries, so it starts even without a websocket.
  const service = new GladiaSTTService({ apiKey: "test-key" });
  service._sessionUrl = "wss://example.invalid"; // Gladia opens its session over HTTP first.
  const started: (string | undefined)[] = [];

  // DIVERGENCE: upstream records the coroutine's `__name__`; a closure has none,
  // so the receive task is identified by the name it is created with.
  (service as any).createTask = (_fn: unknown, name?: string) => {
    started.push(name);
    return null;
  };
  (service as any).pushError = async () => {};
  (service as any)._websocketConnect = async () => {
    throw new Error("Connection refused");
  };

  await service._connect();

  expect((service as any)._websocket).toBeNull();
  expect(started).toContain("_receive_task_handler");
});
