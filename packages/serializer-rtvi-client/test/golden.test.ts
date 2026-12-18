// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause

/**
 * Wire compatibility with upstream: replays what upstream's
 * RTVIClientSerializer produced for the same inputs
 * (tools/golden/serializers.py). The JSON text must be identical, down to
 * Python's `json.dumps` formatting.
 */

import { describe, expect, test } from "bun:test";
import {
  type Frame,
  OutputAudioRawFrame,
  OutputTransportMessageFrame,
  OutputTransportMessageUrgentFrame,
  TextFrame,
} from "@pipedog/core/frames/frames";
import { pyJsonDumps } from "@pipedog/core/utils/py_json";
import { RTVIClientSerializer } from "../src/rtvi_client.ts";
import golden from "./fixtures/golden.json";

type Any = any;

const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));

describe("rtvi client golden vectors", () => {
  test("serialize", async () => {
    // One serializer for the whole sequence: raw-audio ids increment.
    const serializer = new RTVIClientSerializer();
    for (const { input, out } of golden.serialize as Any[]) {
      let frame: Frame;
      if (input.kind === "message")
        frame = new OutputTransportMessageFrame({ message: input.message });
      else if (input.kind === "message_urgent")
        frame = new OutputTransportMessageUrgentFrame({ message: input.message });
      else if (input.kind === "audio")
        frame = new OutputAudioRawFrame({
          audio: fromHex(input.audio),
          sampleRate: input.sample_rate,
          numChannels: input.num_channels,
        });
      else frame = new TextFrame({ text: input.text });
      expect(await serializer.serialize(frame)).toEqual(out === null ? [] : [out]);
    }
  });

  for (const { input, frame: expected } of golden.deserialize as Any[]) {
    test(`deserialize ${input.slice(0, 90)}`, async () => {
      const frames = await new RTVIClientSerializer().deserialize(input);
      if (expected == null) {
        expect(frames).toEqual([]);
        return;
      }
      expect(frames).toHaveLength(1);
      expect(frames[0]?.constructor.name).toEqual(expected.type);
      expect(pyJsonDumps((frames[0] as Any).message)).toEqual(expected.message);
    });
  }
});
