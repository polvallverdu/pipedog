// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_sip_connection.py

/** Tests for the SIP connection layer. */

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  Event as AsyncEvent,
  CancelledError,
  createTask,
  gather,
  gatherSettled,
  sleep,
  TimeoutError,
  waitFor,
} from "@pipedog/asyncio";
import {
  BaresipError,
  baresipLogger,
  CallBusy,
  CallFailed,
  CloseCause,
  Config,
  Event,
  Runtime,
  UserAgent,
} from "../src/baresip.ts";
import { _SharedRuntime, _setSharedRuntime, SIPConnection } from "../src/connection.ts";
import { SIPMediaEncryption } from "../src/media_encryption.ts";

// Tests reach protected members, like Python's `_x`.
type Any = any;

const EVENT_TIMEOUT = 2.0;

function makeFakeCall(
  handle: number = 0x1,
  peer = "sip:2002@example.com",
  headers: Any = null,
): Any {
  const call: Any = {};
  call.handle = handle;
  call.peer = peer;
  call.callId = "abc123";
  call.headers = headers ?? {};
  call.state = "outgoing";
  call.finalStats = null;
  call.closeCause = null;
  call.answer = mock(async (..._args: unknown[]) => {});
  call.reject = mock(async (..._args: unknown[]) => {});
  call.hangup = mock(async (..._args: unknown[]) => {});
  call.setHangupHeaders = mock(async (..._args: unknown[]) => {});
  call.waitEstablished = mock(async (..._args: unknown[]) => {});
  call.sendDtmf = mock(async (..._args: unknown[]) => {});
  call.hold = mock(async () => {});
  call.resume = mock(async () => {});
  call.transfer = mock(async (..._args: unknown[]) => {});
  call.attendedTransfer = mock(async (..._args: unknown[]) => {});
  call.listeners = [];
  call.on = mock((listener: unknown) => {
    call.listeners.push(listener);
  });
  call.off = mock((_listener: unknown) => {});
  call.onDtmf = mock((_listener: unknown) => {});
  call.offDtmf = mock((_listener: unknown) => {});
  call.onInfo = mock((_listener: unknown) => {});
  call.offInfo = mock((_listener: unknown) => {});
  call.onAudioWarning = mock((_listener: unknown) => {});
  call.offAudioWarning = mock((_listener: unknown) => {});
  return call;
}

function makeFakeUa(): Any {
  const ua: Any = {};
  ua.register = mock(async () => {});
  ua.unregister = mock(async (..._args: unknown[]) => {});
  ua.dial = mock(async (..._args: unknown[]): Promise<Any> => null);
  ua.incomingCallbacks = [];
  ua.onIncoming = mock((callback: unknown) => {
    ua.incomingCallbacks.push(callback);
  });
  return ua;
}

/** A fresh shared runtime plus mocked binding entry points. */
class Env {
  runtimeStart: Any;
  runtimeClose: Any;
  ua: Any;
  userAgentCreate: Any;

  constructor() {
    this.runtimeStart = spyOn(Runtime.prototype, "start").mockImplementation(
      async (_config: Config) => {},
    );
    this.runtimeClose = spyOn(Runtime.prototype, "close").mockImplementation(async () => {});
    this.ua = makeFakeUa();
    this.userAgentCreate = spyOn(UserAgent, "create").mockImplementation(async () => this.ua);
    _setSharedRuntime(new _SharedRuntime());
  }

  /** The runtime is constructed and started together, so starts count constructions. */
  get runtimeConstructions(): number {
    return this.runtimeStart.mock.calls.length;
  }
}

let env: Env;

beforeEach(() => {
  env = new Env();
});

afterEach(() => {
  mock.restore();
});

function makeConnection(kwargs: Record<string, unknown> = {}): Any {
  const args = { user: "1001", domain: "example.com", password: "secret", ...kwargs };
  return new SIPConnection(args as Any);
}

/** Collect an event's payloads and an asyncio.Event set on arrival. */
function capture(connection: Any, eventName: string): [Any[], AsyncEvent] {
  const payloads: Any[] = [];
  const arrived = new AsyncEvent();

  connection.eventHandler(eventName, async (_connection: unknown, ...args: unknown[]) => {
    payloads.push(args.length ? args[0] : null);
    arrived.set();
  });

  return [payloads, arrived];
}

const startConfig = (): Config => env.runtimeStart.mock.calls[0][0];

/** `StackEvent(event=..., call=..., text=...)` */
const stackEvent = (event: string, call: unknown, text: string | null = null): Any => ({
  event,
  call,
  text,
});

/** Dial and report the far end's answer; returns the fake call. */
async function answeredOutboundCall(connection: Any): Promise<Any> {
  const call = makeFakeCall();
  env.ua.dial.mockImplementation(async () => call);
  await connection.dial("sip:9196@example.com");
  call.listeners[0](stackEvent(Event.CALL_ANSWERED, call.handle));
  return call;
}

describe("test_sip_connection", () => {
  test("test_connect_registers_and_emits_registered", async () => {
    const connection = makeConnection();
    const [payloads, arrived] = capture(connection, "registered");

    await connection.connect();

    expect(env.runtimeStart).toHaveBeenCalledTimes(1);
    expect(env.ua.register).toHaveBeenCalledTimes(1);
    await waitFor(() => arrived.wait(), EVENT_TIMEOUT);
    expect(payloads).toEqual(["sip:1001@example.com"]);
    expect(connection.isConnected).toBeTruthy();
  });

  test("test_rtp_timeout_defaults_to_thirty_seconds", async () => {
    const connection = makeConnection();

    await connection.connect();

    expect(env.runtimeStart.mock.calls[0]).toHaveLength(1);
    expect(startConfig().rtpTimeout).toBe(30);
  });

  test("test_runtime_starts_with_config_object", async () => {
    // The object form is load-bearing: expose_headers and instance_id are
    // applied by Runtime.start() only when it receives a Config — rendered
    // text silently drops them.
    const connection = makeConnection({
      netInterface: "127.0.0.1",
      exposeHeaders: ["X-Case"],
      rtpTimeout: 30,
      instanceId: "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0",
    });

    await connection.connect();

    const config = startConfig();
    expect(env.runtimeStart.mock.calls[0]).toHaveLength(1);
    expect(config).toBeInstanceOf(Config);
    expect(config.netInterface).toBe("127.0.0.1");
    expect(config.exposeHeaders).toEqual(["X-Case"]);
    expect(config.rtpTimeout).toBe(30);
    expect(config.instanceId).toBe("0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0");
  });

  test("test_debug_logging_settings_reach_config", async () => {
    const connection = makeConnection({ nativeLogLevel: "debug", sipTrace: true });

    await connection.connect();

    const config = startConfig();
    expect(config.nativeLogLevel).toBe("debug");
    expect(config.sipTrace).toBe(true);
    // The stdlib gate must open far enough for the DEBUG-level SIP trace.
    expect(baresipLogger.level).toBe(10);
  });

  test("test_jitter_buffer_renders_into_config", async () => {
    const connection = makeConnection({ jitterBufferMode: "adaptive", jitterBufferMs: [20, 100] });

    await connection.connect();

    expect(startConfig().extraConfigText).toBe(
      "audio_jitter_buffer_type adaptive\naudio_jitter_buffer_ms 20-100\n",
    );
  });

  test("test_jitter_buffer_off_renders_the_type_alone", async () => {
    const connection = makeConnection({ jitterBufferMode: "off" });

    await connection.connect();

    expect(startConfig().extraConfigText).toBe("audio_jitter_buffer_type off\n");
  });

  test("test_jitter_buffer_unset_renders_the_transport_default", async () => {
    // Unset means the transport's own default, rendered explicitly — not the
    // stack's compiled setting, which is 60 ms deeper.
    const connection = makeConnection();

    await connection.connect();

    expect(connection._settings.jitterBufferMode).toBe("fixed");
    expect(connection._settings.jitterBufferMs).toEqual([40, 60]);
    expect(startConfig().extraConfigText).toBe(
      "audio_jitter_buffer_type fixed\naudio_jitter_buffer_ms 40-60\n",
    );
  });

  test("test_stack_default_is_reachable_explicitly", async () => {
    const connection = makeConnection({ jitterBufferMs: [100, 200] });

    await connection.connect();

    expect(startConfig().extraConfigText).toBe(
      "audio_jitter_buffer_type fixed\naudio_jitter_buffer_ms 100-200\n",
    );
  });

  test("test_jitter_buffer_range_alone_means_fixed", () => {
    const connection = makeConnection({ jitterBufferMs: [40, 60] });

    expect(connection._settings.jitterBufferMode).toBe("fixed");
    expect(connection._settings.jitterBufferMs).toEqual([40, 60]);
  });

  const inconsistentJitterBuffers: Array<[string, Record<string, unknown>]> = [
    ["a range is required", { jitterBufferMode: "fixed" }],
    ["off with a range", { jitterBufferMode: "off", jitterBufferMs: [20, 40] }],
    ["unknown mode", { jitterBufferMode: "sometimes", jitterBufferMs: [20, 40] }],
    ["min must not exceed max", { jitterBufferMs: [60, 40] }],
    ["zero min", { jitterBufferMs: [0, 40] }],
    ["one value", { jitterBufferMs: [20] }],
  ];
  for (const [label, kwargs] of inconsistentJitterBuffers) {
    test(`test_jitter_buffer_rejects_inconsistent_arguments[${label}]`, () => {
      expect(() => makeConnection(kwargs)).toThrow(Error);
    });
  }

  test("test_conflicting_jitter_buffers_raise", async () => {
    // The buffer belongs to the process-wide stack, like net_interface.
    const first = makeConnection({ jitterBufferMs: [40, 60] });
    const second = makeConnection({ user: "1002", jitterBufferMs: [20, 40] });

    await first.connect();
    await expect(second.connect()).rejects.toThrow(Error);
  });

  test("test_sip_port_renders_into_config", async () => {
    const connection = makeConnection({ regInterval: 0, sipPort: 5060 });

    await connection.connect();

    expect(startConfig().extraConfigText).toBe(
      "sip_listen 0.0.0.0:5060\naudio_jitter_buffer_type fixed\naudio_jitter_buffer_ms 40-60\n",
    );
  });

  for (const port of [1, 5060, 65535]) {
    test(`test_sip_port_accepts_valid_ports[${port}]`, () => {
      const connection = makeConnection({ sipPort: port });

      expect(connection._settings.sipPort).toBe(port);
    });
  }

  for (const port of [0, -1, 65536, "5060", true]) {
    test(`test_sip_port_rejects_invalid_values[${String(port)}]`, () => {
      expect(() => makeConnection({ sipPort: port })).toThrow(Error);
    });
  }

  // DIVERGENCE: JavaScript has one number type, so Python's float 5060.0 and the int 5060 are the
  // same value here and cannot be told apart.
  test.skip("test_sip_port_rejects_invalid_values[5060.0]", () => {});

  test("test_conflicting_sip_port_raise", async () => {
    // One stack per process owns the listen socket.
    const first = makeConnection({ regInterval: 0, sipPort: 5060 });
    const second = makeConnection({ user: "1002", regInterval: 0, sipPort: 5070 });

    await first.connect();
    await expect(second.connect()).rejects.toThrow(Error);
  });

  test("test_extra_config_unset_leaves_the_config_text_as_before", async () => {
    const connection = makeConnection({ sipPort: 5060 });

    await connection.connect();

    expect(startConfig().extraConfigText).toBe(
      "sip_listen 0.0.0.0:5060\naudio_jitter_buffer_type fixed\naudio_jitter_buffer_ms 40-60\n",
    );
  });

  test("test_extra_config_lines_follow_the_transports_own", async () => {
    const connection = makeConnection({
      sipPort: 5060,
      extraConfig: ["sip_verify_server no", "rtp_ports 20000-20100"],
    });

    await connection.connect();

    expect(startConfig().extraConfigText).toBe(
      "sip_listen 0.0.0.0:5060\naudio_jitter_buffer_type fixed\naudio_jitter_buffer_ms 40-60\n" +
        "sip_verify_server no\nrtp_ports 20000-20100\n",
    );
  });

  const malformedExtraConfigs: Array<[string, unknown]> = [
    ["bare string", "sip_verify_server no"],
    ["empty line", [""]],
    ["line break", ["a b\nc d"]],
    ["NUL", ["a\x00b"]],
    ["not a string", [5]],
  ];
  for (const [label, extraConfig] of malformedExtraConfigs) {
    test(`test_extra_config_rejects_malformed_values[${label}]`, () => {
      expect(() => makeConnection({ extraConfig })).toThrow(/extra_config/);
    });
  }

  test("test_conflicting_extra_config_raises", async () => {
    const first = makeConnection();
    await first.connect();

    const second = makeConnection({ user: "1002", extraConfig: ["sip_verify_server no"] });
    await expect(second.connect()).rejects.toThrow(/extra_config/);
  });

  test("test_extra_params_render_into_the_account_aor", () => {
    const connection = makeConnection({
      extraParams: ["medianat=ice", "stunserver=stun:stun.example.com:3478"],
    });

    expect(connection._account.extraParams).toEqual([
      "medianat=ice",
      "stunserver=stun:stun.example.com:3478",
    ]);
    const aor = connection._account.aor();
    expect(aor).toContain("medianat=ice");
    expect(aor).toContain("stunserver=stun:stun.example.com:3478");
  });

  test("test_media_encryption_defaults_to_none_and_leaves_the_account_as_before", () => {
    const connection = makeConnection();

    expect(connection._account.mediaEncryption).toBe("none");
    expect(connection._account.requiresSrtp).toBe(false);
    expect(connection._account.aor()).not.toContain("mediaenc");
    expect(connection._accountKwargs.mediaEncryption).toBe(SIPMediaEncryption.NONE);
  });

  const registrarCases: Array<[string, string, string]> = [
    ["example.com", "udp", "sip:example.com;transport=udp"],
    ["example.com", "tls", "sip:example.com;transport=tls"],
    ["example.com:5061", "tls", "sip:example.com:5061;transport=tls"],
  ];
  for (const [domain, transport, registrar] of registrarCases) {
    test(`test_registrar_defaults_to_the_domain_of_a_registering_account[${domain}-${transport}-${registrar}]`, () => {
      const connection = makeConnection({ domain, transport });

      expect(connection._account.registrar).toBe(registrar);
      expect(connection._account.aor()).toContain(`outbound="${registrar}"`);
    });
  }

  test("test_registrar_is_not_defaulted_for_an_account_that_does_not_register", () => {
    const connection = makeConnection({ regInterval: 0 });

    expect(connection._account.registrar).toBeNull();
    expect(connection._account.aor()).not.toContain("outbound");
  });

  test("test_registrar_given_is_used_as_given", () => {
    const connection = makeConnection({ registrar: "sbc.example.com;transport=tcp" });

    expect(connection._account.registrar).toBe("sbc.example.com;transport=tcp");
    // An address given is used in trunk mode too.
    const trunk = makeConnection({ registrar: "sbc.example.com", regInterval: 0 });
    expect(trunk._account.registrar).toBe("sbc.example.com");
  });

  for (const param of ['outbound="sip:sbc.example.com"', "outbound1=sip:a.example.com"]) {
    test(`test_registrar_is_not_defaulted_over_an_outbound_in_extra_params[${param}]`, () => {
      const connection = makeConnection({ extraParams: ["medianat=stun", param] });

      expect(connection._account.registrar).toBeNull();
      expect(connection._account.aor().split("outbound").length - 1).toBe(1);
    });
  }

  test("test_unregistered_sibling_shares_a_registering_account", async () => {
    // The consult leg of a transfer does not register; it has to agree with
    // the registered connection whose user agent it places its call on.
    const connection = makeConnection();
    await connection.connect();

    const sibling = connection.consultConnection();
    expect(sibling._accountKwargs).toEqual(connection._accountKwargs);
    await sibling.connect();
  });

  for (const value of [SIPMediaEncryption.SRTP, "srtp", "SRTP"]) {
    test(`test_media_encryption_srtp_reaches_the_account[${value}]`, () => {
      const connection = makeConnection({ mediaEncryption: value });

      expect(connection._account.mediaEncryption).toBe("srtp");
      expect(connection._account.requiresSrtp).toBe(true);
      expect(connection._accountKwargs.mediaEncryption).toBe(SIPMediaEncryption.SRTP);
      // The consult leg of a transfer is on the same account, so it encrypts too.
      expect(connection.consultConnection()._account.mediaEncryption).toBe("srtp");
    });
  }

  for (const value of ["dtls", "", null, 0, true]) {
    test(`test_media_encryption_rejects_an_unknown_value[${String(value)}]`, () => {
      expect(() => makeConnection({ mediaEncryption: value })).toThrow(
        /media encryption must be one of 'none', 'srtp'/,
      );
    });
  }

  test("test_conflicting_media_encryption_on_one_account_raises", async () => {
    const first = makeConnection();
    await first.connect();

    const second = makeConnection({ mediaEncryption: SIPMediaEncryption.SRTP });
    await expect(second.connect()).rejects.toThrow(/media_encryption|mediaEncryption/);
  });

  test("test_media_encrypted_follows_the_active_call", async () => {
    const connection = makeConnection();
    await connection.connect();
    expect(connection.mediaEncrypted).toBe(false); // no call

    const call = await answeredOutboundCall(connection);
    call.mediaEncrypted = false;
    expect(connection.mediaEncrypted).toBe(false);
    call.mediaEncrypted = true;
    expect(connection.mediaEncrypted).toBe(true);
  });

  test("test_trunk_mode_skips_registration", async () => {
    const connection = makeConnection({ regInterval: 0 });

    await connection.connect();

    expect(env.ua.register).not.toHaveBeenCalled();
    expect(connection.isConnected).toBeTruthy();
  });

  test("test_two_connections_share_one_runtime", async () => {
    const first = makeConnection();
    const second = makeConnection({ user: "1002" });

    await first.connect();
    await second.connect();
    expect(env.runtimeConstructions).toBe(1);

    await first.disconnect();
    expect(env.runtimeClose).not.toHaveBeenCalled();
    await second.disconnect();
    expect(env.runtimeClose).toHaveBeenCalledTimes(1);
  });

  test("test_conflicting_runtime_settings_raise", async () => {
    const first = makeConnection();
    const second = makeConnection({ user: "1002", netInterface: "127.0.0.1" });

    await first.connect();
    await expect(second.connect()).rejects.toThrow(Error);
  });

  test("test_shared_owner_pairing_runs_work_once", async () => {
    const connection = makeConnection();

    // Both transport halves call connect()/disconnect(); the body runs once.
    await connection.connect();
    await connection.connect();
    expect(env.ua.register).toHaveBeenCalledTimes(1);

    await connection.disconnect();
    expect(env.runtimeClose).not.toHaveBeenCalled();
    await connection.disconnect();
    expect(env.runtimeClose).toHaveBeenCalledTimes(1);
  });

  test("test_incoming_routed_to_idle_connection", async () => {
    const first = makeConnection();
    const second = makeConnection();
    await first.connect();
    await second.connect();

    const [firstPayloads, firstArrived] = capture(first, "incoming");
    const [secondPayloads, secondArrived] = capture(second, "incoming");

    const route = env.ua.incomingCallbacks[0];
    const callA = makeFakeCall(0xa);
    const callB = makeFakeCall(0xb);
    const callC = makeFakeCall(0xc);

    route(callA);
    await waitFor(() => firstArrived.wait(), EVENT_TIMEOUT);
    expect(first.hasActiveCall).toBeTruthy();
    expect(firstPayloads[0].sessionId).toBe(String(0xa));
    expect(firstPayloads[0].sipFrom).toBe("sip:2002@example.com");

    route(callB);
    await waitFor(() => secondArrived.wait(), EVENT_TIMEOUT);
    expect(second.hasActiveCall).toBeTruthy();
    expect(secondPayloads[0].sessionId).toBe(String(0xb));

    route(callC);
    for (let i = 0; i < 10; i++) await sleep(0);
    expect(callC.reject).toHaveBeenCalledTimes(1);
  });

  test("test_dial_returns_session_id_and_busy_raises", async () => {
    const connection = makeConnection();
    await connection.connect();
    const call = makeFakeCall(0x7);
    env.ua.dial.mockImplementation(async () => call);

    const sessionId = await connection.dial("sip:9196@example.com");

    expect(sessionId).toBe(String(0x7));
    expect(connection.sessionId).toBe(String(0x7));
    await expect(connection.dial("sip:9197@example.com")).rejects.toThrow(Error);
  });

  test("test_consult_connection_shares_account_and_is_registrationless", () => {
    const connection = makeConnection({ transport: "tls", extraParams: ["medianat=stun"] });

    const consult = connection.consultConnection();

    expect(consult).toBeInstanceOf(SIPConnection);
    expect(consult._account.user).toBe("1001");
    expect(consult._account.domain).toBe("example.com");
    expect(consult._account.transport).toBe("tls");
    expect(consult._account.extraParams).toEqual(["medianat=stun"]);
    // A consult leg never registers; it reuses the primary's registered UA.
    expect(consult._account.regInterval).toBe(0);
    // ...and stays out of inbound routing so a call never lands on it while idle.
    expect(consult._routeInbound).toBe(false);
  });

  test("test_consult_leg_is_not_routed_inbound", async () => {
    // A consult leg opts out of inbound routing, so an incoming call is never
    // handed to it while it sits idle between connect and dial — even when the
    // primary is busy, the call is rejected rather than landing on the consult.
    const primary = makeConnection();
    await primary.connect();
    primary.takeIncoming(makeFakeCall(0xa1)); // primary is now busy
    expect(primary.hasActiveCall).toBeTruthy();

    const consult = primary.consultConnection();
    await consult.connect();
    expect(consult.hasActiveCall).toBeFalsy();

    const route = env.ua.incomingCallbacks[0];
    const incoming = makeFakeCall(0xb2);
    route(incoming);
    for (let i = 0; i < 10; i++) await sleep(0);

    expect(consult.hasActiveCall).toBeFalsy(); // the consult leg never claimed it
    expect(incoming.reject).toHaveBeenCalledTimes(1); // every routed connection was busy
  });

  test("test_consult_connection_connects_against_configured_runtime", async () => {
    // A sibling must present the primary's runtime-wide settings, or acquiring
    // the already-running runtime raises on a mismatch. Exercise it with a
    // non-default setting and a live connect.
    const connection = makeConnection({ rtpTimeout: 30 });
    await connection.connect();

    const consult = connection.consultConnection();
    await consult.connect(); // must not raise on a settings mismatch

    expect(env.runtimeConstructions).toBe(1); // sibling reuses the running runtime
    expect(consult.isConnected).toBeTruthy();
    expect(env.ua.register).toHaveBeenCalledTimes(1); // only the primary registered
  });

  test("test_wait_established_delegates_to_call", async () => {
    const connection = makeConnection();
    await connection.connect();
    const call = makeFakeCall(0x7);
    env.ua.dial.mockImplementation(async () => call);
    await connection.dial("sip:9196@example.com");

    await connection.waitEstablished(5.0);

    // dial() also arms an establishment watcher that awaits waitEstablished();
    // assert our explicit-timeout call landed among the awaits.
    expect(call.waitEstablished).toHaveBeenCalledWith(5.0);
  });

  test("test_dial_failure_emits_call_failed", async () => {
    const connection = makeConnection();
    await connection.connect();
    const call = makeFakeCall();
    call.waitEstablished = mock(async () => {
      throw new CallBusy("busy here");
    });
    env.ua.dial.mockImplementation(async () => call);
    const [payloads, arrived] = capture(connection, "call_failed");

    await connection.dial("sip:9196@example.com");

    await waitFor(() => arrived.wait(), EVENT_TIMEOUT);
    expect(payloads[0].error).toBe("CallBusy");
    expect(payloads[0].message).toContain("busy");
  });

  test("test_local_hangup_of_ringing_dial_does_not_emit_call_failed", async () => {
    // hangup() of a not-yet-established dial-out closes the call, which makes
    // the binding's wait_established() raise; that close is a requested stop,
    // not a failure, so the establishment watcher stays quiet.
    const connection = makeConnection();
    await connection.connect();
    const call = makeFakeCall();
    const hungUp = new AsyncEvent();

    call.waitEstablished = async (_timeout: number | null = null) => {
      await hungUp.wait();
      throw new CallFailed("hangup");
    };
    call.hangup = mock(async (..._args: unknown[]) => {
      hungUp.set();
    });
    env.ua.dial.mockImplementation(async () => call);
    const [payloads, arrived] = capture(connection, "call_failed");

    await connection.dial("sip:9196@example.com");
    await connection.hangup();

    await expect(waitFor(() => arrived.wait(), 0.2)).rejects.toBeInstanceOf(TimeoutError);
    expect(payloads.length).toBe(0);
  });

  test("test_call_events_relay_established_and_closed", async () => {
    const connection = makeConnection();
    await connection.connect();
    const call = makeFakeCall();
    env.ua.dial.mockImplementation(async () => call);
    const [establishedPayloads, established] = capture(connection, "call_established");
    const [closedPayloads, closed] = capture(connection, "call_closed");

    await connection.dial("sip:9196@example.com");
    const listener = call.listeners[0];

    // Connect fires on the later of answered + audio RTP, not the SIP handshake.
    listener(stackEvent(Event.CALL_ANSWERED, call.handle));
    listener(stackEvent(Event.CALL_RTPESTAB, call.handle, "audio"));
    await waitFor(() => established.wait(), EVENT_TIMEOUT);
    expect(establishedPayloads[0].destination).toBe("sip:2002@example.com");
    expect(establishedPayloads[0].sipCallId).toBe("abc123");
    expect(establishedPayloads[0].direction).toBe("out");

    listener(stackEvent(Event.CALL_CLOSED, call.handle, "hangup"));
    await waitFor(() => closed.wait(), EVENT_TIMEOUT);
    expect(closedPayloads[0].reason).toBe("hangup");
    expect(closedPayloads[0].transferred).toBe(false); // a hangup is not a transfer
    expect(closedPayloads[0].established).toBe(true);
    expect(connection.hasActiveCall).toBeFalsy();
  });

  test("test_call_closed_by_the_rtp_timeout_reports_rtp_timeout", async () => {
    const connection = makeConnection();
    await connection.connect();
    const call = makeFakeCall();
    env.ua.dial.mockImplementation(async () => call);
    const [closedPayloads, closed] = capture(connection, "call_closed");

    await connection.dial("sip:9196@example.com");
    const listener = call.listeners[0];

    call.closeCause = CloseCause.TIMEOUT;
    listener(stackEvent(Event.CALL_CLOSED, call.handle, "rtp stream error"));
    await waitFor(() => closed.wait(), EVENT_TIMEOUT);
    expect(closedPayloads[0].reason).toBe("rtp timeout");
    expect(closedPayloads[0].transferred).toBe(false);
  });

  test("test_call_closed_flags_transfer_from_close_cause", async () => {
    // A completed transfer (blind or Replaces) is told apart from a hangup by
    // the call's close cause.
    const connection = makeConnection();
    await connection.connect();
    const call = makeFakeCall();
    env.ua.dial.mockImplementation(async () => call);
    const [closedPayloads, closed] = capture(connection, "call_closed");

    await connection.dial("sip:9196@example.com");
    const listener = call.listeners[0];

    call.closeCause = CloseCause.TRANSFERRED;
    listener(stackEvent(Event.CALL_CLOSED, call.handle, "Call transfered"));
    await waitFor(() => closed.wait(), EVENT_TIMEOUT);
    expect(closedPayloads[0].reason).toBe("Call transfered");
    expect(closedPayloads[0].transferred).toBe(true);
  });

  test("test_connect_requires_answered_and_audio_rtp", async () => {
    const connection = makeConnection();
    await connection.connect();
    const call = makeFakeCall();
    env.ua.dial.mockImplementation(async () => call);
    const [payloads, established] = capture(connection, "call_established");

    await connection.dial("sip:9196@example.com");
    const listener = call.listeners[0];

    // Answered alone does not connect — media is not up yet.
    listener(stackEvent(Event.CALL_ANSWERED, call.handle));
    await sleep(0.05);
    expect(established.isSet()).toBeFalsy();

    // Audio RTP completes the media path → connect fires exactly once.
    listener(stackEvent(Event.CALL_RTPESTAB, call.handle, "audio"));
    await waitFor(() => established.wait(), EVENT_TIMEOUT);
    expect(payloads.length).toBe(1);
  });

  test("test_connect_audio_rtp_before_answered", async () => {
    // Early media: RTP can arrive before the 200 OK; connect still waits for
    // answered so the bot does not greet over ringback.
    const connection = makeConnection();
    await connection.connect();
    const call = makeFakeCall();
    env.ua.dial.mockImplementation(async () => call);
    const [payloads, established] = capture(connection, "call_established");

    await connection.dial("sip:9196@example.com");
    const listener = call.listeners[0];

    listener(stackEvent(Event.CALL_RTPESTAB, call.handle, "audio"));
    await sleep(0.05);
    expect(established.isSet()).toBeFalsy();

    listener(stackEvent(Event.CALL_ANSWERED, call.handle));
    await waitFor(() => established.wait(), EVENT_TIMEOUT);
    expect(payloads.length).toBe(1);
  });

  test("test_video_rtp_does_not_connect", async () => {
    // RTPESTAB fires per stream; a voice bot connects on audio, not video.
    const connection = makeConnection();
    await connection.connect();
    const call = makeFakeCall();
    env.ua.dial.mockImplementation(async () => call);
    const [payloads, established] = capture(connection, "call_established");

    await connection.dial("sip:9196@example.com");
    const listener = call.listeners[0];

    listener(stackEvent(Event.CALL_ANSWERED, call.handle));
    listener(stackEvent(Event.CALL_RTPESTAB, call.handle, "video"));
    await sleep(0.05);
    expect(established.isSet()).toBeFalsy();

    listener(stackEvent(Event.CALL_RTPESTAB, call.handle, "audio"));
    await waitFor(() => established.wait(), EVENT_TIMEOUT);
    expect(payloads.length).toBe(1);
  });

  test("test_close_before_connect_reports_not_established", async () => {
    // A call that never reaches media-up reports established=False on close
    // (and never emitted call_established).
    const connection = makeConnection();
    await connection.connect();
    const call = makeFakeCall();
    env.ua.dial.mockImplementation(async () => call);
    const [, established] = capture(connection, "call_established");
    const [closedPayloads, closed] = capture(connection, "call_closed");

    await connection.dial("sip:9196@example.com");
    const listener = call.listeners[0];

    listener(stackEvent(Event.CALL_ANSWERED, call.handle)); // no audio RTP
    listener(stackEvent(Event.CALL_CLOSED, call.handle, "timeout"));
    await waitFor(() => closed.wait(), EVENT_TIMEOUT);

    expect(closedPayloads[0].established).toBe(false);
    expect(established.isSet()).toBeFalsy();
  });

  test("test_renegotiated_fires_only_once_established", async () => {
    const connection = makeConnection();
    await connection.connect();
    const call = makeFakeCall();
    env.ua.dial.mockImplementation(async () => call);
    const [payloads, arrived] = capture(connection, "renegotiated");

    await connection.dial("sip:9196@example.com");
    const listener = call.listeners[0];

    // The initial answer's REMOTE_SDP is negotiation, not an update.
    listener(stackEvent(Event.CALL_REMOTE_SDP, call.handle, "answer"));
    listener(stackEvent(Event.CALL_ANSWERED, call.handle));
    listener(stackEvent(Event.CALL_RTPESTAB, call.handle, "audio"));
    listener(stackEvent(Event.CALL_REMOTE_SDP, call.handle, "offer"));

    await waitFor(() => arrived.wait(), EVENT_TIMEOUT);
    expect(payloads.length).toBe(1);
    expect(payloads[0].sdp).toBe("offer");
  });

  test("test_shared_account_registers_once", async () => {
    const release = new AsyncEvent();

    env.ua.register = mock(async () => {
      await release.wait();
    });
    const connections = [makeConnection(), makeConnection(), makeConnection()];
    const registered = connections.map((connection) => capture(connection, "registered"));

    const connecting = gather(
      ...connections.map((connection) => createTask(() => connection.connect())),
    );
    await sleep(0);
    release.set();
    await waitFor(() => connecting, EVENT_TIMEOUT);

    const late = makeConnection();
    await late.connect();

    expect(env.ua.register).toHaveBeenCalledTimes(1);
    for (const [payloads, arrived] of registered) {
      await waitFor(() => arrived.wait(), EVENT_TIMEOUT);
      expect(payloads).toEqual(["sip:1001@example.com"]);
    }
  });

  test("test_failed_shared_registration_is_retried", async () => {
    const outcomes: Array<Error | null> = [new Error("408"), null];
    env.ua.register = mock(async () => {
      const outcome = outcomes.shift();
      if (outcome) throw outcome;
    });
    const first = makeConnection();
    const second = makeConnection();

    await expect(first.connect()).rejects.toThrow(Error);
    await second.connect();

    expect(env.ua.register).toHaveBeenCalledTimes(2);
    expect(second.isConnected).toBeTruthy();
  });

  test("test_shared_registration_failure_reaches_every_waiter_and_is_retried", async () => {
    const release = new AsyncEvent();
    const outcomes: Array<Error | null> = [new Error("408"), null];

    env.ua.register = mock(async () => {
      const outcome = outcomes.shift();
      if (outcome) {
        await release.wait();
        throw outcome;
      }
    });
    const connections = [makeConnection(), makeConnection(), makeConnection()];

    const connecting = gatherSettled(
      ...connections.map((connection) => createTask(() => connection.connect())),
    );
    await sleep(0);
    release.set();
    const results = await waitFor(() => connecting, EVENT_TIMEOUT);

    expect(results.map((result) => (result as Any).constructor)).toEqual([Error, Error, Error]);
    expect(connections.some((connection) => connection.isConnected)).toBeFalsy();
    expect(env.ua.register).toHaveBeenCalledTimes(1);

    const late = makeConnection();
    await late.connect();

    expect(env.ua.register).toHaveBeenCalledTimes(2);
    expect(late.isConnected).toBeTruthy();
  });

  test("test_cancelled_waiter_leaves_the_shared_registration_running", async () => {
    const started = new AsyncEvent();
    const release = new AsyncEvent();

    env.ua.register = mock(async () => {
      started.set();
      await release.wait();
    });
    const connections = [makeConnection(), makeConnection(), makeConnection()];
    const tasks = connections.map((connection) => createTask(() => connection.connect()));
    await waitFor(() => started.wait(), EVENT_TIMEOUT);
    await sleep(0);

    // The first connection is the one that started the registration.
    tasks[0]!.cancel();
    await expect((async () => await tasks[0]!)()).rejects.toBeInstanceOf(CancelledError);
    release.set();
    await waitFor(() => gather(tasks[1]!, tasks[2]!), EVENT_TIMEOUT);

    expect(env.ua.register).toHaveBeenCalledTimes(1);
    expect(connections[0].isConnected).toBeFalsy();
    expect(connections.slice(1).every((connection) => connection.isConnected)).toBeTruthy();
  });

  test("test_cancelled_sole_connect_cancels_the_registration", async () => {
    const started = new AsyncEvent();
    const cancelled = new AsyncEvent();

    env.ua.register = mock(async () => {
      started.set();
      try {
        await new AsyncEvent().wait();
      } catch (e) {
        if (e instanceof CancelledError) {
          cancelled.set();
        }
        throw e;
      }
    });
    const connection = makeConnection();
    const connecting = createTask(() => connection.connect());
    await waitFor(() => started.wait(), EVENT_TIMEOUT);

    connecting.cancel();
    await expect((async () => await connecting)()).rejects.toBeInstanceOf(CancelledError);

    await waitFor(() => cancelled.wait(), EVENT_TIMEOUT);
    expect(connection.isConnected).toBeFalsy();
    expect(env.runtimeClose).toHaveBeenCalledTimes(1);
  });

  test("test_account_registers_again_after_its_last_connection", async () => {
    const first = makeConnection();
    await first.connect();
    await first.disconnect();

    const second = makeConnection();
    await second.connect();

    expect(env.ua.register).toHaveBeenCalledTimes(2);
  });

  test("test_disconnect_unregisters_the_account", async () => {
    const connection = makeConnection();
    await connection.connect();

    await connection.disconnect();

    expect(env.ua.unregister).toHaveBeenCalledTimes(1);
    expect(env.runtimeClose).toHaveBeenCalledTimes(1);
  });

  test("test_shared_account_unregisters_after_its_last_connection", async () => {
    const first = makeConnection();
    const second = makeConnection();
    await first.connect();
    await second.connect();

    await first.disconnect();
    expect(env.ua.unregister).not.toHaveBeenCalled();

    await second.disconnect();
    expect(env.ua.unregister).toHaveBeenCalledTimes(1);
  });

  test("test_unregister_failure_does_not_block_disconnect", async () => {
    env.ua.unregister = mock(async () => {
      throw new BaresipError("registrar gone");
    });
    const connection = makeConnection();
    await connection.connect();

    await connection.disconnect();

    expect(env.ua.unregister).toHaveBeenCalledTimes(1);
    expect(env.runtimeClose).toHaveBeenCalledTimes(1);
  });

  test("test_disconnect_hangs_up_active_call", async () => {
    const connection = makeConnection();
    await connection.connect();
    const call = makeFakeCall();
    env.ua.dial.mockImplementation(async () => call);
    await connection.dial("sip:9196@example.com");

    await connection.disconnect();

    expect(call.hangup).toHaveBeenCalledTimes(1);
    expect(env.runtimeClose).toHaveBeenCalledTimes(1);
    expect(connection.hasActiveCall).toBeFalsy();
    expect(connection.isConnected).toBeFalsy();
  });

  test("test_hangup_headers_are_handed_to_the_stack_when_set", async () => {
    const connection = makeConnection();
    await connection.connect();
    const call = await answeredOutboundCall(connection);

    await connection.setHangupHeaders({ "X-RouteType": "queue", "X-RouteValue": 7 });

    expect(call.setHangupHeaders).toHaveBeenCalledTimes(1);
    expect(call.setHangupHeaders).toHaveBeenCalledWith({
      "X-RouteType": "queue",
      "X-RouteValue": "7",
    });
  });

  for (const end of ["hangup", "disconnect"]) {
    test(`test_ending_the_call_leaves_the_headers_to_the_stack[${end}]`, async () => {
      const connection = makeConnection();
      await connection.connect();
      const call = await answeredOutboundCall(connection);

      await connection.setHangupHeaders({ "X-RouteType": "queue" });
      await connection[end]();

      // The stack sends the headers it was handed; the hang-up names none.
      expect(call.hangup).toHaveBeenCalledTimes(1);
      expect(call.hangup).toHaveBeenCalledWith();
    });
  }

  test("test_hangup_headers_are_replaced_and_cleared", async () => {
    const connection = makeConnection();
    await connection.connect();
    const call = await answeredOutboundCall(connection);

    await connection.setHangupHeaders({ "X-RouteType": "queue" });
    await connection.setHangupHeaders({ "X-RouteType": "agent" });
    await connection.setHangupHeaders(null);

    expect(call.setHangupHeaders.mock.calls).toEqual([
      [{ "X-RouteType": "queue" }],
      [{ "X-RouteType": "agent" }],
      [null],
    ]);
  });

  test("test_hangup_headers_need_an_answered_call", async () => {
    const connection = makeConnection();
    await connection.connect();
    await expect(connection.setHangupHeaders({ "X-RouteType": "queue" })).rejects.toThrow(
      /no active call/,
    );

    const call = makeFakeCall();
    env.ua.dial.mockImplementation(async () => call);
    await connection.dial("sip:9196@example.com");
    await expect(connection.setHangupHeaders({ "X-RouteType": "queue" })).rejects.toThrow(
      /answered/,
    );
    expect(call.setHangupHeaders).not.toHaveBeenCalled();
  });

  const badHeaders: Array<[string, unknown]> = [
    ["empty name", { "": "v" }],
    ["space in name", { "X Bad": "v" }],
    ["colon in name", { "X-Bad:": "v" }],
    ["newline in name", { "X-Bad\n": "v" }],
    ["CRLF in value", { "X-Ok": "a\r\nInjected: 1" }],
    ["NUL in value", { "X-Ok": "a\0b" }],
    ["None value", { "X-Ok": null }],
    ["Content-Length", { "Content-Length": "0" }],
    ["call-id", { "call-id": "abc" }],
    ["not a dict", "X-Ok: 1"],
  ];
  for (const [label, headers] of badHeaders) {
    test(`test_hangup_headers_are_checked_when_set[${label}]`, async () => {
      const connection = makeConnection();
      await connection.connect();
      const call = await answeredOutboundCall(connection);

      await expect(connection.setHangupHeaders(headers)).rejects.toThrow(Error);
      expect(call.setHangupHeaders).not.toHaveBeenCalled();
    });
  }

  test("test_hangup_headers_too_long_for_the_stack_are_refused_when_set", async () => {
    const connection = makeConnection();
    await connection.connect();
    const call = await answeredOutboundCall(connection);

    // "X-Fits: <value>\r\n" is the value plus ten bytes; 2048 is one too many.
    await expect(connection.setHangupHeaders({ "X-Fits": "a".repeat(2038) })).rejects.toThrow(
      /less than 2048 bytes, got 2048/,
    );
    expect(call.setHangupHeaders).not.toHaveBeenCalled();

    await connection.setHangupHeaders({ "X-Fits": "a".repeat(2037) });
    expect(call.setHangupHeaders).toHaveBeenCalledTimes(1);
    expect(call.setHangupHeaders).toHaveBeenCalledWith({ "X-Fits": "a".repeat(2037) });
  });

  test("test_sip_info_is_emitted_with_its_content_type_and_body", async () => {
    const connection = makeConnection();
    await connection.connect();
    const call = await answeredOutboundCall(connection);
    const [payloads, arrived] = capture(connection, "info");

    expect(call.onInfo.mock.calls[0]).toHaveLength(1);
    const onInfo = call.onInfo.mock.calls[0][0];
    const body = new TextEncoder().encode('{"event":"hold"}');
    onInfo({ contentType: "application/json", body });

    await waitFor(() => arrived.wait(), EVENT_TIMEOUT);
    expect(payloads).toEqual([{ sessionId: "1", contentType: "application/json", body }]);
  });

  test("test_sip_info_listener_is_removed_when_the_call_closes", async () => {
    const connection = makeConnection();
    await connection.connect();
    const call = await answeredOutboundCall(connection);
    const onInfo = call.onInfo.mock.calls[0][0];

    call.listeners[0](stackEvent(Event.CALL_CLOSED, call.handle, "hangup"));

    expect(call.offInfo).toHaveBeenCalledTimes(1);
    expect(call.offInfo).toHaveBeenCalledWith(onInfo);
  });

  test("test_transfer_without_headers_sends_none", async () => {
    const connection = makeConnection();
    await connection.connect();
    const call = await answeredOutboundCall(connection);

    await connection.transfer("sip:9197@example.com");

    expect(call.transfer).toHaveBeenCalledTimes(1);
    expect(call.transfer).toHaveBeenCalledWith("sip:9197@example.com", { headers: null });
  });

  test("test_transfer_passes_headers_through", async () => {
    const connection = makeConnection();
    await connection.connect();
    const call = await answeredOutboundCall(connection);

    await connection.transfer("sip:9197@example.com", {
      headers: { "User-to-User": "56a3;encoding=hex" },
    });

    expect(call.transfer).toHaveBeenCalledTimes(1);
    expect(call.transfer).toHaveBeenCalledWith("sip:9197@example.com", {
      headers: { "User-to-User": "56a3;encoding=hex" },
    });
  });

  test("test_transfer_checks_headers_like_every_other_path", async () => {
    const connection = makeConnection();
    await connection.connect();
    const call = await answeredOutboundCall(connection);

    await expect(
      connection.transfer("sip:9197@example.com", { headers: { "X Case": "1" } }),
    ).rejects.toThrow(/invalid SIP header name/);
    expect(call.transfer).not.toHaveBeenCalled();
  });

  test("test_reject_defaults_to_busy_here", async () => {
    const connection = makeConnection();
    await connection.connect();
    const call = makeFakeCall();
    env.ua.incomingCallbacks[0](call);

    await connection.reject();

    expect(call.reject).toHaveBeenCalledTimes(1);
    expect(call.reject).toHaveBeenCalledWith({ status: 486, reason: null, headers: null });
  });

  test("test_reject_passes_status_reason_and_headers_through", async () => {
    const connection = makeConnection();
    await connection.connect();
    const call = makeFakeCall();
    env.ua.incomingCallbacks[0](call);

    await connection.reject({
      status: 503,
      reason: "Try Elsewhere",
      headers: { "Retry-After": "30" },
    });

    expect(call.reject).toHaveBeenCalledTimes(1);
    expect(call.reject).toHaveBeenCalledWith({
      status: 503,
      reason: "Try Elsewhere",
      headers: { "Retry-After": "30" },
    });
  });

  test("test_reject_checks_headers_like_every_other_path", async () => {
    const connection = makeConnection();
    await connection.connect();
    const call = makeFakeCall();
    env.ua.incomingCallbacks[0](call);

    await expect(
      connection.reject({ status: 503, headers: { "Content-Length": "0" } }),
    ).rejects.toThrow(/written by the SIP stack/);
    expect(call.reject).not.toHaveBeenCalled();

    await connection.reject({ status: 503, headers: { "Retry-After": 30 } });
    expect(call.reject).toHaveBeenCalledTimes(1);
    expect(call.reject).toHaveBeenCalledWith({
      status: 503,
      reason: null,
      headers: { "Retry-After": "30" },
    });
  });

  test("test_answer_passes_video_and_headers_through", async () => {
    const connection = makeConnection();
    await connection.connect();
    const call = makeFakeCall();
    const route = env.ua.incomingCallbacks[0];
    route(call);

    await connection.answer({ video: true, headers: { "X-Agent": "pipecat" } });

    expect(call.answer).toHaveBeenCalledTimes(1);
    expect(call.answer).toHaveBeenCalledWith({ video: true, headers: { "X-Agent": "pipecat" } });
  });

  test("test_media_taps_without_call_are_quiet", async () => {
    const connection = makeConnection();

    expect(connection.readAudio(320)).toEqual(new Uint8Array(0));
    expect(connection.writeAudio(new Uint8Array(320))).toBe(0);
    expect(connection.readVideoFrame()).toBeNull();
    expect(connection.writeVideoFrame(new Uint8Array(1))).toBe(false);
    expect(connection.audioInfo()).toBeNull();
    expect(connection.flushTx()).toBeUndefined();
    await connection.requestKeyframe();
    // Direction changes are call-level: without a call they refuse.
    await expect(connection.setVideoDirection("sendrecv")).rejects.toThrow(Error);
  });

  test("test_register_failure_releases_runtime", async () => {
    env.ua.register = mock(async () => {
      throw new Error("401");
    });
    const connection = makeConnection();

    await expect(connection.connect()).rejects.toThrow(Error);

    expect(env.runtimeClose).toHaveBeenCalledTimes(1);
    expect(connection.isConnected).toBeFalsy();

    // A failed connect is terminal: the same error re-raises, unretried.
    env.ua.register = mock(async () => {});
    await expect(connection.connect()).rejects.toThrow(Error);
    expect(env.ua.register).not.toHaveBeenCalled();
  });

  test("test_ua_create_failure_releases_runtime", async () => {
    env.userAgentCreate.mockImplementation(async () => {
      throw new Error("alloc failed");
    });
    const connection = makeConnection();

    await expect(connection.connect()).rejects.toThrow(Error);

    expect(env.runtimeClose).toHaveBeenCalledTimes(1);
    expect(connection.isConnected).toBeFalsy();
  });
});
