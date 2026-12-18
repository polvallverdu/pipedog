// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_livekit_dtmf.py

/** Native LiveKit DTMF sequences and observable send failures. */

import { describe, expect, mock, test } from "bun:test";
import { CancelledError } from "@pipedog/asyncio";
import { KeypadEntry } from "@pipedog/core/audio/dtmf/types";
import { OutputDTMFFrame, OutputDTMFUrgentFrame } from "@pipedog/core/frames/frames";
import {
  LiveKitOutputTransport,
  LiveKitTransportClient,
} from "@pipedog/transport-livekit/transport";

type Any = any;

const writeDtmf = (transport: unknown, frame: unknown): Promise<void> =>
  (LiveKitOutputTransport.prototype as Any)._writeDtmf.call(transport, frame);
const sendDtmf = (client: unknown, digit: string): Promise<void> =>
  (LiveKitTransportClient.prototype as Any).sendDtmf.call(client, digit);

describe("TestLiveKitDTMF", () => {
  test("test_every_digit_is_sent_in_order", async () => {
    for (const FrameType of [OutputDTMFFrame, OutputDTMFUrgentFrame]) {
      const sent: string[] = [];
      const transport = {
        _client: {
          sendDtmf: async (digit: string) => {
            sent.push(digit);
          },
        },
      };
      const frame = new FrameType({
        buttons: [KeypadEntry.ONE, KeypadEntry.TWO, KeypadEntry.POUND],
      });
      await writeDtmf(transport, frame);
      expect(sent).toEqual(["1", "2", "#"]);
    }
  });

  test("test_failure_stops_remaining_digits_and_is_observable", async () => {
    for (const FrameType of [OutputDTMFFrame, OutputDTMFUrgentFrame]) {
      const sent: string[] = [];
      const failure = new Error("gateway unavailable");
      const pushError = mock(async (..._args: unknown[]) => {});
      const transport = {
        _client: {
          sendDtmf: async (digit: string) => {
            sent.push(digit);
            if (digit === "2") throw failure;
          },
        },
        pushError,
      };
      const frame = new FrameType({
        buttons: [KeypadEntry.ONE, KeypadEntry.TWO, KeypadEntry.POUND],
      });
      await writeDtmf(transport, frame);
      expect(sent).toEqual(["1", "2"]);
      expect(pushError).toHaveBeenCalledTimes(1);
      expect((pushError.mock.calls[0]![1] as Any).exception).toBe(failure);
    }
  });

  test("test_cancelled_send_is_not_reported_as_a_publication_failure", async () => {
    const sendDtmfMock = mock(async (..._args: unknown[]) => {
      throw new CancelledError();
    });
    const pushError = mock(async (..._args: unknown[]) => {});
    const transport = { _client: { sendDtmf: sendDtmfMock }, pushError };
    const frame = new OutputDTMFFrame({ buttons: [KeypadEntry.ONE, KeypadEntry.TWO] });
    await expect(writeDtmf(transport, frame)).rejects.toBeInstanceOf(CancelledError);
    expect(sendDtmfMock).toHaveBeenCalledTimes(1);
    expect(sendDtmfMock).toHaveBeenCalledWith("1");
    expect(pushError).not.toHaveBeenCalled();
  });

  test("test_client_publishes_correct_code", async () => {
    const publish = mock(async (..._args: unknown[]) => {});
    const client = {
      _connected: true,
      room: { localParticipant: { publishDtmf: publish } },
    };
    await sendDtmf(client, "#");
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(11, "#");
  });

  test("test_client_does_not_swallow_gateway_failure", async () => {
    const client = {
      _connected: true,
      room: {
        localParticipant: {
          publishDtmf: mock(async () => {
            throw new Error("gateway");
          }),
        },
      },
    };
    await expect(sendDtmf(client, "1")).rejects.toThrow("gateway");
  });

  test("test_client_requires_connection_and_valid_digit", async () => {
    await expect(sendDtmf({ _connected: false }, "1")).rejects.toThrow(Error);
    await expect(sendDtmf({ _connected: true }, "x")).rejects.toThrow(RangeError);
  });
});
