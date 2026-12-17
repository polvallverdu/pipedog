// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_soxr_resamplers.py

/**
 * Upstream deprecated `SOXRAudioResampler` and `SOXRStreamAudioResampler` in
 * 1.16.0 (use `SincAudioResampler` / `SincStreamAudioResampler`). Deprecated
 * APIs are not ported, so every test that only exercises those classes is
 * skipped. Only the `BaseAudioResampler` test runs.
 */

import { expect, test } from "bun:test";

import { BaseAudioResampler } from "../src/audio/resamplers/base_audio_resampler.ts";

// Skipped: SOXRAudioResampler is deprecated upstream (1.16.0) and not ported.
test.skip("test_soxr_audio_resampler_emits_deprecation_warning", () => {});

// Skipped: SOXRStreamAudioResampler is deprecated upstream (1.16.0) and not ported.
test.skip("test_soxr_stream_audio_resampler_emits_deprecation_warning", () => {});

// Skipped: SOXRAudioResampler is deprecated upstream (1.16.0) and not ported.
test.skip("test_soxr_audio_resampler_uses_configured_quality", () => {});

// Skipped: SOXRAudioResampler is deprecated upstream (1.16.0) and not ported.
test.skip("test_soxr_audio_resampler_defaults_to_vhq", () => {});

// Skipped: SOXRStreamAudioResampler is deprecated upstream (1.16.0) and not ported.
test.skip("test_soxr_stream_audio_resampler_uses_configured_quality", () => {});

// Skipped: SOXRStreamAudioResampler is deprecated upstream (1.16.0) and not ported.
test.skip("test_soxr_stream_audio_resampler_defaults_to_vhq", () => {});

// Skipped: SOXRStreamAudioResampler is deprecated upstream (1.16.0) and not ported.
test.skip("test_soxr_stream_audio_resampler_flush_returns_the_held_audio", () => {});

// Skipped: SOXRStreamAudioResampler is deprecated upstream (1.16.0) and not ported.
test.skip("test_soxr_stream_audio_resampler_is_reusable_after_flush", () => {});

// Skipped: SOXRStreamAudioResampler is deprecated upstream (1.16.0) and not ported.
test.skip("test_soxr_stream_audio_resampler_reset_drops_the_held_audio", () => {});

// Skipped: SOXRStreamAudioResampler is deprecated upstream (1.16.0) and not ported.
test.skip("test_soxr_stream_audio_resampler_flush_and_reset_before_any_audio", () => {});

test("test_base_audio_resampler_flush_and_reset_default_to_no_ops", async () => {
  class Passthrough extends BaseAudioResampler {
    async resample(audio: Uint8Array, _inRate: number, _outRate: number): Promise<Uint8Array> {
      return audio;
    }
  }

  const resampler = new Passthrough();

  expect(await resampler.flush()).toEqual(new Uint8Array(0));
  await resampler.reset();
});
