// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_async_generator.py

import { describe, expect, test } from "bun:test";

import { type Frame, TextFrame } from "../src/frames/frames.ts";
import { AsyncGeneratorProcessor } from "../src/processors/async_generator.ts";
import { FrameSerializer, type SerializedData } from "../src/serializers/base_serializer.ts";
import { runTest } from "../src/tests/utils.ts";

/** Serializes a TextFrame as one payload per word. */
class _SplittingSerializer extends FrameSerializer {
  override async serialize(frame: Frame): Promise<SerializedData[]> {
    if (frame instanceof TextFrame) {
      return frame.text.split(/\s+/).filter((word) => word.length > 0);
    }
    return [];
  }

  override async deserialize(_data: SerializedData): Promise<Frame[]> {
    return [];
  }
}

describe("TestAsyncGeneratorProcessor", () => {
  test("test_every_payload_of_a_list_is_yielded_in_order", async () => {
    const processor = new AsyncGeneratorProcessor({ serializer: new _SplittingSerializer() });

    await runTest(processor, {
      framesToSend: [new TextFrame({ text: "hello there" }), new TextFrame({ text: "world" })],
      expectedDownFrames: [TextFrame, TextFrame],
    });

    const payloads: unknown[] = [];
    for await (const payload of processor.generator()) {
      payloads.push(payload);
    }
    expect(payloads).toEqual(["hello", "there", "world"]);
  });
});
