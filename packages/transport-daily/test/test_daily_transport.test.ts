// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_daily_transport.py

/** Tests for the Daily transport. */

import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";

import { createTask, Event, Queue, TimeoutError, waitFor } from "@pipedog/asyncio";
import { KeypadEntry } from "@pipedog/core/audio/dtmf/types";
import {
  BotConnectedFrame,
  InputDTMFFrame,
  OutputTransportMessageFrame,
  OutputTransportMessageUrgentFrame,
  STTMetadataFrame,
} from "@pipedog/core/frames/frames";
import { Pipeline } from "@pipedog/core/pipeline/pipeline";
import { PipelineWorker } from "@pipedog/core/pipeline/worker";
import { FrameProcessor, type FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { DEEPGRAM_TTFS_P99 } from "@pipedog/core/services/stt_latency";
import { logger } from "@pipedog/core/utils/logger";
import { WorkerRunner } from "@pipedog/core/workers/runner";

import { daily } from "../src/daily";
import { DailyOutputDTMFFrame, DailyParams, DailyTransport } from "../src/transport";

// Python's MagicMock: any attribute is a mock function, created on first access.
function magicMock(): any {
  const store: Record<string, any> = {};
  return new Proxy(store, {
    get(target, key) {
      if (typeof key === "symbol" || key === "then") return undefined;
      if (!(key in target)) target[key] = mock();
      return target[key];
    },
    set(target, key, value) {
      target[key as string] = value;
      return true;
    },
  });
}

function _makeTransport(paramsOptions: ConstructorParameters<typeof DailyParams>[0] = {}): any {
  // The SDK is only mocked while the transport is built, as upstream's `patch(...)`.
  const originalInit = daily.Daily.init;
  const originalCallClient = daily.CallClient;
  daily.Daily.init = mock(() => {});
  // biome-ignore lint/complexity/useArrowFunction: it is called with `new`.
  daily.CallClient = function () {
    return magicMock();
  } as any;
  try {
    return new DailyTransport({
      roomUrl: "https://mock.daily.co/mock",
      token: null,
      botName: "bot",
      params: new DailyParams(paramsOptions),
    });
  } finally {
    daily.Daily.init = originalInit;
    daily.CallClient = originalCallClient;
  }
}

/** A `fetch` that plays back one response (or fails), standing in for aiohttp's ClientSession. */
function _mockFetch({
  status = 200,
  body = "",
  error = null,
}: {
  status?: number;
  body?: string;
  error?: Error | null;
} = {}) {
  return spyOn(globalThis, "fetch").mockImplementation((async () => {
    if (error) throw error;
    return new Response(body, { status });
  }) as any);
}

function _makeDialinTransport(): any {
  return _makeTransport({
    apiKey: "test-api-key",
    dialinSettings: { callId: "test-call", callDomain: "test-domain" },
  });
}

const asyncMock = (impl: (...args: any[]) => any = async () => undefined) => mock(impl);

afterEach(() => {
  mock.restore();
});

describe("test_daily_transport", () => {
  test("test_on_joined_pushes_stt_metadata_when_transcription_starts", async () => {
    const transport = _makeTransport({ transcriptionEnabled: true });
    transport.startTranscription = asyncMock(async () => null);
    const callNames: string[] = [];
    const input = {
      pushSttMetadataFrame: mock(async () => {
        callNames.push("push_stt_metadata_frame");
      }),
      pushFrame: mock(async (_frame: unknown) => {
        callNames.push("push_frame");
      }),
    };
    transport._input = input;

    await transport._onJoined({});

    expect(input.pushSttMetadataFrame).toHaveBeenCalledTimes(1);
    // BotConnectedFrame is pushed before the STT metadata frame.
    expect(callNames.indexOf("push_frame")).toBeLessThan(
      callNames.indexOf("push_stt_metadata_frame"),
    );
    const [frame] = input.pushFrame.mock.calls[0]!;
    expect(frame).toBeInstanceOf(BotConnectedFrame);
  });

  test("test_on_joined_skips_stt_metadata_when_transcription_fails", async () => {
    const transport = _makeTransport({ transcriptionEnabled: true });
    transport.startTranscription = asyncMock(async () => "some error");
    transport._onError = asyncMock();
    const input = { pushSttMetadataFrame: asyncMock(), pushFrame: asyncMock() };
    transport._input = input;

    await transport._onJoined({});

    expect(transport._onError).toHaveBeenCalledTimes(1);
    expect(input.pushSttMetadataFrame).not.toHaveBeenCalled();
    expect(input.pushFrame).toHaveBeenCalledTimes(1);
  });

  test("test_on_joined_skips_stt_metadata_when_transcription_disabled", async () => {
    const transport = _makeTransport();
    const input = { pushSttMetadataFrame: asyncMock(), pushFrame: asyncMock() };
    transport._input = input;

    await transport._onJoined({});

    expect(input.pushSttMetadataFrame).not.toHaveBeenCalled();
    expect(input.pushFrame).toHaveBeenCalledTimes(1);
  });

  test("test_push_stt_metadata_frame_contents", async () => {
    const transport = _makeTransport({ transcriptionEnabled: true });
    const inputTransport = transport.input();
    inputTransport.broadcastFrame = asyncMock();

    await inputTransport.pushSttMetadataFrame();

    expect(inputTransport.broadcastFrame).toHaveBeenCalledTimes(1);
    expect(inputTransport.broadcastFrame).toHaveBeenCalledWith(STTMetadataFrame, {
      serviceName: inputTransport.name,
      ttfsP99Latency: DEEPGRAM_TTFS_P99,
    });
  });

  test("test_on_dialin_ready_reports_http_error_and_ready_event", async () => {
    const transport = _makeDialinTransport();
    transport._onError = asyncMock();
    transport._callEventHandler = asyncMock();
    _mockFetch({ status: 503, body: "service unavailable" });

    await transport._onDialinReady("sip:test@example.com");

    expect(transport._onError).toHaveBeenCalledTimes(1);
    expect(transport._onError).toHaveBeenCalledWith(
      "Unable to handle dialin-ready event (status: 503, error: service unavailable)",
    );
    expect(transport._callEventHandler).toHaveBeenCalledTimes(1);
    expect(transport._callEventHandler).toHaveBeenCalledWith(
      "on_dialin_ready",
      "sip:test@example.com",
    );
  });

  const dialinReadyData: [string, string | Record<string, string>][] = [
    ["sip:test@example.com", "sip:test@example.com"],
    [
      "{'provider': 'signalwire', 'sipEndpoint': 'sip:test@example.com'}",
      { provider: "signalwire", sipEndpoint: "sip:test@example.com" },
    ],
  ];
  for (const [id, data] of dialinReadyData) {
    test(`test_on_dialin_ready_accepts_string_and_mapping[${id}]`, async () => {
      const transport = _makeDialinTransport();
      transport._handleDialinReady = asyncMock();
      transport._callEventHandler = asyncMock();

      await transport._onDialinReady(data);

      expect(transport._handleDialinReady).toHaveBeenCalledTimes(1);
      expect(transport._handleDialinReady).toHaveBeenCalledWith("sip:test@example.com");
      expect(transport._callEventHandler).toHaveBeenCalledTimes(1);
      expect(transport._callEventHandler).toHaveBeenCalledWith(
        "on_dialin_ready",
        "sip:test@example.com",
      );
    });
  }

  test("test_on_dialin_ready_reports_missing_sip_endpoint", async () => {
    const transport = _makeDialinTransport();
    transport._handleDialinReady = asyncMock();
    transport._callEventHandler = asyncMock();
    transport._onError = asyncMock();

    await transport._onDialinReady({ provider: "signalwire" });

    expect(transport._handleDialinReady).not.toHaveBeenCalled();
    expect(transport._callEventHandler).not.toHaveBeenCalled();
    expect(transport._onError).toHaveBeenCalledTimes(1);
  });

  test("test_on_dialin_ready_reports_timeout", async () => {
    const transport = _makeDialinTransport();
    transport._onError = asyncMock();
    _mockFetch({ error: new TimeoutError() });

    await transport._handleDialinReady("sip:test@example.com");

    expect(transport._onError).toHaveBeenCalledTimes(1);
    expect(transport._onError).toHaveBeenCalledWith(
      "Timeout handling dialin-ready event (https://api.daily.co/v1/dialin/pinlessCallUpdate)",
    );
  });

  test("test_on_dialin_ready_reports_unexpected_error", async () => {
    const transport = _makeDialinTransport();
    transport._onError = asyncMock();
    _mockFetch({ error: new Error("connection failed") });

    await transport._handleDialinReady("sip:test@example.com");

    expect(transport._onError).toHaveBeenCalledTimes(1);
    expect(transport._onError).toHaveBeenCalledWith(
      "Error handling dialin-ready event " +
        "(https://api.daily.co/v1/dialin/pinlessCallUpdate): connection failed",
    );
  });

  test("test_on_dialin_ready_does_not_report_success_as_error", async () => {
    const transport = _makeDialinTransport();
    transport._onError = asyncMock();
    _mockFetch();

    await transport._handleDialinReady("sip:test@example.com");

    expect(transport._onError).not.toHaveBeenCalled();
  });

  /** Return a transport client with session ids set and a fake Daily call client. */
  function _makeSessionClient({
    dialOut = "",
    dialIn = "",
  }: {
    dialOut?: string;
    dialIn?: string;
  } = {}): any {
    const transport = _makeTransport();
    const client = transport._client;
    client._dialOutSessionId = dialOut;
    client._dialInSessionId = dialIn;
    client._taskManager = { getEventLoop: () => ({}) };

    const _complete = (_settings: unknown, { completion }: { completion: (e: unknown) => void }) =>
      completion(null);
    client._client.sendDtmf = mock(_complete);
    client._client.sipRefer = mock(_complete);
    client._client.sipCallTransfer = mock(_complete);
    return client;
  }

  test("test_send_dtmf_falls_back_to_dial_in_session_id", async () => {
    const client = _makeSessionClient({ dialIn: "dial-in-session" });

    const error = await client.sendDtmf({ tones: "1" });

    expect(error).toBeNull();
    const settings = client._client.sendDtmf.mock.calls[0][0];
    expect(settings.sessionId).toBe("dial-in-session");
  });

  test("test_send_dtmf_prefers_dial_out_session_id_over_dial_in", async () => {
    const client = _makeSessionClient({ dialOut: "dial-out-session", dialIn: "dial-in-session" });

    const error = await client.sendDtmf({ tones: "1" });

    expect(error).toBeNull();
    const settings = client._client.sendDtmf.mock.calls[0][0];
    expect(settings.sessionId).toBe("dial-out-session");
  });

  test("test_send_dtmf_errors_without_any_session_id", async () => {
    const client = _makeSessionClient();

    const error = await client.sendDtmf({ tones: "1" });

    expect(error).toBe("Can't send DTMF if 'sessionId' is not set");
    expect(client._client.sendDtmf).not.toHaveBeenCalled();
  });

  test("test_sip_refer_falls_back_to_dial_in_session_id", async () => {
    const client = _makeSessionClient({ dialIn: "dial-in-session" });

    const error = await client.sipRefer({ toEndPoint: "sip:agent@example.com" });

    expect(error).toBeNull();
    const settings = client._client.sipRefer.mock.calls[0][0];
    expect(settings.sessionId).toBe("dial-in-session");
  });

  test("test_sip_refer_keeps_explicit_session_id", async () => {
    const client = _makeSessionClient({ dialOut: "dial-out-session" });

    const error = await client.sipRefer({
      sessionId: "explicit-session",
      toEndPoint: "sip:agent@example.com",
    });

    expect(error).toBeNull();
    const settings = client._client.sipRefer.mock.calls[0][0];
    expect(settings.sessionId).toBe("explicit-session");
  });

  test("test_sip_refer_errors_without_any_session_id", async () => {
    const client = _makeSessionClient();

    const error = await client.sipRefer({ toEndPoint: "sip:agent@example.com" });

    expect(error).toBe("Can't perform SIP REFER if 'sessionId' is not set");
    expect(client._client.sipRefer).not.toHaveBeenCalled();
  });

  test("test_dtmf_event_pushes_input_dtmf_frame", async () => {
    const transport = _makeTransport();
    const input = { pushFrame: asyncMock() };
    transport._input = input;
    transport._callEventHandler = asyncMock();

    await transport._onDtmfEvent({ sessionId: "s", tone: "5" });

    expect(transport._callEventHandler).toHaveBeenCalledTimes(1);
    expect(transport._callEventHandler).toHaveBeenCalledWith("on_dtmf_event", {
      sessionId: "s",
      tone: "5",
    });
    const [frame] = input.pushFrame.mock.calls[0]!;
    expect(frame).toBeInstanceOf(InputDTMFFrame);
    expect(frame.button).toBe(KeypadEntry.FIVE);
  });

  for (const tone of ["A", "D"]) {
    test(`test_dtmf_event_ignores_tone_outside_keypad[${tone}]`, async () => {
      const transport = _makeTransport();
      const input = { pushFrame: asyncMock() };
      transport._input = input;
      transport._callEventHandler = asyncMock();

      await transport._onDtmfEvent({ sessionId: "s", tone });

      expect(transport._callEventHandler).toHaveBeenCalledTimes(1);
      expect(input.pushFrame).not.toHaveBeenCalled();
    });
  }

  test("test_tone_outside_keypad_keeps_daily_events_flowing", async () => {
    const transport = _makeTransport();
    transport._input = { pushFrame: asyncMock() };
    const client = transport._client;
    client._joinedEvent.set();
    const queue = new Queue<[(...args: any[]) => unknown, any[]]>();
    const task = createTask(() => client._callbackTaskHandler(queue));
    const nextEvent = asyncMock();

    await queue.put([(data: any) => transport._onDtmfEvent(data), [{ sessionId: "s", tone: "A" }]]);
    await queue.put([nextEvent, [{ id: "caller" }]]);
    await waitFor(() => queue.join(), 1);

    expect(nextEvent).toHaveBeenCalledTimes(1);
    expect(nextEvent).toHaveBeenCalledWith({ id: "caller" });
    task.cancel();
  });

  test("test_failing_callback_keeps_daily_events_flowing", async () => {
    const client = _makeTransport()._client;
    client._joinedEvent.set();
    const queue = new Queue<[(...args: any[]) => unknown, any[]]>();
    const task = createTask(() => client._callbackTaskHandler(queue));
    const nextEvent = asyncMock();
    // The failure is logged, as upstream's `logger.exception`.
    spyOn(logger, "error").mockImplementation(() => {});

    async function failingCallback(_data: unknown) {
      throw new Error("boom");
    }

    await queue.put([failingCallback, [{ id: "caller" }]]);
    await queue.put([nextEvent, [{ id: "caller" }]]);
    await waitFor(() => queue.join(), 1);

    expect(nextEvent).toHaveBeenCalledTimes(1);
    expect(nextEvent).toHaveBeenCalledWith({ id: "caller" });
    expect(task.done()).toBe(false);
    task.cancel();
  });

  const reusedSettings: [string, Record<string, string>][] = [
    ["sendDtmf", { tones: "1" }],
    ["sipRefer", { toEndPoint: "sip:agent@example.com" }],
    ["sipCallTransfer", { toEndPoint: "+15551234567" }],
  ];
  for (const [method, settings] of reusedSettings) {
    test(`test_reused_settings_follow_the_current_session[${method}-${JSON.stringify(settings)}]`, async () => {
      const client = _makeSessionClient({ dialIn: "first-session" });

      expect(await client[method](settings)).toBeNull();
      client._dialInSessionId = "second-session";
      expect(await client[method](settings)).toBeNull();

      expect("sessionId" in settings).toBe(false);
      const [first, second] = client._client[method].mock.calls;
      expect(first[0].sessionId).toBe("first-session");
      expect(second[0].sessionId).toBe("second-session");
    });
  }

  test("test_dtmf_frame_pushes_error_when_send_fails", async () => {
    const transport = _makeTransport();
    const output = transport.output();
    output._client.sendDtmf = asyncMock(async () => "Can't send DTMF if 'sessionId' is not set");
    output.pushError = asyncMock();

    await output.writeFrame(new DailyOutputDTMFFrame({ button: KeypadEntry.ONE }));

    expect(output.pushError).toHaveBeenCalledTimes(1);
    expect(output.pushError).toHaveBeenCalledWith(
      "Unable to send DTMF: Can't send DTMF if 'sessionId' is not set",
    );
  });

  test("test_dtmf_frame_pushes_no_error_when_send_succeeds", async () => {
    const transport = _makeTransport();
    const output = transport.output();
    output._client.sendDtmf = asyncMock(async () => null);
    output.pushError = asyncMock();

    await output.writeFrame(new DailyOutputDTMFFrame({ button: KeypadEntry.ONE }));

    expect(output._client.sendDtmf).toHaveBeenCalledTimes(1);
    expect(output.pushError).not.toHaveBeenCalled();
  });

  for (const eventName of ["on_transcription_stopped", "on_transcription_error"]) {
    test(`test_transcription_events_accept_handlers[${eventName}]`, () => {
      const transport = _makeTransport();

      async function handler(..._args: unknown[]) {}

      transport.addEventHandler(eventName, handler);

      expect(transport._eventHandlers.get(eventName).handlers).toEqual([handler]);
    });
  }

  async function _joinClientSettings(transport: any): Promise<any> {
    const client = transport._client;
    client._getEventLoop = mock(() => ({}));
    client._client.join = mock(
      (_url: string, _token: string | null, { completion }: { completion: Function }) =>
        completion({}, null),
    );

    await client._join();

    return client._client.join.mock.calls[0][2].clientSettings;
  }

  test("test_join_sets_initial_receive_bitrate", async () => {
    const transport = _makeTransport({ initialReceiveBitrate: 2_500_000 });

    const clientSettings = await _joinClientSettings(transport);

    expect(clientSettings.connection).toEqual({ initialReceiveBitrate: 2_500_000 });
  });

  test("test_join_omits_connection_without_initial_receive_bitrate", async () => {
    const transport = _makeTransport();

    const clientSettings = await _joinClientSettings(transport);

    expect("connection" in clientSettings).toBe(false);
  });

  /** Return a joined transport client with fake callbacks and Daily calls. */
  async function _makeJoinedClient(): Promise<any> {
    const transport = _makeTransport();
    const client = transport._client;
    client._taskManager = { getEventLoop: () => ({}) };
    for (const name of [
      "onJoined",
      "onLeft",
      "onBeforeLeave",
      "onError",
      "onCallStateUpdated",
      "onNetworkConnectionStatusUpdated",
    ]) {
      client._callbacks[name] = asyncMock();
    }

    const _complete = (...args: any[]) => {
      const { completion } = args[args.length - 1];
      completion(null);
    };
    client._client.sendAppMessage = mock(_complete);
    client._client.leave = mock(_complete);
    client._join = asyncMock(async () => [{}, null]);

    await client.join();
    return client;
  }

  test("test_send_message_sends_while_connected", async () => {
    const client = await _makeJoinedClient();

    const error = await client.sendMessage(
      new OutputTransportMessageUrgentFrame({ message: { n: 1 } }),
    );

    expect(error).toBeNull();
    expect(client._client.sendAppMessage).toHaveBeenCalledTimes(1);
  });

  class _BlockedSetup extends FrameProcessor {
    override async setup(setup: FrameProcessorSetup): Promise<void> {
      await super.setup(setup);
      await new Event().wait();
    }
  }

  async function _blockForever(..._args: unknown[]): Promise<never> {
    return await new Event().wait().then(() => {
      throw new Error("unreachable");
    });
  }

  const frameTypes = [OutputTransportMessageFrame, OutputTransportMessageUrgentFrame];
  for (const frameType of frameTypes) {
    for (const [joinBlocks, id] of [
      [false, "joined"],
      [true, "join_blocks"],
    ] as const) {
      test(`test_sends_after_setup_timeout_are_dropped[${id}-${frameType.name}]`, async () => {
        const transport = _makeTransport({ audioInEnabled: false, audioOutEnabled: false });
        const client = transport._client;
        const callClient = client._client;
        client._taskManager = { getEventLoop: () => ({}) };
        if (joinBlocks) {
          client._join = asyncMock(_blockForever);
          await client.sendMessage(new frameType({ message: { n: 0 } }));
        } else {
          client._join = asyncMock(async () => [{}, null]);
        }
        client._leave = asyncMock(async () => null);
        for (const name of ["onJoined", "onLeft", "onBeforeLeave", "onError"]) {
          client._callbacks[name] = asyncMock();
        }
        const processors: FrameProcessor[] = [transport.input(), transport.output()];
        if (!joinBlocks) {
          processors.push(new _BlockedSetup());
        }
        const worker = new PipelineWorker(new Pipeline(processors), {
          setupTimeoutSecs: 0.5,
          enableRtvi: false,
        });
        const setupTimedOut = new Event();

        worker.eventHandler("on_setup_timeout", async (_worker) => {
          setupTimedOut.set();
        });

        const runner = new WorkerRunner({ handleSigint: false, handleSigterm: false });
        await runner.addWorkers(worker);
        try {
          await waitFor(() => runner.run(), 10);
        } finally {
          await runner.cancel();
        }

        expect(setupTimedOut.isSet()).toBe(true);
        expect(client._join).toHaveBeenCalledTimes(1);
        // The pipeline never started, so the client was released without leave().
        expect(client._leave).not.toHaveBeenCalled();
        expect(callClient.release).toHaveBeenCalledTimes(1);
        expect(client._client).toBeNull();

        let error = await client.sendMessage(new frameType({ message: { n: 1 } }));

        expect(error).toBeNull();
        expect(client._joinMessageQueue.length).toBe(0);
        expect(callClient.sendAppMessage).not.toHaveBeenCalled();

        error = await client.sendPrebuiltChatMessage("hello");
        expect(error).toBe("Can't send message if not joined");
        expect(callClient.sendPrebuiltChatMessage).not.toHaveBeenCalled();
      });
    }
  }

  test("test_call_ending_without_leave_reports_once_and_drops_messages", async () => {
    const client = await _makeJoinedClient();

    await client._handleCallStateUpdated("left");
    for (let n = 0; n < 3; n++) {
      const error = await client.sendMessage(
        new OutputTransportMessageUrgentFrame({ message: { n } }),
      );
      expect(error).toBeNull();
    }

    expect(client._callbacks.onError).toHaveBeenCalledTimes(1);
    expect(client._callbacks.onCallStateUpdated).toHaveBeenCalledTimes(1);
    expect(client._callbacks.onCallStateUpdated).toHaveBeenCalledWith("left");
    expect(client._client.sendAppMessage).not.toHaveBeenCalled();
  });

  test("test_repeated_left_reports_once", async () => {
    const client = await _makeJoinedClient();

    await client._handleCallStateUpdated("left");
    await client._handleCallStateUpdated("left");

    expect(client._callbacks.onError).toHaveBeenCalledTimes(1);
  });

  test("test_left_after_leave_is_not_an_error", async () => {
    const client = await _makeJoinedClient();

    await client.leave();
    await client._handleCallStateUpdated("left");

    expect(client._client.leave).toHaveBeenCalledTimes(1);
    expect(client._callbacks.onLeft).toHaveBeenCalledTimes(1);
    expect(client._callbacks.onError).not.toHaveBeenCalled();
    expect(client._callbacks.onCallStateUpdated).toHaveBeenCalledTimes(1);
    expect(client._callbacks.onCallStateUpdated).toHaveBeenCalledWith("left");
  });

  test("test_leave_after_call_ends_skips_daily_leave", async () => {
    const client = await _makeJoinedClient();

    await client._handleCallStateUpdated("left");
    await client.leave();

    expect(client._client.leave).not.toHaveBeenCalled();
    expect(client._callbacks.onBeforeLeave).toHaveBeenCalledTimes(1);
    expect(client._callbacks.onLeft).toHaveBeenCalledTimes(1);
    expect(client._callbacks.onError).toHaveBeenCalledTimes(1);
  });

  test("test_messages_after_leave_are_dropped", async () => {
    const client = await _makeJoinedClient();

    await client.leave();
    const error = await client.sendMessage(
      new OutputTransportMessageUrgentFrame({ message: { n: 1 } }),
    );

    expect(error).toBeNull();
    expect(client._joinMessageQueue.length).toBe(0);
    expect(client._client.sendAppMessage).not.toHaveBeenCalled();
  });

  test("test_other_call_states_keep_messages_flowing", async () => {
    const client = await _makeJoinedClient();

    await client._handleCallStateUpdated("leaving");
    const error = await client.sendMessage(
      new OutputTransportMessageUrgentFrame({ message: { n: 1 } }),
    );

    expect(error).toBeNull();
    expect(client._callbacks.onError).not.toHaveBeenCalled();
    expect(client._client.sendAppMessage).toHaveBeenCalledTimes(1);
  });

  test("test_transcription_started_leaves_unmanaged_session_alone", () => {
    const transport = _makeTransport({ transcriptionEnabled: false });
    const client = transport._client;
    client._callEventCallback = mock();

    client.onTranscriptionStarted({});

    expect(client._callEventCallback).not.toHaveBeenCalled();
  });

  test("test_transcription_started_scopes_to_captured_participants", async () => {
    const transport = _makeTransport({ transcriptionEnabled: true });
    const client = transport._client;
    await client.captureParticipantTranscription("user-1");
    client._callEventCallback = mock();
    // DIVERGENCE (test shape): upstream compares the queued callback with the bound
    // `client.update_transcription`; the TS callback is a closure over it, so run it.
    client.updateTranscription = asyncMock();

    client.onTranscriptionStarted({});

    expect(client._callEventCallback).toHaveBeenCalledTimes(1);
    const [callback, ...args] = client._callEventCallback.mock.calls[0];
    expect(args).toEqual([["user-1"]]);
    await callback(...args);
    expect(client.updateTranscription).toHaveBeenCalledTimes(1);
    expect(client.updateTranscription).toHaveBeenCalledWith(["user-1"]);
  });

  const _signalling = (event: string) => ({ connection: "signalling", event });

  test("test_signalling_interruption_warns_once_and_drops_messages", async () => {
    const client = await _makeJoinedClient();

    const warning = spyOn(logger, "warning").mockImplementation(() => {});
    await client._handleNetworkConnectionStatusUpdated(_signalling("interrupted"));
    await client._handleNetworkConnectionStatusUpdated(_signalling("interrupted"));
    for (let n = 0; n < 3; n++) {
      const error = await client.sendMessage(
        new OutputTransportMessageUrgentFrame({ message: { n } }),
      );
      expect(error).toBeNull();
    }

    expect(warning).toHaveBeenCalledTimes(1);
    expect(client._callbacks.onError).not.toHaveBeenCalled();
    expect(client._callbacks.onNetworkConnectionStatusUpdated).toHaveBeenCalledTimes(2);
    expect(client._client.sendAppMessage).not.toHaveBeenCalled();
  });

  test("test_signalling_reconnect_resumes_messages", async () => {
    const client = await _makeJoinedClient();

    await client._handleNetworkConnectionStatusUpdated(_signalling("interrupted"));
    await client._handleNetworkConnectionStatusUpdated(_signalling("connected"));
    const error = await client.sendMessage(
      new OutputTransportMessageUrgentFrame({ message: { n: 1 } }),
    );

    expect(error).toBeNull();
    expect(client._client.sendAppMessage).toHaveBeenCalledTimes(1);
  });

  test("test_signalling_flaps_follow_the_latest_event", async () => {
    const client = await _makeJoinedClient();

    for (const event of ["interrupted", "connected", "interrupted"]) {
      await client._handleNetworkConnectionStatusUpdated(_signalling(event));
    }
    const dropped = await client.sendMessage(
      new OutputTransportMessageUrgentFrame({ message: { n: 1 } }),
    );
    await client._handleNetworkConnectionStatusUpdated(_signalling("connected"));
    const sent = await client.sendMessage(
      new OutputTransportMessageUrgentFrame({ message: { n: 2 } }),
    );

    expect(dropped === null && sent === null).toBe(true);
    expect(client._callbacks.onError).not.toHaveBeenCalled();
    expect(client._callbacks.onNetworkConnectionStatusUpdated).toHaveBeenCalledTimes(4);
    expect(client._client.sendAppMessage).toHaveBeenCalledTimes(1);
  });

  test("test_call_ending_during_signalling_interruption_is_an_error", async () => {
    const client = await _makeJoinedClient();

    await client._handleNetworkConnectionStatusUpdated(_signalling("interrupted"));
    await client._handleCallStateUpdated("left");
    const error = await client.sendMessage(
      new OutputTransportMessageUrgentFrame({ message: { n: 1 } }),
    );

    expect(error).toBeNull();
    expect(client._callbacks.onError).toHaveBeenCalledTimes(1);
    expect(client._client.sendAppMessage).not.toHaveBeenCalled();
  });

  test("test_signalling_connected_while_connected_is_not_reported", async () => {
    const client = await _makeJoinedClient();

    await client._handleNetworkConnectionStatusUpdated(_signalling("connected"));

    expect(client._callbacks.onError).not.toHaveBeenCalled();
    expect(client._callbacks.onNetworkConnectionStatusUpdated).toHaveBeenCalledTimes(1);
    expect(client._callbacks.onNetworkConnectionStatusUpdated).toHaveBeenCalledWith(
      _signalling("connected"),
    );
  });

  test("test_media_transport_interruption_keeps_messages_flowing", async () => {
    const client = await _makeJoinedClient();

    await client._handleNetworkConnectionStatusUpdated({
      connection: "sendTransport",
      event: "interrupted",
    });
    const error = await client.sendMessage(
      new OutputTransportMessageUrgentFrame({ message: { n: 1 } }),
    );

    expect(error).toBeNull();
    expect(client._callbacks.onError).not.toHaveBeenCalled();
    expect(client._client.sendAppMessage).toHaveBeenCalledTimes(1);
  });

  test("test_output_reports_failed_sends_once_until_one_succeeds", async () => {
    const transport = _makeTransport();
    const output = transport.output();
    output.pushError = asyncMock();
    const results = ["Disconnected", "Disconnected", null, "Disconnected"];
    transport._client.sendMessage = asyncMock(async () => results.shift());

    for (let n = 0; n < 4; n++) {
      await output.writeFrame(new OutputTransportMessageUrgentFrame({ message: { n } }));
    }

    expect(output.pushError).toHaveBeenCalledTimes(2);
  });

  test("test_transcription_capture_continues_during_signalling_interruption", async () => {
    const client = await _makeJoinedClient();
    client._params.transcriptionEnabled = true;
    client._transcriptionStatus = { transcriptId: "t" };
    client.updateTranscription = asyncMock();

    await client._handleNetworkConnectionStatusUpdated(_signalling("interrupted"));
    await client.captureParticipantTranscription("participant");

    expect(client.updateTranscription).toHaveBeenCalledTimes(1);
    expect(client.updateTranscription).toHaveBeenCalledWith(["participant"]);
  });
});
