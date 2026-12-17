// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_websocket_connect_backoff.py

/** Tests for how WebsocketService holds back handshakes after failed ones. */

import { afterEach, expect, mock, test } from "bun:test";

import * as asyncioModule from "@pipedog/asyncio";
import { monotonic, sleep } from "@pipedog/asyncio";

import { ErrorFrame, type Frame, type StartFrame, TTSSpeakFrame } from "../src/frames/frames.ts";
import { AIService } from "../src/services/ai_service.ts";
import { WebsocketTTSService } from "../src/services/tts_service.ts";
import * as websocketServiceModule from "../src/services/websocket_service.ts";
import {
  InvalidStatus,
  State,
  type WebsocketClientConnection,
  WebsocketConnectDeferredError,
  WebsocketService,
} from "../src/services/websocket_service.ts";
import { runTest, SleepFrame } from "../src/tests/utils.ts";

const WAIT = 0.05;

const originalWebsocketServiceModule = { ...websocketServiceModule };
const originalAsyncioModule = { ...asyncioModule };

afterEach(() => {
  mock.module("../src/services/websocket_service.ts", () => originalWebsocketServiceModule);
  mock.module("@pipedog/asyncio", () => originalAsyncioModule);
});

function _refused(retryAfter: string | null = null): InvalidStatus {
  const headers = new Headers(retryAfter !== null ? { "Retry-After": retryAfter } : {});
  return new InvalidStatus({ status: 429, headers });
}

/** An open websocket that never receives anything. */
class _Websocket {
  state: State = State.OPEN;

  async send(_message: unknown): Promise<void> {}

  async ping(): Promise<void> {}

  async close(): Promise<void> {
    this.state = State.CLOSED;
  }
}

/** Stands in for `websocketConnect`, refusing the first `failures` handshakes. */
class _Handshakes {
  failures: number;
  errorFactory: () => Error;
  times: number[] = [];

  constructor(failures: number, errorFactory: () => Error = () => _refused()) {
    this.failures = failures;
    this.errorFactory = errorFactory;
  }

  call = async (..._args: unknown[]): Promise<WebsocketClientConnection> => {
    this.times.push(monotonic());
    if (this.times.length <= this.failures) {
      throw this.errorFactory();
    }
    return new _Websocket() as unknown as WebsocketClientConnection;
  };
}

/** `patch("pipecat.services.websocket_service.websocket_connect", new=handshakes)`. */
async function _patchHandshakes(handshakes: _Handshakes, body: () => Promise<void>): Promise<void> {
  mock.module("../src/services/websocket_service.ts", () => ({
    ...originalWebsocketServiceModule,
    websocketConnect: handshakes.call,
  }));
  try {
    await body();
  } finally {
    mock.module("../src/services/websocket_service.ts", () => originalWebsocketServiceModule);
  }
}

/** A frame processor mixing in WebsocketService, recording what it reports. */
class _Service extends WebsocketService(AIService) {
  reported: [ErrorFrame, boolean][] = [];

  constructor() {
    super({ reconnectBackoffMinWait: WAIT, reconnectBackoffMaxWait: WAIT });
  }

  async _connectWebsocket(): Promise<void> {
    this._websocket = await this._websocketConnect("wss://example.test");
  }

  async _disconnectWebsocket(): Promise<void> {
    this._websocket = null;
  }

  async _receiveMessages(): Promise<void> {}

  override async _reportError(
    error: ErrorFrame,
    options: { forceTreatAsPermanent?: boolean } = {},
  ): Promise<void> {
    const forceTreatAsPermanent = options.forceTreatAsPermanent ?? false;
    this.reported.push([error, forceTreatAsPermanent]);
    await this.pushErrorFrame(error, { forceTreatAsPermanent });
  }
}

// `WebsocketService._connect_max_failures` / `_connect_max_retry_after`: the
// mixin's statics live on the classes it is mixed into.
const MAX_FAILURES: number = (_Service as unknown as { _connectMaxFailures: number })
  ._connectMaxFailures;
const MAX_RETRY_AFTER: number = (_Service as unknown as { _connectMaxRetryAfter: number })
  ._connectMaxRetryAfter;

async function _tryConnect(service: _Service): Promise<unknown> {
  try {
    await service._websocketConnect("wss://example.test");
  } catch (e) {
    return e;
  }
  return null;
}

test("test_a_first_failure_is_retried_at_once", async () => {
  const service = new _Service();
  const handshakes = new _Handshakes(1);

  await _patchHandshakes(handshakes, async () => {
    expect(await _tryConnect(service)).toBeInstanceOf(InvalidStatus);
    expect(await _tryConnect(service)).toBeNull();
  });

  expect(handshakes.times.length).toBe(2);
});

test("test_a_second_failure_holds_back_the_next_until_the_backoff_passes", async () => {
  const service = new _Service();
  const handshakes = new _Handshakes(2);

  await _patchHandshakes(handshakes, async () => {
    expect(await _tryConnect(service)).toBeInstanceOf(InvalidStatus);
    expect(await _tryConnect(service)).toBeInstanceOf(InvalidStatus);
    expect(await _tryConnect(service)).toBeInstanceOf(WebsocketConnectDeferredError);
    expect(handshakes.times.length).toBe(2);

    await sleep(WAIT);
    expect(await _tryConnect(service)).toBeNull();
  });

  expect(handshakes.times.length).toBe(3);
});

test("test_handshakes_stop_after_the_maximum_failures_in_a_row", async () => {
  const service = new _Service();
  const handshakes = new _Handshakes(100);

  await _patchHandshakes(handshakes, async () => {
    for (let i = 0; i < MAX_FAILURES; i++) {
      expect(await _tryConnect(service)).toBeInstanceOf(InvalidStatus);
      await sleep(WAIT);
    }
    expect(await _tryConnect(service)).toBeInstanceOf(WebsocketConnectDeferredError);
  });

  expect(handshakes.times.length).toBe(MAX_FAILURES);
  expect(service.isUsable).toBe(false);
  const [error, permanent] = service.reported.at(-1) as [ErrorFrame, boolean];
  expect(permanent).toBe(true);
  expect(error.error).toContain("failed to connect 4 times in a row");
});

test("test_a_retry_after_longer_than_the_backoff_is_waited_out", async () => {
  const service = new _Service();
  const handshakes = new _Handshakes(1, () => _refused("1"));

  await _patchHandshakes(handshakes, async () => {
    await _tryConnect(service);
  });

  expect(service._handshakeNotBefore - monotonic()).toBeGreaterThan(0.9);
});

test("test_a_retry_after_is_capped", async () => {
  const service = new _Service();
  const handshakes = new _Handshakes(1, () => _refused("3600"));

  await _patchHandshakes(handshakes, async () => {
    await _tryConnect(service);
  });

  const wait = service._handshakeNotBefore - monotonic();
  expect(wait).toBeLessThanOrEqual(MAX_RETRY_AFTER);
});

test("test_a_successful_handshake_starts_the_count_over", async () => {
  const service = new _Service();
  const handshakes = new _Handshakes(2);

  await _patchHandshakes(handshakes, async () => {
    for (let i = 0; i < 3; i++) {
      await _tryConnect(service);
      await sleep(WAIT);
    }
  });

  expect(handshakes.times.length).toBe(3);
  expect(service._handshakeFailures).toBe(0);
  expect(service._handshakeNotBefore).toBe(0.0);
});

test("test_making_the_service_usable_again_starts_the_count_over", async () => {
  const service = new _Service();
  const handshakes = new _Handshakes(MAX_FAILURES);

  await _patchHandshakes(handshakes, async () => {
    for (let i = 0; i < MAX_FAILURES; i++) {
      await _tryConnect(service);
      await sleep(WAIT);
    }
    expect(service.isUsable).toBe(false);

    await service.setUsable(true);
    expect(await _tryConnect(service)).toBeNull();
  });

  expect(service._handshakeFailures).toBe(0);
});

test("test_receive_loop_reconnects_are_not_held_back_but_count", async () => {
  const service = new _Service();
  const handshakes = new _Handshakes(1);

  await _patchHandshakes(handshakes, async () => {
    await _tryConnect(service);
    service._reconnectInProgress = true;
    expect(await _tryConnect(service)).toBeNull();
  });

  expect(handshakes.times.length).toBe(2);
});

test("test_connect_and_disconnect_cycles_do_not_start_the_count_over", async () => {
  const service = new _Service();
  const handshakes = new _Handshakes(100);

  await _patchHandshakes(handshakes, async () => {
    for (let i = 0; i < MAX_FAILURES + 2; i++) {
      await service._disconnect();
      await service._connect();
      await _tryConnect(service);
      await sleep(WAIT);
    }
  });

  expect(handshakes.times.length).toBe(MAX_FAILURES);
});

test("test_connect_held_back_follows_the_gate", async () => {
  const service = new _Service();
  const handshakes = new _Handshakes(MAX_FAILURES);

  await _patchHandshakes(handshakes, async () => {
    expect(service._connectHeldBack).toBe(false);
    await _tryConnect(service);
    expect(service._connectHeldBack).toBe(false);
    await _tryConnect(service);
    expect(service._connectHeldBack).toBe(true);
    await sleep(WAIT);
    expect(service._connectHeldBack).toBe(false);

    for (let i = 0; i < 2; i++) {
      await _tryConnect(service);
      await sleep(WAIT);
    }
    expect(service._connectHeldBack).toBe(true);

    await service.setUsable(true);
    expect(service._connectHeldBack).toBe(false);
  });
});

test("test_a_receive_loop_reconnect_waits_out_a_retry_after", async () => {
  const service = new _Service();
  const handshakes = new _Handshakes(1, () => _refused("5"));

  // patch("pipecat.services.websocket_service.asyncio.sleep", new_callable=AsyncMock)
  const sleepMock = mock(async (_seconds: number) => {});

  await _patchHandshakes(handshakes, async () => {
    await _tryConnect(service);
    // Set by the receive loop around its reconnects.
    service._reconnectInProgress = true;
    mock.module("@pipedog/asyncio", () => ({ ...originalAsyncioModule, sleep: sleepMock }));
    try {
      await service._reconnectWebsocket(1);
    } finally {
      mock.module("@pipedog/asyncio", () => originalAsyncioModule);
    }
  });

  const [wait] = sleepMock.mock.calls.at(-1) as [number];
  expect(wait).toBeGreaterThan(4.9);
  expect(wait).toBeLessThanOrEqual(5);
  expect(handshakes.times.length).toBe(2);
});

/**
 * Connects the way websocket TTS services do: at start, and again on demand to speak.
 *
 * A failed connect reports an error and leaves no websocket.
 */
class _OnDemandTTSService extends WebsocketTTSService {
  constructor() {
    super({ reconnectBackoffMinWait: WAIT, reconnectBackoffMaxWait: WAIT });
  }

  override async start(frame: StartFrame): Promise<void> {
    await super.start(frame);
    await this._connect();
  }

  override async _connect(): Promise<void> {
    await super._connect();
    await this._connectWebsocket();
  }

  async _connectWebsocket(): Promise<void> {
    try {
      this._websocket = await this._websocketConnect("wss://example.test");
    } catch (e) {
      asyncioModule.rethrowIfCancelled(e);
      this._websocket = null;
      await this.pushError(`Error connecting: ${e instanceof Error ? e.message : e}`, {
        exception: e,
      });
    }
  }

  async _disconnectWebsocket(): Promise<void> {
    this._websocket = null;
  }

  async _receiveMessages(): Promise<void> {}

  async *runTts(_text: string, _contextId: string): AsyncGenerator<Frame | null, void> {
    if (!this._websocket || this._websocket.state === State.CLOSED) {
      await this._connect();
    }
    yield null;
  }
}

test("test_a_tts_service_refused_on_every_turn_gives_up", async () => {
  // Turns during the backoff make no handshake, and after the last failure the
  // service is unusable, so later turns make none either.
  const service = new _OnDemandTTSService();
  const handshakes = new _Handshakes(100);

  const frames: Frame[] = [];
  for (let i = 0; i < 12; i++) {
    frames.push(new TTSSpeakFrame({ text: `Turn ${i}.` }), new SleepFrame({ sleep: WAIT / 2 }));
  }

  let up: Frame[] = [];
  await _patchHandshakes(handshakes, async () => {
    [, up] = await runTest(service, { framesToSend: frames, expectedUpFrames: null });
  });

  expect(handshakes.times.length).toBe(MAX_FAILURES);
  expect(service.isUsable).toBe(false);
  // The first failure is retried at once, the later ones after the backoff.
  const gaps = handshakes.times.slice(1).map((b, i) => b - (handshakes.times[i] as number));
  expect(Math.min(...gaps.slice(1))).toBeGreaterThanOrEqual(WAIT);
  const errors = up.filter((f) => f instanceof ErrorFrame) as ErrorFrame[];
  expect(errors.some((e) => e.error.includes("failed to connect 4 times in a row"))).toBe(true);
});

test("test_a_tts_service_refused_once_speaks_again_after_the_backoff", async () => {
  const service = new _OnDemandTTSService();
  const handshakes = new _Handshakes(1);

  const frames = [new SleepFrame({ sleep: WAIT * 2 }), new TTSSpeakFrame({ text: "Hello." })];
  await _patchHandshakes(handshakes, async () => {
    await runTest(service, { framesToSend: frames, expectedUpFrames: null });
  });

  expect(handshakes.times.length).toBe(2);
  expect(service.isUsable).toBe(true);
});
