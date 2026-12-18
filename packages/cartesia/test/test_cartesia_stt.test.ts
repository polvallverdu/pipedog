// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_cartesia_stt.py

import { afterEach, expect, mock, test } from "bun:test";

import { Event } from "@pipedog/asyncio";
import {
  ErrorFrame,
  InputAudioRawFrame,
  STTUpdateSettingsFrame,
} from "@pipedog/core/frames/frames";
import * as websocketServiceModule from "@pipedog/core/services/websocket_service";
import {
  State,
  type WebsocketClientConnection,
  type WebsocketConnectOptions,
} from "@pipedog/core/services/websocket_service";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { ErrorCategory } from "@pipedog/core/utils/errors";

import { CartesiaSTTService, type CartesiaSTTServiceOptions } from "../src/stt.ts";

// Snapshot before any test mocks the module: mock.module also changes the namespace object.
const originalWebsocketServiceModule = { ...websocketServiceModule };

// monkeypatch.setattr("pipecat.services.websocket_service.websocket_connect", ...)
function setWebsocketConnect(
  fake: (uri: string, options?: WebsocketConnectOptions) => Promise<unknown>,
): void {
  mock.module("@pipedog/core/services/websocket_service", () => ({
    ...originalWebsocketServiceModule,
    websocketConnect: fake,
  }));
}

afterEach(() => {
  mock.module("@pipedog/core/services/websocket_service", () => originalWebsocketServiceModule);
});

/** A Cartesia connection that records what is sent and stays open until closed. */
class _FakeWebsocket {
  url: string;
  headers: Record<string, string>;
  state: State = State.OPEN;
  response: unknown = null;
  sent: (string | Uint8Array)[] = [];
  failedSends: number;
  closed = new Event();

  constructor(
    url: string,
    headers: Record<string, string>,
    options: { failedSends?: number } = {},
  ) {
    this.url = url;
    this.headers = headers;
    this.failedSends = options.failedSends ?? 0;
  }

  /** `urllib.parse.parse_qs`: query parameter name -> list of values. */
  get query(): Record<string, string[]> {
    const result: Record<string, string[]> = {};
    for (const [key, value] of new URL(this.url).searchParams) {
      const values = result[key] ?? [];
      values.push(value);
      result[key] = values;
    }
    return result;
  }

  get audio(): Uint8Array[] {
    return this.sent.filter((message): message is Uint8Array => message instanceof Uint8Array);
  }

  async send(message: string | Uint8Array): Promise<void> {
    if (this.failedSends) {
      this.failedSends -= 1;
      throw new Error("websocket closed");
    }
    this.sent.push(message);
  }

  async ping(): Promise<void> {}

  async close(): Promise<void> {
    this.state = State.CLOSED;
    this.closed.set();
  }

  [Symbol.asyncIterator](): AsyncIterator<string | Uint8Array> {
    return {
      next: async () => {
        await this.closed.wait();
        return { done: true, value: undefined };
      },
    };
  }
}

/** Stands in for `websocket_connect`, failing or opening fake connections. */
class _FakeCartesia {
  error: Error | null;
  failedSends: number;
  connections: _FakeWebsocket[] = [];

  constructor(options: { error?: Error | null; failedSends?: number } = {}) {
    this.error = options.error ?? null;
    this.failedSends = options.failedSends ?? 0;
  }

  connect = async (url: string, options: WebsocketConnectOptions = {}): Promise<unknown> => {
    if (this.error) throw this.error;
    const websocket = new _FakeWebsocket(url, options.additionalHeaders ?? {}, {
      failedSends: this.failedSends,
    });
    this.connections.push(websocket);
    return websocket as unknown as WebsocketClientConnection;
  };
}

function _fakeCartesia(
  options: { error?: Error | null; failedSends?: number } = {},
): _FakeCartesia {
  const fake = new _FakeCartesia(options);
  setWebsocketConnect(fake.connect);
  return fake;
}

/**
 * Stands in for `websockets.exceptions.InvalidStatus`, the exception
 * `websockets` raises when a handshake is rejected: it carries the HTTP
 * response with its status code.
 */
class InvalidStatus extends Error {
  response: { status_code: number };

  constructor(response: { status_code: number }) {
    super(`server rejected WebSocket connection: HTTP ${response.status_code}`);
    this.name = "InvalidStatus";
    this.response = response;
  }
}

/** Build the exception `websockets` raises when a handshake is rejected. */
function _websocketRejection(statusCode: number): InvalidStatus {
  return new InvalidStatus({ status_code: statusCode });
}

function _audio(): InputAudioRawFrame {
  const audio = new Uint8Array(320);
  for (let i = 0; i < audio.length; i += 2) audio[i] = 1;
  return new InputAudioRawFrame({ audio, sampleRate: 16000, numChannels: 1 });
}

/** Run the service through a pipeline and return the connection it opened. */
async function _connect(options: Partial<CartesiaSTTServiceOptions> = {}): Promise<_FakeWebsocket> {
  const fake = _fakeCartesia();
  const service = new CartesiaSTTService({ apiKey: "test-key", sampleRate: 16000, ...options });

  await runTest(service, { framesToSend: [] });

  expect(fake.connections.length).toBe(1);
  return fake.connections[0]!;
}

test("test_cartesia_connect_websocket_url_includes_keyterm", async () => {
  const websocket = await _connect({
    settings: new CartesiaSTTService.Settings({ model: "ink-2", keyterm: ["Cartesia", "Ink 2"] }),
  });

  const parsed = new URL(websocket.url);
  expect(parsed.protocol).toEqual("wss:");
  expect(parsed.host).toEqual("api.cartesia.ai");
  expect(parsed.pathname).toEqual("/stt/websocket");
  expect(websocket.query.model).toEqual(["ink-2"]);
  expect(websocket.query.sample_rate).toEqual(["16000"]);
  expect(websocket.query.keyterm).toEqual(["Cartesia", "Ink 2"]);
  expect(websocket.headers["X-API-Key"]).toEqual("test-key");
});

test("test_cartesia_connect_websocket_url_encodes_keyterm_spaces_as_percent_20", async () => {
  const websocket = await _connect({
    settings: new CartesiaSTTService.Settings({ model: "ink-2", keyterm: ["Ink 2"] }),
  });

  expect(websocket.url).toContain("keyterm=Ink%202");
});

test("test_cartesia_connect_websocket_url_includes_keyterm_for_ink_preview", async () => {
  const websocket = await _connect({
    settings: new CartesiaSTTService.Settings({ model: "ink-preview", keyterm: ["Cartesia"] }),
  });

  expect(websocket.query.model).toEqual(["ink-preview"]);
  expect(websocket.query.keyterm).toEqual(["Cartesia"]);
});

test("test_cartesia_connect_websocket_url_omits_keyterm_when_not_set", async () => {
  const websocket = await _connect();

  expect("keyterm" in websocket.query).toBe(false);
});

test("test_cartesia_connect_websocket_url_omits_keyterm_for_non_ink_2_model", async () => {
  const websocket = await _connect({
    settings: new CartesiaSTTService.Settings({ keyterm: ["Cartesia"] }),
  });

  expect(websocket.query.model).toEqual(["ink-whisper"]);
  expect("keyterm" in websocket.query).toBe(false);
});

test("test_cartesia_connect_websocket_url_includes_finalization_settings", async () => {
  const websocket = await _connect({
    settings: new CartesiaSTTService.Settings({ minVolume: 0.1, maxSilenceDurationSecs: 2.5 }),
  });

  expect(websocket.query.min_volume).toEqual(["0.1"]);
  expect(websocket.query.max_silence_duration_secs).toEqual(["2.5"]);
});

test("test_cartesia_connect_websocket_url_omits_finalization_settings_when_not_set", async () => {
  const websocket = await _connect();

  expect("min_volume" in websocket.query).toBe(false);
  expect("max_silence_duration_secs" in websocket.query).toBe(false);
});

test("test_cartesia_connect_websocket_url_omits_finalization_for_non_ink_whisper_model", async () => {
  const websocket = await _connect({
    settings: new CartesiaSTTService.Settings({ model: "ink-2", minVolume: 0.1 }),
  });

  expect(websocket.query.model).toEqual(["ink-2"]);
  expect("min_volume" in websocket.query).toBe(false);
});

test("test_cartesia_connect_websocket_url_clamps_keyterms_to_limits", async () => {
  const websocket = await _connect({
    settings: new CartesiaSTTService.Settings({
      model: "ink-2",
      keyterm: Array.from({ length: 150 }, (_, i) => `term${i}`),
    }),
  });

  expect(websocket.query.keyterm).toEqual(Array.from({ length: 100 }, (_, i) => `term${i}`));
});

test("test_cartesia_connect_websocket_url_clamps_keyterms_to_character_budget", async () => {
  const websocket = await _connect({
    settings: new CartesiaSTTService.Settings({
      model: "ink-2",
      keyterm: ["a".repeat(700), "b".repeat(700), "c"],
    }),
  });

  expect(websocket.query.keyterm).toEqual(["a".repeat(700)]);
});

test("test_cartesia_update_keyterm_reconnects", async () => {
  const fake = _fakeCartesia();
  const service = new CartesiaSTTService({
    apiKey: "test-key",
    sampleRate: 16000,
    settings: new CartesiaSTTService.Settings({ model: "ink-2", keyterm: ["Cartesia"] }),
  });

  await runTest(service, {
    framesToSend: [
      new STTUpdateSettingsFrame({
        delta: new CartesiaSTTService.Settings({ keyterm: ["Ink 2"] }),
      }),
    ],
  });

  expect(service.settings.keyterm).toEqual(["Ink 2"]);
  expect(fake.connections.map((websocket) => websocket.query.keyterm)).toEqual([
    ["Cartesia"],
    ["Ink 2"],
  ]);
});

test("test_cartesia_run_stt_keeps_the_websocket_after_a_send_failure", async () => {
  const fake = _fakeCartesia({ failedSends: 1 });
  const service = new CartesiaSTTService({ apiKey: "test-key", sampleRate: 16000 });

  await runTest(service, { framesToSend: [_audio(), new SleepFrame({ sleep: 0.05 }), _audio()] });

  expect(fake.connections.length).toBe(1);
  expect(fake.connections[0]!.audio).toEqual([_audio().audio]);
});

test("test_cartesia_rejected_api_key_makes_the_service_unusable", async () => {
  _fakeCartesia({ error: _websocketRejection(401) });
  const service = new CartesiaSTTService({ apiKey: "wrong-key", sampleRate: 16000 });

  await runTest(service, { framesToSend: [] });

  expect(service.isUsable).toBe(false);
});

test("test_cartesia_server_error_leaves_the_service_usable", async () => {
  _fakeCartesia({ error: _websocketRejection(503) });
  const service = new CartesiaSTTService({ apiKey: "test-key", sampleRate: 16000 });

  await runTest(service, { framesToSend: [] });

  expect(service.isUsable).toBe(true);
});

test("test_cartesia_classifies_the_rejection", async () => {
  _fakeCartesia({ error: _websocketRejection(401) });
  const service = new CartesiaSTTService({ apiKey: "wrong-key", sampleRate: 16000 });

  const [, up] = await runTest(service, { framesToSend: [] });

  const errors = up.filter((frame): frame is ErrorFrame => frame instanceof ErrorFrame);
  expect(errors[0]!.category).toBe(ErrorCategory.AUTHENTICATION);
});
