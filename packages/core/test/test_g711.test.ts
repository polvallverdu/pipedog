// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_g711.py

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import * as g711 from "../src/audio/g711.ts";

function pcm(...samples: number[]): Uint8Array {
  return new Uint8Array(Int16Array.from(samples).buffer);
}

const EVERY_SAMPLE = (() => {
  const samples = new Int16Array(65536);
  for (let i = 0; i < samples.length; i++) samples[i] = i - 32768;
  return new Uint8Array(samples.buffer);
})();
const EVERY_CODE = Uint8Array.from({ length: 256 }, (_, i) => i);

function bytes(...values: number[]): Uint8Array {
  return Uint8Array.from(values);
}

// Digests are of the standard library's `audioop` output for the same input.
function assertDigest(data: Uint8Array, digest: string): void {
  expect(createHash("sha256").update(data).digest("hex")).toEqual(digest);
}

describe("TestConversions", () => {
  test("test_pcm_to_ulaw", () => {
    expect(g711.pcmToUlaw(pcm(0, 32767, -32768))).toEqual(bytes(0xff, 0x80, 0x00));
    assertDigest(
      g711.pcmToUlaw(EVERY_SAMPLE),
      "81d633c9e6972a18c74a58720b96cb8ca0bdd096d4060b646dd708c3b846019a",
    );
  });

  test("test_ulaw_to_pcm", () => {
    expect(g711.ulawToPcm(bytes(0xff, 0x80, 0x00))).toEqual(pcm(0, 32124, -32124));
    assertDigest(
      g711.ulawToPcm(EVERY_CODE),
      "3dab54339e520bb2c924826e3b72a917a2b612e9fd12fc867500f1d983a75827",
    );
  });

  test("test_pcm_to_alaw", () => {
    expect(g711.pcmToAlaw(pcm(0, 32767, -32768))).toEqual(bytes(0xd5, 0xaa, 0x2a));
    assertDigest(
      g711.pcmToAlaw(EVERY_SAMPLE),
      "38488f6fd710f4686360edc4d38639f96c491595ef93f8eb8d62d5e07ca6ce7b",
    );
  });

  test("test_alaw_to_pcm", () => {
    expect(g711.alawToPcm(bytes(0xd5, 0x55, 0x80, 0x00))).toEqual(pcm(8, -8, 5504, -5504));
    assertDigest(
      g711.alawToPcm(EVERY_CODE),
      "e04788d110e58ff8c70c93b8480190d973e3b67876b6119abbaec766cc75c174",
    );
  });

  test("test_empty_audio", () => {
    for (const convert of [g711.pcmToUlaw, g711.ulawToPcm, g711.pcmToAlaw, g711.alawToPcm]) {
      expect(convert(new Uint8Array(0))).toEqual(new Uint8Array(0));
    }
  });

  test("test_pcm_must_be_whole_samples", () => {
    for (const convert of [g711.pcmToUlaw, g711.pcmToAlaw]) {
      // Python's ValueError maps to Error.
      expect(() => convert(bytes(0x00, 0x00, 0x00))).toThrow(Error);
    }
  });
});

describe("TestDeprecatedUtils", () => {
  // Deprecated upstream API (`utils.pcm_to_ulaw` / `utils.pcm_to_alaw`, deprecated since
  // 1.16.0 in favor of `g711` plus a resampler) is not ported.
  test.skip("test_encoders_resample_then_encode", () => {});

  // Deprecated upstream API (`utils.ulaw_to_pcm` / `utils.alaw_to_pcm`) is not ported.
  test.skip("test_decoders_decode_then_resample", () => {});
});
