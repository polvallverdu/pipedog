// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_frames_input_output.py

import { expect, test } from "bun:test";

import * as frames from "../src/frames/frames.ts";
import {
  Frame,
  InputFrame,
  InputTransportStartAudioStreamingFrame,
  LLMConfigureOutputFrame,
  OutputFrame,
  OutputTransportReadyFrame,
} from "../src/frames/frames.ts";

type FrameClass = abstract new (...args: any[]) => Frame;

// Named after a transport side without being a frame that crosses it.
const NOT_TRANSPORT_FRAMES = new Set<unknown>([
  InputTransportStartAudioStreamingFrame,
  LLMConfigureOutputFrame,
  OutputTransportReadyFrame,
]);

function isSubclass(cls: FrameClass, base: unknown): boolean {
  // Mixins (InputFrame, OutputFrame) answer `instanceof` through Symbol.hasInstance.
  return cls === base || cls.prototype instanceof (base as FrameClass);
}

function frameClasses(): FrameClass[] {
  return Object.values(frames).filter(
    (cls): cls is FrameClass =>
      typeof cls === "function" &&
      isSubclass(cls as FrameClass, Frame) &&
      !NOT_TRANSPORT_FRAMES.has(cls),
  );
}

test("test_input_frames_are_marked_as_input", () => {
  const unmarked = frameClasses()
    .filter((cls) => cls.name.startsWith("Input") && !isSubclass(cls, InputFrame))
    .map((cls) => cls.name);
  expect(unmarked).toEqual([]);
});

test("test_output_frames_are_marked_as_output", () => {
  const unmarked = frameClasses()
    .filter((cls) => cls.name.startsWith("Output") && !isSubclass(cls, OutputFrame))
    .map((cls) => cls.name);
  expect(unmarked).toEqual([]);
});

test("test_no_frame_is_both_input_and_output", () => {
  const both = frameClasses()
    .filter((cls) => isSubclass(cls, InputFrame) && isSubclass(cls, OutputFrame))
    .map((cls) => cls.name);
  expect(both).toEqual([]);
});
