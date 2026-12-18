// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_deepgram_sagemaker_stt.py

/**
 * Deepgram STT on SageMaker against a fake BiDi client.
 *
 * Porting notes:
 * - Upstream monkeypatches `SageMakerBidiClient` in the service module. The TypeScript
 *   service builds its `SageMakerBidiClient` with the `client` option, so the fake sits one
 *   level down, at the `SageMakerRuntimeHTTP2ClientLike` seam: the bidi client is the real
 *   one, and every `invokeEndpointWithBidirectionalStream` call is one session (one upstream
 *   fake client). Audio chunks arrive with `DataType: "BINARY"`, JSON messages with `"UTF8"`.
 * - `Capture`, `started`, `send`, `audio` and `eventually` come from upstream's
 *   tests/test_deepgram_stt.py and are ported locally, as is `frame_processor_setup`.
 */

import { expect, test } from "bun:test";
import { abortable, sleep } from "@pipedog/asyncio";
import type {
  InvokeEndpointWithBidirectionalStreamInput,
  RequestStreamEvent,
  ResponseStreamEvent,
  SageMakerBidiStream,
  SageMakerRuntimeHTTP2ClientLike,
} from "@pipedog/aws/sagemaker/bidi_client";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  type Frame,
  InterimTranscriptionFrame,
  STTUpdateSettingsFrame,
  StartFrame,
  TranscriptionFinalizedFrame,
  TranscriptionFrame,
  TranscriptionSpeaker,
  UserAudioRawFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import {
  FrameDirection,
  FrameProcessor,
  FrameProcessorSetup,
} from "@pipedog/core/processors/frame_processor";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { DeepgramSageMakerSTTService } from "../src/sagemaker/stt.ts";

/** Wait until the condition holds. */
async function eventually(condition: () => unknown, timeout = 2.0): Promise<void> {
  const deadline = Date.now() + timeout * 1000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error("TimeoutError");
    }
    await sleep(0.005);
  }
}

/** Records the frames that reach it, in either direction, and passes them on. */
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

  of<T extends Frame>(...types: Array<abstract new (...args: any[]) => T>): T[] {
    return this.frames.filter((f): f is T => types.some((t) => f instanceof t));
  }

  async waitFor<T extends Frame>(cls: abstract new (...args: any[]) => T, count = 1): Promise<T[]> {
    await eventually(() => this.of(cls).length >= count);
    return this.of(cls);
  }
}

/**
 * Set the service up between two captures and start it.
 *
 * Passes the capture before the service, which receives the frames it pushes upstream, and
 * the one after it, which receives those it pushes downstream, to `body`.
 */
async function started(
  service: FrameProcessor,
  body: (upstream: Capture, downstream: Capture) => Promise<void>,
): Promise<void> {
  const manager = new TaskManager();
  const setup = new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    taskManager: manager,
  });
  const upstream = new Capture();
  const downstream = new Capture();
  upstream.link(service);
  service.link(downstream);
  const processors = [upstream, service, downstream];
  try {
    for (const processor of processors) {
      await processor.setup(setup);
    }
    await upstream.processFrame(new StartFrame(), FrameDirection.DOWNSTREAM);
    await downstream.waitFor(StartFrame);
    await body(upstream, downstream);
  } finally {
    for (const processor of processors) {
      await processor.cleanup();
    }
    for (const task of [...manager.currentTasks()]) {
      await manager.cancelTask(task);
    }
  }
}

async function send(service: FrameProcessor, ...frames: Frame[]): Promise<void> {
  for (const frame of frames) {
    await service.processFrame(frame, FrameDirection.DOWNSTREAM);
  }
}

function audio(seconds = 0.01, userId = ""): UserAudioRawFrame {
  const samples = Math.trunc(16000 * seconds);
  const bytes = new Uint8Array(samples * 2);
  for (let i = 0; i < samples; i++) {
    bytes[2 * i] = 1;
  }
  return new UserAudioRawFrame({ audio: bytes, sampleRate: 16000, numChannels: 1, userId });
}

/** A SageMaker BiDi client the test drives. */
class FakeBidiClient {
  endpoint: FakeEndpoint;
  query: Map<string, string[]>;
  isActive = false;
  audio: Uint8Array[] = [];
  sent: Record<string, unknown>[] = [];
  #responses: Array<ResponseStreamEvent | null> = [];
  #waiters: Array<(event: ResponseStreamEvent | null) => void> = [];

  constructor(endpoint: FakeEndpoint, modelQueryString: string) {
    this.endpoint = endpoint;
    this.query = new Map();
    for (const [key, value] of new URLSearchParams(modelQueryString)) {
      this.query.set(key, [...(this.query.get(key) ?? []), value]);
    }
    endpoint.clients.push(this);
  }

  async startSession(): Promise<SageMakerBidiStream> {
    await this.endpoint.accepting.wait();
    this.isActive = true;
    return {
      inputStream: {
        send: async (event: RequestStreamEvent) => {
          const part = event.PayloadPart;
          if (part.DataType === "BINARY") {
            this.audio.push(part.Bytes as Uint8Array);
          } else {
            const data = JSON.parse(new TextDecoder().decode(part.Bytes));
            this.sent.push(data);
            if (data.type === "CloseStream") {
              this.#push(null);
            }
          }
        },
        close: async () => {
          this.isActive = false;
        },
      },
      awaitOutput: async () => [
        null,
        {
          receive: () => {
            if (this.#responses.length > 0) {
              return Promise.resolve(this.#responses.shift() as ResponseStreamEvent | null);
            }
            return abortable(
              new Promise<ResponseStreamEvent | null>((resolve) => {
                this.#waiters.push(resolve);
              }),
            );
          },
        },
      ],
    };
  }

  #push(event: ResponseStreamEvent | null): void {
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter(event);
    } else {
      this.#responses.push(event);
    }
  }

  /** Send a response from Deepgram to the service. */
  async respond(message: Record<string, unknown>): Promise<void> {
    const payload = new TextEncoder().encode(JSON.stringify(message));
    this.#push({ PayloadPart: { Bytes: payload } });
  }
}

/** A manually set `asyncio.Event`. */
class Gate {
  #open = true;
  #waiters: Array<() => void> = [];

  set(): void {
    this.#open = true;
    for (const waiter of this.#waiters.splice(0)) waiter();
  }

  clear(): void {
    this.#open = false;
  }

  async wait(): Promise<void> {
    if (this.#open) return;
    await abortable(new Promise<void>((resolve) => this.#waiters.push(resolve)));
  }
}

/** The SageMaker endpoint: every BiDi client the service creates, and whether it accepts. */
class FakeEndpoint implements SageMakerRuntimeHTTP2ClientLike {
  clients: FakeBidiClient[] = [];
  accepting = new Gate();

  async invokeEndpointWithBidirectionalStream(
    input: InvokeEndpointWithBidirectionalStreamInput,
  ): Promise<SageMakerBidiStream> {
    return await new FakeBidiClient(this, input.modelQueryString ?? "").startSession();
  }

  /** Wait for the service's session with the given index to start. */
  async session(index = 0): Promise<FakeBidiClient> {
    await eventually(() => this.clients.length > index && this.clients[index]?.isActive);
    return this.clients[index] as FakeBidiClient;
  }
}

function service(endpoint: FakeEndpoint, settings?: any): DeepgramSageMakerSTTService {
  return new DeepgramSageMakerSTTService({
    endpointName: "endpoint",
    region: "us-east-1",
    sampleRate: 16000,
    client: endpoint,
    awsAccessKeyId: "key",
    awsSecretAccessKey: "secret",
    ...(settings === undefined ? {} : { settings }),
  });
}

const Settings = DeepgramSageMakerSTTService.Settings;

/** The query string the service connects with. */
async function query(
  endpoint: FakeEndpoint,
  settings: InstanceType<typeof Settings>,
): Promise<Map<string, string[]>> {
  let client: FakeBidiClient | undefined;
  await started(service(endpoint, settings), async () => {
    client = await endpoint.session();
  });
  return (client as FakeBidiClient).query;
}

function response(
  transcript: string,
  { isFinal = true, fromFinalize = false }: { isFinal?: boolean; fromFinalize?: boolean } = {},
): Record<string, unknown> {
  return {
    is_final: isFinal,
    from_finalize: fromFinalize,
    channel: { alternatives: [{ transcript }] },
  };
}

test("test_list_settings_become_one_parameter_per_item", async () => {
  const endpoint = new FakeEndpoint();
  const q = await query(endpoint, new Settings({ keyterm: ["pipecat", "daily"] }));

  expect(q.get("keyterm")).toEqual(["pipecat", "daily"]);
});

test("test_values_are_url_encoded", async () => {
  const endpoint = new FakeEndpoint();
  const q = await query(
    endpoint,
    new Settings({ keyterm: ["Q&A session"], extra: { tag: "a:b c", flag: true } }),
  );

  expect(q.get("keyterm")).toEqual(["Q&A session"]);
  expect(q.get("tag")).toEqual(["a:b c"]);
  expect(q.get("flag")).toEqual(["true"]);
});

test("test_speaker_format_is_not_sent", async () => {
  const endpoint = new FakeEndpoint();
  const q = await query(endpoint, new Settings({ speakerFormat: "{speaker}: {text}" }));

  expect(q.get("sample_rate")).toEqual(["16000"]);
  expect(q.has("speaker_format")).toBe(false);
});

test("test_diarized_final_response_emits_one_frame_per_speaker_run", async () => {
  const endpoint = new FakeEndpoint();
  const stt = service(endpoint, new Settings({ diarize: true }));
  let frames: TranscriptionFrame[] = [];

  await started(stt, async (_, downstream) => {
    const client = await endpoint.session();
    await send(stt, audio(0.01, "session-user"));
    await client.respond({
      is_final: true,
      channel: {
        alternatives: [
          {
            transcript: "Hi. Hello.",
            words: [
              { word: "hi", punctuated_word: "Hi.", speaker: 0 },
              { word: "hello", punctuated_word: "Hello.", speaker: 1 },
            ],
          },
        ],
      },
    });
    frames = await downstream.waitFor(TranscriptionFrame, 2);
  });

  expect(frames.map((f) => [f.speaker, f.text, f.userId])).toEqual([
    [new TranscriptionSpeaker({ label: "0", number: 1 }), "Hi.", "session-user"],
    [new TranscriptionSpeaker({ label: "1", number: 2 }), "Hello.", "session-user"],
  ]);
});

test("test_empty_finalize_response_finalizes_the_transcript_before_it", async () => {
  // Deepgram's endpointing can send the transcript before it is asked to finalize.
  const endpoint = new FakeEndpoint();
  const stt = service(endpoint);
  let client: FakeBidiClient | undefined;
  let captured: Frame[] = [];

  await started(stt, async (_, downstream) => {
    client = await endpoint.session();
    await send(stt, audio(0.01, "session-user"));
    await client.respond(response("Hello there."));
    await downstream.waitFor(TranscriptionFrame);
    // The VAD stop asks Deepgram to finalize.
    await send(stt, new VADUserStoppedSpeakingFrame());
    await client.respond(response("", { fromFinalize: true }));
    await downstream.waitFor(TranscriptionFinalizedFrame);
    captured = downstream.of(TranscriptionFrame, TranscriptionFinalizedFrame);
  });

  expect((client as FakeBidiClient).sent).toContainEqual({ type: "Finalize" });
  expect(captured).toHaveLength(2);
  const [transcript, confirmation] = captured;
  expect(transcript).toBeInstanceOf(TranscriptionFrame);
  expect([
    (transcript as TranscriptionFrame).text,
    (transcript as TranscriptionFrame).finalized,
  ]).toEqual(["Hello there.", false]);
  expect(confirmation).toBeInstanceOf(TranscriptionFinalizedFrame);
  expect((confirmation as TranscriptionFinalizedFrame).userId).toBe("session-user");
});

test("test_empty_finalize_response_nobody_asked_for_finalizes_nothing", async () => {
  // A confirmation that arrives after the user spoke again belongs to no utterance.
  const endpoint = new FakeEndpoint();
  const stt = service(endpoint);
  let captured: Frame[] = [];

  await started(stt, async (_, downstream) => {
    const client = await endpoint.session();
    await client.respond(response("", { fromFinalize: true }));
    // Responses are handled in order, so this one marks the one before handled.
    await client.respond(response("later", { isFinal: false }));
    await downstream.waitFor(InterimTranscriptionFrame);
    captured = downstream.of(TranscriptionFrame, TranscriptionFinalizedFrame);
  });

  expect(captured).toEqual([]);
});

test("test_only_connection_settings_reconnect", async () => {
  const endpoint = new FakeEndpoint();
  const stt = service(endpoint);

  await started(stt, async () => {
    await endpoint.session();
    await send(
      stt,
      new STTUpdateSettingsFrame({ delta: new Settings({ speakerFormat: "{speaker}: {text}" }) }),
    );
    expect(endpoint.clients).toHaveLength(1);

    await send(stt, new STTUpdateSettingsFrame({ delta: new Settings({ language: "es" as any }) }));
    const client = await endpoint.session(1);
    expect(client.query.get("language")).toEqual(["es"]);
  });
});

test("test_audio_during_a_reconnect_reaches_the_new_session", async () => {
  // A reconnect returns once the new session is active, so the buffered audio goes to it.
  const endpoint = new FakeEndpoint();
  const stt = service(endpoint);
  const chunk = audio();

  await started(stt, async () => {
    await endpoint.session();
    endpoint.accepting.clear();
    const updating = send(
      stt,
      new STTUpdateSettingsFrame({ delta: new Settings({ language: "es" as any }) }),
    );
    updating.catch(() => {});
    try {
      await eventually(() => endpoint.clients.length === 2);
      await send(stt, chunk);
      endpoint.accepting.set();
      await Promise.race([
        updating,
        sleep(2).then(() => {
          throw new Error("TimeoutError");
        }),
      ]);
    } finally {
      endpoint.accepting.set();
      await updating.catch(() => {});
    }
  });

  expect((endpoint.clients[1] as FakeBidiClient).audio).toEqual([chunk.audio]);
});
