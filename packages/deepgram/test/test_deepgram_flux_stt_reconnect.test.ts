// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_deepgram_flux_stt_reconnect.py

/**
 * Connection handling of Deepgram Flux STT against a local fake Flux server.
 *
 * Most tests run the service in a test pipeline fed with real-time 20 ms audio
 * frames; the disconnect tests set the service up and stop it directly. The
 * fake server can reject handshakes, drop a connection, close one when it
 * receives a Configure, never confirm one with `Connected`, or stop reading so
 * the client's close goes unanswered.
 */

import { afterEach, expect, test } from "bun:test";
import { CancelledError, createTask, Event, monotonic, sleep, waitFor } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  EndFrame,
  type Frame,
  InputAudioRawFrame,
  MetricsFrame,
  ProposedUserStoppedSpeakingFrame,
  STTUpdateSettingsFrame,
  TranscriptionFrame,
} from "@pipedog/core/frames/frames";
import { STTUsageMetricsData } from "@pipedog/core/metrics/metrics";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { State } from "@pipedog/core/services/websocket_service";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { QuickFailureTracker } from "@pipedog/core/utils/network";
import type { ServerWebSocket } from "bun";

import { DeepgramFluxSTTService } from "../src/flux/stt.ts";

const FRAME_SECONDS = 0.02;

interface _FakeFluxOptions {
  rejectedHandshakes?: number;
  rejectAfter?: number | null;
  dropFirstAfter?: number | null;
  /** Open a turn on the first connection just before dropping it. */
  dropMidTurn?: boolean;
  /** Continue that turn on the second connection: the rest of what the user says. */
  resumeTurn?: boolean;
  /** How many connections, from the first, never get Connected; null for all. */
  unconfirmed?: number | null;
  /** Close a connection as soon as it receives a Configure. */
  closeOnConfigure?: boolean;
}

interface _ConnectionData {
  index: number;
  chain: Promise<void>;
  done: boolean;
}

class _FakeFlux {
  rejectedHandshakes: number;
  rejectAfter: number | null;
  dropFirstAfter: number | null;
  dropMidTurn: boolean;
  resumeTurn: boolean;
  unconfirmed: number | null;
  closeOnConfigure: boolean;
  handshakes = 0;
  audioPerConnection: number[] = [];
  openConnections = 0;
  closeCodes: (number | null)[] = [];
  /** The request URL of every connection opened, in order (`connection.request.path`). */
  requestUrls: string[] = [];

  constructor(options: _FakeFluxOptions = {}) {
    this.rejectedHandshakes = options.rejectedHandshakes ?? 0;
    this.rejectAfter = options.rejectAfter ?? null;
    this.dropFirstAfter = options.dropFirstAfter ?? null;
    this.dropMidTurn = options.dropMidTurn ?? false;
    this.resumeTurn = options.resumeTurn ?? false;
    this.unconfirmed = options.unconfirmed === undefined ? 0 : options.unconfirmed;
    this.closeOnConfigure = options.closeOnConfigure ?? false;
  }

  /** Returns a response to refuse the handshake, or null to accept it. */
  processRequest(): Response | null {
    this.handshakes += 1;
    const rejected =
      this.handshakes <= this.rejectedHandshakes ||
      (this.rejectAfter !== null && this.handshakes > this.rejectAfter);
    if (rejected) {
      return new Response("unavailable\n", { status: 503 });
    }
    return null;
  }

  open(websocket: ServerWebSocket<_ConnectionData>): void {
    this.openConnections += 1;
    const index = this.audioPerConnection.length;
    websocket.data.index = index;
    this.audioPerConnection.push(0);
    if (this.unconfirmed === null || index < this.unconfirmed) {
      return;
    }
    websocket.send(JSON.stringify({ type: "Connected", request_id: "test" }));
  }

  /** Messages are handled one at a time, in order, as `async for` does upstream. */
  message(websocket: ServerWebSocket<_ConnectionData>, message: string | Buffer): void {
    const data = websocket.data;
    data.chain = data.chain.then(() => this.#handle(websocket, message));
  }

  async #handle(websocket: ServerWebSocket<_ConnectionData>, message: string | Buffer) {
    const data = websocket.data;
    if (data.done) return;
    if (typeof message === "string") {
      if (this.closeOnConfigure && JSON.parse(message).type === "Configure") {
        websocket.close();
      }
      return;
    }
    const index = data.index;
    this.audioPerConnection[index] = (this.audioPerConnection[index] ?? 0) + 1;
    if (index === 1 && this.resumeTurn && this.audioPerConnection[1] === 3) {
      for (const event of ["StartOfTurn", "EndOfTurn"]) {
        const turnInfo = { type: "TurnInfo", event, transcript: "how are you" };
        websocket.send(JSON.stringify(turnInfo));
      }
    }
    if (index === 0 && this.audioPerConnection[0] === this.dropFirstAfter) {
      data.done = true;
      if (this.dropMidTurn) {
        for (const [event, transcript] of [
          ["StartOfTurn", "hello"],
          ["Update", "hello there"],
        ]) {
          const turnInfo = { type: "TurnInfo", event, transcript };
          websocket.send(JSON.stringify(turnInfo));
        }
        await Bun.sleep(50);
      }
      // Drops the TCP connection without a close frame (`transport.abort()`).
      websocket.terminate();
    }
  }

  close(websocket: ServerWebSocket<_ConnectionData>, code: number): void {
    websocket.data.done = true;
    this.openConnections -= 1;
    this.closeCodes.push(code);
  }
}

function _audioFrames(seconds: number): Frame[] {
  const frames: Frame[] = [];
  for (let i = 0; i < Math.trunc(seconds / FRAME_SECONDS); i++) {
    frames.push(
      new InputAudioRawFrame({
        audio: new Uint8Array(2 * 320),
        sampleRate: 16000,
        numChannels: 1,
      }),
    );
    frames.push(new SleepFrame({ sleep: FRAME_SECONDS }));
  }
  return frames;
}

interface _RunOptions {
  frames?: Frame[];
  settings?: InstanceType<typeof DeepgramFluxSTTService.Settings>;
  reconnectBackoffMinWait?: number;
  reconnectBackoffMaxWait?: number;
  /** Set up the service before it runs (a stand-in for patching a module attribute). */
  configure?: (service: DeepgramFluxSTTService) => void;
}

/** Serve `server` over Bun's websocket server; returns it with its port. */
function _serve(server: _FakeFlux, options: { handshake?: boolean } = {}) {
  return Bun.serve<_ConnectionData>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, srv) {
      if (options.handshake) {
        const refusal = server.processRequest();
        if (refusal) return refusal;
      }
      server.requestUrls.push(request.url);
      if (srv.upgrade(request, { data: { index: -1, chain: Promise.resolve(), done: false } })) {
        return undefined;
      }
      return new Response("upgrade failed\n", { status: 400 });
    },
    websocket: {
      open: (ws) => server.open(ws),
      message: (ws, message) => server.message(ws, message),
      close: (ws, code) => server.close(ws, code),
    },
  });
}

async function _run(
  server: _FakeFlux,
  seconds: number,
  options: _RunOptions = {},
): Promise<[DeepgramFluxSTTService, Frame[]]> {
  const s = _serve(server, { handshake: true });
  try {
    const service = new DeepgramFluxSTTService({
      apiKey: "test-key",
      url: `ws://127.0.0.1:${s.port}`,
      ...(options.settings ? { settings: options.settings } : {}),
      ...(options.reconnectBackoffMinWait !== undefined
        ? { reconnectBackoffMinWait: options.reconnectBackoffMinWait }
        : {}),
      ...(options.reconnectBackoffMaxWait !== undefined
        ? { reconnectBackoffMaxWait: options.reconnectBackoffMaxWait }
        : {}),
    });
    options.configure?.(service);
    const [down] = await runTest(service, {
      framesToSend: options.frames?.length ? options.frames : _audioFrames(seconds),
      pipelineParams: new PipelineParams({ enableUsageMetrics: true }),
    });
    // Give a connection still being served time to record what it received.
    await sleep(0.1);
    return [service, down];
  } finally {
    s.stop(true);
  }
}

// monkeypatch.setattr(DeepgramFluxSTTService, "_CONNECTION_TIMEOUT", ...) is undone after each test.
afterEach(() => {
  delete (DeepgramFluxSTTService as { _CONNECTION_TIMEOUT?: number })._CONNECTION_TIMEOUT;
});

function _setConnectionTimeout(value: number): void {
  Object.defineProperty(DeepgramFluxSTTService, "_CONNECTION_TIMEOUT", {
    value,
    configurable: true,
    writable: true,
  });
}

test("test_a_failed_first_connect_is_retried_in_the_background", async () => {
  const server = new _FakeFlux({ rejectedHandshakes: 1 });

  const [service] = await _run(server, 0.5);

  expect(server.handshakes).toBe(2);
  expect(server.audioPerConnection[0]).toBeGreaterThan(0);
  expect(service.isUsable).toBe(true);
});

test("test_a_dropped_connection_is_replaced_by_one_new_connection", async () => {
  const server = new _FakeFlux({ dropFirstAfter: 10 });

  await _run(server, 1.0);

  expect(server.audioPerConnection.length).toBe(2);
  expect(server.audioPerConnection[1]).toBeGreaterThan(0);
});

test("test_reconnect_uses_the_updated_end_of_turn_threshold", async () => {
  const server = new _FakeFlux({ closeOnConfigure: true });
  const update = new STTUpdateSettingsFrame({
    delta: new DeepgramFluxSTTService.Settings({ eotThreshold: 0.9 }),
  });

  await _run(server, 0.5, {
    frames: [..._audioFrames(0.2), update, ..._audioFrames(0.3)],
    settings: new DeepgramFluxSTTService.Settings({ eotThreshold: 0.7 }),
  });

  expect(
    server.requestUrls.map((url) => new URL(url).searchParams.getAll("eot_threshold")),
  ).toEqual([["0.7"], ["0.9"]]);
});

/** The transcriptions pushed and the positions of proposed turn stops. */
function _turnEnds(down: Frame[]): [[string, boolean][], number[]] {
  const transcripts = down
    .filter((f): f is TranscriptionFrame => f instanceof TranscriptionFrame)
    .map((f) => [f.text, f.finalized] as [string, boolean]);
  const stops: number[] = [];
  down.forEach((f, i) => {
    if (f instanceof ProposedUserStoppedSpeakingFrame) stops.push(i);
  });
  return [transcripts, stops];
}

test("test_a_turn_cut_short_by_a_drop_ends_with_its_transcript_so_far", async () => {
  const server = new _FakeFlux({ dropFirstAfter: 10, dropMidTurn: true });

  const [, down] = await _run(server, 1.0);

  const [transcripts, stops] = _turnEnds(down);
  expect(transcripts).toEqual([["hello there", false]]);
  expect(stops.length).toBe(1);
  const firstTranscript = down.findIndex((f) => f instanceof TranscriptionFrame);
  expect(firstTranscript).toBeLessThan(stops[0]!);
  // Usage is reported ahead of the transcript, for the STT span it closes.
  expect(
    down
      .slice(0, firstTranscript)
      .some(
        (f) => f instanceof MetricsFrame && f.data.some((d) => d instanceof STTUsageMetricsData),
      ),
  ).toBe(true);
  expect(server.audioPerConnection.length).toBe(2);
});

test("test_speech_continuing_after_a_drop_becomes_a_new_turn", async () => {
  const server = new _FakeFlux({ dropFirstAfter: 10, dropMidTurn: true, resumeTurn: true });

  const [, down] = await _run(server, 1.0);

  const [transcripts, stops] = _turnEnds(down);
  expect(transcripts).toEqual([
    ["hello there", false],
    ["how are you", true],
  ]);
  expect(stops.length).toBe(2);
});

test("test_a_turn_ends_when_reconnecting_gives_up", async () => {
  const server = new _FakeFlux({ dropFirstAfter: 10, dropMidTurn: true, rejectAfter: 1 });

  const [service, down] = await _run(server, 1.0, {
    reconnectBackoffMinWait: 0.01,
    reconnectBackoffMaxWait: 0.01,
  });

  const [transcripts, stops] = _turnEnds(down);
  expect(transcripts).toEqual([["hello there", false]]);
  expect(stops.length).toBe(1);
  expect(service.isUsable).toBe(false);
});

test("test_an_unconfirmed_connection_is_retried", async () => {
  _setConnectionTimeout(0.1);
  const server = new _FakeFlux({ unconfirmed: 1 });

  const [service] = await _run(server, 0.5);

  expect(server.handshakes).toBe(2);
  expect(server.audioPerConnection[1]).toBeGreaterThan(0);
  expect(service.isUsable).toBe(true);
});

test("test_connections_that_never_confirm_are_given_up_after_three", async () => {
  _setConnectionTimeout(0.1);
  const server = new _FakeFlux({ unconfirmed: null });

  // As in production, the wait for Connected outlasts the time after which a
  // connection counts as stable rather than a quick failure. DIVERGENCE: the
  // tracker is a field of each service, so it is replaced on the instance
  // instead of patching the class the module constructs.
  const stableBeforeTimeout = (service: DeepgramFluxSTTService) => {
    service._quickFailureTracker = new QuickFailureTracker({ minStableDuration: 0.05 });
  };

  const [service] = await _run(server, 1.0, { configure: stableBeforeTimeout });

  expect(server.handshakes).toBe(3);
  expect(service.isUsable).toBe(false);
});

test("test_audio_keeps_flowing_while_the_provider_is_down", async () => {
  // The connection drops and every reconnect is rejected. Reconnecting
  // happens in the background, so frames pass through the service on time
  // while each attempt fails and backs off.
  const server = new _FakeFlux({ dropFirstAfter: 5, rejectAfter: 1 });

  const start = monotonic();
  const [, down] = await waitFor(
    () => _run(server, 0.5, { reconnectBackoffMinWait: 30, reconnectBackoffMaxWait: 30 }),
    10,
  );

  expect(monotonic() - start).toBeLessThan(3);
  expect(down.filter((f) => f instanceof InputAudioRawFrame).length).toBe(25);
});

test("test_stopping_does_not_reconnect", async () => {
  const server = new _FakeFlux();

  await _run(server, 0.3);
  await sleep(0.3);

  expect(server.handshakes).toBe(1);
});

/** Wait up to `timeout` seconds for `condition` to hold. */
async function _waitFor(condition: () => boolean, timeout = 2.0): Promise<boolean> {
  const deadline = monotonic() + timeout;
  while (!condition() && monotonic() < deadline) {
    await sleep(0.01);
  }
  return condition();
}

/** Set the service up, which connects it, outside a pipeline. */
async function _connectedService(server: _FakeFlux, url: string): Promise<DeepgramFluxSTTService> {
  const service = new DeepgramFluxSTTService({ apiKey: "test-key", url });
  await service.setup(
    new FrameProcessorSetup({
      clock: new SystemClock(),
      pipelineWorker: null,
      taskManager: new TaskManager(),
    }),
  );
  expect(await _waitFor(() => server.openConnections === 1)).toBe(true);
  return service;
}

test("test_stopping_closes_the_connection_cleanly", async () => {
  const server = new _FakeFlux();
  const s = _serve(server);
  try {
    const service = await _connectedService(server, `ws://127.0.0.1:${s.port}`);

    await service.stop(new EndFrame());

    expect(await _waitFor(() => server.openConnections === 0)).toBe(true);
    await service.cleanup();
  } finally {
    s.stop(true);
  }
  expect(server.closeCodes).toEqual([1000]);
});

test("test_a_stop_cancelled_before_close_stream_still_closes_the_connection", async () => {
  // A cancelled teardown can't leave the session holding a Flux concurrency slot.
  const server = new _FakeFlux();
  const s = _serve(server);
  try {
    const service = await _connectedService(server, `ws://127.0.0.1:${s.port}`);
    const websocket = service._websocket!;
    const send = websocket.send.bind(websocket);
    let notifySending!: () => void;
    const sending = new Promise<void>((resolve) => {
      notifySending = resolve;
    });

    websocket.send = async (message) => {
      if (typeof message === "string" && message.includes("CloseStream")) {
        // A send waiting on a full write buffer.
        notifySending();
        await new Event().wait();
      }
      await send(message);
    };
    const stop = createTask(() => service.stop(new EndFrame()));
    await sending;

    stop.cancel();
    await expect(Promise.resolve(stop)).rejects.toBeInstanceOf(CancelledError);

    expect(await _waitFor(() => websocket.state === State.CLOSED, 0.2)).toBe(true);
    expect(await _waitFor(() => server.openConnections === 0, 1.0)).toBe(true);
    await service.cleanup();
  } finally {
    s.stop(true);
  }
});

/**
 * A client socket to a Flux that confirms the connection and then stops
 * reading (`transport.pause_reading()` upstream): its close is not answered
 * until `resumeReading()`.
 *
 * DIVERGENCE: Bun's client `WebSocket` doesn't wait for the peer's close frame
 * (it reports CLOSED about a millisecond after `close()`), so the unanswered
 * close handshake is played by a stand-in injected through `webSocketFactory`.
 */
class _StalledWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = 1;
  binaryType = "blob";
  bufferedAmount = 0;
  open = true;
  readonly sent: (string | ArrayBufferView | ArrayBuffer)[] = [];

  constructor() {
    super();
    setTimeout(() => {
      const connected = JSON.stringify({ type: "Connected", request_id: "test" });
      this.dispatchEvent(new MessageEvent("message", { data: connected }));
    }, 0);
  }

  send(message: string | ArrayBufferView | ArrayBuffer): void {
    this.sent.push(message);
  }

  close(): void {
    if (this.readyState === 1) this.readyState = 2;
  }

  /** Resume reading: the pending close is answered. */
  resumeReading(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.open = false;
    this.dispatchEvent(new CloseEvent("close", { code: 1000, reason: "" }));
  }
}

test("test_a_stop_cancelled_during_the_close_handshake_does_not_wait_for_flux", async () => {
  const stalled: _StalledWebSocket[] = [];
  const service = new DeepgramFluxSTTService({
    apiKey: "test-key",
    url: "ws://127.0.0.1:1",
    webSocketFactory: () => {
      const websocket = new _StalledWebSocket();
      stalled.push(websocket);
      return websocket as unknown as WebSocket;
    },
  });
  await service.setup(
    new FrameProcessorSetup({
      clock: new SystemClock(),
      pipelineWorker: null,
      taskManager: new TaskManager(),
    }),
  );
  expect(await _waitFor(() => stalled.length === 1 && service._websocket !== null)).toBe(true);
  const websocket = service._websocket!;
  const stop = createTask(() => service.stop(new EndFrame()));
  expect(await _waitFor(() => websocket.state === State.CLOSING)).toBe(true);

  stop.cancel();
  await expect(Promise.resolve(stop)).rejects.toBeInstanceOf(CancelledError);

  // Ended at once, without waiting on Flux to answer the close.
  expect(await _waitFor(() => websocket.state === State.CLOSED, 0.2)).toBe(true);
  stalled[0]!.resumeReading();
  expect(await _waitFor(() => !stalled[0]!.open)).toBe(true);
  await service.cleanup();
});
