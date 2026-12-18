// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_runner_default_transport_params.py

/** Tests for the transport parameters createTransport builds and the overrides it applies. */

import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

import type { BaseAudioFilter } from "@pipedog/core/audio/filters/base_audio_filter";
import type { FilterControlFrame } from "@pipedog/core/frames/frames";
import { TransportParams, VideoInSourceParams } from "@pipedog/core/transports/base_transport";
import * as evalFastapiModule from "@pipedog/evals/fastapi_transport";
import { EvalConnectionFlags, EvalSerializer, evalConnectMessage } from "@pipedog/evals/serializer";
import { EvalTransportParams } from "@pipedog/evals/transport";
import {
  DailyRunnerArguments,
  LiveKitRunnerArguments,
  MOQRunnerArguments,
  type RunnerArguments,
  SIPRunnerArguments,
  SmallWebRTCRunnerArguments,
  WebSocketRunnerArguments,
} from "../../runner/src/types.ts";
import { createTransport } from "../../runner/src/utils.ts";
import { ProtobufFrameSerializer } from "../../serializer-protobuf/src/protobuf.ts";
import * as livekitModule from "../../transport-livekit/src/transport.ts";
import * as moqModule from "../../transport-moq/src/transport.ts";
import * as fastapiModule from "../../transport-websocket/src/fastapi.ts";
import { FastAPIWebsocketParams } from "../../transport-websocket/src/fastapi.ts";
import { WebsocketConnection } from "../../transport-websocket/src/socket.ts";

// DIVERGENCE: upstream patches the transport classes with `patch(...)` and reads the
// parameters off the mock's call. ES modules can't be patched, so `mock.module` swaps each
// class for a subclass that records its constructor arguments and then builds the real
// transport (a stronger check).
const calls = new Map<string, unknown[]>();

function recording(
  name: string,
  Real: new (...args: any[]) => object,
): new (
  ...args: any[]
) => object {
  return class extends Real {
    constructor(...args: any[]) {
      super(...args);
      calls.set(name, args);
    }
  };
}

mock.module("../../transport-livekit/src/transport.ts", () => ({
  ...livekitModule,
  LiveKitTransport: recording("livekit", livekitModule.LiveKitTransport),
}));
mock.module("../../transport-moq/src/transport.ts", () => ({
  ...moqModule,
  // DIVERGENCE: the moq-rs bindings are not ported, so MOQTransport can't be built; a stand-in
  // records the arguments instead.
  MOQTransport: class {
    constructor(...args: any[]) {
      calls.set("moq", args);
    }
    addEventHandler(): void {}
  },
}));
mock.module("../../transport-websocket/src/fastapi.ts", () => ({
  ...fastapiModule,
  FastAPIWebsocketTransport: recording("fastapi", fastapiModule.FastAPIWebsocketTransport),
}));
mock.module("@pipedog/evals/fastapi_transport", () => ({
  ...evalFastapiModule,
  EvalFastAPIWebsocketTransport: recording("eval", evalFastapiModule.EvalFastAPIWebsocketTransport),
}));

async function available(moduleName: string): Promise<boolean> {
  try {
    await import(moduleName);
    return true;
  } catch {
    return false;
  }
}

// DIVERGENCE: daily-python has no JavaScript equivalent, so no Daily client can be built (the
// transport's `setDaily()` hook is unset), as when upstream's `daily` module is not installed.
const DAILY_AVAILABLE = false;
// DIVERGENCE: no SIP connection can be built without baresip.
const BARESIP_AVAILABLE = false;
const WEBRTC_AVAILABLE = await available("../../transport-smallwebrtc/src/transport.ts");

if (WEBRTC_AVAILABLE) {
  const webrtc = await import("../../transport-smallwebrtc/src/transport.ts");
  mock.module("../../transport-smallwebrtc/src/transport.ts", () => ({
    ...webrtc,
    SmallWebRTCTransport: recording("webrtc", webrtc.SmallWebRTCTransport),
  }));
}

// The telephony serializers hang up the call through the provider's API, so they need
// credentials, which createTransport reads from the environment.
const TELEPHONY_ENV: Record<string, string> = {
  TWILIO_ACCOUNT_SID: "AC1",
  TWILIO_AUTH_TOKEN: "token",
  TELNYX_API_KEY: "key",
  PLIVO_AUTH_ID: "id",
  PLIVO_AUTH_TOKEN: "token",
};
const savedEnv = { ...process.env };
beforeAll(() => {
  Object.assign(process.env, TELEPHONY_ENV);
});
afterAll(() => {
  for (const key of Object.keys(TELEPHONY_ENV)) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

// The first message each telephony provider sends on its WebSocket.
const TELEPHONY_HANDSHAKES: Record<string, unknown> = {
  twilio: { event: "start", start: { streamSid: "MZ1", callSid: "CA1" } },
  telnyx: {
    stream_id: "stream_1",
    start: { call_control_id: "cc_1", media_format: { encoding: "PCMU" } },
  },
  plivo: { start: { streamId: "stream_1", callId: "call_1" } },
  exotel: {
    event: "start",
    start: { stream_sid: "stream_1", call_sid: "call_1", account_sid: "acc_1" },
  },
};

class _Filter implements BaseAudioFilter {
  async start(_sampleRate: number): Promise<void> {}
  async stop(): Promise<void> {}
  async processFrame(_frame: FilterControlFrame): Promise<void> {}
  async filter(audio: Uint8Array): Promise<Uint8Array> {
    return audio;
  }
}

/**
 * A WebSocket that has already received `messages` (the text the handshake reads), then closes
 * (upstream's iterator raises `StopAsyncIteration` once its messages are used up).
 */
function _websocket(...messages: string[]): WebsocketConnection {
  const connection = new WebsocketConnection({
    send: () => {},
    close: () => connection.feedClose(1000, ""),
  });
  for (const m of messages) connection.feedMessage(m);
  if (messages.length > 0) connection.feedClose(1000, "");
  return connection;
}

/** Runner arguments that select a transport, and the key of the class createTransport builds. */
function _runnerArgsAndTransportClass(key: string): [RunnerArguments, string] {
  if (key === "daily") {
    return [new DailyRunnerArguments({ roomUrl: "https://example.daily.co/room" }), "daily"];
  }
  if (key === "webrtc") {
    return [
      new SmallWebRTCRunnerArguments({ webrtcConnection: { eventHandler: () => {} } as any }),
      "webrtc",
    ];
  }
  if (key === "livekit") {
    return [
      new LiveKitRunnerArguments({ roomName: "room", url: "wss://example.com", token: "t" }),
      "livekit",
    ];
  }
  if (key === "websocket") {
    return [
      new WebSocketRunnerArguments({ websocket: _websocket(), transportType: "websocket" }),
      "fastapi",
    ];
  }
  if (key in TELEPHONY_HANDSHAKES) {
    const websocket = _websocket(JSON.stringify(TELEPHONY_HANDSHAKES[key]));
    return [new WebSocketRunnerArguments({ websocket }), "fastapi"];
  }
  if (key === "eval") {
    const websocket = _websocket(evalConnectMessage(new EvalConnectionFlags()));
    return [new WebSocketRunnerArguments({ websocket }), "eval"];
  }
  if (key === "moq") {
    return [new MOQRunnerArguments({ relayUrl: "https://relay.example.com/anon" }), "moq"];
  }
  if (key === "sip") {
    return [new SIPRunnerArguments({ user: "1001", domain: "sip.example.com" }), "sip"];
  }
  throw new Error(key);
}

/** The parameters createTransport builds the transport for `key` with. */
async function _transportParams(
  key: string,
  transportParams: Record<string, () => TransportParams> | null = null,
  overrides: Record<string, unknown> = {},
): Promise<any> {
  const [runnerArgs, transportClass] = _runnerArgsAndTransportClass(key);
  calls.delete(transportClass);
  await createTransport(runnerArgs, transportParams, overrides);
  const args = calls.get(transportClass) as any[];
  // Each transport takes its parameters in its own place: an option for Daily and LiveKit,
  // the first argument for MOQ, the second (after the WebSocket or connection) for the rest.
  if (transportClass === "daily" || transportClass === "livekit") return args[0].params;
  if (transportClass === "moq") return args[0];
  return args[1];
}

describe("TestDefaultTransportParams", () => {
  test("test_audio_on_without_params", async () => {
    const params = await _transportParams("livekit");
    expect(params).toBeInstanceOf(TransportParams);
    expect(params.audioInEnabled).toBe(true);
    expect(params.audioOutEnabled).toBe(true);
  });

  test("test_telephony_gets_websocket_params", async () => {
    for (const key of ["twilio", "telnyx", "plivo", "exotel", "websocket"]) {
      const params = await _transportParams(key);
      expect(params, key).toBeInstanceOf(FastAPIWebsocketParams);
      expect(params.audioInEnabled, key).toBe(true);
    }
  });

  test("test_websocket_client_gets_the_protobuf_serializer", async () => {
    const params = await _transportParams("websocket");
    expect(params.serializer).toBeInstanceOf(ProtobufFrameSerializer);
    expect(params.addWavHeader).toBe(false);
  });

  test("test_eval_gets_eval_params", async () => {
    expect(await _transportParams("eval")).toBeInstanceOf(EvalTransportParams);
  });

  test("test_given_dict_still_required_to_have_the_key", async () => {
    await expect(
      _transportParams("livekit", { daily: () => new TransportParams() }),
    ).rejects.toThrow("'livekit'");
  });

  test("test_moq_gets_moq_params", async () => {
    expect(await _transportParams("moq")).toBeInstanceOf(moqModule.MOQParams);
  });

  test("test_moq_conversion_keeps_moq_defaults", async () => {
    const params = await _transportParams("moq", {
      moq: () => new TransportParams({ audioInEnabled: true }),
    });
    expect(params).toBeInstanceOf(moqModule.MOQParams);
    expect(params.audioInEnabled).toBe(true);
    expect(params.audioInSampleRate).toEqual(new moqModule.MOQParams().audioInSampleRate);
  });
});

describe("TestTransportOverrides", () => {
  test("test_overrides_apply_to_every_default_transport", async () => {
    const audioFilter = new _Filter();
    const keys = ["livekit", "websocket", "twilio", "eval", "moq"];
    if (WEBRTC_AVAILABLE) keys.push("webrtc");
    if (DAILY_AVAILABLE) keys.push("daily");
    if (BARESIP_AVAILABLE) keys.push("sip");
    for (const key of keys) {
      const params = await _transportParams(key, null, { audioInFilter: audioFilter });
      expect(params.audioInFilter, key).toBe(audioFilter);
      expect(params.audioInEnabled, key).toBe(true);
      expect(params.audioOutEnabled, key).toBe(true);
    }
  });

  test("test_overrides_keep_the_transport_class_and_its_settings", async () => {
    const params = await _transportParams("websocket", null, { videoInEnabled: true });
    expect(params).toBeInstanceOf(FastAPIWebsocketParams);
    expect(params.serializer).toBeInstanceOf(ProtobufFrameSerializer);
    expect(params.videoInEnabled).toBe(true);
  });

  test("test_overrides_apply_on_top_of_a_params_dict", async () => {
    const params = await _transportParams(
      "livekit",
      { livekit: () => new TransportParams({ audioInEnabled: true, audioOutChannels: 2 }) },
      { audioOutEnabled: true },
    );
    expect(params.audioInEnabled).toBe(true);
    expect(params.audioOutEnabled).toBe(true);
    expect(params.audioOutChannels).toBe(2);
  });

  test("test_overrides_win_over_the_params_dict", async () => {
    const params = await _transportParams(
      "livekit",
      { livekit: () => new TransportParams({ audioInEnabled: true }) },
      { audioInEnabled: false },
    );
    expect(params.audioInEnabled).toBe(false);
  });

  test("test_eval_keeps_its_serializer_with_overrides", async () => {
    const params = await _transportParams("eval", null, { videoInEnabled: true });
    expect(params.serializer).toBeInstanceOf(EvalSerializer);
    expect(params.videoInEnabled).toBe(true);
  });

  test("test_unknown_field_raises", async () => {
    await expect(_transportParams("livekit", null, { audioInEnabeld: true })).rejects.toThrow(
      "Unknown transport setting",
    );
  });

  test("test_transport_specific_field_raises", async () => {
    await expect(_transportParams("websocket", null, { serializer: null })).rejects.toThrow(
      "Unknown transport setting",
    );
  });

  test("test_deprecated_field_raises", async () => {
    await expect(_transportParams("livekit", null, { videoOutBitrate: 1_000_000 })).rejects.toThrow(
      "Unknown transport setting",
    );
  });

  test("test_invalid_value_raises", async () => {
    await expect(
      _transportParams("livekit", null, { audioOutChannels: "stereo" }),
    ).rejects.toThrow();
  });

  test("test_validators_run_on_overrides", async () => {
    await expect(
      _transportParams("livekit", null, { videoInSources: { camera: new VideoInSourceParams() } }),
    ).rejects.toThrow();
  });

  test("test_filter_survives_the_moq_conversion", async () => {
    const audioFilter = new _Filter();
    const params = await _transportParams(
      "moq",
      { moq: () => new TransportParams({ audioInEnabled: true }) },
      { audioInFilter: audioFilter },
    );
    expect(params.audioInFilter).toBe(audioFilter);
  });
});

describe("TestCreateTransportOverrides", () => {
  test("test_unknown_field_raises_before_building_a_transport", async () => {
    const runnerArgs = new WebSocketRunnerArguments({
      websocket: _websocket(),
      transportType: "websocket",
    });
    calls.delete("fastapi");
    await expect(
      createTransport(runnerArgs, null, { audioInEnabeld: true } as any),
    ).rejects.toThrow("Unknown transport setting");
    expect(calls.has("fastapi")).toBe(false);
  });

  test("test_overrides_reach_the_transport", async () => {
    const audioFilter = new _Filter();
    const runnerArgs = new WebSocketRunnerArguments({
      websocket: _websocket(),
      transportType: "websocket",
    });
    const transport = await createTransport(runnerArgs, null, { audioInFilter: audioFilter });
    expect((transport as any).input().audioInFilter).toBe(audioFilter);
  });
});
