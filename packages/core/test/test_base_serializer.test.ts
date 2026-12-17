// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_base_serializer.py

import { beforeEach, describe, expect, test } from "bun:test";
import {
  Frame,
  OutputTransportMessageFrame,
  OutputTransportMessageUrgentFrame,
  TextFrame,
} from "../src/frames/frames.ts";
import * as RTVI from "../src/processors/frameworks/rtvi/models.ts";
import { FrameSerializer, type SerializedData } from "../src/serializers/base_serializer.ts";

/** Minimal concrete serializer, so the base class behaviour can be tested. */
class _Serializer extends FrameSerializer {
  async serialize(_frame: Frame): Promise<SerializedData[]> {
    return [];
  }

  async deserialize(_data: SerializedData): Promise<Frame[]> {
    return [];
  }
}

// Upstream's `_SinglePayloadSerializer` returns a single payload or frame, or
// None, instead of a list: the deprecated form of serialize()/deserialize(),
// which is not ported (and could not type-check against the abstract methods).

/** A serializer that returns one payload, or one frame, per word. */
class _ListSerializer extends FrameSerializer {
  async serialize(frame: Frame): Promise<SerializedData[]> {
    if (frame instanceof TextFrame) {
      return frame.text.split(/\s+/).filter((w) => w.length > 0);
    }
    return [];
  }

  async deserialize(data: SerializedData): Promise<Frame[]> {
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    return text
      .split(/\s+/)
      .filter((w) => w.length > 0)
      .map((word) => new TextFrame({ text: word }));
  }
}

describe("TestSerializeReturnsAList", () => {
  test("test_a_list_is_returned_as_is_without_a_warning", async () => {
    const serializer = new _ListSerializer();

    expect(await serializer.serialize(new TextFrame({ text: "hello there" }))).toEqual([
      "hello",
      "there",
    ]);
    expect(await serializer.serialize(new Frame())).toEqual([]);
  });

  // Skipped: exercises the deprecated single-payload return of serialize(),
  // which is not ported.
  test.skip("test_a_single_payload_becomes_a_one_item_list", () => {});

  // Skipped: exercises the deprecated None / single-payload return of
  // serialize(), which is not ported.
  test.skip("test_none_or_an_empty_payload_becomes_an_empty_list", () => {});

  // Skipped: exercises the deprecation warning for a single-payload return,
  // which is not ported.
  test.skip("test_a_single_payload_warns_once_per_class", () => {});
});

describe("TestDeserializeReturnsAList", () => {
  test("test_a_list_is_returned_as_is_without_a_warning", async () => {
    const serializer = new _ListSerializer();

    const frames = await serializer.deserialize("hello there");
    expect(frames.map((f) => (f as TextFrame).text)).toEqual(["hello", "there"]);
    expect(await serializer.deserialize("")).toEqual([]);
  });

  // Skipped: exercises the deprecated single-frame return of deserialize(),
  // which is not ported.
  test.skip("test_a_single_frame_becomes_a_one_item_list", () => {});

  // Skipped: exercises the deprecated None return of deserialize(), which is
  // not ported.
  test.skip("test_none_becomes_an_empty_list", () => {});

  // Skipped: exercises the deprecation warning for a single-frame return,
  // which is not ported.
  test.skip("test_a_single_frame_warns_once_per_class", () => {});
});

describe("TestShouldIgnoreFrame", () => {
  let serializer: _Serializer;

  beforeEach(() => {
    serializer = new _Serializer();
  });

  /** An RTVI-labelled transport message is ignored. */
  test("test_ignores_rtvi_message", () => {
    for (const FrameType of [OutputTransportMessageFrame, OutputTransportMessageUrgentFrame]) {
      const frame = new FrameType({ message: { label: RTVI.MESSAGE_LABEL } });
      expect(serializer.shouldIgnoreFrame(frame)).toBe(true);
    }
  });

  /** A transport message that isn't RTVI is kept. */
  test("test_keeps_other_dict_message", () => {
    const frame = new OutputTransportMessageFrame({ message: { label: "something-else" } });
    expect(serializer.shouldIgnoreFrame(frame)).toBe(false);
  });

  /** A frame that isn't a transport message is kept. */
  test("test_keeps_non_message_frame", () => {
    expect(serializer.shouldIgnoreFrame(new TextFrame({ text: "hello" }))).toBe(false);
  });

  /** `message` is typed `unknown`, so a non-dict payload must not throw. */
  test("test_non_dict_message_is_kept_and_does_not_raise", () => {
    // Python's tuple `(1, 2)` becomes an array; `object()` a plain object
    // without a label.
    const payloads: unknown[] = [[], ["a"], "str", 123, 1.5, true, null, [1, 2], {}];
    for (const payload of payloads) {
      for (const FrameType of [OutputTransportMessageFrame, OutputTransportMessageUrgentFrame]) {
        const frame = new FrameType({ message: payload });
        expect(serializer.shouldIgnoreFrame(frame)).toBe(false);
      }
    }
  });

  /** With the filter off, RTVI messages are kept. */
  test("test_ignore_rtvi_messages_disabled", () => {
    const serializer = new _Serializer({
      params: new FrameSerializer.InputParams({ ignoreRtviMessages: false }),
    });
    const frame = new OutputTransportMessageFrame({ message: { label: RTVI.MESSAGE_LABEL } });
    expect(serializer.shouldIgnoreFrame(frame)).toBe(false);
  });
});
