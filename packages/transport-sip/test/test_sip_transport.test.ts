// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_sip_transport.py

/** Tests for the SIP transport. */

import { describe, expect, mock, spyOn, test } from "bun:test";
import * as asyncio from "@pipedog/asyncio";
import { CancelledError, sleep } from "@pipedog/asyncio";
import { KeypadEntry } from "@pipedog/core/audio/dtmf/types";
import {
  ClientConnectedFrame,
  ErrorFrame,
  InputAudioRawFrame,
  InputDTMFFrame,
  InterruptionFrame,
  OutputAudioRawFrame,
  OutputDTMFFrame,
  TTSAudioRawFrame,
} from "@pipedog/core/frames/frames";
import { FrameDirection } from "@pipedog/core/processors/frame_processor";
import { runTest } from "@pipedog/core/tests/utils";
import { BaseOutputTransport } from "@pipedog/core/transports/base_output";
import { SIPConnection } from "../src/connection.ts";
import {
  SIPInputTransport,
  SIPOutputTransport,
  SIPParams,
  type SIPParamsOptions,
  SIPTransport,
} from "../src/transport.ts";

// Tests reach protected members, like Python's `_x`.
type Any = any;

function makeConnection(kwargs: Record<string, unknown> = {}): Any {
  const connection: Any = new SIPConnection({
    user: "1001",
    domain: "example.com",
    password: "secret",
    ...kwargs,
  });
  connection.connect = mock(async () => {});
  connection.disconnect = mock(async () => {});
  connection.dial = mock(async (..._args: unknown[]) => "7");
  connection.answer = mock(async (..._args: unknown[]) => {});
  connection.hangup = mock(async () => {});
  connection.sendDtmf = mock(async (..._args: unknown[]) => {});
  connection.transfer = mock(async (..._args: unknown[]) => {});
  return connection;
}

function makeTransport(connection: Any = null, paramsKwargs: SIPParamsOptions = {}): [Any, Any] {
  connection = connection ?? makeConnection();
  const params = new SIPParams({ audioInEnabled: true, audioOutEnabled: true, ...paramsKwargs });
  const transport: Any = new SIPTransport(connection, params);
  // The transport pushes frames off the input processor; a mock avoids
  // standing up the full frame-processor machinery.
  transport._input = { pushFrame: mock(async (..._args: unknown[]) => {}) };
  return [transport, connection];
}

/** Collect [event, args] tuples in emission order. */
function recordEvents(transport: Any, names: string[]): Array<[string, unknown[]]> {
  const recorded: Array<[string, unknown[]]> = [];
  for (const name of names) {
    const makeHandler =
      (eventName: string) =>
      async (_transport: unknown, ...args: unknown[]) => {
        recorded.push([eventName, args]);
      };
    transport.addEventHandler(name, makeHandler(name));
  }
  return recorded;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await sleep(0);
  }
}

function setActiveCall(connection: Any, handle = 7, incoming = false): void {
  connection._call = { handle };
  connection._callIncoming = incoming;
}

/** A mock that returns the given items in turn; an Error item is thrown (Python's side_effect list). */
function sideEffects(...items: unknown[]): Any {
  const queue = [...items];
  return mock((..._args: unknown[]) => {
    if (queue.length === 0) throw new Error("StopIteration");
    const item = queue.shift();
    if (item instanceof Error) throw item;
    return item;
  });
}

const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values);

/** `b"\x01\x00" * n` */
function repeatBytes(pattern: number[], n: number): Uint8Array {
  const out = new Uint8Array(pattern.length * n);
  for (let i = 0; i < n; i++) out.set(pattern, i * pattern.length);
  return out;
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/** Interleaved int16 samples as [left, right] rows. */
function stereoRows(data: Uint8Array): Array<[number, number]> {
  const copy = data.slice();
  const samples = new Int16Array(copy.buffer, 0, copy.length / 2);
  const rows: Array<[number, number]> = [];
  for (let i = 0; i < samples.length; i += 2) {
    rows.push([samples[i] as number, samples[i + 1] as number]);
  }
  return rows;
}

const OUT_PAYLOAD = {
  sessionId: "7",
  sipCallId: "out-abc",
  direction: "out",
  origin: "sip:1001@example.com",
  destination: "sip:9196@example.com",
};

const IN_PAYLOAD = {
  sessionId: "9",
  sipCallId: "in-abc",
  direction: "in",
  sipFrom: "sip:2002@example.com",
  sipTo: "sip:1001@example.com",
  displayName: "Bob",
  sipHeaders: { "X-Case": "42" },
};

function fakeConsult(): Any {
  return {
    connect: mock(async () => {}),
    dial: mock(async (..._args: unknown[]) => {}),
    waitEstablished: mock(async () => {}),
    disconnect: mock(async () => {}),
  };
}

/** An AudioInfo stand-in with a healthy, empty transmit buffer. */
function txInfo(kwargs: Record<string, unknown> = {}): Any {
  return { txSampleRate: 8000, txChannels: 1, txBuffered: 0, txReady: true, ...kwargs };
}

const lengthOf = (b: Uint8Array): number => b.length;

describe("test_sip_transport", () => {
  test("test_params_default_20ms_chunks", () => {
    expect(new SIPParams().audioOut10msChunks).toBe(2);
    expect(new SIPParams().autoAnswer).toBe(true);
    expect(new SIPParams().trunk).toBeNull();
  });

  test("test_start_dialout_returns_session_and_error_pair", async () => {
    const [transport, connection] = makeTransport();

    const [sessionId, error] = await transport.startDialout({ sipUri: "sip:9196@example.com" });
    expect([sessionId, error]).toEqual(["7", null]);
    expect(connection.dial).toHaveBeenCalledTimes(1);
    expect(connection.dial).toHaveBeenCalledWith("sip:9196@example.com", {
      headers: null,
      video: false,
    });

    const [, error2] = await transport.startDialout({});
    expect(error2).toBe("settings must include 'sipUri' or 'phoneNumber'");
  });

  test("test_start_dialout_phone_number_uses_trunk", async () => {
    const [transport, connection] = makeTransport(null, { trunk: "trunk.example.com" });

    const [, error] = await transport.startDialout({ phoneNumber: "+15551230000" });
    expect(error).toBeNull();
    expect(connection.dial).toHaveBeenCalledTimes(1);
    expect(connection.dial).toHaveBeenCalledWith("sip:+15551230000@trunk.example.com", {
      headers: null,
      video: false,
    });

    const [noTrunkTransport] = makeTransport();
    const [, error2] = await noTrunkTransport.startDialout({ phoneNumber: "+15551230000" });
    expect(error2).toBe("phoneNumber dial-out requires SIPParams.trunk");
  });

  test("test_start_dialout_busy_and_failure_never_raise", async () => {
    let [transport, connection] = makeTransport();
    setActiveCall(connection);
    const [, error] = await transport.startDialout({ sipUri: "sip:9196@example.com" });
    expect(error).toBe("transport already has an active call");

    [transport, connection] = makeTransport();
    connection.dial = mock(async () => {
      throw new Error("boom");
    });
    const [sessionId, error2] = await transport.startDialout({ sipUri: "sip:9196@example.com" });
    expect(sessionId).toBe("");
    expect(error2).toContain("boom");
  });

  test("test_dialout_event_sequence_and_compound_emission", async () => {
    const [transport, connection] = makeTransport();
    const recorded = recordEvents(transport, [
      "on_dialout_connected",
      "on_dialout_answered",
      "on_dialout_stopped",
      "on_first_participant_joined",
      "on_participant_joined",
      "on_client_connected",
      "on_participant_left",
      "on_client_disconnected",
    ]);

    await connection._callEventHandler("call_progress", OUT_PAYLOAD);
    await connection._callEventHandler("call_progress", OUT_PAYLOAD);
    await settle();
    expect(recorded.map(([name]) => name)).toEqual(["on_dialout_connected"]);
    const connectedData = (recorded[0] as Any)[1][0];
    expect(connectedData.origin).toBe("sip:1001@example.com");
    expect(connectedData.destination).toBe("sip:9196@example.com");

    await connection._callEventHandler("call_established", OUT_PAYLOAD);
    await settle();
    expect(recorded.map(([name]) => name)).toEqual([
      "on_dialout_connected",
      "on_dialout_answered",
      "on_first_participant_joined",
      "on_participant_joined",
      "on_client_connected",
    ]);
    const participant = (recorded[2] as Any)[1][0];
    expect(participant.id).toBe("7");
    expect(participant.info.userName).toBe("sip:9196@example.com");
    expect(transport._input.pushFrame).toHaveBeenCalled();
    expect(transport._input.pushFrame.mock.calls.at(-1)[0]).toBeInstanceOf(ClientConnectedFrame);

    const closed = { ...OUT_PAYLOAD, reason: "hangup", established: true };
    await connection._callEventHandler("call_closed", closed);
    await settle();
    expect(recorded.map(([name]) => name).slice(5)).toEqual([
      "on_dialout_stopped",
      "on_participant_left",
      "on_client_disconnected",
    ]);
    const stopped = (recorded[5] as Any)[1][0];
    expect(stopped).toEqual({
      sessionId: "7",
      sipCallId: "out-abc",
      origin: "sip:1001@example.com",
      destination: "sip:9196@example.com",
      reason: "hangup",
    });
    const leftArgs = (recorded[6] as Any)[1];
    expect(leftArgs[1]).toBe("leftCall");
  });

  test("test_dialout_stopped_fires_when_never_established", async () => {
    // A dial-out that closes before connect (never established) must still fire
    // on_dialout_stopped, so a bot that tears down on it does not hang; the
    // connected-only pair (participant_left / client_disconnected) stays silent.
    const [transport, connection] = makeTransport();
    const recorded = recordEvents(transport, [
      "on_dialout_stopped",
      "on_participant_left",
      "on_client_disconnected",
    ]);

    const closed = { ...OUT_PAYLOAD, reason: "timeout", established: false };
    await connection._callEventHandler("call_closed", closed);
    await settle();

    expect(recorded.map(([name]) => name)).toEqual(["on_dialout_stopped"]);
    const stopped = (recorded[0] as Any)[1][0];
    expect(stopped.sessionId).toBe("7");
    expect(stopped.reason).toBe("timeout");
  });

  test("test_dialin_flow_auto_answers_and_fires_connected", async () => {
    const [transport, connection] = makeTransport();
    const recorded = recordEvents(transport, [
      "on_dialin_connected",
      "on_dialin_stopped",
      "on_client_connected",
    ]);

    await connection._callEventHandler("incoming", IN_PAYLOAD);
    await settle();
    expect(connection.answer).toHaveBeenCalledTimes(1);
    expect(connection.answer).toHaveBeenCalledWith({ video: false });

    await connection._callEventHandler("call_established", IN_PAYLOAD);
    await settle();
    expect((recorded[0] as Any)[0]).toBe("on_dialin_connected");
    expect((recorded[0] as Any)[1][0]).toEqual(IN_PAYLOAD);
    const participant = (recorded[1] as Any)[1][0];
    expect(participant.info.userName).toBe("Bob");

    const closed = { ...IN_PAYLOAD, reason: "hangup", established: true };
    await connection._callEventHandler("call_closed", closed);
    await settle();
    const stopped = (recorded.find(([name]) => name === "on_dialin_stopped") as Any)[1][0];
    expect(stopped.sessionId).toBe("9");
    expect(stopped.sipCallId).toBe("in-abc");
    expect(stopped.reason).toBe("hangup");
    expect("direction" in stopped).toBe(false);
    expect("established" in stopped).toBe(false);
  });

  test("test_auto_answer_disabled_leaves_call_ringing", async () => {
    const [, connection] = makeTransport(null, { autoAnswer: false });

    await connection._callEventHandler("incoming", IN_PAYLOAD);
    await settle();

    expect(connection.answer).not.toHaveBeenCalled();
  });

  test("test_connection_property_returns_the_connection_given", () => {
    const [transport, connection] = makeTransport();

    expect(transport.connection).toBe(connection);
  });

  test("test_video_params_answer_with_video", async () => {
    const [, connection] = makeTransport(null, { videoInEnabled: true });

    await connection._callEventHandler("incoming", IN_PAYLOAD);
    await settle();

    expect(connection.answer).toHaveBeenCalledTimes(1);
    expect(connection.answer).toHaveBeenCalledWith({ video: true });
  });

  test("test_dtmf_event_and_frame_push", async () => {
    const [transport, connection] = makeTransport();
    setActiveCall(connection, 9, true);
    const recorded = recordEvents(transport, ["on_dtmf_event"]);

    await connection._callEventHandler("dtmf", { digit: "5", durationMs: 80 }, "9");
    await settle();

    expect((recorded[0] as Any)[1][0]).toEqual({ sessionId: "9", tone: "5" });
    const frame = transport._input.pushFrame.mock.calls.at(-1)[0];
    expect(frame).toBeInstanceOf(InputDTMFFrame);
    expect(frame.button).toBe("5");
  });

  test("test_sip_info_reaches_the_on_sip_info_handler", async () => {
    const [transport, connection] = makeTransport();
    setActiveCall(connection, 9, true);
    const recorded = recordEvents(transport, ["on_sip_info"]);
    const data = {
      sessionId: "9",
      contentType: "application/json",
      body: new TextEncoder().encode('{"event":"hold"}'),
    };

    await connection._callEventHandler("info", data);
    await settle();

    expect(recorded).toEqual([["on_sip_info", [data]]]);
    expect(transport._input.pushFrame).not.toHaveBeenCalled(); // an event only, no frame
  });

  test("test_dtmf_a_to_d_filtered_but_reported", async () => {
    const [transport, connection] = makeTransport();
    setActiveCall(connection, 9, true);
    const recorded = recordEvents(transport, ["on_dtmf_event"]);

    await connection._callEventHandler("dtmf", { digit: "A", durationMs: 80 }, "9");
    await settle();

    expect((recorded[0] as Any)[1][0].tone).toBe("A");
    expect(transport._input.pushFrame).not.toHaveBeenCalled();
  });

  test("test_send_dtmf_session_fallback_and_validation", async () => {
    const [transport, connection] = makeTransport();

    expect(await transport.sendDtmf({ tones: "1" })).toBe(
      "Can't send DTMF if 'sessionId' is not set",
    );

    setActiveCall(connection, 7);
    transport._dialOutSessionId = "7";
    expect(await transport.sendDtmf({})).toBe("Can't send DTMF if 'tones' is not set");
    expect(await transport.sendDtmf({ tones: "12#" })).toBeNull();
    expect(connection.sendDtmf).toHaveBeenCalledTimes(1);
    expect(connection.sendDtmf).toHaveBeenCalledWith("12#");
  });

  test("test_send_dtmf_method_validated_against_connection_mode", async () => {
    // Default connection mode is rtpevent: telephone-event passes,
    // sip-info is refused with the remedy named.
    const [transport, connection] = makeTransport();
    setActiveCall(connection, 7);
    transport._dialOutSessionId = "7";
    expect(await transport.sendDtmf({ tones: "1", method: "telephone-event" })).toBeNull();
    const error = await transport.sendDtmf({ tones: "1", method: "sip-info" });
    expect(error).toContain("dtmfMode");
    expect(await transport.sendDtmf({ tones: "1", method: "inband" })).toContain(
      "unknown DTMF method",
    );

    const [infoTransport, infoConnection] = makeTransport(makeConnection({ dtmfMode: "info" }));
    setActiveCall(infoConnection, 7);
    infoTransport._dialOutSessionId = "7";
    expect(await infoTransport.sendDtmf({ tones: "1", method: "sip-info" })).toBeNull();
    expect(await infoTransport.sendDtmf({ tones: "1", method: "telephone-event" })).toContain(
      "dtmfMode",
    );

    const [autoTransport, autoConnection] = makeTransport(makeConnection({ dtmfMode: "auto" }));
    setActiveCall(autoConnection, 7);
    autoTransport._dialOutSessionId = "7";
    expect(await autoTransport.sendDtmf({ tones: "1", method: "telephone-event" })).toBeNull();
    expect(await autoTransport.sendDtmf({ tones: "1", method: "sip-info" })).toBeNull();
  });

  test("test_set_hangup_headers_reaches_the_connection_and_reports_errors", async () => {
    const [transport, connection] = makeTransport();

    // No call yet: the connection refuses, and the transport reports it.
    expect(await transport.setHangupHeaders({ "X-RouteType": "queue" })).toContain(
      "no active call",
    );

    setActiveCall(connection, 7);
    connection._answered = true;
    const call = connection._call;
    call.setHangupHeaders = mock(async (..._args: unknown[]) => {});
    expect(await transport.setHangupHeaders({ "X-RouteType": "queue" })).toBeNull();
    expect(call.setHangupHeaders).toHaveBeenCalledTimes(1);
    expect(call.setHangupHeaders).toHaveBeenCalledWith({ "X-RouteType": "queue" });

    expect(await transport.setHangupHeaders({ "X Bad": "v" })).toContain("invalid SIP header name");
    expect(call.setHangupHeaders).toHaveBeenCalledTimes(1);

    expect(await transport.setHangupHeaders(null)).toBeNull();
    expect(call.setHangupHeaders).toHaveBeenLastCalledWith(null);
  });

  test("test_sip_refer_sends_refer_and_call_transfer_is_rejected", async () => {
    const [transport, connection] = makeTransport();
    setActiveCall(connection, 7);
    transport._dialInSessionId = "7";

    expect(await transport.sipRefer({})).toBe("Can't transfer SIP call if 'toEndPoint' is not set");
    expect(await transport.sipRefer({ toEndPoint: "sip:9197@example.com" })).toBeNull();
    expect(connection.transfer).toHaveBeenCalledTimes(1);
    expect(connection.transfer).toHaveBeenCalledWith("sip:9197@example.com", { headers: null });

    connection.transfer = mock(async () => {
      throw new Error("declined");
    });
    expect(await transport.sipRefer({ toEndPoint: "sip:9198@x.com" })).toContain("declined");

    const error = await transport.sipCallTransfer({ toEndPoint: "sip:9196@example.com" });
    expect(error).toContain("not supported");
    expect(error).toContain("sip_refer");
    expect(connection.transfer).toHaveBeenCalledTimes(1); // the rejection never touched the call
  });

  test("test_sip_refer_passes_sip_headers_to_the_transfer", async () => {
    const [transport, connection] = makeTransport();
    setActiveCall(connection, 7);
    transport._dialInSessionId = "7";
    const headers = { "User-to-User": "56a390f3;encoding=hex", "X-Case": "1234" };

    expect(
      await transport.sipRefer({ toEndPoint: "sip:9197@x.com", sipHeaders: headers }),
    ).toBeNull();
    expect(connection.transfer).toHaveBeenCalledTimes(1);
    expect(connection.transfer).toHaveBeenCalledWith("sip:9197@x.com", { headers });
  });

  const malformedHeaders: Array<[string, unknown]> = [
    ["'X-Case: 1'", "X-Case: 1"],
    ["['X-Case']", ["X-Case"]],
    ["{'X-Case': None}", { "X-Case": null }],
    ["{'X Case': '1'}", { "X Case": "1" }],
    ["{'Content-Length': '0'}", { "Content-Length": "0" }],
  ];
  for (const [label, sipHeaders] of malformedHeaders) {
    test(`test_sip_refer_refuses_malformed_sip_headers[${label}]`, async () => {
      const [transport, connection] = makeTransport();
      setActiveCall(connection, 7);
      transport._dialInSessionId = "7";

      const error = await transport.sipRefer({
        toEndPoint: "sip:9197@x.com",
        sipHeaders,
      });

      expect(error).toContain("SIP header");
      expect(connection.transfer).not.toHaveBeenCalled();
    });
  }

  test("test_sip_refer_sends_sip_header_values_as_strings", async () => {
    const [transport, connection] = makeTransport();
    setActiveCall(connection, 7);
    transport._dialInSessionId = "7";

    const settings = { toEndPoint: "sip:9197@x.com", sipHeaders: { "X-Case": 1234 } };
    expect(await transport.sipRefer(settings)).toBeNull();
    expect(connection.transfer).toHaveBeenCalledTimes(1);
    expect(connection.transfer).toHaveBeenCalledWith("sip:9197@x.com", {
      headers: { "X-Case": "1234" },
    });
  });

  test("test_sip_refer_refuses_headers_in_both_places", async () => {
    const [transport, connection] = makeTransport();
    setActiveCall(connection, 7);
    transport._dialInSessionId = "7";

    const error = await transport.sipRefer({
      toEndPoint: "sip:9197@x.com?X-A=1",
      sipHeaders: { "X-B": "2" },
    });
    expect(error).toContain("both toEndPoint and sipHeaders");
    expect(connection.transfer).not.toHaveBeenCalled();

    // Headers in the URI alone still go through untouched, as before.
    expect(await transport.sipRefer({ toEndPoint: "sip:9197@x.com?X-A=1" })).toBeNull();
    expect(connection.transfer).toHaveBeenCalledTimes(1);
    expect(connection.transfer).toHaveBeenCalledWith("sip:9197@x.com?X-A=1", { headers: null });
  });

  test("test_sip_attended_transfer_dials_consult_then_splices", async () => {
    const [transport, connection] = makeTransport();
    setActiveCall(connection, 7);
    transport._dialInSessionId = "7";
    connection.attendedTransfer = mock(async (..._args: unknown[]) => {});
    const consult = fakeConsult();
    connection.consultConnection = mock(() => consult);

    // Bad inputs are refused before any consult leg is placed.
    expect(await transport.sipAttendedTransfer({})).toBe(
      "Can't transfer SIP call if 'toEndPoint' is not set",
    );
    expect(
      await transport.sipAttendedTransfer({
        sessionId: "999",
        toEndPoint: "sip:9196@example.com",
      }),
    ).toBe("no such session");
    expect(connection.consultConnection).not.toHaveBeenCalled();

    // Happy path: dial the target, confirm it answered, splice, tear the
    // consult leg down.
    expect(await transport.sipAttendedTransfer({ toEndPoint: "sip:9196@example.com" })).toBeNull();
    expect(consult.connect).toHaveBeenCalledTimes(1);
    expect(consult.dial).toHaveBeenCalledTimes(1);
    expect(consult.dial).toHaveBeenCalledWith("sip:9196@example.com", { headers: null });
    expect(consult.waitEstablished).toHaveBeenCalledTimes(1);
    expect(connection.attendedTransfer).toHaveBeenCalledTimes(1);
    expect(connection.attendedTransfer).toHaveBeenCalledWith(consult);
    expect(consult.disconnect).toHaveBeenCalledTimes(1);
  });

  test("test_sip_attended_transfer_sends_sip_headers_on_the_consult_call", async () => {
    const [transport, connection] = makeTransport();
    setActiveCall(connection, 7);
    transport._dialInSessionId = "7";
    connection.attendedTransfer = mock(async (..._args: unknown[]) => {});
    const consult = fakeConsult();
    connection.consultConnection = mock(() => consult);

    const headers = { "User-to-User": "56a390f3;encoding=hex", "X-Case": "1234" };
    const settings = { toEndPoint: "sip:9196@example.com", sipHeaders: headers };
    expect(await transport.sipAttendedTransfer(settings)).toBeNull();

    expect(consult.dial).toHaveBeenCalledTimes(1);
    expect(consult.dial).toHaveBeenCalledWith("sip:9196@example.com", { headers });
    expect(connection.attendedTransfer).toHaveBeenCalledTimes(1);
    expect(connection.attendedTransfer).toHaveBeenCalledWith(consult);
  });

  const attendedMalformed: Array<[string, unknown]> = [
    ["'X-Case: 1'", "X-Case: 1"],
    ["{'Call-ID': 'abc'}", { "Call-ID": "abc" }],
  ];
  for (const [label, sipHeaders] of attendedMalformed) {
    test(`test_sip_attended_transfer_refuses_malformed_sip_headers[${label}]`, async () => {
      const [transport, connection] = makeTransport();
      setActiveCall(connection, 7);
      transport._dialInSessionId = "7";
      connection.consultConnection = mock(() => fakeConsult());

      const error = await transport.sipAttendedTransfer({
        toEndPoint: "sip:9196@example.com",
        sipHeaders,
      });

      expect(error).toContain("SIP header");
      expect(connection.consultConnection).not.toHaveBeenCalled();
    });
  }

  test("test_sip_attended_transfer_failure_cleans_up_and_resumes", async () => {
    const [transport, connection] = makeTransport();
    setActiveCall(connection, 7);
    transport._dialInSessionId = "7";
    connection.attendedTransfer = mock(async () => {
      throw new Error("replaces_unsupported");
    });
    connection.resume = mock(async () => {});
    const consult = fakeConsult();
    connection.consultConnection = mock(() => consult);

    const error = await transport.sipAttendedTransfer({ toEndPoint: "sip:9196@example.com" });

    expect(error).toContain("replaces_unsupported");
    expect(consult.disconnect).toHaveBeenCalledTimes(1); // consult leg torn down even on failure
    // A failed splice leaves the active call on hold; it must be resumed.
    expect(connection.resume).toHaveBeenCalledTimes(1);
  });

  test("test_sip_attended_transfer_setup_failure_leaves_active_call_alone", async () => {
    // A consult leg that never establishes must not touch the active call:
    // the splice never held it, so there is nothing to resume.
    const [transport, connection] = makeTransport();
    setActiveCall(connection, 7);
    transport._dialInSessionId = "7";
    connection.attendedTransfer = mock(async (..._args: unknown[]) => {});
    connection.resume = mock(async () => {});
    const consult = fakeConsult();
    consult.waitEstablished = mock(async () => {
      throw new Error("no answer");
    });
    connection.consultConnection = mock(() => consult);

    const error = await transport.sipAttendedTransfer({ toEndPoint: "sip:9196@example.com" });

    expect(error).toContain("no answer");
    expect(connection.attendedTransfer).not.toHaveBeenCalled();
    expect(connection.resume).not.toHaveBeenCalled();
    expect(consult.disconnect).toHaveBeenCalledTimes(1);
  });

  test("test_transfer_close_reports_transferred_reason", async () => {
    // A completed transfer closes the active call; the connection flags it from the
    // call's close cause, so the transport reports reason "transferred" for a bot
    // to tell it apart from a hangup. The internal flag is not leaked downstream.
    const [transport, connection] = makeTransport();
    const recorded = recordEvents(transport, ["on_dialin_stopped"]);

    const closed = {
      ...IN_PAYLOAD,
      reason: "Call transfered",
      transferred: true,
      established: true,
    };
    await connection._callEventHandler("call_closed", closed);
    await settle();

    const stopped = (recorded[0] as Any)[1][0];
    expect(stopped.reason).toBe("transferred");
    expect("transferred" in stopped).toBe(false); // internal flag, not exposed to the bot
  });

  test("test_hangup_during_transfer_not_reported_as_transferred", async () => {
    // A caller hangup racing an in-flight REFER closes with a normal reason (the
    // connection flags only a transferred close cause), so it is reported
    // as the hangup — the pre-set-flag race that mislabeled it is gone.
    const [transport, connection] = makeTransport();
    const recorded = recordEvents(transport, ["on_dialin_stopped"]);

    const closed = { ...IN_PAYLOAD, reason: "hangup", established: true };
    await connection._callEventHandler("call_closed", closed);
    await settle();

    const stopped = (recorded[0] as Any)[1][0];
    expect(stopped.reason).toBe("hangup");
  });

  test("test_write_audio_frame_resamples_to_call_rate", async () => {
    const [transport, connection] = makeTransport();
    const output = new SIPOutputTransport(transport, connection, transport._params);
    connection.audioInfo = mock(() => txInfo());
    connection.writeAudio = mock(lengthOf);

    // Feed a run of 20 ms frames; the QQ resampler produces output from
    // the very first chunk (that near-zero priming is the point of QQ).
    for (let i = 0; i < 10; i++) {
      const frame = new OutputAudioRawFrame({
        audio: repeatBytes([1, 0], 320),
        sampleRate: 16000,
        numChannels: 1,
      });
      expect(await output.writeFrame(frame)).toBe(true);
    }

    const written = concat(connection.writeAudio.mock.calls.map((c: Any) => c[0]));
    // 200 ms in at 16 kHz -> ~100 ms (3200 bytes) out at 8 kHz.
    expect(written.length).toBeGreaterThanOrEqual(2800);
    expect(written.length).toBeLessThanOrEqual(3400);
  });

  test("test_write_audio_frame_follows_a_change_of_the_call_rate", async () => {
    // A renegotiation moves the call from an 8 kHz codec to a 48 kHz one.
    const [transport, connection] = makeTransport();
    const output = new SIPOutputTransport(transport, connection, transport._params);
    connection.audioInfo = mock(() => txInfo({ txSampleRate: 8000 }));
    connection.writeAudio = mock(lengthOf);
    const frame = new OutputAudioRawFrame({
      audio: repeatBytes([1, 0], 320),
      sampleRate: 16000,
      numChannels: 1,
    });

    for (let i = 0; i < 5; i++) {
      expect(await output.writeFrame(frame)).toBe(true);
    }
    connection.writeAudio.mockClear();
    connection.audioInfo = mock(() => txInfo({ txSampleRate: 48000 }));
    for (let i = 0; i < 5; i++) {
      expect(await output.writeFrame(frame)).toBe(true);
    }

    const written = concat(connection.writeAudio.mock.calls.map((c: Any) => c[0]));
    // 100 ms in at 16 kHz -> ~100 ms (9600 bytes) out at 48 kHz.
    expect(written.length).toBeGreaterThanOrEqual(8400);
    expect(written.length).toBeLessThanOrEqual(10200);
  });

  test("test_write_audio_frame_upmixes_mono_to_call_channels", async () => {
    const [transport, connection] = makeTransport();
    const output = new SIPOutputTransport(transport, connection, transport._params);
    connection.audioInfo = mock(() => txInfo({ txSampleRate: 48000, txChannels: 2 }));
    connection.writeAudio = mock(lengthOf);

    const frame = new OutputAudioRawFrame({
      audio: bytes(2, 0, 4, 0),
      sampleRate: 48000,
      numChannels: 1,
    });
    await output.writeFrame(frame);

    expect(connection.writeAudio).toHaveBeenCalledTimes(1);
    expect(connection.writeAudio).toHaveBeenCalledWith(bytes(2, 0, 2, 0, 4, 0, 4, 0));
  });

  const pipelineToCall: Array<[number, number, Uint8Array, Uint8Array]> = [
    [1, 1, bytes(2, 0, 4, 0), bytes(2, 0, 4, 0)],
    [1, 2, bytes(2, 0, 4, 0), bytes(2, 0, 2, 0, 4, 0, 4, 0)],
    [2, 1, bytes(2, 0, 4, 0, 6, 0, 8, 0), bytes(3, 0, 7, 0)],
    [2, 2, bytes(2, 0, 4, 0, 6, 0, 8, 0), bytes(2, 0, 4, 0, 6, 0, 8, 0)],
  ];
  for (const [outChannels, txChannels, audio, written] of pipelineToCall) {
    test(`test_write_audio_frame_converts_pipeline_channels_to_call_channels[${outChannels}-${txChannels}]`, async () => {
      const [transport, connection] = makeTransport(null, { audioOutChannels: outChannels });
      const output = new SIPOutputTransport(transport, connection, transport._params);
      connection.audioInfo = mock(() => txInfo({ txSampleRate: 48000, txChannels }));
      connection.writeAudio = mock(lengthOf);

      const frame = new OutputAudioRawFrame({
        audio,
        sampleRate: 48000,
        numChannels: outChannels,
      });
      expect(await output.writeFrame(frame)).toBe(true);

      expect(connection.writeAudio).toHaveBeenCalledTimes(1);
      expect(connection.writeAudio).toHaveBeenCalledWith(written);
    });
  }

  test("test_write_audio_frame_resamples_two_channels_through_mono", async () => {
    const [transport, connection] = makeTransport(null, { audioOutChannels: 2 });
    const output = new SIPOutputTransport(transport, connection, transport._params);
    connection.audioInfo = mock(() => txInfo({ txSampleRate: 48000, txChannels: 2 }));
    const written: number[] = [];
    connection.writeAudio = mock((b: Uint8Array) => {
      for (const v of b) written.push(v);
      return b.length;
    });

    // 100 ms of 16 kHz stereo, both channels alike.
    const frame = new OutputAudioRawFrame({
      audio: repeatBytes([0x10, 0], 3200),
      sampleRate: 16000,
      numChannels: 2,
    });
    await output.writeFrame(frame);
    await output.writeFrame(frame);

    // 200 ms of 48 kHz stereo is 9600 frames of 4 bytes, less whatever the
    // resampler still holds; both channels of every frame are equal.
    expect(written.length % 4).toBe(0);
    expect(written.length).toBeGreaterThanOrEqual(30000);
    expect(written.length).toBeLessThanOrEqual(38400);
    for (const [left, right] of stereoRows(Uint8Array.from(written))) {
      expect(left).toBe(right);
    }
  });

  const ownChannelCount: Array<[number, Uint8Array]> = [
    [2, bytes(2, 0, 2, 0, 4, 0, 4, 0)],
    [1, bytes(2, 0, 4, 0)],
  ];
  for (const [txChannels, written] of ownChannelCount) {
    test(`test_write_audio_frame_converts_from_the_frames_own_channel_count[${txChannels}]`, async () => {
      // The base output transport labels a chunk with its source frame's
      // channel count, so mono TTS audio arrives mono at audio_out_channels=2.
      const [transport, connection] = makeTransport(null, { audioOutChannels: 2 });
      const output = new SIPOutputTransport(transport, connection, transport._params);
      connection.audioInfo = mock(() => txInfo({ txSampleRate: 48000, txChannels }));
      connection.writeAudio = mock(lengthOf);

      const mono = new OutputAudioRawFrame({
        audio: bytes(2, 0, 4, 0),
        sampleRate: 48000,
        numChannels: 1,
      });
      expect(await output.writeFrame(mono)).toBe(true);

      expect(connection.writeAudio).toHaveBeenCalledTimes(1);
      expect(connection.writeAudio).toHaveBeenCalledWith(written);
    });
  }

  test("test_mono_tts_and_end_silence_reach_a_two_channel_call", async () => {
    // Through the base output transport: a mono TTS frame, then the mono
    // silence the base sends before the pipeline ends.
    const [transport, connection] = makeTransport(null, {
      audioOutChannels: 2,
      audioOutSampleRate: 48000,
    });
    const output: Any = new SIPOutputTransport(transport, connection, transport._params);
    connection.audioInfo = mock(() => txInfo({ txSampleRate: 48000, txChannels: 2 }));
    const written: number[] = [];
    connection.writeAudio = mock((b: Uint8Array) => {
      for (const v of b) written.push(v);
      return b.length;
    });

    // 40 ms of mono fills exactly one output chunk at two channels.
    const speech = new TTSAudioRawFrame({
      audio: repeatBytes([2, 0], 1920),
      sampleRate: 48000,
      numChannels: 1,
    });
    const [, upFrames] = await runTest(output, { framesToSend: [speech] });

    expect(upFrames.filter((f) => f instanceof ErrorFrame)).toEqual([]);
    const samples = stereoRows(Uint8Array.from(written));
    for (const [left, right] of samples) {
      expect(left).toBe(right);
    }
    for (const [left] of samples.slice(0, 1920)) {
      expect(left).toBe(2);
    }
    for (const [left] of samples.slice(1920)) {
      expect(left).toBe(0);
    }
    // The speech, then the base's end-of-call silence, at real-time length.
    expect(samples.length).toBe(1920 + 48000 * output._params.audioOutEndSilenceSecs);
  });

  test("test_params_reject_unsupported_channel_counts", () => {
    expect(() => makeTransport(null, { audioInChannels: 3 })).toThrow(/audioInChannels/);
    expect(() => makeTransport(null, { audioOutChannels: 0 })).toThrow(/audioOutChannels/);
  });

  test("test_write_audio_frame_without_ready_call_returns_false", async () => {
    const [transport, connection] = makeTransport();
    const output = new SIPOutputTransport(transport, connection, transport._params);
    connection.audioInfo = mock(() => null);

    const frame = new OutputAudioRawFrame({
      audio: repeatBytes([1, 0], 320),
      sampleRate: 16000,
      numChannels: 1,
    });
    expect(await output.writeFrame(frame)).toBe(false);
  });

  test("test_write_audio_frame_retries_rejected_remainder", async () => {
    const [transport, connection] = makeTransport();
    const output = new SIPOutputTransport(transport, connection, transport._params);
    connection.audioInfo = mock(() => txInfo());
    // The transmit buffer takes half the first time, the rest on retry.
    connection.writeAudio = sideEffects(320, 320);

    const frame = new OutputAudioRawFrame({
      audio: repeatBytes([1, 0], 320),
      sampleRate: 8000,
      numChannels: 1,
    });
    expect(await output.writeFrame(frame)).toBe(true);

    const [first, second] = connection.writeAudio.mock.calls;
    expect(first[0].length).toBe(640);
    expect(second[0].length).toBe(320); // only the rejected remainder
  });

  test("test_write_audio_frame_sleeps_off_excess_buffer", async () => {
    const [transport, connection] = makeTransport();
    const output = new SIPOutputTransport(transport, connection, transport._params);
    // 8 kHz mono: high water is 1280 bytes (80 ms); report 3200 buffered.
    connection.audioInfo = mock(() => txInfo({ txBuffered: 3200 }));
    connection.writeAudio = mock(lengthOf);

    const frame = new OutputAudioRawFrame({
      audio: repeatBytes([1, 0], 160),
      sampleRate: 8000,
      numChannels: 1,
    });
    const sleepSpy = spyOn(asyncio, "sleep").mockImplementation(async () => {});
    try {
      expect(await output.writeFrame(frame)).toBe(true);

      // (3200 - 1280) bytes of excess at 16000 bytes/s -> 0.12 s.
      expect(sleepSpy).toHaveBeenCalledTimes(1);
      expect(sleepSpy.mock.calls[0]?.[0]).toBeCloseTo(0.12, 6);
    } finally {
      sleepSpy.mockRestore();
    }
  });

  test("test_write_audio_frame_bails_when_call_dies_mid_retry", async () => {
    const [transport, connection] = makeTransport();
    const output = new SIPOutputTransport(transport, connection, transport._params);
    // Ready at first, gone when the rejected remainder re-probes.
    connection.audioInfo = sideEffects(txInfo(), null);
    connection.writeAudio = mock(() => 0);

    const frame = new OutputAudioRawFrame({
      audio: repeatBytes([1, 0], 160),
      sampleRate: 8000,
      numChannels: 1,
    });
    expect(await output.writeFrame(frame)).toBe(false);
  });

  test("test_audio_warning_routed_by_direction", async () => {
    // Direction and session id ride on the event itself, captured when
    // the warning fired — the call may already be detached by now.
    const [transport, connection] = makeTransport();
    const recorded = recordEvents(transport, ["on_dialin_warning", "on_dialout_warning"]);

    await connection._callEventHandler("audio_warning", "rx underrun", "in", "9");
    await settle();
    expect((recorded[0] as Any)[0]).toBe("on_dialin_warning");
    expect((recorded[0] as Any)[1][0]).toEqual({ sessionId: "9", errorMsg: "rx underrun" });

    await connection._callEventHandler("audio_warning", "tx starved", "out", "7");
    await settle();
    expect((recorded[1] as Any)[0]).toBe("on_dialout_warning");
  });

  test("test_interruption_flushes_transmit_buffer", async () => {
    const connection = makeConnection();
    connection.flushTx = mock(() => {});
    const params = new SIPParams({ audioOutEnabled: true });
    const transport = new SIPTransport(connection, params);
    const output = new SIPOutputTransport(transport, connection, params);

    const base = spyOn(BaseOutputTransport.prototype, "processFrame").mockImplementation(
      async () => {},
    );
    try {
      await output.processFrame(new InterruptionFrame(), FrameDirection.DOWNSTREAM);

      expect(connection.flushTx).toHaveBeenCalledTimes(1);
      expect(base).toHaveBeenCalledTimes(1);
    } finally {
      base.mockRestore();
    }
  });

  test("test_set_video_direction_never_raises", async () => {
    const [transport, connection] = makeTransport();

    expect(await transport.setVideoDirection("sendrecv")).toBe("transport has no active call");

    setActiveCall(connection);
    connection.setVideoDirection = mock(async (..._args: unknown[]) => {});
    expect(await transport.addVideo()).toBeNull();
    expect(connection.setVideoDirection).toHaveBeenLastCalledWith("sendrecv");

    connection.setVideoDirection = mock(async () => {
      throw new Error("retry shortly");
    });
    const error = await transport.removeVideo();
    expect(error).not.toBeNull();
    expect(error).toContain("retry shortly");
  });

  test("test_start_dialout_video_direction_passthrough", async () => {
    const [transport, connection] = makeTransport();

    await transport.startDialout({ sipUri: "sip:x@example.com", video: "inactive" });
    expect(connection.dial).toHaveBeenCalledTimes(1);
    expect(connection.dial).toHaveBeenCalledWith("sip:x@example.com", {
      headers: null,
      video: "inactive",
    });
  });

  test("test_renegotiation_fires_participant_updated", async () => {
    const [transport, connection] = makeTransport();
    const recorded = recordEvents(transport, ["on_participant_updated"]);

    await connection._callEventHandler("renegotiated", { ...IN_PAYLOAD, sdp: "offer" });
    await settle();

    expect(recorded.length).toBeGreaterThan(0);
    expect((recorded[0] as Any)[0]).toBe("on_participant_updated");
  });

  test("test_remote_hold_fires_participant_updated", async () => {
    const [transport, connection] = makeTransport();
    const recorded = recordEvents(transport, ["on_participant_updated"]);

    const payload = { ...IN_PAYLOAD, on: true };
    await connection._callEventHandler("remote_hold", payload);
    await settle();

    const participant = (recorded[0] as Any)[1][0];
    expect(participant.media).toEqual({ onHold: true });
  });

  test("test_dialout_failure_fires_dialout_error", async () => {
    const [transport, connection] = makeTransport();
    const recorded = recordEvents(transport, ["on_dialout_error"]);

    const failure = { sessionId: "7", error: "CallBusy", message: "busy here" };
    await connection._callEventHandler("call_failed", failure);
    await settle();

    expect((recorded[0] as Any)[1][0]).toEqual({
      sessionId: "7",
      errorMsg: "busy here",
      error: "CallBusy",
    });
  });

  test("test_write_dtmf_without_call_does_not_raise", async () => {
    // A DTMF frame can arrive with no active call (queued across a
    // hangup); raising would kill the media sender task for the session.
    const [transport, connection] = makeTransport();
    const output: Any = transport.output();

    await output.writeFrame(new OutputDTMFFrame({ button: KeypadEntry.ONE }));

    expect(connection.sendDtmf).not.toHaveBeenCalled();
  });

  test("test_connect_failure_fires_on_error", async () => {
    const [transport, connection] = makeTransport();
    connection.connect = mock(async () => {
      throw new Error("401 Unauthorized");
    });
    const recorded = recordEvents(transport, ["on_error"]);
    const output: Any = transport.output();

    const base = spyOn(BaseOutputTransport.prototype, "setup").mockImplementation(async () => {});
    try {
      await expect(output.setup({})).rejects.toThrow(Error);
    } finally {
      base.mockRestore();
    }
    await settle();

    expect((recorded[0] as Any)[1][0]).toBe("401 Unauthorized");
  });

  /** A `SIPInputTransport` in streaming mode with a mocked frame sink. */
  function makeInput(paramsKwargs: SIPParamsOptions = {}): [Any, Any] {
    const [transport, connection] = makeTransport(null, paramsKwargs);
    const inputTransport: Any = new SIPInputTransport(transport, connection, transport._params);
    inputTransport._streaming = true;
    inputTransport.pushAudioFrame = mock(async (..._args: unknown[]) => {});
    return [inputTransport, connection];
  }

  test("test_receive_audio_pushes_input_frames", async () => {
    const [inputTransport, connection] = makeInput();
    inputTransport._sampleRate = 8000; // pipeline rate == call rate: no resampling
    connection.audioInfo = mock(() => ({ rxSampleRate: 8000, rxChannels: 1 }));
    const pcm = repeatBytes([1, 0], 160); // 20 ms at 8 kHz
    // One poll with audio, one empty poll, then cancellation — which
    // must escape the reader untouched.
    connection.readAudio = sideEffects(pcm, new Uint8Array(0), new CancelledError());

    await expect(inputTransport._receiveAudio()).rejects.toBeInstanceOf(CancelledError);

    const frame = inputTransport.pushAudioFrame.mock.calls.at(-1)[0];
    expect(frame).toBeInstanceOf(InputAudioRawFrame);
    expect(frame.audio).toEqual(pcm);
    expect(frame.sampleRate).toBe(8000);
    expect(frame.numChannels).toBe(1);
  });

  test("test_receive_audio_resamples_to_pipeline_rate", async () => {
    const [inputTransport, connection] = makeInput();
    inputTransport._sampleRate = 16000; // call is 8 kHz: upsample
    connection.audioInfo = mock(() => ({ rxSampleRate: 8000, rxChannels: 1 }));
    const pcm = repeatBytes([1, 0], 160);
    connection.readAudio = sideEffects(pcm, pcm, new CancelledError());

    await expect(inputTransport._receiveAudio()).rejects.toBeInstanceOf(CancelledError);

    expect(inputTransport.pushAudioFrame).toHaveBeenCalled();
    const frame = inputTransport.pushAudioFrame.mock.calls.at(-1)[0];
    expect(frame.sampleRate).toBe(16000);
    expect(frame.audio.length).toBeGreaterThan(0);
  });

  test("test_receive_audio_follows_a_change_of_the_call_rate", async () => {
    // A renegotiation moves the call from an 8 kHz mono codec to a 48 kHz
    // stereo one; the reader keeps delivering audio.
    const [inputTransport, connection] = makeInput();
    inputTransport._sampleRate = 16000;
    inputTransport.pushError = mock(async (..._args: unknown[]) => {});
    const narrow = { rxSampleRate: 8000, rxChannels: 1 };
    const wide = { rxSampleRate: 48000, rxChannels: 2 };
    connection.audioInfo = sideEffects(narrow, wide, wide);
    connection.readAudio = sideEffects(
      repeatBytes([1, 0], 160),
      repeatBytes([1, 0], 1920),
      new CancelledError(),
    );

    await expect(inputTransport._receiveAudio()).rejects.toBeInstanceOf(CancelledError);

    expect(inputTransport.pushError).not.toHaveBeenCalled();
    const frames = inputTransport.pushAudioFrame.mock.calls.map((c: Any) => c[0]);
    expect(frames.length).toBe(2);
    for (const frame of frames) {
      expect(frame.sampleRate).toBe(16000);
      expect(frame.audio.length).toBeGreaterThan(0);
    }
  });

  test("test_receive_audio_downmixes_interleaved_channels", async () => {
    const [inputTransport, connection] = makeInput();
    inputTransport._sampleRate = 48000; // pipeline rate == call rate: no resampling
    connection.audioInfo = mock(() => ({ rxSampleRate: 48000, rxChannels: 2 }));
    const pcm = bytes(2, 0, 4, 0, 6, 0, 8, 0); // two interleaved L/R frames
    connection.readAudio = sideEffects(pcm, new CancelledError());

    await expect(inputTransport._receiveAudio()).rejects.toBeInstanceOf(CancelledError);

    expect(connection.readAudio).toHaveBeenLastCalledWith(7680); // 40 ms of 48 kHz stereo
    const frame = inputTransport.pushAudioFrame.mock.calls.at(-1)[0];
    expect(frame.audio).toEqual(bytes(3, 0, 7, 0));
  });

  const callToPipeline: Array<[number, number, Uint8Array, Uint8Array]> = [
    [1, 1, bytes(2, 0, 4, 0), bytes(2, 0, 4, 0)],
    [1, 2, bytes(2, 0, 4, 0, 6, 0, 8, 0), bytes(3, 0, 7, 0)],
    [2, 1, bytes(2, 0, 4, 0), bytes(2, 0, 2, 0, 4, 0, 4, 0)],
    [2, 2, bytes(2, 0, 4, 0, 6, 0, 8, 0), bytes(2, 0, 4, 0, 6, 0, 8, 0)],
  ];
  for (const [inChannels, rxChannels, pcm, pushed] of callToPipeline) {
    test(`test_receive_audio_converts_call_channels_to_pipeline_channels[${inChannels}-${rxChannels}]`, async () => {
      const [inputTransport, connection] = makeInput({ audioInChannels: inChannels });
      inputTransport._sampleRate = 48000; // pipeline rate == call rate: no resampling
      connection.audioInfo = mock(() => ({ rxSampleRate: 48000, rxChannels }));
      connection.readAudio = sideEffects(pcm, new CancelledError());

      await expect(inputTransport._receiveAudio()).rejects.toBeInstanceOf(CancelledError);

      const frame = inputTransport.pushAudioFrame.mock.calls.at(-1)[0];
      expect(frame.audio).toEqual(pushed);
      expect(frame.numChannels).toBe(inChannels);
    });
  }

  test("test_receive_audio_resamples_two_channels_through_mono", async () => {
    const [inputTransport, connection] = makeInput({ audioInChannels: 2 });
    inputTransport._sampleRate = 16000; // call is 48 kHz stereo: downsample
    connection.audioInfo = mock(() => ({ rxSampleRate: 48000, rxChannels: 2 }));
    const pcm = repeatBytes([0x10, 0], 3840); // 40 ms of 48 kHz stereo
    connection.readAudio = sideEffects(pcm, pcm, pcm, new CancelledError());

    await expect(inputTransport._receiveAudio()).rejects.toBeInstanceOf(CancelledError);

    const frames = inputTransport.pushAudioFrame.mock.calls.map((c: Any) => c[0]);
    expect(frames.length).toBeGreaterThan(0);
    for (const f of frames) {
      expect(f.numChannels).toBe(2);
      expect(f.sampleRate).toBe(16000);
    }
    const samples = stereoRows(concat(frames.map((f: Any) => f.audio)));
    for (const [left, right] of samples) {
      expect(left).toBe(right);
    }
  });

  test("test_receive_audio_surfaces_unexpected_errors", async () => {
    const [inputTransport, connection] = makeInput();
    inputTransport.pushError = mock(async (..._args: unknown[]) => {});
    connection.audioInfo = mock(() => ({ rxSampleRate: 8000, rxChannels: 1 }));
    connection.readAudio = sideEffects(new Error("runtime is dead"));

    await inputTransport._receiveAudio();

    expect(inputTransport.pushError).toHaveBeenCalledTimes(1);
    expect(inputTransport.pushError.mock.calls[0][0]).toContain("runtime is dead");
  });

  test("test_registered_maps_to_dialin_ready_and_before_leave_once", async () => {
    const [transport, connection] = makeTransport();
    const recorded = recordEvents(transport, ["on_dialin_ready", "on_before_leave"]);

    await connection._callEventHandler("registered", "sip:1001@example.com");
    await settle();
    expect(recorded[0]).toEqual(["on_dialin_ready", ["sip:1001@example.com"]]);

    await transport._beforeLeave();
    await transport._beforeLeave();
    await settle();
    expect(recorded.filter(([name]) => name === "on_before_leave").length).toBe(1);
  });
});
