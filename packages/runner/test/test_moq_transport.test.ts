// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_moq_transport.py

/**
 * Tests for the MoQ (Media over QUIC) transport.
 *
 * Areas covered:
 *
 * 1. `_downmixS16ToMono` — the workaround for `@moq/publish`'s browser-side
 *    encoder publishing stereo even when the source mic reports mono.
 * 2. Cert-hash helpers in `runner/run.py` — `@pipedog/runner/moq` is not
 *    ported, so those tests are `todo`.
 * 3. Mode + namespace resolution in `runner/moq.py` — `todo`, same reason.
 * 4. `MOQTransportClient` constructor characterization.
 * 5. Transcript record metadata.
 * 6. `MOQRunnerArguments.relayUrl`.
 * 7. Client-mode reconnect.
 *
 * Porting notes:
 *
 * - Upstream's `moq` library is a UniFFI binding with no JS equivalent;
 *   pipedog declares the surface the transport uses as `MoqBinding`. These
 *   tests drive the transport with an in-test fake binding whose errors
 *   mirror `moq.Error.*`, passed through the transport's `moq` option (or
 *   `setMoqBinding()` where the runner builds the transport).
 * - `patch.object(moq_transport, "_X_S", v)` becomes an assignment to the
 *   transport's exported `_tuning` object, restored after each test.
 * - `patch.object(moq_transport, "time", clock)` (the transport's
 *   `time.monotonic`) becomes a spy on `performance.now`, which is what
 *   `@pipedog/asyncio`'s `monotonic()` reads.
 * - `patch.object(moq_transport.asyncio, "sleep", ...)` becomes a
 *   `mock.module` of `@pipedog/asyncio` whose `sleep` delegates to a
 *   per-test implementation.
 * - The legacy `(transport)`-only `on_client_connected` /
 *   `on_client_disconnected` handler adaptation, and `MOQParams.serve_bind`,
 *   are deprecated upstream and not ported; the tests that only exercise
 *   them are skipped.
 */

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as asyncioModule from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  CancelFrame,
  ClientConnectedFrame,
  InterruptionFrame,
  StartFrame,
  TTSAudioRawFrame,
} from "@pipedog/core/frames/frames";
import { FrameDirection, FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { logger } from "@pipedog/core/utils/logger";
import {
  _AUDIO_CUT_SILENCE_S,
  _downmixS16ToMono,
  _isNormalClose,
  _isPeerGone,
  _isUnauthorized,
  _tuning,
  ConnectionError,
  MOQCallbacks,
  MOQOutputTransport,
  MOQParams,
  type MOQParamsOptions,
  MOQTransport,
  MOQTransportClient,
  type MoqBinding,
  type MoqProtocolError,
  MoqProtocolKind,
  setMoqBinding,
  TRANSCRIPT_EPOCH_FIELD,
  TRANSCRIPT_SEQ_FIELD,
} from "@pipedog/transport-moq/transport";
import { MOQRunnerArguments } from "../src/types.ts";
import { createTransport } from "../src/utils.ts";

// Snapshot before the mock below: mock.module also changes the namespace object.
const realAsyncio = { ...asyncioModule };
const { createTask, gatherSettled, monotonic, waitFor } = realAsyncio;
const AsyncioEvent = realAsyncio.Event;
const realSleep = realAsyncio.sleep;

// `patch.object(moq_transport.asyncio, "sleep", ...)`: the transport's `sleep` goes through this.
let sleepImpl: (seconds: number) => Promise<void> = realSleep;
mock.module("@pipedog/asyncio", () => ({
  ...realAsyncio,
  sleep: (seconds: number) => sleepImpl(seconds),
}));

type Any = any;

// ----------------------------------------------------------------------
// The fake `moq` binding
// ----------------------------------------------------------------------

class MoqError extends Error {}
class MoqAudioError extends MoqError {}
class MoqJsonTrackError extends MoqError {}
class MoqMuxError extends MoqError {}
class MoqCancelledError extends MoqError {
  constructor() {
    super("cancelled");
  }
}
class MoqClosedError extends MoqError {
  constructor() {
    super("closed");
  }
}
class MoqUnauthorizedError extends MoqError {
  constructor() {
    super("unauthorized");
  }
}
class MoqForbiddenError extends MoqError {
  constructor() {
    super("forbidden");
  }
}
class MoqProtocolErrorWrapper extends MoqError {
  details: MoqProtocolError & { scope: string; message: string };
  constructor(details: MoqProtocolError & { scope: string; message: string }) {
    super(details.message);
    this.details = details;
  }
}

/** `moq.Error`. */
const MoqErr = {
  Audio: MoqAudioError,
  JsonTrack: MoqJsonTrackError,
  Mux: MoqMuxError,
  Cancelled: MoqCancelledError,
  Closed: MoqClosedError,
  Unauthorized: MoqUnauthorizedError,
  Forbidden: MoqForbiddenError,
  Protocol: MoqProtocolErrorWrapper,
};

/** `moq.ErrorScope`. */
const ErrorScope = { SESSION: "SESSION", STREAM: "STREAM" } as const;

/** `moq.ProtocolKind`: the kinds the transport reads, plus the ones only the tests name. */
const ProtocolKind = {
  ...MoqProtocolKind,
  INTERNAL: "INTERNAL",
  UNKNOWN: "UNKNOWN",
  UNAUTHORIZED: "UNAUTHORIZED",
  PROTOCOL_VIOLATION: "PROTOCOL_VIOLATION",
} as const;

function protocolError(
  scope: string,
  code: number,
  kind: string,
  message: string,
): MoqProtocolErrorWrapper {
  return new MoqErr.Protocol({ scope, code, kind, message });
}

function fakeStream(): Any {
  return { append: mock(() => {}), finish: mock(() => {}) };
}

function fakeAudio(): Any {
  return { write: mock(() => {}), resetEpoch: mock(() => {}), finish: mock(() => {}) };
}

function fakeBroadcast(stream: Any = fakeStream()): Any {
  return {
    publishJsonStream: mock(() => stream),
    encodeAudio: mock(() => fakeAudio()),
    announce: mock(() => {}),
    finish: mock(() => {}),
  };
}

/** A stand-in `moq.OriginProducer` whose broadcast hands out mock producers. */
function fakeOrigin(broadcast: Any = fakeBroadcast()): Any {
  return { createBroadcast: mock(() => broadcast), consume: mock(() => ({})) };
}

function makeBinding(overrides: Partial<Record<keyof MoqBinding, unknown>> = {}): Any {
  const binding: Record<string, unknown> = {
    createOriginProducer: mock(() => fakeOrigin()),
    createServer: mock(() => {
      throw new Error("createServer is not scripted");
    }),
    createClient: mock(() => {
      throw new Error("createClient is not scripted");
    }),
    isMoqError: (exc: unknown) => exc instanceof MoqError,
    isShutdown: (exc: unknown) => exc instanceof MoqCancelledError || exc instanceof MoqClosedError,
    isAuth: (exc: unknown) =>
      exc instanceof MoqUnauthorizedError ||
      exc instanceof MoqForbiddenError ||
      (exc instanceof MoqProtocolErrorWrapper && exc.details.kind === ProtocolKind.UNAUTHORIZED),
    isForbidden: (exc: unknown) => exc instanceof MoqForbiddenError,
    protocolError: (exc: unknown) => (exc instanceof MoqProtocolErrorWrapper ? exc.details : null),
    ...overrides,
  };
  return binding;
}

const moq = makeBinding();

// ----------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------

/** `self.assertAlmostEqual(a, b, delta=d)`. */
function expectAlmostEqual(a: number, b: number, delta: number): void {
  expect(Math.abs(a - b)).toBeLessThanOrEqual(delta);
}

/** Pack a list of signed-16 ints into bytes (little-endian S16). */
function pack(samples: number[]): Uint8Array {
  const arr = Int16Array.from(samples);
  return new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
}

/** Unpack S16 bytes back into a list of ints. */
function unpack(buf: Uint8Array): number[] {
  const copy = buf.slice();
  return Array.from(new Int16Array(copy.buffer, 0, copy.length / 2));
}

function allZero(buf: Uint8Array): boolean {
  return buf.every((b) => b === 0);
}

function endsWith(source: Uint8Array, tail: Uint8Array): boolean {
  if (tail.length > source.length) return false;
  const offset = source.length - tail.length;
  return tail.every((b, i) => source[offset + i] === b);
}

/** Restore the transport's tuning constants after each test. */
const tuningDefaults = { ..._tuning };
function patchTuning(overrides: Partial<typeof _tuning>): void {
  Object.assign(_tuning, overrides);
}
afterEach(() => {
  Object.assign(_tuning, tuningDefaults);
  sleepImpl = realSleep;
  setMoqBinding(null);
});

/** A fake clock for the transport's `time.monotonic`; `restore()` when done. */
function fakeClock(start = 1000.0) {
  const clock = { t: start };
  const spy = spyOn(performance, "now").mockImplementation(() => clock.t * 1000);
  return { clock, restore: () => spy.mockRestore() };
}

async function withFakeClock(fn: (clock: { t: number }) => Promise<void>): Promise<void> {
  const { clock, restore } = fakeClock();
  try {
    await fn(clock);
  } finally {
    restore();
  }
}

/** Build a `MOQTransportClient` whose moq origins and producers are mocks. */
function clientWithFakeMoq(
  params?: MOQParams,
  url = "https://relay/moq",
): [MOQTransportClient, Any] {
  params ??= new MOQParams({ audioInEnabled: true, audioOutEnabled: true });
  const callbacks = new MOQCallbacks({
    onConnected: mock(async () => {}),
    onDisconnected: mock(async () => {}),
    onClientConnected: mock(async () => {}),
    onClientDisconnected: mock(async () => {}),
    onTrackSubscribed: mock(async () => {}),
    onError: mock(async () => {}),
    onAudioReceived: mock(async () => {}),
    onMessageReceived: mock(async () => {}),
  });
  const stream = fakeStream();
  const broadcast = fakeBroadcast(stream);
  const origin = fakeOrigin(broadcast);
  const binding = makeBinding({ createOriginProducer: mock(() => origin) });
  const client = new MOQTransportClient({ params, url, bind: null, callbacks, moq: binding });
  return [client, stream];
}

function audioParams(options: MOQParamsOptions = {}): MOQParams {
  return new MOQParams({ audioInEnabled: true, audioOutEnabled: true, ...options });
}

// ----------------------------------------------------------------------
// _downmixS16ToMono
// ----------------------------------------------------------------------

describe("TestDownmixS16ToMono", () => {
  test("test_mono_passthrough_returns_input_unchanged", () => {
    const pcm = pack([100, 200, 300, 400]);
    expect(_downmixS16ToMono(pcm, 1)).toBe(pcm);
    expect(_downmixS16ToMono(pcm, 0)).toBe(pcm);
  });

  test("test_odd_length_returns_input_unchanged", () => {
    // 5 samples, 2 channels: not evenly divisible.
    const pcm = pack([1, 2, 3, 4, 5]);
    expect(_downmixS16ToMono(pcm, 2)).toBe(pcm);
  });

  test("test_stereo_equal_channels_preserves_volume", () => {
    const pcm = pack([1000, 1000, 2000, 2000, 3000, 3000]);
    expect(unpack(_downmixS16ToMono(pcm, 2))).toEqual([1000, 2000, 3000]);
  });

  test("test_stereo_different_channels_averages", () => {
    // L=[1000, 2000, 3000, 4000], R=[3000, 4000, 5000, 6000]
    // -> mono=[2000, 3000, 4000, 5000]
    const pcm = pack([1000, 3000, 2000, 4000, 3000, 5000, 4000, 6000]);
    expect(unpack(_downmixS16ToMono(pcm, 2))).toEqual([2000, 3000, 4000, 5000]);
  });

  test("test_three_channels_averages", () => {
    // frame 0: [3, 6, 9] -> 6; frame 1: [10, 20, 30] -> 20
    const pcm = pack([3, 6, 9, 10, 20, 30]);
    expect(unpack(_downmixS16ToMono(pcm, 3))).toEqual([6, 20]);
  });

  test("test_does_not_overflow_int16_sum", () => {
    // Both channels at +32767: the sum overflows int16 but not a JS number.
    const pcm = pack([32767, 32767]);
    expect(unpack(_downmixS16ToMono(pcm, 2))).toEqual([32767]);
  });

  test("test_clips_to_int16_range", () => {
    const pcm = pack([-32768, -32768]);
    expect(unpack(_downmixS16ToMono(pcm, 2))).toEqual([-32768]);
  });
});

// ----------------------------------------------------------------------
// Cert hash helpers (runner/run.py)
// ----------------------------------------------------------------------

// A relay's stream Cancel as the transcript and catalog readers report it.
const RELAY_CANCEL = protocolError(ErrorScope.STREAM, 1, ProtocolKind.CANCEL, "cancelled");

describe("TestIsPeerGone", () => {
  test("test_remote_error_code_is_peer_gone", () => {
    expect(_isPeerGone(moq, new MoqErr.Audio("moq: remote error: code=4"))).toBe(true);
  });

  test("test_normal_close_is_peer_gone", () => {
    expect(
      _isPeerGone(
        moq,
        protocolError(ErrorScope.SESSION, 0, ProtocolKind.CANCEL, "webtransport error: closed"),
      ),
    ).toBe(true);
  });

  test("test_dropped_producer_is_peer_gone", () => {
    expect(_isPeerGone(moq, new MoqErr.JsonTrack("dropped"))).toBe(true);
    expect(_isPeerGone(moq, new MoqErr.Audio("moq: dropped"))).toBe(true);
  });

  test("test_shutdown_variants_are_peer_gone", () => {
    expect(_isPeerGone(moq, new MoqErr.Cancelled())).toBe(true);
    expect(_isPeerGone(moq, new MoqErr.Closed())).toBe(true);
  });

  test("test_gracefully_closed_track_is_peer_gone", () => {
    expect(_isPeerGone(moq, new MoqErr.Audio("moq: no error"))).toBe(true);
  });

  test("test_cancelled_track_is_peer_gone", () => {
    for (const error of [
      RELAY_CANCEL,
      new MoqErr.Audio("cancelled"),
      new MoqErr.Audio("moq: cancelled"),
    ]) {
      expect(_isPeerGone(moq, error)).toBe(true);
    }
  });

  test("test_other_moq_errors_propagate", () => {
    for (const error of [
      new MoqErr.Mux("json: expected value at line 1 column 1"),
      new MoqErr.Audio("moq: request cancelled early"),
      new MoqErr.JsonTrack("cancelled by application: bad record"),
    ]) {
      expect(_isPeerGone(moq, error)).toBe(false);
    }
  });

  test("test_non_moq_errors_propagate", () => {
    expect(_isPeerGone(moq, new Error("remote error: code=4"))).toBe(false);
  });

  test("test_unknown_code_text_is_peer_gone", () => {
    for (const code of [13, 24, 25, 30]) {
      expect(_isPeerGone(moq, new MoqErr.Audio(`moq: unknown code=${code}`))).toBe(true);
    }
  });

  test("test_unrecognized_unknown_code_text_propagates", () => {
    expect(_isPeerGone(moq, new MoqErr.Audio("moq: unknown code=50"))).toBe(false);
  });

  test("test_legacy_code_on_a_protocol_error_is_peer_gone", () => {
    const error = protocolError(ErrorScope.STREAM, 30, ProtocolKind.UNKNOWN, "reset");
    expect(_isPeerGone(moq, error)).toBe(true);
  });
});

describe("TestCertHashHelpers", () => {
  const reason =
    "@pipedog/runner/moq (_cert_hash_from_pem, _hex_to_b64, _build_moq_client_config) is not ported";
  test.todo(`test_cert_hash_from_pem_matches_openssl — ${reason}`);
  test.todo(`test_cert_hash_from_pem_missing_file_returns_none — ${reason}`);
  test.todo(`test_cert_hash_from_pem_malformed_pem_returns_none — ${reason}`);
  test.todo(`test_hex_to_b64_round_trip — ${reason}`);
  test.todo(`test_hex_to_b64_malformed_returns_none — ${reason}`);
  test.todo(`test_build_moq_client_config_serve_uses_runner_fingerprint — ${reason}`);
  test.todo(`test_build_moq_client_config_client_mode_falls_back_to_pem — ${reason}`);
  test.todo(`test_build_moq_client_config_no_cert_returns_null_hash — ${reason}`);
});

// ----------------------------------------------------------------------
// Mode + namespace resolution
// ----------------------------------------------------------------------

describe("TestMoqModeResolution", () => {
  const reason = "@pipedog/runner/moq (_validate_moq_args) is not ported";
  test.todo(`test_no_flags_defaults_to_serve — ${reason}`);
  test.todo(`test_connect_url_selects_client_mode — ${reason}`);
  test.todo(`test_connect_url_may_omit_the_port — ${reason}`);
  test.todo(`test_explicit_serve_wins_over_connect — ${reason}`);
});

describe("TestMoqNamespaceResolution", () => {
  const reason = "@pipedog/runner/moq (_validate_moq_args, _new_session_namespace) is not ported";
  test.todo(`test_serve_mode_gets_the_fixed_default — ${reason}`);
  test.todo(`test_client_mode_left_unresolved_for_per_session_minting — ${reason}`);
  test.todo(`test_explicit_namespace_survives_both_modes — ${reason}`);
  test.todo(`test_minted_namespaces_are_unique_and_unguessable — ${reason}`);
  test.todo(`test_minted_namespace_is_a_single_path_segment — ${reason}`);
});

// ----------------------------------------------------------------------
// MOQTransport.__init__ characterization
// ----------------------------------------------------------------------

describe("TestMOQTransportInit", () => {
  /**
   * Construct a MOQTransport with the moq binding's origin mocked so we don't
   * need a real QUIC stack just to check that the producer methods got called.
   */
  function makeTransport(paramsKwargs: MOQParamsOptions = {}) {
    const params = new MOQParams({ audioInEnabled: true, audioOutEnabled: true, ...paramsKwargs });
    const track = fakeStream();
    const broadcast = fakeBroadcast(track);
    const origin = fakeOrigin(broadcast);
    const binding = makeBinding({ createOriginProducer: mock(() => origin) });
    const transport = new MOQTransport(params, { host: "localhost", port: 4080, moq: binding });
    return { transport: transport as Any, broadcast, track, origin, binding };
  }

  function bindingFor(): Any {
    return makeBinding();
  }

  test("test_publish_broadcast_created_synchronously", () => {
    const { transport, broadcast, origin } = makeTransport();
    expect(transport._client._publishBroadcast).not.toBeNull();
    expect(transport._client._publishBroadcast).toBe(broadcast);
    // Created at its final path: the origin carries the broadcast into the
    // session, so there is no later attach step to forget.
    expect(origin.createBroadcast).toHaveBeenCalledTimes(1);
    expect(origin.createBroadcast).toHaveBeenCalledWith(transport._client._broadcastPath);
  });

  test("test_transcript_track_created_synchronously", () => {
    const { transport, broadcast, track } = makeTransport();
    expect(transport._client._transcriptOut).toBe(track);
    expect(broadcast.publishJsonStream).toHaveBeenCalledTimes(1);
    expect(broadcast.publishJsonStream).toHaveBeenCalledWith("transcript.json.z", {
      compression: true,
    });
  });

  test("test_audio_track_is_lazy", () => {
    const { transport, broadcast } = makeTransport();
    expect(transport._client._audioOut).toBeNull();
    expect(broadcast.encodeAudio).not.toHaveBeenCalled();
  });

  test("test_audio_on_defers_the_announce_to_open_audio_track", () => {
    const { transport, broadcast } = makeTransport();
    expect(broadcast.announce).not.toHaveBeenCalled();
    transport._client.openAudioTrack(24000);
    expect(broadcast.announce).toHaveBeenCalledTimes(1);
  });

  test("test_audio_off_announces_after_the_transcript_track", () => {
    const { transport, broadcast } = makeTransport({ audioOutEnabled: false });
    expect(broadcast.announce).toHaveBeenCalledTimes(1);
    transport._client.openAudioTrack(24000);
    expect(broadcast.announce).toHaveBeenCalledTimes(1);
  });

  test("test_broadcast_paths_built_from_params", () => {
    const params = new MOQParams({
      audioInEnabled: true,
      audioOutEnabled: true,
      namespace: "myroom",
      participantId: "alice",
      peerId: "bob",
    });
    const transport = new MOQTransport(params, {
      host: "localhost",
      port: 4080,
      moq: bindingFor(),
    }) as Any;
    expect(transport._client._broadcastPath).toBe("myroom/alice");
    expect(transport._client._peerBroadcastPath).toBe("myroom/bob");
  });

  function pathsFor(options: MOQParamsOptions): [string, string] {
    const params = new MOQParams({ audioInEnabled: true, audioOutEnabled: true, ...options });
    const transport = new MOQTransport(params, {
      host: "localhost",
      port: 4080,
      moq: bindingFor(),
    }) as Any;
    return [transport._client._broadcastPath, transport._client._peerBroadcastPath];
  }

  function bindFor(options: MOQParamsOptions): string | null {
    const params = new MOQParams({ audioInEnabled: true, audioOutEnabled: true, ...options });
    const transport = new MOQTransport(params, {
      host: "localhost",
      port: 4080,
      moq: bindingFor(),
    }) as Any;
    return transport._client._bind;
  }

  test("test_serve_mode_defaults_the_bind_to_the_port", () => {
    expect(bindFor({ serve: true })).toBe("[::]:4080");
  });

  test("test_serve_mode_honors_an_explicit_bind", () => {
    expect(bindFor({ serve: true, bind: "[::]:9000" })).toBe("[::]:9000");
  });

  test("test_client_mode_binds_ephemeral_by_default", () => {
    expect(bindFor({ serve: false })).toBeNull();
  });

  test("test_client_mode_honors_an_explicit_bind", () => {
    expect(bindFor({ serve: false, bind: "[::]:9000" })).toBe("[::]:9000");
  });

  /** The options `_makeTransport` hands `createClient` in client mode. */
  function clientKwargs(options: MOQParamsOptions = {}): Record<string, unknown> {
    const params = new MOQParams({
      audioInEnabled: true,
      audioOutEnabled: true,
      serve: false,
      ...options,
    });
    const binding = makeBinding({ createClient: mock(() => ({})) });
    const transport = new MOQTransport(params, {
      host: "localhost",
      port: 4080,
      moq: binding,
    }) as Any;
    transport._client._makeTransport(fakeOrigin(), fakeOrigin());
    return binding.createClient.mock.calls[0][1];
  }

  test("test_client_cert_is_presented_when_both_halves_are_set", () => {
    const kwargs = clientKwargs({ clientTlsCert: "/c.pem", clientTlsKey: "/k.pem" });
    expect(kwargs.tlsCert).toBe("/c.pem");
    expect(kwargs.tlsKey).toBe("/k.pem");
  });

  test("test_no_client_cert_by_default", () => {
    const kwargs = clientKwargs();
    expect(kwargs).not.toHaveProperty("tlsCert");
    expect(kwargs).not.toHaveProperty("tlsKey");
  });

  test("test_half_a_client_cert_is_ignored", () => {
    expect(clientKwargs({ clientTlsCert: "/c.pem" })).not.toHaveProperty("tlsCert");
    expect(clientKwargs({ clientTlsKey: "/k.pem" })).not.toHaveProperty("tlsKey");
  });

  test("test_custom_roots_and_pins_are_passed_through", () => {
    const kwargs = clientKwargs({
      clientTlsRoots: ["/ca.pem"],
      clientTlsFingerprints: ["ab:cd"],
    });
    expect(kwargs.tlsRoots).toEqual(["/ca.pem"]);
    expect(kwargs.tlsFingerprints).toEqual(["ab:cd"]);
  });

  test("test_no_roots_or_pins_by_default", () => {
    const kwargs = clientKwargs();
    expect(kwargs).not.toHaveProperty("tlsRoots");
    expect(kwargs).not.toHaveProperty("tlsFingerprints");
  });

  test("test_library_reconnect_is_off", () => {
    expect(clientKwargs().reconnect).toBe(false);
  });

  // Deprecated upstream and not ported: `MOQParams.serve_bind` (the pre-1.8.0 alias of `bind`).
  test.skip("test_deprecated_serve_bind_still_sets_the_bind", () => {});
  test.skip("test_bind_wins_over_deprecated_serve_bind", () => {});
  test.skip("test_deprecated_serve_bind_warning_names_the_line_that_sets_it", () => {});

  test("test_explicit_paths_override_the_namespace_layer", () => {
    const [publish, subscribe] = pathsFor({
      namespace: "ignored",
      participantId: "ignored",
      peerId: "ignored",
      responsePath: "room1/agent.hang",
      requestPath: "room1.hang",
    });
    expect(publish).toBe("room1/agent.hang");
    expect(subscribe).toBe("room1.hang");
  });

  test("test_paths_override_independently", () => {
    let [publish, subscribe] = pathsFor({
      namespace: "myroom",
      participantId: "alice",
      peerId: "bob",
      responsePath: "somewhere/else",
    });
    expect(publish).toBe("somewhere/else");
    expect(subscribe).toBe("myroom/bob");

    [publish, subscribe] = pathsFor({
      namespace: "myroom",
      participantId: "alice",
      peerId: "bob",
      requestPath: "somewhere/else",
    });
    expect(publish).toBe("myroom/alice");
    expect(subscribe).toBe("somewhere/else");
  });

  test("test_paths_default_to_the_namespace_layer", () => {
    const [publish, subscribe] = pathsFor({});
    expect(publish).toBe("pipecat/response");
    expect(subscribe).toBe("pipecat/request");
  });

  test("test_cert_fingerprints_initially_empty", () => {
    const { transport } = makeTransport();
    expect(transport.certFingerprints).toEqual([]);
  });
});

// ----------------------------------------------------------------------
// _isNormalClose
// ----------------------------------------------------------------------

describe("TestIsNormalClose", () => {
  const audioError = (message: string) => new MoqErr.Audio(message);

  test("test_session_close_is_normal", () => {
    expect(_isNormalClose(moq, audioError("webtransport error: closed"))).toBe(true);
  });

  test("test_peer_dropped_producer_is_normal", () => {
    expect(_isNormalClose(moq, audioError("moq: remote error: code=24"))).toBe(true);
  });

  test("test_cancelled_reason_is_normal", () => {
    expect(_isNormalClose(moq, audioError("moq: cancelled"))).toBe(true);
  });

  test("test_no_error_reason_is_normal", () => {
    expect(_isNormalClose(moq, audioError("moq: no error"))).toBe(true);
  });

  test("test_cancel_and_closed_are_normal", () => {
    for (const code of [0, 25]) {
      expect(_isNormalClose(moq, audioError(`moq: remote error: code=${code}`))).toBe(true);
    }
  });

  test("test_real_failures_are_not_normal", () => {
    // Decode, Lagged, and an application code that starts with "24".
    for (const code of [5, 26, 240]) {
      expect(_isNormalClose(moq, audioError(`moq: remote error: code=${code}`))).toBe(false);
    }
  });

  test("test_non_moq_exception_is_not_normal", () => {
    expect(_isNormalClose(moq, new Error("moq: remote error: code=24"))).toBe(false);
  });

  test("test_unknown_code_text_is_normal", () => {
    for (const code of [24, 25]) {
      expect(_isNormalClose(moq, audioError(`moq: unknown code=${code}`))).toBe(true);
    }
  });

  test("test_unknown_code_text_real_failures_are_not_normal", () => {
    for (const code of [5, 26, 240]) {
      expect(_isNormalClose(moq, audioError(`moq: unknown code=${code}`))).toBe(false);
    }
  });

  test("test_legacy_code_on_a_protocol_error_is_normal", () => {
    for (const [code, kind] of [
      [0, ProtocolKind.INTERNAL],
      [24, ProtocolKind.UNKNOWN],
      [25, ProtocolKind.UNKNOWN],
    ] as const) {
      expect(_isNormalClose(moq, protocolError(ErrorScope.STREAM, code, kind, "reset"))).toBe(true);
    }
  });

  test("test_unrecognized_protocol_code_is_not_normal", () => {
    const error = protocolError(ErrorScope.STREAM, 50, ProtocolKind.UNKNOWN, "reset");
    expect(_isNormalClose(moq, error)).toBe(false);
  });
});

// ----------------------------------------------------------------------
// Transcript record metadata and replay dedupe
// ----------------------------------------------------------------------

describe("TestTranscriptRecords", () => {
  test("test_records_are_numbered_from_zero_per_instance", () => {
    const [client, stream] = clientWithFakeMoq();
    client.publishTranscript({ label: "rtvi-ai", type: "a" });
    client.publishTranscript({ label: "rtvi-ai", type: "b" });
    const [first, second] = stream.append.mock.calls.map((call: Any[]) => call[0]);
    expect(first[TRANSCRIPT_SEQ_FIELD]).toBe(0);
    expect(second[TRANSCRIPT_SEQ_FIELD]).toBe(1);
    expect(first[TRANSCRIPT_EPOCH_FIELD]).toBe(second[TRANSCRIPT_EPOCH_FIELD]);
    expect(first.type).toBe("a");
  });

  test("test_epoch_differs_between_instances", () => {
    const [a, streamA] = clientWithFakeMoq();
    const [b, streamB] = clientWithFakeMoq();
    a.publishTranscript({ type: "x" });
    b.publishTranscript({ type: "x" });
    expect(streamA.append.mock.calls.at(-1)[0][TRANSCRIPT_EPOCH_FIELD]).not.toBe(
      streamB.append.mock.calls.at(-1)[0][TRANSCRIPT_EPOCH_FIELD],
    );
  });

  test("test_the_message_itself_is_not_modified", () => {
    const [client] = clientWithFakeMoq();
    const message = { label: "rtvi-ai", type: "a" };
    client.publishTranscript(message);
    expect(message).toEqual({ label: "rtvi-ai", type: "a" });
  });

  test("test_new_records_are_delivered_with_the_fields_stripped", () => {
    const [client] = clientWithFakeMoq();
    const record = { label: "rtvi-ai", type: "a", seq: 0, epoch: "e1" };
    expect((client as Any)._acceptPeerRecord(record)).toEqual({ label: "rtvi-ai", type: "a" });
  });

  test("test_replayed_records_are_dropped", () => {
    const [client] = clientWithFakeMoq();
    const c = client as Any;
    for (const seq of [0, 1, 2]) {
      expect(c._acceptPeerRecord({ type: "a", seq, epoch: "e" })).not.toBeNull();
    }
    // The whole log comes back on a resubscribe.
    for (const seq of [0, 1, 2]) {
      expect(c._acceptPeerRecord({ type: "a", seq, epoch: "e" })).toBeNull();
    }
    expect(c._acceptPeerRecord({ type: "a", seq: 3, epoch: "e" })).not.toBeNull();
  });

  test("test_a_new_epoch_starts_the_count_over", () => {
    const [client] = clientWithFakeMoq();
    const c = client as Any;
    c._acceptPeerRecord({ type: "a", seq: 5, epoch: "old" });
    expect(c._acceptPeerRecord({ type: "a", seq: 0, epoch: "new" })).not.toBeNull();
    expect(c._acceptPeerRecord({ type: "a", seq: 0, epoch: "new" })).toBeNull();
  });

  test("test_records_without_a_sequence_pass_through_unchanged", () => {
    const [client] = clientWithFakeMoq();
    const c = client as Any;
    const record = { label: "rtvi-ai", type: "client-ready" };
    expect(c._acceptPeerRecord(record)).toBe(record);
    expect(c._acceptPeerRecord(record)).toBe(record);
  });

  test("test_a_boolean_sequence_is_not_a_sequence", () => {
    const [client] = clientWithFakeMoq();
    const record = { type: "a", seq: true };
    expect((client as Any)._acceptPeerRecord(record)).toBe(record);
  });

  test("test_the_marker_record_carries_seq_and_epoch", () => {
    const [client, stream] = clientWithFakeMoq();
    (client as Any)._publishSessionEnding();
    const records = stream.append.mock.calls.map((call: Any[]) => call[0]);
    expect(records).toHaveLength(1);
    const [record] = records;
    expect({ label: record.label, type: record.type }).toEqual({
      label: "moq-transport",
      type: "session-ending",
    });
    expect(record).toHaveProperty(TRANSCRIPT_SEQ_FIELD);
    expect(record).toHaveProperty(TRANSCRIPT_EPOCH_FIELD);
  });
});

// ----------------------------------------------------------------------
// Session-ending marker
// ----------------------------------------------------------------------

describe("TestSessionEndingMarker", () => {
  beforeEach(() => {
    patchTuning({ _SESSION_ENDING_SETTLE_S: 0.001 });
  });

  function markersOn(stream: Any): Any[] {
    return stream.append.mock.calls
      .map((call: Any[]) => call[0])
      .filter((r: Any) => r.label === "moq-transport" && r.type === "session-ending");
  }

  test("test_stop_publishes_the_marker_before_the_drain", async () => {
    const [client, stream] = clientWithFakeMoq();
    const c = client as Any;
    c._holders = 2; // both transports are holding the session
    const realDrain = c.waitForAudioDrain.bind(c);
    const markersWhenDrainBegan: number[] = [];

    c.waitForAudioDrain = async (...args: unknown[]) => {
      markersWhenDrainBegan.push(markersOn(stream).length);
      await realDrain(...args);
    };

    await client.stop();

    expect(markersWhenDrainBegan).toEqual([1]);
    expect(markersOn(stream)).toHaveLength(1);
  });

  test("test_the_marker_is_published_once_across_the_whole_teardown", async () => {
    const [client, stream] = clientWithFakeMoq();
    (client as Any)._holders = 2;
    await client.stop();
    await client.stop();
    expect(markersOn(stream)).toHaveLength(1);
  });

  test("test_the_cancel_path_publishes_the_marker_too", async () => {
    const [client, stream] = clientWithFakeMoq();
    (client as Any)._holders = 2;
    await client.cancel();
    await client.cancel();
    expect(markersOn(stream)).toHaveLength(1);
  });

  test("test_cleanup_publishes_the_marker_when_no_holder_released", async () => {
    const [client, stream] = clientWithFakeMoq();
    await client.cleanup();
    expect(markersOn(stream)).toHaveLength(1);
  });
});

// ----------------------------------------------------------------------
// Encoder epoch re-anchoring
// ----------------------------------------------------------------------

describe("TestEpochReanchor", () => {
  function clientWithAudio(params?: MOQParams): Any {
    const [client] = clientWithFakeMoq(params);
    const c = client as Any;
    c._audioOut = fakeAudio();
    c._audioOutSampleRate = 24000;
    return c;
  }

  test("test_first_write_re_anchors", async () => {
    const client = clientWithAudio();
    await client.publishAudio(new Uint8Array(480));
    expect(client._audioOut.resetEpoch).toHaveBeenCalledTimes(1);
  });

  test("test_a_delivery_stall_does_not_re_anchor", async () => {
    const client = clientWithAudio();
    client._publishAudioClock = monotonic() - 0.1;
    await client.publishAudio(new Uint8Array(480));
    expect(client._audioOut.resetEpoch).not.toHaveBeenCalled();
  });

  test("test_an_idle_gap_re_anchors", async () => {
    const client = clientWithAudio();
    client._publishAudioClock = monotonic() - 1.0;
    await client.publishAudio(new Uint8Array(480));
    expect(client._audioOut.resetEpoch).toHaveBeenCalledTimes(1);
  });

  test("test_a_pacing_reset_mid_sleep_re_anchors", async () => {
    const client = clientWithAudio();
    const budget = client._params.audioOutMaxBufferMs / 1000.0;
    client._publishAudioClock = monotonic() + budget + 0.2;
    const write = createTask(() => client.publishAudio(new Uint8Array(480)));
    await realSleep(0.05);
    client.resetAudioPacing();
    await write;
    expect(client._audioOut.resetEpoch).toHaveBeenCalledTimes(1);
    expect(client._audioOut.write).toHaveBeenCalledTimes(1);
    const durationS = 480 / (client._audioOutSampleRate * 2);
    expectAlmostEqual(client._publishAudioClock, monotonic() + durationS, 0.1);
  });

  test("test_a_late_wake_keeps_the_clock_on_schedule", async () => {
    const client = clientWithAudio(audioParams({ audioOutMaxBufferMs: 0 }));
    const clock = monotonic() + 0.05;
    client._publishAudioClock = clock;
    await client.publishAudio(new Uint8Array(480));
    const durationS = 480 / (client._audioOutSampleRate * 2);
    expect(client._publishAudioClock).toBe(clock + durationS);
  });

  test("test_the_pts_timeline_tracks_wall_clock_across_an_automatic_idle_gap", async () => {
    const client = clientWithAudio();
    const chunk = new Uint8Array(480);
    await withFakeClock(async (clock) => {
      await client.publishAudio(chunk);
      clock.t += 5.0;
      await client.publishAudio(chunk);
    });
    const second = client._audioOut.write.mock.calls.at(-1)[0].timestampUs;
    expect(client._audioOut.resetEpoch).toHaveBeenCalledTimes(2);
    expectAlmostEqual(second, 5_000_000, 20_000);
  });

  test("test_the_pts_timeline_tracks_wall_clock_across_a_gap", async () => {
    const client = clientWithAudio();
    const chunk = new Uint8Array(480);
    let first = 0;
    let second = 0;
    await withFakeClock(async (clock) => {
      await client.publishAudio(chunk);
      first = client._audioOut.write.mock.calls.at(-1)[0].timestampUs;
      // Turn boundary: interruption re-anchors the pacing clock, then
      // the user talks and the LLM thinks for 5s.
      client.resetAudioPacing();
      clock.t += 5.0;
      await client.publishAudio(chunk);
      second = client._audioOut.write.mock.calls.at(-1)[0].timestampUs;
    });
    expect(first).toBe(0);
    expectAlmostEqual(second, 5_000_000, 20_000);
  });

  test("test_a_continuous_run_of_writes_stays_future_dated", async () => {
    const client = clientWithAudio();
    const chunk = new Uint8Array(480);
    const durationUs = Math.trunc((480 / (24000 * 2)) * 1_000_000);
    let second = 0;
    await withFakeClock(async () => {
      await client.publishAudio(chunk);
      await client.publishAudio(chunk);
      second = client._audioOut.write.mock.calls.at(-1)[0].timestampUs;
    });
    expect(second).toBe(durationUs);
  });

  test("test_a_teardown_mid_sleep_drops_the_write", async () => {
    const client = clientWithAudio();
    const producer = client._audioOut;
    const budget = client._params.audioOutMaxBufferMs / 1000.0;
    client._publishAudioClock = monotonic() + budget + 0.2;
    const write = createTask(() => client.publishAudio(new Uint8Array(480)));
    await realSleep(0.05);
    client._audioOut = null;
    await write;
    expect(producer.write).not.toHaveBeenCalled();
  });

  test("test_a_teardown_and_reset_mid_sleep_drops_the_write", async () => {
    const client = clientWithAudio();
    const producer = client._audioOut;
    const budget = client._params.audioOutMaxBufferMs / 1000.0;
    client._publishAudioClock = monotonic() + budget + 0.2;
    const write = createTask(() => client.publishAudio(new Uint8Array(480)));
    await realSleep(0.05);
    client.resetAudioPacing();
    client._audioOut = null;
    await write;
    expect(producer.resetEpoch).not.toHaveBeenCalled();
    expect(producer.write).not.toHaveBeenCalled();
  });

  test("test_an_interruption_cut_publishes_a_discontinuity_and_silence", async () => {
    const client = clientWithAudio();
    await client.publishAudio(new Uint8Array(480));
    client._audioOut.resetEpoch.mockClear();
    client._audioOut.write.mockClear();
    await client.cutAudio();
    expect(client._audioOut.resetEpoch).toHaveBeenCalledTimes(1);
    expect(client._audioOut.write).toHaveBeenCalledTimes(1);
    const silence = client._audioOut.write.mock.calls.at(-1)[0].data;
    expect(allZero(silence)).toBe(true);
    expect(silence.length).toBe(Math.trunc(24000 * 0.02) * 2);
  });

  test("test_an_interruption_with_nothing_written_leaves_the_track_alone", async () => {
    const client = clientWithAudio();
    await client.cutAudio();
    expect(client._audioOut.resetEpoch).not.toHaveBeenCalled();
    expect(client._audioOut.write).not.toHaveBeenCalled();
  });

  test("test_the_cut_keeps_the_pts_timeline_monotonic", async () => {
    const client = clientWithAudio();
    const chunk = new Uint8Array(480);
    let silencePts = 0;
    let replyPts = 0;
    await withFakeClock(async (clock) => {
      await client.publishAudio(chunk);
      await client.cutAudio();
      silencePts = client._audioOut.write.mock.calls.at(-1)[0].timestampUs;
      clock.t += 2.0;
      await client.publishAudio(chunk);
      replyPts = client._audioOut.write.mock.calls.at(-1)[0].timestampUs;
    });
    const durationUs = Math.trunc((480 / (24000 * 2)) * 1_000_000);
    expect(silencePts).toBe(durationUs);
    expect(replyPts).toBeGreaterThan(silencePts);
  });
});

// ----------------------------------------------------------------------
// Interruption cut: uninterruptible audio already handed to moq
// ----------------------------------------------------------------------

describe("TestInterruptionCutProtection", () => {
  const RATE = 24000;

  function clientWithAudio(params?: MOQParams): Any {
    const [client] = clientWithFakeMoq(params);
    const c = client as Any;
    c._audioOut = fakeAudio();
    c._audioOutSampleRate = RATE;
    return c;
  }

  function pcm(seconds: number, pattern: number[] = [1, 2]): Uint8Array {
    const count = Math.trunc(RATE * seconds);
    const out = new Uint8Array(count * pattern.length);
    for (let i = 0; i < count; i++) {
      out.set(pattern, i * pattern.length);
    }
    return out;
  }

  function written(client: Any): Uint8Array[] {
    return client._audioOut.write.mock.calls.map((call: Any[]) => call[0].data);
  }

  /**
   * The remainder is the source's tail, trimmed by the played duration to
   * within a sample (the trim truncates float seconds).
   */
  function assertRemainder(remainder: Uint8Array, source: Uint8Array, playedS: number): void {
    expect(endsWith(source, remainder)).toBe(true);
    const expected = source.length - Math.trunc(playedS * RATE) * 2;
    // Each trim truncates float seconds to samples; a repeated cut
    // trims twice, so allow a couple of samples.
    expectAlmostEqual(remainder.length, expected, 4);
  }

  test("test_the_cut_republishes_the_unplayed_protected_remainder", async () => {
    const client = clientWithAudio();
    const announcement = pcm(0.1);
    let silence: Uint8Array = new Uint8Array();
    let remainder: Uint8Array = new Uint8Array();
    await withFakeClock(async (clock) => {
      await client.publishAudio(announcement, { interruptible: false });
      clock.t += 0.025;
      client._audioOut.write.mockClear();
      client._audioOut.resetEpoch.mockClear();
      await client.cutAudio();
    });
    expect(client._audioOut.resetEpoch).toHaveBeenCalledTimes(1);
    [silence, remainder] = written(client) as [Uint8Array, Uint8Array];
    expect(allZero(silence)).toBe(true);
    assertRemainder(remainder, announcement, 0.025);
  });

  test("test_the_cut_drops_an_interruptible_lookahead_entirely", async () => {
    const client = clientWithAudio();
    await withFakeClock(async (clock) => {
      await client.publishAudio(pcm(0.1));
      clock.t += 0.025;
      client._audioOut.write.mockClear();
      await client.cutAudio();
    });
    const writes = written(client);
    expect(writes).toHaveLength(1);
    expect(allZero(writes[0] as Uint8Array)).toBe(true);
  });

  test("test_protected_audio_already_played_is_not_republished", async () => {
    const client = clientWithAudio();
    await withFakeClock(async (clock) => {
      await client.publishAudio(pcm(0.1), { interruptible: false });
      clock.t += 1.0;
      client._audioOut.write.mockClear();
      await client.cutAudio();
    });
    const writes = written(client);
    expect(writes).toHaveLength(1);
    expect(allZero(writes[0] as Uint8Array)).toBe(true);
  });

  test("test_the_interruptible_tail_behind_the_announcement_is_still_cut", async () => {
    const client = clientWithAudio();
    const announcement = pcm(0.1);
    const speech = pcm(0.1, [3, 4]);
    await withFakeClock(async (clock) => {
      await client.publishAudio(announcement, { interruptible: false });
      await client.publishAudio(speech);
      clock.t += 0.025;
      client._audioOut.write.mockClear();
      await client.cutAudio();
    });
    const writes = written(client);
    expect(writes).toHaveLength(2);
    const [silence, remainder] = writes as [Uint8Array, Uint8Array];
    expect(allZero(silence)).toBe(true);
    assertRemainder(remainder, announcement, 0.025);
  });

  test("test_a_second_cut_still_protects_the_remainder", async () => {
    const client = clientWithAudio();
    const announcement = pcm(0.1);
    await withFakeClock(async (clock) => {
      await client.publishAudio(announcement, { interruptible: false });
      clock.t += 0.025;
      await client.cutAudio();
      clock.t += 0.025;
      client._audioOut.write.mockClear();
      await client.cutAudio();
    });
    const writes = written(client);
    expect(writes).toHaveLength(2);
    const [silence, remainder] = writes as [Uint8Array, Uint8Array];
    expect(allZero(silence)).toBe(true);
    // First cut at 25ms kept 75ms, re-anchored behind 20ms of
    // silence; the second cut 25ms later has played that silence
    // plus 5ms of the remainder.
    const totalPlayed = 0.025 + (0.025 - _AUDIO_CUT_SILENCE_S);
    assertRemainder(remainder, announcement, totalPlayed);
  });

  test("test_played_out_protected_entries_are_pruned_on_write", async () => {
    const client = clientWithAudio();
    await withFakeClock(async (clock) => {
      await client.publishAudio(pcm(0.1), { interruptible: false });
      clock.t += 1.0;
      await client.publishAudio(pcm(0.1));
    });
    expect(client._publishProtected).toHaveLength(0);
  });

  test("test_the_cut_commits_without_yielding", async () => {
    const params = audioParams({ audioOutMaxBufferMs: 10 });
    const client = clientWithAudio(params);
    const first = pcm(0.04);
    const second = pcm(0.04, [3, 4]);
    const sleepSpy = mock(async (_seconds: number) => {});
    await withFakeClock(async () => {
      await client.publishAudio(first, { interruptible: false });
      await client.publishAudio(second, { interruptible: false });
      client._audioOut.write.mockClear();
      sleepImpl = sleepSpy;
      await client.cutAudio();
    });
    expect(sleepSpy).not.toHaveBeenCalled();
    const writes = written(client);
    expect(writes).toHaveLength(3);
    const [silence, one, two] = writes as [Uint8Array, Uint8Array, Uint8Array];
    expect(allZero(silence)).toBe(true);
    expect(one).toEqual(first);
    expect(two).toEqual(second);
  });

  test("test_a_protected_write_in_flight_at_the_cut_lands_after_the_replay", async () => {
    const params = audioParams({ audioOutMaxBufferMs: 10 });
    const client = clientWithAudio(params);
    const committed = pcm(0.04);
    const inFlight = pcm(0.04, [3, 4]);
    await withFakeClock(async () => {
      await client.publishAudio(committed, { interruptible: false });
      const writer = createTask(() => client.publishAudio(inFlight, { interruptible: false }));
      for (let i = 0; i < 3; i++) {
        await realSleep(0);
      }
      await client.cutAudio();
      await writer;
    });
    const [first, silence, replay, late] = written(client) as Uint8Array[];
    expect(first).toEqual(committed);
    expect(allZero(silence as Uint8Array)).toBe(true);
    expect(replay).toEqual(committed);
    expect(late).toEqual(inFlight);
    expect(client._publishProtected.at(-1)[1]).toEqual(inFlight);
  });

  test("test_a_cut_landing_late_in_the_writers_pacing_sleep_still_replays_first", async () => {
    const params = audioParams({ audioOutMaxBufferMs: 10 });
    const client = clientWithAudio(params);
    const committed = pcm(0.04);
    const inFlight = pcm(0.04, [3, 4]);
    const release = new AsyncioEvent();

    async function pacedSleep(_delay: number): Promise<void> {
      if (!release.isSet()) {
        // Writer's pacing sleep: hold until released.
        await release.wait();
      } else {
        // Pacing sleep after release (a non-atomic cut's replay):
        // hand the woken writer the loop.
        for (let i = 0; i < 3; i++) {
          await realSleep(0);
        }
      }
    }

    await withFakeClock(async (clock) => {
      sleepImpl = pacedSleep;
      await client.publishAudio(committed, { interruptible: false });
      const writer = createTask(() => client.publishAudio(inFlight, { interruptible: false }));
      for (let i = 0; i < 3; i++) {
        await realSleep(0);
      }
      clock.t += 0.025;
      // Writer's sleep expires as the interruption lands.
      release.set();
      await client.cutAudio();
      await writer;
    });
    const [first, silence, replay, late] = written(client) as Uint8Array[];
    expect(first).toEqual(committed);
    expect(allZero(silence as Uint8Array)).toBe(true);
    assertRemainder(replay as Uint8Array, committed, 0.025);
    expect(late).toEqual(inFlight);
    expect(client._publishProtected.at(-1)[1]).toEqual(inFlight);
  });
});

// ----------------------------------------------------------------------
// Write-ahead cap: default and pacing bound
// ----------------------------------------------------------------------

describe("TestAudioWriteAheadCap", () => {
  function clientWithAudio(params?: MOQParams): Any {
    const [client] = clientWithFakeMoq(params);
    const c = client as Any;
    c._audioOut = fakeAudio();
    c._audioOutSampleRate = 24000;
    return c;
  }

  test("test_the_default_cap_is_2s", () => {
    const params = new MOQParams({ audioInEnabled: true, audioOutEnabled: true });
    expect(params.audioOutMaxBufferMs).toBe(2000);
  });

  test("test_pacing_holds_the_lookahead_to_the_cap", async () => {
    const client = clientWithAudio(audioParams({ audioOutMaxBufferMs: 50 }));
    const chunk = new Uint8Array(960); // 20ms at 24kHz S16 mono
    const start = monotonic();
    for (let i = 0; i < 10; i++) {
      await client.publishAudio(chunk);
      expect(client._publishAudioClock - monotonic()).toBeLessThanOrEqual(0.05 + 0.021);
    }
    expect(monotonic() - start).toBeGreaterThanOrEqual(0.2 - 0.05 - 0.03);
  });

  test("test_an_explicit_cap_raises_the_lookahead", async () => {
    const client = clientWithAudio(audioParams({ audioOutMaxBufferMs: 1000 }));
    const chunk = new Uint8Array(960);
    const start = monotonic();
    for (let i = 0; i < 10; i++) {
      await client.publishAudio(chunk);
    }
    expect(monotonic() - start).toBeLessThan(0.1);
    expectAlmostEqual(client._publishAudioClock - monotonic(), 0.2, 0.05);
  });
});

// ----------------------------------------------------------------------
// MOQOutputTransport: interruption through process_frame
// ----------------------------------------------------------------------

describe("TestOutputTransportInterruption", () => {
  const RATE = 24000;

  async function makeTransport(paramsKwargs: MOQParamsOptions = {}): Promise<[Any, Any]> {
    const params = new MOQParams({
      audioInEnabled: true,
      audioOutEnabled: true,
      audioOutSampleRate: RATE,
      ...paramsKwargs,
    });
    const [client] = clientWithFakeMoq(params);
    const c = client as Any;
    c.connect = mock(() => {});
    c.cancel = mock(async () => {});
    const transport = new MOQOutputTransport(client, params) as Any;
    transport.pushFrame = mock(async () => {});
    await transport.setup(
      new FrameProcessorSetup({
        clock: new SystemClock(),
        taskManager: new TaskManager(),
        pipelineWorker: null,
      }),
    );
    const start = new StartFrame({ audioOutSampleRate: RATE });
    await transport.processFrame(start, FrameDirection.DOWNSTREAM);
    await transport.setTransportReady(start);
    return [transport, c];
  }

  async function waitForWrites(producer: Any, count: number): Promise<void> {
    for (let i = 0; i < 200; i++) {
      if (producer.write.mock.calls.length >= count) {
        return;
      }
      await realSleep(0.01);
    }
    throw new Error(`expected ${count} writes, got ${producer.write.mock.calls.length}`);
  }

  function written(client: Any): Uint8Array[] {
    return client._audioOut.write.mock.calls.map((call: Any[]) => call[0].data);
  }

  function audioFrame(transport: Any, pattern: number[], interruptible: boolean): TTSAudioRawFrame {
    const sender = transport._mediaSenders.get(null);
    const count = Math.trunc(sender.audioChunkSize / pattern.length);
    const audio = new Uint8Array(count * pattern.length);
    for (let i = 0; i < count; i++) {
      audio.set(pattern, i * pattern.length);
    }
    const frame = new TTSAudioRawFrame({ audio, sampleRate: sender.sampleRate, numChannels: 1 });
    frame.interruptible = interruptible;
    return frame;
  }

  test("test_an_uninterruptible_announcement_survives_the_interruption", async () => {
    const [transport, client] = await makeTransport();
    try {
      const producer = client._audioOut;
      const announcement = audioFrame(transport, [1, 2], false);
      await transport.processFrame(announcement, FrameDirection.DOWNSTREAM);
      await waitForWrites(producer, 1);
      await transport.processFrame(new InterruptionFrame(), FrameDirection.DOWNSTREAM);
      await waitForWrites(producer, 3);
      const [first, silence, republished] = written(client) as Uint8Array[];
      expect(first).toEqual(announcement.audio);
      expect(allZero(silence as Uint8Array)).toBe(true);
      expect((republished as Uint8Array).length).toBeGreaterThan(0);
      expect(endsWith(announcement.audio, republished as Uint8Array)).toBe(true);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_ordinary_speech_is_cut_with_nothing_republished", async () => {
    const [transport, client] = await makeTransport();
    try {
      const producer = client._audioOut;
      const speech = audioFrame(transport, [3, 4], true);
      await transport.processFrame(speech, FrameDirection.DOWNSTREAM);
      await waitForWrites(producer, 1);
      await transport.processFrame(new InterruptionFrame(), FrameDirection.DOWNSTREAM);
      await waitForWrites(producer, 2);
      await realSleep(0.05);
      const writes = written(client);
      expect(writes).toHaveLength(2);
      const [first, silence] = writes as Uint8Array[];
      expect(first).toEqual(speech.audio);
      expect(allZero(silence as Uint8Array)).toBe(true);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });

  test("test_an_interruption_lands_while_a_pacing_write_sleeps", async () => {
    const [transport, client] = await makeTransport({ audioOutMaxBufferMs: 50 });
    try {
      const producer = client._audioOut;
      const budget = 0.05;
      client._publishAudioClock = monotonic() + budget + 0.3;
      const speech = audioFrame(transport, [5, 6], true);
      await transport.processFrame(speech, FrameDirection.DOWNSTREAM);
      await realSleep(0.05);
      expect(producer.write.mock.calls.length).toBe(0);
      const cutTime = monotonic();
      await transport.processFrame(new InterruptionFrame(), FrameDirection.DOWNSTREAM);
      await waitForWrites(producer, 1);
      expect(written(client)[0]).toEqual(new Uint8Array(Math.trunc(RATE * 0.02) * 2));
      expect(producer.resetEpoch).toHaveBeenCalledTimes(1);
      await waitForWrites(producer, 2);
      expect(written(client)[1]).toEqual(speech.audio);
      const chunkS = speech.audio.length / (RATE * 2);
      expectAlmostEqual(client._publishAudioClock, cutTime + _AUDIO_CUT_SILENCE_S + chunkS, 0.1);
    } finally {
      await transport.cancel(new CancelFrame());
    }
  });
});

// ----------------------------------------------------------------------
// Client event handler signatures
// ----------------------------------------------------------------------

describe("TestClientEventHandlerSignatures", () => {
  // Upstream adapts a legacy `(transport)`-only handler to the new
  // `(transport, client)` signature, with a deprecation warning. The adapter
  // is deprecated and not ported: handlers always receive `(transport, client)`.
  // The tests that only exercise the adapter are skipped; the ones about
  // registration, removal and dispatch run with `(transport, client)` handlers.

  function makeTransport(): Any {
    const binding = makeBinding();
    return new MOQTransport(audioParams(), { moq: binding });
  }

  async function settle(seen: unknown[]): Promise<void> {
    for (let i = 0; i < 100; i++) {
      if (seen.length > 0) {
        return;
      }
      await realSleep(0.01);
    }
    throw new Error("event handler never fired");
  }

  async function settleLen(seen: { length: number }, n: number): Promise<void> {
    for (let i = 0; i < 100; i++) {
      if (seen.length >= n) {
        break;
      }
      await realSleep(0.01);
    }
    await realSleep(0.05);
  }

  const clientEvents: [string, (t: Any) => Promise<void>][] = [
    ["on_client_connected", (t) => t._onClientConnected()],
    ["on_client_disconnected", (t) => t._onClientDisconnected()],
  ];

  function expectedClient(transport: Any): Record<string, unknown> {
    return { id: transport._params.peerId };
  }

  test("test_handlers_receive_the_client", async () => {
    const transport = makeTransport();
    const seen: unknown[] = [];

    transport.eventHandler("on_client_connected", async (_transport: Any, client: unknown) => {
      seen.push(client);
    });

    await transport._onClientConnected();
    await settle(seen);
    expect(seen).toEqual([{ id: transport._params.peerId }]);
  });

  test("test_a_connecting_client_pushes_client_connected_frame", async () => {
    const transport = makeTransport();
    transport.input();

    const pushFrame = spyOn(transport._input, "pushFrame").mockResolvedValue(undefined);
    await transport._onClientConnected();

    expect(pushFrame).toHaveBeenCalledTimes(1);
    expect(pushFrame.mock.calls[0]?.[0]).toBeInstanceOf(ClientConnectedFrame);
  });

  test.skip("test_a_legacy_single_argument_handler_still_fires", () => {});
  test.skip("test_a_legacy_sync_handler_still_fires", () => {});
  test.skip("test_a_legacy_handler_is_removed_by_its_original_callback", () => {});
  test.skip("test_a_legacy_handler_that_removes_itself_fires_once", () => {});
  test.skip("test_repeated_registration_and_cleanup_leaves_one_registration", () => {});
  test.skip("test_duplicate_legacy_registrations_are_removed_one_at_a_time", () => {});

  test("test_a_two_argument_handler_is_removed", async () => {
    for (const [eventName, fire] of clientEvents) {
      const transport = makeTransport();
      const seen: unknown[] = [];

      const handler = async (_transport: Any, client: unknown) => {
        seen.push(client);
      };

      transport.addEventHandler(eventName, handler);
      transport.removeEventHandler(eventName, handler);
      expect(transport._eventHandlers.get(eventName).handlers).toEqual([]);
      await fire(transport);
      await realSleep(0.05);
      expect(seen).toEqual([]);
    }
  });

  test.skip("test_legacy_arity_variants_fire_with_the_transport_alone", () => {});

  test("test_new_arity_variants_receive_the_client", async () => {
    // Python's callable objects (hashable and not) have no JS counterpart; the
    // functions, bound methods and partials do.
    for (const [eventName, fire] of clientEvents) {
      const syncFnCalls: unknown[][] = [];
      const asyncFnCalls: unknown[][] = [];
      const syncMethodCalls: unknown[][] = [];
      const asyncMethodCalls: unknown[][] = [];
      const syncPartialCalls: unknown[][] = [];
      const asyncPartialCalls: unknown[][] = [];
      class Methods {
        newSync(transport: unknown, client: unknown) {
          syncMethodCalls.push([transport, client]);
        }
        async newAsync(transport: unknown, client: unknown) {
          asyncMethodCalls.push([transport, client]);
        }
      }
      const methods = new Methods();
      const syncTarget = (_tag: string, transport: unknown, client: unknown) => {
        syncPartialCalls.push([transport, client]);
      };
      const asyncTarget = async (_tag: string, transport: unknown, client: unknown) => {
        asyncPartialCalls.push([transport, client]);
      };
      const cases: [string, (...args: Any[]) => unknown, unknown[][]][] = [
        [
          "sync function",
          (transport: unknown, client: unknown) => {
            syncFnCalls.push([transport, client]);
          },
          syncFnCalls,
        ],
        [
          "async function",
          async (transport: unknown, client: unknown) => {
            asyncFnCalls.push([transport, client]);
          },
          asyncFnCalls,
        ],
        ["sync bound method", methods.newSync.bind(methods), syncMethodCalls],
        ["async bound method", methods.newAsync.bind(methods), asyncMethodCalls],
        ["sync partial", syncTarget.bind(null, "tag"), syncPartialCalls],
        ["async partial", asyncTarget.bind(null, "tag"), asyncPartialCalls],
      ];
      for (const [, handler, calls] of cases) {
        const transport = makeTransport();
        transport.addEventHandler(eventName, handler);
        await fire(transport);
        await settleLen(calls, 1);
        expect(calls).toEqual([[transport, expectedClient(transport)]]);
      }
    }
  });

  test.skip("test_an_opaque_builtin_handler_gets_the_legacy_call_once", () => {});

  test("test_an_explicit_wrapper_delivers_the_client_to_an_opaque_callable", async () => {
    for (const [eventName, fire] of clientEvents) {
      const transport = makeTransport();
      const d: unknown[][] = [];

      const wrapper = (transport: unknown, client: unknown) => {
        d.push([transport, client]);
      };

      transport.addEventHandler(eventName, wrapper);
      await fire(transport);
      await settleLen(d, 1);
      expect(d).toEqual([[transport, expectedClient(transport)]]);
    }
  });

  test.skip("test_an_unhashable_handler_is_removed_by_the_original", () => {});

  test("test_unrelated_removals_with_an_unhashable_handler_are_no_ops", () => {
    const transport = makeTransport();
    transport.removeEventHandler("on_connected", () => {});
    transport.removeEventHandler("on_unknown_event", () => {});
  });

  test("test_removing_a_never_added_handler_is_a_no_op", () => {
    const transport = makeTransport();
    for (const [eventName] of clientEvents) {
      transport.removeEventHandler(eventName, () => {});
      transport.removeEventHandler(eventName, (_t: unknown) => {});
    }
  });

  test("test_unknown_event_addition_does_not_register", () => {
    const transport = makeTransport();
    transport.addEventHandler("on_unknown_event", () => {});
    expect(transport._eventHandlers.has("on_unknown_event")).toBe(false);
  });

  // Python's bound methods compare equal across fresh accesses; a JS handler is
  // removed by identity, which the other removal tests cover.
  test.skip("test_a_fresh_bound_method_removes_the_registration", () => {});
  // `__eq__` on callables; JS removes by identity.
  test.skip("test_equal_distinct_callables_remove_the_first_registration", () => {});

  test("test_aba_removal_runs_the_remaining_handlers_in_base_order", async () => {
    for (const [eventName, fire] of clientEvents) {
      const transport = makeTransport();
      const calls: string[] = [];

      const handlerA = (_t: unknown, _client: unknown) => {
        calls.push("a");
      };
      const handlerB = (_t: unknown, _client: unknown) => {
        calls.push("b");
      };

      transport.addEventHandler(eventName, handlerA);
      transport.addEventHandler(eventName, handlerB);
      transport.addEventHandler(eventName, handlerA);
      transport.removeEventHandler(eventName, handlerA);
      await fire(transport);
      await settleLen(calls, 2);
      expect(calls).toEqual(["b", "a"]);
    }
  });

  test("test_removing_another_handler_during_dispatch_spares_the_current_round", async () => {
    for (const [eventName, fire] of clientEvents) {
      const transport = makeTransport();
      const calls: string[] = [];

      const handlerB = (_t: unknown, _client: unknown) => {
        calls.push("b");
      };
      const handlerA = (t: Any, _client: unknown) => {
        calls.push("a");
        t.removeEventHandler(eventName, handlerB);
      };

      transport.addEventHandler(eventName, handlerA);
      transport.addEventHandler(eventName, handlerB);
      await fire(transport);
      await settleLen(calls, 2);
      expect(calls).toEqual(["a", "b"]);
      await fire(transport);
      await settleLen(calls, 3);
      expect(calls).toEqual(["a", "b", "a"]);
    }
  });

  test("test_removing_one_events_registration_leaves_the_other", async () => {
    const transport = makeTransport();
    const calls: string[] = [];

    const handler = (_t: unknown, _client: unknown) => {
      calls.push("x");
    };

    transport.addEventHandler("on_client_connected", handler);
    transport.addEventHandler("on_client_disconnected", handler);
    transport.removeEventHandler("on_client_connected", handler);
    await transport._onClientConnected();
    await transport._onClientDisconnected();
    await settleLen(calls, 1);
    expect(calls).toEqual(["x"]);
  });

  test("test_a_handlers_own_type_error_invokes_it_once", async () => {
    for (const [eventName, fire] of clientEvents) {
      const transport = makeTransport();
      const calls: string[] = [];

      const handler = (_t: unknown, _client: unknown) => {
        calls.push("x");
        throw new TypeError("boom");
      };

      transport.addEventHandler(eventName, handler);
      await fire(transport);
      await settleLen(calls, 1);
      expect(calls).toEqual(["x"]);
    }
  });
});

// ----------------------------------------------------------------------
// Runner arguments: relay_url
// ----------------------------------------------------------------------

describe("TestRunnerRelayUrl", () => {
  async function transportFor(args: MOQRunnerArguments): Promise<Any> {
    setMoqBinding(makeBinding());
    return await createTransport(args, { moq: () => new MOQParams({ audioInEnabled: true }) });
  }

  test("test_relay_url_is_dialed_as_given_query_string_included", async () => {
    const url = "https://relay.example.com/?jwt=eyJhbGciOi.eyJyb290Ijo.sig";
    const transport = await transportFor(
      new MOQRunnerArguments({ relayUrl: url, namespace: "ns" }),
    );
    expect(transport._client._url).toBe(url);
    expect(transport._params.relayUrl).toBe(url);
    expect(transport._params.namespace).toBe("ns");
  });

  test("test_host_and_port_still_compose_the_url", async () => {
    const transport = await transportFor(
      new MOQRunnerArguments({ host: "relay.example.com", port: 4443 }),
    );
    expect(transport._client._url).toBe("https://relay.example.com:4443/moq");
  });

  test("test_relay_url_wins_over_host_and_port_with_a_warning", async () => {
    const url = "https://relay.example.com/?jwt=t";
    const warning = spyOn(logger, "warning").mockImplementation(() => {});
    let args: MOQRunnerArguments;
    try {
      args = new MOQRunnerArguments({ host: "other.example.com", port: 4443, relayUrl: url });
      expect(warning).toHaveBeenCalledTimes(1);
    } finally {
      warning.mockRestore();
    }
    const transport = await transportFor(args);
    expect(transport._client._url).toBe(url);
  });

  test("test_relay_url_alone_logs_no_warning", () => {
    const warning = spyOn(logger, "warning").mockImplementation(() => {});
    try {
      new MOQRunnerArguments({ relayUrl: "https://relay.example.com/" });
      expect(warning).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  });

  test("test_client_mode_needs_a_dial_target", () => {
    expect(() => new MOQRunnerArguments()).toThrow();
    expect(() => new MOQRunnerArguments({ host: "relay.example.com" })).toThrow();
  });

  test("test_serve_mode_needs_no_dial_target", () => {
    expect(new MOQRunnerArguments({ serve: true }).serve).toBe(true);
  });
});

// ----------------------------------------------------------------------
// Client-mode reconnect
// ----------------------------------------------------------------------

/** A dialed session that closes when the test says so, with or without an error. */
class FakeSession {
  #closed = new AsyncioEvent();
  #error: Error | null;
  stats?: () => { bytesReceived: number | null };

  constructor(closed = false, error: Error | null = null) {
    this.#error = error;
    if (closed) {
      this.#closed.set();
    }
  }

  async closed(): Promise<void> {
    await this.#closed.wait();
    if (this.#error !== null) {
      throw this.#error;
    }
  }

  drop(error: Error | null = null): void {
    this.#error = error;
    this.#closed.set();
  }
}

// What moq-ffi raises from `Session.closed()` when the relay refused the token.
const UNAUTHORIZED_CLOSE = protocolError(
  ErrorScope.SESSION,
  2,
  ProtocolKind.UNAUTHORIZED,
  "unauthorized",
);

describe("TestClientReconnect", () => {
  const URL = "https://relay.example.com/?jwt=tok.en";
  let dials: string[];
  let script: unknown[];

  beforeEach(() => {
    dials = [];
    script = [];
    patchTuning({
      _RECONNECT_BACKOFF_INITIAL_S: 0.001,
      _RECONNECT_BACKOFF_MAX_S: 0.002,
      _SESSION_CLOSE_GRACE_S: 0.01,
      _SESSION_STALL_POLL_S: 0.005,
      _SESSION_STALL_S: 0.02,
    });
  });

  /**
   * Stands in for `moq.Client`: each dial takes the next scripted outcome. An
   * outcome is a `FakeSession` (the dial succeeds and yields it) or an
   * exception (the dial raises it). Every dial's URL is recorded.
   */
  function createClient(url: string): unknown {
    const fake: { session: FakeSession | null } = { session: null };
    return {
      async enter() {
        dials.push(url);
        const outcome = script.shift();
        if (outcome instanceof Error) {
          throw outcome;
        }
        fake.session = outcome as FakeSession;
        return fake;
      },
      async exit() {},
    };
  }

  function makeClient(options: MOQParamsOptions = {}): Any {
    const [client] = clientWithFakeMoq(audioParams(options), URL);
    const c = client as Any;
    // Every dial and redial presents a fresh origin, as the real binding does.
    c._moq.createOriginProducer = mock(() => fakeOrigin());
    c._moq.createClient = mock((url: string) => createClient(url));
    c._taskManager = new TaskManager();
    return c;
  }

  /** A stand-in `_consumePeer`: the peer is seen and never leaves. */
  function peerStays(client: Any): void {
    client._consumePeer = async (_origin: unknown) => {
      await client._onPeerAvailable();
      await client._onPeerData();
      await new AsyncioEvent().wait();
    };
  }

  /** A stand-in `_consumePeer` whose peer says goodbye and leaves during session N. */
  function peerLeavesAfter(client: Any, sessionsSeen: number): void {
    let seen = 0;
    client._consumePeer = async (_origin: unknown) => {
      seen += 1;
      await client._onPeerAvailable();
      await client._onPeerData();
      if (seen >= sessionsSeen) {
        client._peerGoodbye = true;
        return true;
      }
      await new AsyncioEvent().wait();
    };
  }

  /**
   * A stand-in `_consumePeer`: in the first session the peer is seen and its
   * tracks keep ending without the marker, so the session is dropped. On the
   * next session the peer either comes back and then says goodbye, or never
   * appears.
   */
  function peerTracksEndWithoutGoodbye(client: Any, comesBack: boolean): void {
    let seen = 0;
    client._consumePeer = async (_origin: unknown) => {
      seen += 1;
      if (seen === 1) {
        await client._onPeerAvailable();
        await client._onPeerData();
        return false;
      }
      if (comesBack) {
        await client._onPeerAvailable();
        await client._onPeerData();
        client._peerGoodbye = true;
      }
      return true;
    };
  }

  /** A stand-in `_consumePeer`: the peer is seen in the first session only. */
  function peerNeverReturns(client: Any): void {
    let seen = 0;
    client._consumePeer = async (_origin: unknown) => {
      seen += 1;
      if (seen === 1) {
        await client._onPeerAvailable();
        await client._onPeerData();
      }
      await new AsyncioEvent().wait();
    };
  }

  async function waitForDials(n: number): Promise<void> {
    for (let i = 0; i < 200; i++) {
      if (dials.length >= n) {
        return;
      }
      await realSleep(0.005);
    }
    throw new Error(`expected ${n} dials, saw ${dials.length}`);
  }

  test("test_a_dropped_session_is_redialed_and_the_peer_survives_it", async () => {
    const first = new FakeSession();
    const second = new FakeSession();
    script.splice(0, script.length, first, second);
    const client = makeClient();
    peerLeavesAfter(client, 2);

    const run = createTask(() => client._run());
    await waitForDials(1);
    first.drop();
    await waitFor(run, 2);

    const cb = client._callbacks;
    // Each relay session is a connect and a disconnect of its own.
    expect(cb.onConnected).toHaveBeenCalledTimes(2);
    expect(cb.onDisconnected).toHaveBeenCalledTimes(2);
    // The peer joined once; its return after the redial is a
    // reconnect, not a second client. It was reported gone exactly
    // once, when it left the second session, not when the first
    // session dropped.
    expect(cb.onClientConnected).toHaveBeenCalledTimes(1);
    expect(cb.onClientDisconnected).toHaveBeenCalledTimes(1);
    expect(cb.onError).not.toHaveBeenCalled();
    expect(dials).toEqual([URL, URL]);
  });

  test("test_a_session_whose_inbound_traffic_stalls_is_redialed", async () => {
    const first = new FakeSession();
    const second = new FakeSession();
    first.stats = () => ({ bytesReceived: 1000 });
    script.splice(0, script.length, first, second);
    const client = makeClient();
    peerLeavesAfter(client, 2);

    await waitFor(() => client._run(), 2);

    expect(dials).toEqual([URL, URL]);
    expect(client._callbacks.onConnected).toHaveBeenCalledTimes(2);
  });

  test("test_a_session_with_flowing_traffic_is_not_redialed", async () => {
    let counter = 0;
    const session = new FakeSession();
    session.stats = () => ({ bytesReceived: ++counter });
    script.splice(0, script.length, session);
    const client = makeClient();
    peerLeavesAfter(client, 1);

    await waitFor(() => client._run(), 2);

    expect(dials).toEqual([URL]);
    expect(client._callbacks.onConnected).toHaveBeenCalledTimes(1);
  });

  test("test_a_session_reporting_no_counters_is_not_redialed", async () => {
    const session = new FakeSession();
    session.stats = () => ({ bytesReceived: null });
    script.splice(0, script.length, session);
    const client = makeClient();
    peerLeavesAfter(client, 1);

    await waitFor(() => client._run(), 2);

    expect(dials).toEqual([URL]);
    expect(client._callbacks.onConnected).toHaveBeenCalledTimes(1);
  });

  test("test_the_token_stays_out_of_the_logged_url", () => {
    const client = makeClient();
    expect(client._url).toBe(URL);
    expect(client._urlForLogs).toBe("https://relay.example.com/");
  });

  test("test_the_url_is_dialed_unchanged_on_every_attempt", async () => {
    script.splice(
      0,
      script.length,
      new ConnectionError("refused"),
      new ConnectionError("refused"),
      new FakeSession(),
    );
    const client = makeClient();
    peerLeavesAfter(client, 1);
    await waitFor(() => client._run(), 2);
    expect(dials).toEqual([URL, URL, URL]);
  });

  test("test_a_refused_first_dial_is_not_retried", async () => {
    script.splice(0, script.length, new MoqErr.Forbidden());
    const client = makeClient();
    peerStays(client);
    await waitFor(() => client._run(), 2);

    const cb = client._callbacks;
    expect(dials).toEqual([URL]);
    expect(cb.onConnected).not.toHaveBeenCalled();
    expect(cb.onClientDisconnected).not.toHaveBeenCalled();
    expect(cb.onError).toHaveBeenCalledTimes(1);
    const [, exc, category, permanent] = cb.onError.mock.calls[0];
    expect(exc).toBeInstanceOf(MoqErr.Forbidden);
    expect(category).toBe(ErrorCategory.AUTHORIZATION);
    expect(permanent).toBe(false);
    expect(cb.onDisconnected).toHaveBeenCalledTimes(1);
  });

  test("test_a_refused_redial_ends_the_call", async () => {
    const first = new FakeSession();
    script.splice(0, script.length, first, new MoqErr.Unauthorized());
    const client = makeClient();
    peerStays(client);

    const run = createTask(() => client._run());
    await waitForDials(1);
    first.drop();
    await waitFor(run, 2);

    const cb = client._callbacks;
    expect(cb.onConnected).toHaveBeenCalledTimes(1);
    expect(cb.onDisconnected).toHaveBeenCalledTimes(1);
    expect(cb.onClientDisconnected).toHaveBeenCalledTimes(1);
    const [, exc, category] = cb.onError.mock.calls.at(-1);
    expect(exc).toBeInstanceOf(MoqErr.Unauthorized);
    expect(category).toBe(ErrorCategory.AUTHENTICATION);
  });

  test("test_an_unauthorized_session_close_is_not_retried", async () => {
    const first = new FakeSession();
    script.splice(0, script.length, first, new FakeSession(), new FakeSession());
    const client = makeClient();
    peerStays(client);

    const run = createTask(() => client._run());
    await waitForDials(1);
    first.drop(UNAUTHORIZED_CLOSE);
    await waitFor(run, 2);

    const cb = client._callbacks;
    expect(dials).toEqual([URL]);
    expect(cb.onDisconnected).toHaveBeenCalledTimes(1);
    expect(cb.onClientDisconnected).toHaveBeenCalledTimes(1);
    const [, exc, category] = cb.onError.mock.calls.at(-1);
    expect(exc).toBeInstanceOf(MoqErr.Protocol);
    expect(category).toBe(ErrorCategory.AUTHENTICATION);
  });

  test("test_sessions_that_close_before_the_peer_is_back_keep_the_window_running", async () => {
    const first = new FakeSession();
    script.splice(
      0,
      script.length,
      first,
      ...Array.from({ length: 1000 }, () => new FakeSession(true)),
    );
    const client = makeClient({ connectionTimeout: 0.05 });
    peerNeverReturns(client);
    // The window runs on a clock that moves 10 ms a dial, so it closes
    // after a fixed number of dials however slowly the test runs.
    const spy = spyOn(performance, "now").mockImplementation(() => dials.length * 0.01 * 1000);
    try {
      const run = createTask(() => client._run());
      await waitForDials(1);
      first.drop();
      await waitFor(run, 2);
    } finally {
      spy.mockRestore();
    }

    const cb = client._callbacks;
    expect(dials.length).toBeGreaterThan(2);
    expect(dials.length).toBeLessThan(1000);
    expect(cb.onClientDisconnected).toHaveBeenCalledTimes(1);
    const [, , category, permanent] = cb.onError.mock.calls.at(-1);
    expect(category).toBe(ErrorCategory.CONNECTIVITY);
    expect(permanent).toBe(true);
  });

  test("test_the_window_bounds_the_redials", async () => {
    const first = new FakeSession();
    script.splice(
      0,
      script.length,
      first,
      ...Array.from({ length: 1000 }, () => new ConnectionError("refused")),
    );
    const client = makeClient({ connectionTimeout: 0.05 });
    peerStays(client);

    const run = createTask(() => client._run());
    await waitForDials(1);
    first.drop();
    await waitFor(run, 2);

    const cb = client._callbacks;
    expect(dials.length).toBeGreaterThan(1);
    expect(dials.length).toBeLessThan(1000);
    expect(cb.onClientDisconnected).toHaveBeenCalledTimes(1);
    const [, exc, category, permanent] = cb.onError.mock.calls.at(-1);
    expect(exc).toBeInstanceOf(ConnectionError);
    expect((exc as Error).cause).toBeInstanceOf(ConnectionError);
    expect(category).toBe(ErrorCategory.CONNECTIVITY);
    expect(permanent).toBe(true);
    expect(cb.onDisconnected).toHaveBeenCalledTimes(1);
  });

  test("test_a_redial_that_succeeds_does_not_restart_the_count", async () => {
    const first = new FakeSession();
    const second = new FakeSession();
    script.splice(0, script.length, first, second);
    const client = makeClient({ connectionTimeout: 30 });
    peerNeverReturns(client);

    const run = createTask(() => client._run());
    await waitForDials(1);
    first.drop();
    await waitForDials(2);
    const started = client._peerMissingSince;
    expect(started).not.toBeNull();
    await realSleep(0.02);
    expect(client._peerMissingSince).toBe(started);
    expect(client._peerWaitRemaining()).toBeLessThan(30);

    run.cancel();
    await gatherSettled(run);
  });

  test("test_the_peer_coming_back_stops_the_count", async () => {
    const first = new FakeSession();
    const second = new FakeSession();
    script.splice(0, script.length, first, second);
    const client = makeClient();
    peerStays(client);

    const run = createTask(() => client._run());
    await waitForDials(1);
    first.drop();
    await waitForDials(2);
    for (let i = 0; i < 200; i++) {
      if (client._peerMissingSince === null) {
        break;
      }
      await realSleep(0.005);
    }
    expect(client._peerMissingSince).toBeNull();
    expect(client._redialAttempt).toBe(0);

    run.cancel();
    await gatherSettled(run);
  });

  test("test_a_redial_presents_a_fresh_publisher_and_replays_the_log", async () => {
    const first = new FakeSession();
    const second = new FakeSession();
    script.splice(0, script.length, first, second);
    const client = makeClient();
    peerLeavesAfter(client, 2);
    client.openAudioTrack(24000);
    client.publishTranscript({ type: "a" });
    client.publishTranscript({ type: "b" });
    const oldOrigin = client._publishOrigin;
    const oldStream = client._transcriptOut;
    const oldAudio = client._audioOut;

    const run = createTask(() => client._run());
    await waitForDials(1);
    expect(client._publishOrigin).toBe(oldOrigin);
    first.drop();
    await waitFor(run, 2);

    expect(client._publishOrigin).not.toBe(oldOrigin);
    expect(oldStream.finish).toHaveBeenCalledTimes(1);
    expect(oldAudio.finish).toHaveBeenCalled();
    const newStream = client._transcriptOut;
    expect(newStream).not.toBe(oldStream);
    expect(newStream.append.mock.calls.map((call: Any[]) => call[0].seq)).toEqual([0, 1]);
    expect(newStream.append.mock.calls[1][0].type).toBe("b");
    expect(client._audioOut).not.toBe(oldAudio);
    expect(client._publishBroadcast.encodeAudio).toHaveBeenCalledTimes(1);
  });

  test("test_peer_tracks_ending_without_goodbye_redial_and_the_peer_comes_back", async () => {
    script.splice(0, script.length, new FakeSession(), new FakeSession());
    const client = makeClient();
    peerTracksEndWithoutGoodbye(client, true);
    await waitFor(() => client._run(), 2);

    const cb = client._callbacks;
    expect(dials).toEqual([URL, URL]);
    expect(cb.onConnected).toHaveBeenCalledTimes(2);
    expect(cb.onClientConnected).toHaveBeenCalledTimes(1);
    expect(cb.onClientDisconnected).toHaveBeenCalledTimes(1);
    expect(cb.onError).not.toHaveBeenCalled();
  });

  test("test_peer_tracks_ending_without_goodbye_and_no_return_report_the_peer_gone", async () => {
    script.splice(0, script.length, new FakeSession(), new FakeSession());
    const client = makeClient();
    peerTracksEndWithoutGoodbye(client, false);
    await waitFor(() => client._run(), 2);

    const cb = client._callbacks;
    expect(dials).toEqual([URL, URL]);
    expect(cb.onConnected).toHaveBeenCalledTimes(2);
    expect(cb.onClientDisconnected).toHaveBeenCalledTimes(1);
    expect(cb.onError).not.toHaveBeenCalled();
    expect(cb.onDisconnected).toHaveBeenCalledTimes(2);
  });

  test("test_a_pump_fault_on_a_live_session_ends_the_transport", async () => {
    script.splice(0, script.length, new FakeSession(), new FakeSession());
    const client = makeClient();
    const boom = new Error("decode failed");

    client._consumePeer = async (_origin: unknown) => {
      await client._onPeerAvailable();
      await client._onPeerData();
      throw boom;
    };
    await waitFor(() => client._run(), 2);

    const cb = client._callbacks;
    expect(dials).toEqual([URL]);
    expect(cb.onClientDisconnected).toHaveBeenCalledTimes(1);
    expect(cb.onError).toHaveBeenCalledTimes(1);
    const [, exc, , permanent] = cb.onError.mock.calls[0];
    expect(exc).toBe(boom);
    expect(permanent).toBe(false);
  });

  test("test_a_subscribe_failure_on_a_live_session_is_redialed", async () => {
    const first = new FakeSession();
    const second = new FakeSession();
    script.splice(0, script.length, first, second);
    const client = makeClient();
    let seen = 0;

    client._consumePeer = async (_origin: unknown) => {
      seen += 1;
      await client._onPeerAvailable();
      await client._onPeerData();
      if (seen === 1) {
        throw new MoqErr.Audio("moq: internal error");
      }
      client._peerGoodbye = true;
      return true;
    };
    await waitFor(() => client._run(), 2);

    const cb = client._callbacks;
    expect(dials).toEqual([URL, URL]);
    expect(cb.onError).not.toHaveBeenCalled();
    // The peer never left: its tracks were served again on the new session.
    expect(cb.onConnected).toHaveBeenCalledTimes(2);
    expect(cb.onClientConnected).toHaveBeenCalledTimes(1);
    expect(cb.onClientDisconnected).toHaveBeenCalledTimes(1);
  });

  test("test_a_subscribe_failure_that_never_clears_ends_the_window", async () => {
    script.splice(0, script.length, ...Array.from({ length: 1000 }, () => new FakeSession()));
    const client = makeClient({ connectionTimeout: 0.05 });

    client._consumePeer = async (_origin: unknown) => {
      await client._onPeerAvailable();
      throw new MoqErr.Audio("moq: internal error");
    };
    await waitFor(() => client._run(), 2);

    const cb = client._callbacks;
    expect(dials.length).toBeGreaterThan(1);
    expect(dials.length).toBeLessThan(1000);
    expect(cb.onClientDisconnected).toHaveBeenCalledTimes(1);
    const [, exc, category, permanent] = cb.onError.mock.calls.at(-1);
    expect(exc).toBeInstanceOf(ConnectionError);
    expect((exc as Error).cause).toBeInstanceOf(MoqErr.Audio);
    expect(category).toBe(ErrorCategory.CONNECTIVITY);
    expect(permanent).toBe(true);
  });

  test("test_a_consumer_failure_as_the_session_closes_is_redialed", async () => {
    const first = new FakeSession();
    const second = new FakeSession();
    script.splice(0, script.length, first, second);
    const client = makeClient();
    let seen = 0;

    client._consumePeer = async (_origin: unknown) => {
      seen += 1;
      await client._onPeerAvailable();
      await client._onPeerData();
      if (seen === 1) {
        first.drop();
        throw new Error("connection lost");
      }
      client._peerGoodbye = true;
      return true;
    };
    await waitFor(() => client._run(), 2);

    expect(dials).toEqual([URL, URL]);
    expect(client._callbacks.onError).not.toHaveBeenCalled();
  });

  test("test_records_published_during_a_replay_keep_their_order", async () => {
    const client = makeClient();
    for (let i = 0; i < 5; i++) {
      client.publishTranscript({ type: `r${i}` });
    }

    patchTuning({ _TRANSCRIPT_REPLAY_SLICE: 2 });
    const rebuild = createTask(() => client._rebuildPublishSide());
    await realSleep(0);
    expect(client._transcriptReplaying).toBe(true);
    client.publishTranscript({ type: "late" });
    await waitFor(rebuild, 2);

    expect(client._transcriptReplaying).toBe(false);
    const appended = client._transcriptOut.append.mock.calls.map((call: Any[]) => call[0]);
    expect(appended.map((r: Any) => r.seq)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(appended.at(-1).type).toBe("late");
  });

  test("test_a_peer_that_leaves_ends_the_loop_without_redialing", async () => {
    script.splice(0, script.length, new FakeSession());
    const client = makeClient();
    peerLeavesAfter(client, 1);
    await waitFor(() => client._run(), 2);

    const cb = client._callbacks;
    expect(dials).toEqual([URL]);
    expect(cb.onConnected).toHaveBeenCalledTimes(1);
    expect(cb.onClientDisconnected).toHaveBeenCalledTimes(1);
    expect(cb.onError).not.toHaveBeenCalled();
  });
});

/** Stands in for a `JsonStreamConsumer`: yields scripted records, then ends. */
class FakeJsonStream {
  #records: unknown[];

  constructor(records: unknown[]) {
    this.#records = [...records];
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return {
      next: async () => {
        if (this.#records.length === 0) {
          return { done: true, value: undefined };
        }
        return { done: false, value: this.#records.shift() };
      },
    };
  }

  cancel(): void {}
}

/**
 * Stands in for `AnnouncedBroadcast`: resolves to a broadcast token at once, or
 * never when `broadcast` is `null`.
 */
class FakeAnnounced {
  #broadcast: unknown;

  constructor(broadcast: unknown) {
    this.#broadcast = broadcast;
  }

  async available(): Promise<unknown> {
    if (this.#broadcast === null) {
      await new AsyncioEvent().wait();
    }
    return this.#broadcast;
  }

  cancel(): void {}
}

describe("TestConsumePeer", () => {
  beforeEach(() => {
    patchTuning({ _PEER_DATA_GRACE_S: 0.05 });
  });

  function makeClient(options: MOQParamsOptions = {}): Any {
    const [client] = clientWithFakeMoq(audioParams(options));
    const c = client as Any;
    c._taskManager = new TaskManager();
    return c;
  }

  /**
   * An origin whose announcements resolve to each broadcast in turn; `null`
   * never resolves. The last one repeats.
   */
  function makeOrigin(...broadcasts: unknown[]): Any {
    const queue = broadcasts.length > 0 ? [...broadcasts] : ["peer-broadcast"];
    return {
      consume: mock(() => ({
        announcedBroadcast: (_path: string) => {
          const broadcast = queue.length > 1 ? queue.shift() : queue[0];
          return new FakeAnnounced(broadcast);
        },
      })),
    };
  }

  /**
   * Script `_forwardPeerTracks`: `data` delivers then ends, `silent` delivers
   * nothing and never ends, `goodbye` delivers the marker then ends.
   */
  function tracks(client: Any, outcomes: string[]): string[] {
    const calls: string[] = [];

    client._forwardPeerTracks = async (_broadcast: unknown) => {
      const outcome = outcomes[calls.length] as string;
      calls.push(outcome);
      if (outcome === "silent") {
        // Like a real pump: it ends only when its moq consumer is
        // cancelled, which is what the watchdog does.
        const ended = new AsyncioEvent();
        const consumer = { cancel: mock(() => ended.set()) };
        client._activeConsumers.push(consumer);
        await ended.wait();
        return;
      }
      await client._onPeerData();
      if (outcome === "goodbye") {
        client._peerGoodbye = true;
      }
    };
    return calls;
  }

  test("test_tracks_ending_twice_without_goodbye_drop_the_session", async () => {
    const client = makeClient();
    const calls = tracks(client, ["data", "data"]);
    const gone = await waitFor(() => client._consumePeer(makeOrigin()), 2);
    expect(calls).toEqual(["data", "data"]);
    expect(gone).toBe(false);
    expect(client._callbacks.onClientConnected).toHaveBeenCalledTimes(1);
  });

  test("test_a_peer_that_redialed_carries_on_after_one_more_subscription", async () => {
    const client = makeClient();
    const calls = tracks(client, ["data", "goodbye"]);
    const gone = await waitFor(() => client._consumePeer(makeOrigin()), 2);
    expect(calls).toEqual(["data", "goodbye"]);
    expect(gone).toBe(true);
  });

  test("test_goodbye_ends_without_another_subscription", async () => {
    const client = makeClient();
    const calls = tracks(client, ["goodbye", "data"]);
    const gone = await waitFor(() => client._consumePeer(makeOrigin()), 2);
    expect(calls).toEqual(["goodbye"]);
    expect(gone).toBe(true);
  });

  test("test_a_peer_that_does_not_reappear_is_gone", async () => {
    const client = makeClient({ connectionTimeout: 0.05 });
    const calls = tracks(client, ["data"]);
    const gone = await waitFor(() => client._consumePeer(makeOrigin("peer-broadcast", null)), 2);
    expect(calls).toEqual(["data"]);
    expect(gone).toBe(true);
  });

  test("test_a_silent_subscription_is_given_up_on", async () => {
    const client = makeClient();
    const calls = tracks(client, ["data", "silent"]);
    const gone = await waitFor(() => client._consumePeer(makeOrigin()), 2);
    expect(calls).toEqual(["data", "silent"]);
    expect(gone).toBe(false);
    expect(client._peerDataSeen).toBe(false);
  });

  test("test_the_subscription_a_peer_joins_on_has_no_watchdog", async () => {
    const flags: boolean[] = [];
    let client = makeClient();
    let real = client._forwardPeer.bind(client);

    const spy = async (broadcast: unknown, watchdog: boolean) => {
      flags.push(watchdog);
      return await real(broadcast, watchdog);
    };

    client._forwardPeer = spy;
    tracks(client, ["data", "goodbye"]);
    await waitFor(() => client._consumePeer(makeOrigin()), 2);
    expect(flags).toEqual([false, true]);

    // A redialed session, for a peer seen before the outage.
    flags.length = 0;
    client = makeClient();
    client._peerConnected = true;
    client._peerMissingSince = monotonic();
    real = client._forwardPeer.bind(client);
    client._forwardPeer = spy;
    tracks(client, ["goodbye"]);
    await waitFor(() => client._consumePeer(makeOrigin()), 2);
    expect(flags).toEqual([true]);
  });

  test("test_a_peer_joining_after_failed_dials_has_no_watchdog", async () => {
    const flags: boolean[] = [];
    const client = makeClient();
    client._peerMissingSince = monotonic();
    client._redialAttempt = 2;
    const real = client._forwardPeer.bind(client);

    client._forwardPeer = async (broadcast: unknown, watchdog: boolean) => {
      flags.push(watchdog);
      return await real(broadcast, watchdog);
    };
    tracks(client, ["goodbye"]);
    await waitFor(() => client._consumePeer(makeOrigin()), 2);
    expect(flags).toEqual([false]);
  });

  test("test_a_join_stops_the_count_and_an_announcement_in_an_outage_does_not", async () => {
    const client = makeClient();
    client._peerMissingSince = monotonic();
    await client._onPeerAvailable();
    expect(client._peerMissingSince).toBeNull();

    const started = monotonic();
    client._peerMissingSince = started;
    await client._onPeerAvailable();
    expect(client._peerMissingSince).toBe(started);
    await client._onPeerData();
    expect(client._peerMissingSince).toBeNull();
  });

  test("test_the_wait_for_the_peer_gets_what_is_left_of_the_count", async () => {
    const client = makeClient({ connectionTimeout: 30 });
    client._peerConnected = true;
    client._peerMissingSince = monotonic() - 29.95;
    const gone = await waitFor(() => client._consumePeer(makeOrigin(null)), 2);
    expect(gone).toBe(true);
  });

  test("test_a_pump_failure_propagates", async () => {
    const client = makeClient();
    const boom = new Error("decode failed");

    client._forwardPeerTracks = async (_broadcast: unknown) => {
      await client._onPeerData();
      throw boom;
    };
    await expect(waitFor(() => client._consumePeer(makeOrigin()), 2)).rejects.toBe(boom);
  });

  test("test_cancelling_a_watched_subscription_leaves_no_task_behind", async () => {
    const client = makeClient();
    client._peerConnected = true;
    tracks(client, ["silent"]);
    patchTuning({ _PEER_DATA_GRACE_S: 30 });
    const consume = createTask(() => client._consumePeer(makeOrigin()));
    for (let i = 0; i < 200; i++) {
      if (client._peerDataEvent !== null) {
        break;
      }
      await realSleep(0.005);
    }
    await realSleep(0.01);
    consume.cancel();
    await gatherSettled(consume);

    await realSleep(0);
    expect(client._taskManager.currentTasks().map((t: Any) => t.getName())).toEqual([]);
  });

  test("test_serve_mode_takes_the_tracks_ending_at_face_value", async () => {
    const client = makeClient({ serve: true });
    const calls = tracks(client, ["data", "data"]);
    const gone = await waitFor(() => client._consumePeer(makeOrigin()), 2);
    expect(calls).toEqual(["data"]);
    expect(gone).toBe(true);
  });
});

describe("TestPeerGoodbye", () => {
  test("test_marker_sets_goodbye_and_is_not_forwarded", async () => {
    const [client] = clientWithFakeMoq();
    const c = client as Any;
    const peerBroadcast = {
      subscribeJsonStream: mock(
        async () =>
          new FakeJsonStream([
            { label: "rtvi-ai", type: "client-ready", seq: 0, epoch: "e" },
            { label: "moq-transport", type: "session-ending", seq: 1, epoch: "e" },
          ]),
      ),
    };

    await c._forwardPeerTranscript(peerBroadcast);

    expect(c._callbacks.onMessageReceived).toHaveBeenCalledTimes(1);
    expect(c._callbacks.onMessageReceived).toHaveBeenCalledWith({
      label: "rtvi-ai",
      type: "client-ready",
    });
    expect(c._peerGoodbye).toBe(true);
  });

  test("test_tracks_ending_without_the_marker_leave_goodbye_unset", async () => {
    const [client] = clientWithFakeMoq();
    const c = client as Any;
    const peerBroadcast = {
      subscribeJsonStream: mock(
        async () => new FakeJsonStream([{ label: "rtvi-ai", type: "client-ready" }]),
      ),
    };

    await c._forwardPeerTranscript(peerBroadcast);

    expect(c._peerGoodbye).toBe(false);
  });
});

/** Stands in for a catalog subscription: yields scripted catalogs, then ends. */
class FakeCatalogs extends FakeJsonStream {}

function opusCatalog(): unknown {
  return {
    audio: { mic: { codec: "opus", channelCount: 1, sampleRate: 48000 } },
    video: {},
  };
}

describe("TestSubscribeRefusedAsPeerGone", () => {
  const DROPPED = protocolError(ErrorScope.STREAM, 13, ProtocolKind.NOT_FOUND, "dropped");

  test("test_a_refused_catalog_subscribe_ends_the_audio_pump", async () => {
    const [client] = clientWithFakeMoq();
    const peerBroadcast = {
      subscribeCatalog: mock(async () => {
        throw DROPPED;
      }),
      decodeAudio: mock(async () => ({})),
    };
    await (client as Any)._forwardPeerAudio(peerBroadcast);
    expect(peerBroadcast.decodeAudio).not.toHaveBeenCalled();
  });

  test("test_a_refused_audio_subscribe_ends_the_audio_pump", async () => {
    const [client] = clientWithFakeMoq();
    const peerBroadcast = {
      subscribeCatalog: mock(async () => new FakeCatalogs([opusCatalog()])),
      decodeAudio: mock(async () => {
        throw DROPPED;
      }),
    };
    await (client as Any)._forwardPeerAudio(peerBroadcast);
    expect(peerBroadcast.decodeAudio).toHaveBeenCalledTimes(1);
  });

  test("test_a_refused_transcript_subscribe_ends_the_transcript_pump", async () => {
    const [client] = clientWithFakeMoq();
    const peerBroadcast = {
      subscribeJsonStream: mock(async () => {
        throw DROPPED;
      }),
    };
    await (client as Any)._forwardPeerTranscript(peerBroadcast);
    expect((client as Any)._callbacks.onMessageReceived).not.toHaveBeenCalled();
  });

  test("test_any_other_subscribe_error_still_propagates", async () => {
    const [client] = clientWithFakeMoq();
    const boom = protocolError(ErrorScope.STREAM, 50, ProtocolKind.UNKNOWN, "boom");
    const peerBroadcast = {
      subscribeCatalog: mock(async () => {
        throw boom;
      }),
    };
    await expect((client as Any)._forwardPeerAudio(peerBroadcast)).rejects.toBeInstanceOf(
      MoqErr.Protocol,
    );
  });

  test("test_the_session_is_dropped_for_a_fresh_one_rather_than_failed", async () => {
    const [client] = clientWithFakeMoq();
    const c = client as Any;
    c._taskManager = new TaskManager();
    c._peerConnected = true;
    const peerBroadcast = {
      subscribeCatalog: mock(async () => {
        throw DROPPED;
      }),
      subscribeJsonStream: mock(async () => {
        throw DROPPED;
      }),
    };
    const origin = {
      consume: mock(() => ({
        announcedBroadcast: (_path: string) => new FakeAnnounced(peerBroadcast),
      })),
    };
    patchTuning({ _PEER_DATA_GRACE_S: 0.05 });
    const gone = await waitFor(() => c._consumePeer(origin), 2);
    expect(gone).toBe(false);
    expect(peerBroadcast.subscribeJsonStream).toHaveBeenCalledTimes(1);
    expect(c._callbacks.onError).not.toHaveBeenCalled();
  });
});

/** Stands in for a track consumer: yields scripted items, then raises `error`. */
class FakeTrackEndingWith {
  #items: unknown[];
  #error: Error;

  constructor(items: unknown[], error: Error) {
    this.#items = [...items];
    this.#error = error;
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return {
      next: async () => {
        if (this.#items.length === 0) {
          throw this.#error;
        }
        return { done: false, value: this.#items.shift() };
      },
    };
  }

  cancel(): void {}
}

describe("TestTrackCancelledAsPeerGone", () => {
  test("test_cancelled_audio_ends_the_audio_pump", async () => {
    const [client] = clientWithFakeMoq();
    const c = client as Any;
    const peerBroadcast = {
      subscribeCatalog: mock(async () => new FakeCatalogs([opusCatalog()])),
      decodeAudio: mock(
        async () =>
          new FakeTrackEndingWith(
            [{ data: new Uint8Array(320).fill(1) }],
            new MoqErr.Audio("moq: cancelled"),
          ),
      ),
    };
    await c._forwardPeerAudio(peerBroadcast);
    expect(c._callbacks.onAudioReceived).toHaveBeenCalledTimes(1);
  });

  test("test_the_peer_is_followed_to_its_fresh_broadcast", async () => {
    const [client] = clientWithFakeMoq();
    const c = client as Any;
    c._taskManager = new TaskManager();
    c._peerConnected = true;
    const first = {
      subscribeCatalog: mock(async () => new FakeCatalogs([opusCatalog()])),
      decodeAudio: mock(
        async () =>
          new FakeTrackEndingWith(
            [{ data: new Uint8Array(320).fill(1) }],
            new MoqErr.Audio("moq: cancelled"),
          ),
      ),
      subscribeJsonStream: mock(
        async () =>
          new FakeTrackEndingWith(
            [{ label: "rtvi-ai", type: "client-ready", seq: 0, epoch: "e1" }],
            RELAY_CANCEL,
          ),
      ),
    };
    const fresh = {
      subscribeCatalog: mock(async () => new FakeCatalogs([])),
      subscribeJsonStream: mock(
        async () =>
          new FakeJsonStream([
            { label: "rtvi-ai", type: "client-message", seq: 0, epoch: "e2" },
            { label: "moq-transport", type: "session-ending", seq: 1, epoch: "e2" },
          ]),
      ),
    };
    const broadcasts = [first, fresh];
    const origin = {
      consume: mock(() => ({
        announcedBroadcast: (_path: string) => new FakeAnnounced(broadcasts.shift()),
      })),
    };
    const gone = await waitFor(() => c._consumePeer(origin), 2);
    expect(gone).toBe(true);
    expect(c._peerGoodbye).toBe(true);
    expect(fresh.subscribeJsonStream).toHaveBeenCalledTimes(1);
    expect(c._callbacks.onAudioReceived).toHaveBeenCalledTimes(1);
    expect(c._callbacks.onMessageReceived).toHaveBeenCalledTimes(2);
    expect(c._callbacks.onError).not.toHaveBeenCalled();
  });
});

describe("TestIsUnauthorized", () => {
  test("test_http_refusals_count", () => {
    expect(_isUnauthorized(moq, new MoqErr.Unauthorized())).toBe(true);
    expect(_isUnauthorized(moq, new MoqErr.Forbidden())).toBe(true);
  });

  test("test_unauthorized_session_close_counts", () => {
    expect(_isUnauthorized(moq, UNAUTHORIZED_CLOSE)).toBe(true);
  });

  test("test_other_closes_do_not", () => {
    for (const [kind, code, message] of [
      [ProtocolKind.PROTOCOL_VIOLATION, 3, "transport"],
      [ProtocolKind.CANCEL, 0, "remote err"],
      [ProtocolKind.SESSION_CLOSED, 9, "closed"],
    ] as const) {
      expect(_isUnauthorized(moq, protocolError(ErrorScope.SESSION, code, kind, message))).toBe(
        false,
      );
    }
  });

  test("test_a_0_14_relay_refusal_counts", () => {
    const error = protocolError(
      ErrorScope.SESSION,
      6,
      ProtocolKind.KEY_VALUE_FORMATTING,
      "key-value formatting error",
    );
    expect(_isUnauthorized(moq, error)).toBe(true);
  });

  test("test_a_stream_scope_code_6_does_not", () => {
    const error = protocolError(ErrorScope.STREAM, 6, ProtocolKind.UNKNOWN, "reset");
    expect(_isUnauthorized(moq, error)).toBe(false);
  });

  test("test_non_moq_errors_do_not", () => {
    expect(_isUnauthorized(moq, new ConnectionError("unauthorized"))).toBe(false);
  });
});

// ----------------------------------------------------------------------
// Errors reach the pipeline
// ----------------------------------------------------------------------

describe("TestErrorsReachThePipeline", () => {
  function makeTransport(): Any {
    const transport = new MOQTransport(new MOQParams({ audioInEnabled: true }), {
      host: "localhost",
      port: 4080,
      moq: makeBinding(),
    }) as Any;
    transport.input();
    transport._input.pushError = mock(async () => {});
    return transport;
  }

  test("test_error_is_pushed_from_the_input_transport", async () => {
    const transport = makeTransport();
    const seen: [string, unknown][] = [];
    const fired = new AsyncioEvent();

    transport.eventHandler(
      "on_error",
      async (_transport: unknown, message: string, exception: unknown) => {
        seen.push([message, exception]);
        fired.set();
      },
    );

    const exc = new MoqErr.Unauthorized();
    await transport._onError("401", exc, ErrorCategory.AUTHENTICATION, false);

    // Event handlers run in a background task.
    await waitFor(() => fired.wait(), 1);
    expect(seen).toEqual([["401", exc]]);
    expect(transport._input.pushError).toHaveBeenCalledTimes(1);
    expect(transport._input.pushError).toHaveBeenCalledWith("401", {
      exception: exc,
      category: ErrorCategory.AUTHENTICATION,
      forceTreatAsPermanent: false,
    });
  });

  test("test_permanence_is_forwarded", async () => {
    const transport = makeTransport();
    const exc = new ConnectionError("gave up");
    await transport._onError("gave up", exc, ErrorCategory.CONNECTIVITY, true);
    expect(transport._input.pushError).toHaveBeenCalledTimes(1);
    expect(transport._input.pushError).toHaveBeenCalledWith("gave up", {
      exception: exc,
      category: ErrorCategory.CONNECTIVITY,
      forceTreatAsPermanent: true,
    });
  });
});
