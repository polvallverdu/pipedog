// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_deepgram_flux_stt.py

/**
 * Deepgram Flux STT against a fake Flux endpoint.
 *
 * The WebSocket service talks to a local fake Flux server and the SageMaker one
 * to a fake BiDi session. Each test runs the service in a pipeline, plays the
 * endpoint's side of the Flux protocol and checks the frames the service pushes
 * and the messages it sends.
 *
 * Porting notes:
 * - `async with _flux(...) as (endpoint, session):` becomes
 *   `await _flux(options, async (endpoint, session) => { ... })`; the session
 *   is stopped when the callback returns or throws.
 * - Upstream patches `SageMakerBidiClient` in the service module. Here the fake
 *   sits at the `client` option of the service, one level down, like in
 *   test_deepgram_flux_sagemaker_stt.test.ts: the bidi client is the real one.
 *   Audio chunks arrive with `DataType: "BINARY"`, JSON messages with `"UTF8"`.
 *   A session that ends (`last`) deactivates the real client, as the fake
 *   session's `is_active` does upstream.
 * - `patch("...stt_base.time", clock)` becomes a `spyOn(performance, "now")`
 *   offset, which is what `monotonic()` reads.
 * - `monkeypatch.setattr(Service, "_CONNECTION_TIMEOUT", ...)` defines the
 *   static on the class for the duration of the test.
 * - A standard `WebSocket` doesn't expose a refused handshake's response, so the
 *   refusal test goes through a `webSocketFactory` that performs the handshake
 *   with `fetch` against the fake server (which refuses it with HTTP 400 and
 *   the `dg-error` header) and raises the `InvalidStatus` carrying that response.
 * - The `aws_sdk_sagemaker_runtime_http2` import guard has no counterpart: the
 *   fake client needs no SDK.
 * - Pytest ids of parametrized tests are written `[field-transport]`.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  abortable,
  createTask,
  Event,
  monotonic,
  Queue,
  sleep,
  type Task,
  TimeoutError,
  waitFor,
} from "@pipedog/asyncio";
import type {
  RequestStreamEvent,
  ResponseStreamEvent,
  SageMakerBidiStream,
  SageMakerRuntimeHTTP2ClientLike,
} from "@pipedog/aws/sagemaker/bidi_client";
import {
  DataFrame,
  EndFrame,
  ErrorFrame,
  type Frame,
  InterimTranscriptionFrame,
  ProposedUserStartedSpeakingFrame,
  ProposedUserStoppedSpeakingFrame,
  STTUpdateSettingsFrame,
  TranscriptionFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import { Pipeline } from "@pipedog/core/pipeline/pipeline";
import { PipelineWorker } from "@pipedog/core/pipeline/worker";
import { FrameDirection, FrameProcessor } from "@pipedog/core/processors/frame_processor";
import { InvalidStatus } from "@pipedog/core/services/websocket_service";
import { Language } from "@pipedog/core/transcriptions/language";
import {
  EagerUserTurnStrategies,
  ExternalUserTurnStrategies,
} from "@pipedog/core/turns/user_turn_strategies";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { LOG_LEVELS, logger } from "@pipedog/core/utils/logger";
import { WorkerRunner } from "@pipedog/core/workers/runner";
import { DeepgramFluxSageMakerSTTService } from "../src/flux/sagemaker/stt.ts";
import { DeepgramFluxSTTService } from "../src/flux/stt.ts";
import { DeepgramFluxSTTSettings, FluxFatalError } from "../src/flux/stt_base.ts";

type Dict = Record<string, any>;
type Transport = "websocket" | "sagemaker";

function _turnInfo(event: string, extra: Dict = {}): Dict {
  // Build a TurnInfo message.
  return { type: "TurnInfo", event, transcript: "hello there", ...extra };
}

function _configure(fields: Dict = {}): Dict {
  return { type: "Configure", ...fields };
}

function _configures(messages: Dict[]): Dict[] {
  return messages.filter((m) => m.type === "Configure");
}

async function _eventually(condition: () => unknown, timeout = 2.0): Promise<void> {
  const deadline = monotonic() + timeout;
  while (!condition()) {
    if (monotonic() > deadline) {
      throw new Error("AssertionError: condition not met in time");
    }
    await sleep(0.01);
  }
}

/** Collect the warnings logged while `fn` runs. */
async function _warnings(fn: () => Promise<void>): Promise<string[]> {
  const messages: string[] = [];
  const remove = logger.addSink((record) => {
    if (LOG_LEVELS[record.level] >= LOG_LEVELS.WARNING) messages.push(record.message);
  });
  try {
    await fn();
  } finally {
    remove();
  }
  return messages;
}

function _unsupportedUpdates(warnings: string[]): string[] {
  return warnings.filter((w) => w.includes("is not currently supported"));
}

function _parseQs(query: string): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const [key, value] of new URLSearchParams(query)) {
    if (value === "") continue;
    const values = result[key] ?? [];
    values.push(value);
    result[key] = values;
  }
  return result;
}

interface _Endpoint {
  received: Dict[][];
  events: [string, number][];
  send(message: Dict): Promise<void>;
  query(index: number): Record<string, string[]>;
}

interface _ConnectionData {
  index: number;
}

/**
 * A local Deepgram Flux WebSocket endpoint.
 *
 * Confirms each connection with `Connected` and records the JSON messages
 * received on it. With `refusal` it refuses every handshake with HTTP 400,
 * giving the reason in the `dg-error` header as Deepgram does.
 */
class _FakeFlux implements _Endpoint {
  refusal: string | null;
  connections: any[] = [];
  received: Dict[][] = [];
  events: [string, number][] = [];
  requestUrls: string[] = [];
  server: ReturnType<typeof Bun.serve<_ConnectionData>> | null = null;

  constructor(refusal: string | null = null) {
    this.refusal = refusal;
  }

  /** Serve this endpoint on a free local port; returns its `ws://` URL. */
  start(): string {
    this.server = Bun.serve<_ConnectionData>({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request, srv) => {
        if (this.refusal !== null) {
          return new Response("Bad Request\n", {
            status: 400,
            headers: { "dg-error": this.refusal },
          });
        }
        this.requestUrls.push(request.url);
        if (srv.upgrade(request, { data: { index: -1 } })) return undefined;
        return new Response("upgrade failed\n", { status: 400 });
      },
      websocket: {
        open: (ws) => this.#open(ws),
        message: (ws, message) => {
          if (typeof message === "string") {
            this.received[ws.data.index]?.push(JSON.parse(message));
          }
        },
        close: (ws) => {
          this.events.push(["close", ws.data.index]);
        },
      },
    });
    return `ws://127.0.0.1:${this.server.port}`;
  }

  stop(): void {
    this.server?.stop(true);
  }

  #open(ws: any): void {
    const index = this.connections.length;
    ws.data.index = index;
    this.connections.push(ws);
    this.received.push([]);
    this.events.push(["open", index]);
    ws.send(JSON.stringify({ type: "Connected", request_id: "test" }));
  }

  /** Send a message on the latest connection. */
  async send(message: Dict): Promise<void> {
    this.connections[this.connections.length - 1].send(JSON.stringify(message));
  }

  /** Drop the latest connection without a closing handshake. */
  drop(): void {
    this.connections[this.connections.length - 1].terminate();
  }

  query(index: number): Record<string, string[]> {
    return _parseQs(new URL(this.requestUrls[index] as string).search);
  }
}

/** A SageMaker BiDi session with a fake Flux endpoint behind it. */
class _FakeBidiSession {
  isActive = false;
  // Every message the service sends, whether or not the session is active.
  attempts: Dict[] = [];
  received: Dict[] = [];
  events: [string, number][];
  index: number;
  confirm: boolean;
  responses = new Queue<[ResponseStreamEvent | null, boolean]>();
  /** Deactivates the real bidi client when the session ends with a response. */
  deactivate: () => void = () => {};

  constructor(events: [string, number][], index: number, confirm: boolean) {
    this.events = events;
    this.index = index;
    this.confirm = confirm;
  }

  async startSession(): Promise<void> {
    this.isActive = true;
    this.events.push(["open", this.index]);
    if (this.confirm) {
      await this.send({ type: "Connected", request_id: "test" });
    }
  }

  async closeSession(): Promise<void> {
    this.isActive = false;
    this.events.push(["close", this.index]);
    this.end();
  }

  async sendJson(data: Dict): Promise<void> {
    this.attempts.push(data);
    if (!this.isActive) {
      throw new Error("RuntimeError: session is closed");
    }
    this.received.push(data);
  }

  async receiveResponse(): Promise<ResponseStreamEvent | null> {
    const [response, last] = await this.responses.get();
    if (last) {
      this.isActive = false;
      this.deactivate();
    }
    return response;
  }

  /** Send a message to the service; with `last` the session ends with it. */
  async send(message: Dict, last = false): Promise<void> {
    const payload = new TextEncoder().encode(JSON.stringify(message));
    await this.responses.put([{ PayloadPart: { Bytes: payload } }, last]);
  }

  /** End the response stream. */
  end(): void {
    this.responses.putNowait([null, false]);
  }

  asStream(): SageMakerBidiStream {
    return {
      inputStream: {
        send: async (event: RequestStreamEvent) => {
          const part = event.PayloadPart;
          if (part.DataType === "BINARY") return;
          await this.sendJson(JSON.parse(new TextDecoder().decode(part.Bytes)));
        },
        close: async () => {
          if (this.isActive) await this.closeSession();
        },
      },
      awaitOutput: async () => [
        null,
        { receive: () => abortable(this.receiveResponse()) as Promise<ResponseStreamEvent | null> },
      ],
    };
  }
}

/** Stands in for the SageMaker runtime, opening a fake session per connection. */
class _FakeSageMaker implements _Endpoint, SageMakerRuntimeHTTP2ClientLike {
  confirm: boolean;
  sessions: _FakeBidiSession[] = [];
  queries: string[] = [];
  events: [string, number][] = [];
  /** Set by the harness: deactivates the service's current bidi client. */
  deactivate: () => void = () => {};

  constructor(confirm = true) {
    this.confirm = confirm;
  }

  async invokeEndpointWithBidirectionalStream(input: {
    modelQueryString?: string | null;
  }): Promise<SageMakerBidiStream> {
    const session = new _FakeBidiSession(this.events, this.sessions.length, this.confirm);
    session.deactivate = () => this.deactivate();
    this.sessions.push(session);
    this.queries.push(input.modelQueryString ?? "");
    await session.startSession();
    return session.asStream();
  }

  get received(): Dict[][] {
    return this.sessions.map((session) => session.received);
  }

  /** Send a message on the latest session. */
  async send(message: Dict): Promise<void> {
    await (this.sessions[this.sessions.length - 1] as _FakeBidiSession).send(message);
  }

  query(index: number): Record<string, string[]> {
    return _parseQs(this.queries[index] as string);
  }
}

/** Records the frames that pass through it in one direction. */
class _Recorder extends FrameProcessor {
  direction: FrameDirection;
  frames: Frame[] = [];

  constructor(direction: FrameDirection) {
    super({ enableDirectMode: true });
    this.direction = direction;
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (direction === this.direction) {
      this.frames.push(frame);
    }
    await this.pushFrame(frame, direction);
  }
}

/** Passes through the service once it has handled every frame queued before it. */
class _Marker extends DataFrame {}

/** A Flux service running in a pipeline, with what it pushes and reports. */
class _Session {
  service: DeepgramFluxSTTService | DeepgramFluxSageMakerSTTService;
  waitConnected: boolean;
  up = new _Recorder(FrameDirection.UPSTREAM);
  down = new _Recorder(FrameDirection.DOWNSTREAM);
  connections = 0;
  connectionErrors: string[] = [];
  syncs = 0;
  worker: PipelineWorker;
  runner = new WorkerRunner({ handleSigint: false });
  runTask: Task<void> | null = null;

  constructor(
    service: DeepgramFluxSTTService | DeepgramFluxSageMakerSTTService,
    waitConnected: boolean,
  ) {
    this.service = service;
    this.waitConnected = waitConnected;
    this.worker = new PipelineWorker(new Pipeline([this.up, service, this.down]), {
      cancelOnIdleTimeout: false,
      enableRtvi: false,
    });

    service.eventHandler("on_connected", async () => {
      this.connections += 1;
    });
    service.eventHandler("on_connection_error", async (_service: unknown, error: unknown) => {
      this.connectionErrors.push(error as string);
    });
  }

  async enter(): Promise<this> {
    const started = new Event();
    this.worker.eventHandler("on_pipeline_started", async () => {
      started.set();
    });

    await this.runner.addWorkers(this.worker);
    this.runTask = createTask(() => this.runner.run());
    await waitFor(started.wait(), 5);
    if (this.waitConnected) {
      await _eventually(() => this.connections === 1);
    }
    return this;
  }

  async exit(): Promise<void> {
    if (this.runTask === null) throw new Error("AssertionError");
    await this.worker.queueFrame(new EndFrame());
    try {
      await waitFor(this.runTask, 10);
    } catch (e) {
      if (e instanceof TimeoutError) {
        await this.runner.cancel();
      }
      throw e;
    }
  }

  get errors(): ErrorFrame[] {
    return this.up.frames.filter((f): f is ErrorFrame => f instanceof ErrorFrame);
  }

  get interims(): InterimTranscriptionFrame[] {
    return this.down.frames.filter(
      (f): f is InterimTranscriptionFrame => f instanceof InterimTranscriptionFrame,
    );
  }

  get transcriptions(): [string, boolean][] {
    const frames = this.down.frames.filter(
      (f): f is TranscriptionFrame => f instanceof TranscriptionFrame,
    );
    return frames.map((f) => [f.text, f.finalized]);
  }

  /** The turn proposals broadcast, in the frames gone one way. */
  proposals(direction: FrameDirection = FrameDirection.DOWNSTREAM): Function[] {
    const frames = direction === FrameDirection.DOWNSTREAM ? this.down.frames : this.up.frames;
    return frames
      .filter(
        (f) =>
          f instanceof ProposedUserStartedSpeakingFrame ||
          f instanceof ProposedUserStoppedSpeakingFrame,
      )
      .map((f) => f.constructor);
  }

  async queueFrame(frame: Frame): Promise<void> {
    await this.worker.queueFrame(frame);
  }

  /** Wait until the service has handled every frame queued so far. */
  async flush(): Promise<void> {
    const marker = new _Marker();
    await this.worker.queueFrame(marker);
    await _eventually(() => this.down.frames.includes(marker));
  }

  /** Change settings mid-session, as an application does. */
  async update(fields: Dict): Promise<void> {
    const Settings = (this.service.constructor as typeof DeepgramFluxSTTService).Settings;
    await this.queueFrame(new STTUpdateSettingsFrame({ delta: new Settings(fields) }));
    await this.flush();
  }

  /** Wait until the service has handled every message the endpoint sent so far. */
  async sync(endpoint: _Endpoint): Promise<void> {
    this.syncs += 1;
    const text = `(sync ${this.syncs})`;
    await endpoint.send(_turnInfo("Update", { transcript: text }));
    await _eventually(() => this.interims.map((f) => f.text).includes(text));
  }
}

interface _FluxOptions {
  transport?: Transport;
  endpoint?: _Endpoint | null;
  waitConnected?: boolean;
  /** Options of the service. */
  [key: string]: unknown;
}

/** Run a Flux service against a fake endpoint, giving the endpoint and the session to `body`. */
async function _flux(
  options: _FluxOptions,
  body: (endpoint: any, session: _Session) => Promise<void>,
): Promise<void> {
  const { transport = "websocket", endpoint = null, waitConnected = true, ...kwargs } = options;
  let service: DeepgramFluxSTTService | DeepgramFluxSageMakerSTTService;
  let server: _Endpoint;
  let cleanup = () => {};
  if (transport === "websocket") {
    const fake = (endpoint as _FakeFlux | null) ?? new _FakeFlux();
    server = fake;
    const url = fake.start();
    cleanup = () => fake.stop();
    const factory =
      fake.refusal === null
        ? undefined
        : async (uri: string): Promise<WebSocket> => {
            const response = await fetch(uri.replace(/^ws:/, "http:"));
            throw new InvalidStatus({ status: response.status, headers: response.headers });
          };
    service = new DeepgramFluxSTTService({
      apiKey: "test-key",
      url,
      ...(factory ? { webSocketFactory: factory } : {}),
      ...kwargs,
    } as any);
  } else {
    const fake = (endpoint as _FakeSageMaker | null) ?? new _FakeSageMaker();
    server = fake;
    service = new DeepgramFluxSageMakerSTTService({
      endpointName: "test-endpoint",
      region: "us-east-2",
      client: fake,
      awsAccessKeyId: "key",
      awsSecretAccessKey: "secret",
      ...kwargs,
    } as any);
    fake.deactivate = () => {
      const client = (service as any)._client;
      if (client) client._isActive = false;
    };
  }
  try {
    const session = await new _Session(service, waitConnected).enter();
    let failure: unknown = null;
    try {
      await body(server, session);
    } catch (e) {
      failure = e;
    }
    await session.exit().catch((e) => {
      failure ??= e;
    });
    if (failure !== null) throw failure;
  } finally {
    cleanup();
  }
}

const _TRANSPORTS: Transport[] = ["websocket", "sagemaker"];

// ---------------------------------------------------------------------------
// Configure
//
// Flux caps the number of un-acked Configure messages, so the service keeps at
// most one in flight and coalesces the updates made meanwhile.
// ---------------------------------------------------------------------------

test("test_a_settings_update_is_sent_as_configure", async () => {
  await _flux({}, async (server, session) => {
    await session.update({ eotThreshold: 0.8 });
    await _eventually(() => server.received[0].length);

    expect(server.received[0]).toEqual([_configure({ thresholds: { eot_threshold: 0.8 } })]);
  });
});

test("test_updates_made_while_a_configure_is_in_flight_are_coalesced", async () => {
  await _flux({}, async (server, session) => {
    await session.update({ eotThreshold: 0.1 });
    await _eventually(() => server.received[0].length === 1);

    await session.update({ eagerEotThreshold: 0.2 });
    await session.update({ eagerEotThreshold: 0.9 });
    await session.sync(server);
    expect(server.received[0].length).toBe(1);

    // The ack sends the coalesced update, built from the current settings.
    await server.send({ type: "ConfigureSuccess" });
    await _eventually(() => server.received[0].length === 2);

    // That Configure is in flight in turn, so the next update waits for its ack.
    await session.update({ eotTimeoutMs: 3000 });
    await session.sync(server);
    expect(server.received[0].length).toBe(2);

    await server.send({ type: "ConfigureSuccess" });
    await _eventually(() => server.received[0].length === 3);

    expect(server.received[0]).toEqual([
      _configure({ thresholds: { eot_threshold: 0.1 } }),
      _configure({ thresholds: { eager_eot_threshold: 0.9 } }),
      _configure({ thresholds: { eot_timeout_ms: 3000 } }),
    ]);
  });
});

test("test_a_rejected_configure_sends_the_coalesced_update_and_pushes_an_error", async () => {
  await _flux({}, async (server, session) => {
    await session.update({ eotThreshold: 0.5 });
    await _eventually(() => server.received[0].length === 1);
    await session.update({ eagerEotThreshold: 0.3 });

    await server.send({ type: "ConfigureFailure", error_code: "bad", description: "nope" });
    await _eventually(() => server.received[0].length === 2 && session.errors.length);

    expect(server.received[0][1]).toEqual(_configure({ thresholds: { eager_eot_threshold: 0.3 } }));
    expect(session.errors.map((e) => e.error)).toEqual(["Configure rejected: [bad] nope"]);
  });
});

test("test_a_configure_never_acked_stops_holding_updates_back", async () => {
  // Monotonic time that the test can move forward.
  let offset = 0.0;
  const realNow = performance.now.bind(performance);
  const spy = spyOn(performance, "now").mockImplementation(() => realNow() + offset * 1000);
  try {
    await _flux({}, async (server, session) => {
      await session.update({ eotThreshold: 0.8 });
      await _eventually(() => server.received[0].length === 1);

      // An in-flight Configure is trusted for five seconds.
      offset = 6;
      await session.update({ eagerEotThreshold: 0.3 });
      await _eventually(() => server.received[0].length === 2);

      expect(server.received[0][1]).toEqual(
        _configure({ thresholds: { eager_eot_threshold: 0.3 } }),
      );
    });
  } finally {
    spy.mockRestore();
  }
});

test("test_an_ack_after_the_session_ended_drops_the_coalesced_update", async () => {
  await _flux({ transport: "sagemaker" }, async (sagemaker: _FakeSageMaker, session) => {
    await session.update({ eotThreshold: 0.8 });
    await session.update({ eagerEotThreshold: 0.3 });
    await sagemaker.send(_turnInfo("StartOfTurn"));

    // The session ends with the ack. Ending it ends the turn too, so the
    // turn's transcript shows the ack has been handled.
    await (sagemaker.sessions[0] as _FakeBidiSession).send({ type: "ConfigureSuccess" }, true);
    await _eventually(() => session.transcriptions.length);

    expect(sagemaker.received[0]).toEqual([_configure({ thresholds: { eot_threshold: 0.8 } })]);
    expect(session.errors).toEqual([]);
  });
});

test("test_a_stray_ack_is_ignored", async () => {
  await _flux({}, async (server, session) => {
    await server.send({ type: "ConfigureSuccess" });
    await session.sync(server);

    // Nothing is left in flight, so the next update goes out at once.
    await session.update({ eotThreshold: 0.8 });
    await _eventually(() => server.received[0].length);

    expect(server.received[0]).toEqual([_configure({ thresholds: { eot_threshold: 0.8 } })]);
    expect(session.errors).toEqual([]);
  });
});

test("test_a_new_connection_does_not_wait_for_the_old_ones_configure", async () => {
  await _flux({}, async (server, session) => {
    await session.update({ eotThreshold: 0.8 });
    await _eventually(() => server.received[0].length === 1);
    await session.update({ eagerEotThreshold: 0.3 });

    // The connection drops with a Configure in flight and another waiting.
    server.drop();
    await _eventually(() => session.connections === 2);
    await session.update({ eotTimeoutMs: 3000 });
    await _eventually(() => server.received[1].length);

    expect(server.received[1]).toEqual([_configure({ thresholds: { eot_timeout_ms: 3000 } })]);
  });
});

// ---------------------------------------------------------------------------
// Settings
//
// Every setting reaches Flux one way: sent over the live connection
// (Configure), applied by reconnecting, applied locally, or reported as
// unsupported. The tests run with the multilingual model, the only one that
// takes language hints.
// ---------------------------------------------------------------------------

const _MULTI = () => new DeepgramFluxSTTSettings({ model: "flux-general-multi" });

// A new value for each setting sent with Configure, and what the message carries.
const _CONFIGURED: Record<string, [unknown, Dict]> = {
  eagerEotThreshold: [0.3, { thresholds: { eager_eot_threshold: 0.3 } }],
  eotThreshold: [0.9, { thresholds: { eot_threshold: 0.9 } }],
  eotTimeoutMs: [3000, { thresholds: { eot_timeout_ms: 3000 } }],
  keyterm: [["Pipecat"], { keyterms: ["Pipecat"] }],
  languageHints: [[Language.ES], { language_hints: ["es"] }],
  numerals: [true, { numerals: true }],
  profanityFilter: [true, { profanity_filter: true }],
  redactUsage: [true, { redact_usage: true }],
};
// Flux reads these only from the connection URL.
const _RECONNECTING: Record<string, string> = { model: "flux-general-en", redact: "numbers" };
// Applied to results as they arrive.
const _LOCAL: Record<string, unknown> = { minConfidence: 0.5 };
// Flux has no `language` parameter; `languageHints` covers multilingual input.
const _UNSUPPORTED: Record<string, unknown> = { language: Language.ES };

for (const [name, settings] of [
  ["DeepgramFluxSTTService", DeepgramFluxSTTService.Settings],
  ["DeepgramFluxSageMakerSTTService", DeepgramFluxSageMakerSTTService.Settings],
] as const) {
  test(`test_every_setting_is_covered[${name}]`, () => {
    // The tests below cover every setting, so none can go unclassified.
    const fields = Object.keys(new settings()).filter((k) => k !== "extra");

    expect([...fields].sort()).toEqual(
      [
        ...Object.keys(_CONFIGURED),
        ...Object.keys(_RECONNECTING),
        ...Object.keys(_LOCAL),
        ...Object.keys(_UNSUPPORTED),
      ].sort(),
    );
  });
}

for (const field of Object.keys(_CONFIGURED)) {
  for (const transport of _TRANSPORTS) {
    test(`test_a_configurable_setting_is_sent_over_the_live_connection[${field}-${transport}]`, async () => {
      const [value, message] = _CONFIGURED[field] as [unknown, Dict];
      const warnings = await _warnings(async () => {
        await _flux({ transport, settings: _MULTI() }, async (endpoint, session) => {
          await session.update({ [field]: value });
          await _eventually(() => _configures(endpoint.received[0]).length);

          expect(_configures(endpoint.received[0])).toEqual([_configure(message)]);
          expect(endpoint.received.length).toBe(1);
        });
      });

      expect(_unsupportedUpdates(warnings)).toEqual([]);
    });
  }
}

for (const field of Object.keys(_RECONNECTING)) {
  for (const transport of _TRANSPORTS) {
    test(`test_a_connection_setting_is_applied_by_reconnecting[${field}-${transport}]`, async () => {
      const value = _RECONNECTING[field] as string;
      const warnings = await _warnings(async () => {
        await _flux({ transport, settings: _MULTI() }, async (endpoint, session) => {
          await session.update({ [field]: value });
          await _eventually(() => session.connections === 2);

          expect(endpoint.query(1)[field]).toEqual([value]);
          // The old connection closes before the new one opens.
          expect(endpoint.events).toEqual([
            ["open", 0],
            ["close", 0],
            ["open", 1],
          ]);
          expect(endpoint.received.map((messages: Dict[]) => _configures(messages))).toEqual([
            [],
            [],
          ]);
        });
      });

      expect(_unsupportedUpdates(warnings)).toEqual([]);
    });
  }
}

for (const transport of _TRANSPORTS) {
  test(`test_turning_redact_usage_off_reconnects[${transport}]`, async () => {
    // Flux keeps redact_usage on for the rest of a connection once it is enabled.
    const settings = new DeepgramFluxSTTSettings({ redactUsage: true });
    await _flux({ transport, settings }, async (endpoint, session) => {
      await session.update({ redactUsage: false });
      await _eventually(() => session.connections === 2);

      expect(endpoint.query(1).redact_usage).toEqual(["false"]);
      expect(endpoint.received.map((messages: Dict[]) => _configures(messages))).toEqual([[], []]);
    });
  });
}

for (const transport of _TRANSPORTS) {
  test(`test_min_confidence_is_applied_to_results_as_they_arrive[${transport}]`, async () => {
    const low = { words: [{ word: "hello", confidence: 0.3 }] };
    const high = { words: [{ word: "hi", confidence: 0.9 }] };
    const warnings = await _warnings(async () => {
      await _flux({ transport }, async (endpoint, session) => {
        await session.update({ minConfidence: 0.5 });
        await endpoint.send(_turnInfo("EndOfTurn", { transcript: "hello", ...low }));
        await endpoint.send(_turnInfo("EndOfTurn", { transcript: "hi", ...high }));
        await _eventually(() => session.transcriptions.length);
        await session.sync(endpoint);

        expect(session.transcriptions).toEqual([["hi", true]]);
        expect(endpoint.received[0]).toEqual([]);
        expect(endpoint.received.length).toBe(1);
      });
    });

    expect(_unsupportedUpdates(warnings)).toEqual([]);
  });
}

for (const transport of _TRANSPORTS) {
  test(`test_language_is_reported_as_unsupported[${transport}]`, async () => {
    const warnings = await _warnings(async () => {
      await _flux({ transport }, async (endpoint, session) => {
        await session.update({ language: Language.ES });

        expect(endpoint.received[0]).toEqual([]);
        expect(endpoint.received.length).toBe(1);
      });
    });

    expect(_unsupportedUpdates(warnings).length).toBe(1);
    expect(_unsupportedUpdates(warnings)[0]).toContain("[language]");
  });
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

test("test_a_fatal_error_is_reported_with_its_flux_code", async () => {
  let session!: _Session;
  await _flux({}, async (server, s) => {
    session = s;
    await server.send({
      type: "Error",
      code: "UNPARSABLE_CLIENT_MESSAGE",
      description: "Could not deserialize last text message",
    });
    await _eventually(() => session.errors.length);
  });

  const error = session.errors[0] as ErrorFrame;
  expect(error.error).toContain("UNPARSABLE_CLIENT_MESSAGE");
  expect(error.error).toContain("Could not deserialize last text message");
  expect(error.exception).toBeInstanceOf(FluxFatalError);
  expect((error.exception as FluxFatalError).code).toBe("UNPARSABLE_CLIENT_MESSAGE");
  // Flux reports it over the connection rather than as an HTTP status, and a
  // retry can't clear it, so the service stops taking work.
  expect(error.category).toBe(ErrorCategory.INVALID_REQUEST);
  expect(session.service.isUsable).toBe(false);
});

test("test_an_unrecognized_fatal_error_code_falls_back_to_the_default_classification", async () => {
  let session!: _Session;
  await _flux({}, async (server, s) => {
    session = s;
    await server.send({ type: "Error", code: "SOMETHING_NEW", description: "boom" });
    await _eventually(() => session.errors.length);
  });

  expect((session.errors[0] as ErrorFrame).category).toBe(ErrorCategory.UNKNOWN);
  expect(session.service.isUsable).toBe(true);
});

describe("connection timeout", () => {
  afterEach(() => {
    // monkeypatch undoes the patch after the test.
    delete (DeepgramFluxSageMakerSTTService as { _CONNECTION_TIMEOUT?: number })
      ._CONNECTION_TIMEOUT;
  });

  test("test_an_unconfirmed_session_is_treated_as_a_rejected_request", async () => {
    // An endpoint that never confirms the session fails instead of hanging.
    //
    // A silent endpoint means the settings were rejected, not that it was slow.

    // The wait for Connected can only be shortened through the private constant.
    Object.defineProperty(DeepgramFluxSageMakerSTTService, "_CONNECTION_TIMEOUT", {
      value: 0.05,
      configurable: true,
      writable: true,
    });
    const endpoint = new _FakeSageMaker(false);
    let session!: _Session;
    await _flux({ transport: "sagemaker", endpoint, waitConnected: false }, async (_, s) => {
      session = s;
      await _eventually(() => session.errors.length);
    });

    const error = session.errors[0] as ErrorFrame;
    expect(error.error).toContain("did not confirm the connection");
    expect(error.category).toBe(ErrorCategory.INVALID_REQUEST);
    expect(session.service.isUsable).toBe(false);
    expect(session.connections).toBe(0);
  });
});

test("test_refused_handshake_reports_deepgram_reason", async () => {
  // Deepgram's reason for refusing the handshake reaches the error and the event.
  const reason = "eager_eot_threshold cannot be greater than eot_threshold.";
  const endpoint = new _FakeFlux(reason);
  let session!: _Session;
  await _flux({ endpoint, waitConnected: false }, async (_, s) => {
    session = s;
    await _eventually(() => session.errors.length && session.connectionErrors.length);
  });

  const expected = `Deepgram refused the connection (HTTP 400): ${reason}`;
  expect((session.errors[0] as ErrorFrame).error).toBe(expected);
  expect((session.errors[0] as ErrorFrame).exception).toBeInstanceOf(InvalidStatus);
  expect(session.connectionErrors[0]).toBe(expected);
});

test("test_force_end_turn_losing_the_race_is_not_an_error", async () => {
  // Flux may have ended the turn already; that warning is routine, not a failure.
  await _flux({ vadForceTurnEndpoint: true }, async (server, session) => {
    await server.send({
      type: "Warning",
      code: "FORCE_END_TURN_NO_ACTIVE_TURN",
      description: "No active turn to end",
    });
    await session.sync(server);

    expect(session.errors).toEqual([]);
    expect(session.transcriptions).toEqual([]);
  });
});

test("test_unrecognized_warning_is_not_an_error", async () => {
  // Warnings never interrupt the stream, so none of them push an error.
  await _flux({}, async (server, session) => {
    await server.send({ type: "Warning", code: "SOMETHING_NEW", description: "new" });
    await session.sync(server);

    expect(session.errors).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Turn strategies and transcripts
// ---------------------------------------------------------------------------

test("test_flux_recommends_external_strategies_by_default", () => {
  const service = new DeepgramFluxSTTService({ apiKey: "test-key" });
  const strategies = service.serviceMetadataFrame().userTurnStrategies;

  expect(strategies).toBeInstanceOf(ExternalUserTurnStrategies);
  expect(strategies).not.toBeInstanceOf(EagerUserTurnStrategies);
  // Flux reports no prediction without a threshold, so none is asked for.
  expect((service.settings as DeepgramFluxSTTSettings).eagerEotThreshold).toBeNull();
});

test("test_flux_recommends_eager_strategies_and_asks_for_predictions", () => {
  const service = new DeepgramFluxSTTService({ apiKey: "test-key", enableEagerEndOfTurn: true });

  expect(service.serviceMetadataFrame().userTurnStrategies).toBeInstanceOf(EagerUserTurnStrategies);
  expect((service.settings as DeepgramFluxSTTSettings).eagerEotThreshold).toBe(0.5);
});

test("test_flux_keeps_a_configured_eager_threshold", () => {
  const service = new DeepgramFluxSTTService({
    apiKey: "test-key",
    enableEagerEndOfTurn: true,
    settings: new DeepgramFluxSTTService.Settings({ eagerEotThreshold: 0.8 }),
  });

  expect((service.settings as DeepgramFluxSTTSettings).eagerEotThreshold).toBe(0.8);
});

test("test_flux_rejects_eager_end_of_turn_with_vad_force_turn_endpoint", () => {
  expect(
    () =>
      new DeepgramFluxSTTService({
        apiKey: "test-key",
        vadForceTurnEndpoint: true,
        enableEagerEndOfTurn: true,
      }),
  ).toThrow(/enable_eager_end_of_turn/);
});

test("test_update_pushes_interim_transcription", async () => {
  const message = _turnInfo("Update", { transcript: "so I was thinking" });
  let session!: _Session;
  await _flux({}, async (server, s) => {
    session = s;
    await server.send(message);
    await _eventually(() => session.interims.length);
  });

  const frame = session.interims[0] as InterimTranscriptionFrame;
  expect(frame.text).toBe("so I was thinking");
  expect(frame.language).toBe(Language.EN);
  expect(frame.result).toEqual(message);
});

test("test_empty_update_pushes_nothing", async () => {
  let session!: _Session;
  await _flux({}, async (server, s) => {
    session = s;
    await server.send(_turnInfo("Update", { transcript: "" }));
    await session.sync(server);
  });

  expect(session.interims.map((f) => f.text)).toEqual(["(sync 1)"]);
});

test("test_flux_turn_detection_proposes_both_turn_edges", async () => {
  // Flux's turn edges go to the external turn strategies.
  let session!: _Session;
  await _flux({}, async (server, s) => {
    session = s;
    await server.send(_turnInfo("StartOfTurn"));
    await server.send(_turnInfo("EndOfTurn", { trigger: "model" }));
    await _eventually(() => session.proposals().length === 2);
  });

  const expected = [ProposedUserStartedSpeakingFrame, ProposedUserStoppedSpeakingFrame];
  expect(session.proposals()).toEqual(expected);
  expect(session.proposals(FrameDirection.UPSTREAM)).toEqual(expected);
});

// ---------------------------------------------------------------------------
// Turn detection by the pipeline (vad_force_turn_endpoint)
// ---------------------------------------------------------------------------

test("test_vad_force_turn_endpoint_force_ends_turn_on_vad_stop", async () => {
  // The VAD stop signal asks Flux to finalize the audio sent so far.
  await _flux({ vadForceTurnEndpoint: true }, async (server, session) => {
    await server.send(_turnInfo("StartOfTurn"));
    await session.sync(server);

    await session.queueFrame(new VADUserStoppedSpeakingFrame());
    await _eventually(() => server.received[0].length);

    expect(server.received[0]).toEqual([{ type: "ForceEndTurn" }]);
  });
});

test("test_flux_turn_detection_ignores_vad_stop", async () => {
  // When Flux owns the turn, VAD must not cut it short.
  await _flux({}, async (server, session) => {
    await server.send(_turnInfo("StartOfTurn"));
    await session.sync(server);

    await session.queueFrame(new VADUserStoppedSpeakingFrame());
    await session.update({ eotThreshold: 0.8 });
    await _eventually(() => server.received[0].length);

    expect(server.received[0]).toEqual([_configure({ thresholds: { eot_threshold: 0.8 } })]);
  });
});

test("test_force_end_turn_is_inert_with_no_active_turn", async () => {
  // With no turn in progress there is nothing to finalize.
  await _flux({ vadForceTurnEndpoint: true }, async (server, session) => {
    await session.service.forceEndTurn();
    await session.update({ eotThreshold: 0.8 });
    await _eventually(() => server.received[0].length);

    expect(server.received[0]).toEqual([_configure({ thresholds: { eot_threshold: 0.8 } })]);
  });
});

test("test_force_end_turn_is_inert_on_a_closed_session", async () => {
  // A closed session can't carry a ForceEndTurn.
  await _flux(
    { transport: "sagemaker", vadForceTurnEndpoint: true },
    async (sagemaker: _FakeSageMaker, session) => {
      await sagemaker.send(_turnInfo("StartOfTurn"));
      await session.sync(sagemaker);
      const bidi = sagemaker.sessions[0] as _FakeBidiSession;
      bidi.isActive = false;
      (session.service as any)._client._isActive = false;

      await session.service.forceEndTurn();

      expect(bidi.attempts).toEqual([]);
      bidi.end();
    },
  );
});

test("test_vad_force_turn_endpoint_suppresses_turn_proposals", async () => {
  // The service transcribes only: the configured strategies own the turn.
  let session!: _Session;
  await _flux({ vadForceTurnEndpoint: true }, async (server, s) => {
    session = s;
    await server.send(_turnInfo("StartOfTurn"));
    await server.send(_turnInfo("EndOfTurn", { trigger: "manual" }));
    await session.sync(server);
  });

  // The transcript still reaches the pipeline; only the proposals are dropped.
  expect(session.transcriptions).toEqual([["hello there", true]]);
  expect(session.proposals()).toEqual([]);
  expect(session.proposals(FrameDirection.UPSTREAM)).toEqual([]);
});
