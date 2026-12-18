// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_koala_filter.py

/** Tests for {@link KoalaFilter}. */

import { describe, expect, mock, test } from "bun:test";
import { KoalaFilter, type KoalaLike } from "../src/koala_filter.ts";

function _mockKoala(sampleRate = 16000, frameLength = 256) {
  return {
    sampleRate,
    frameLength,
    process: mock((pcm: Int16Array) => pcm),
    reset: mock(() => {}),
  } satisfies KoalaLike;
}

describe("TestKoalaFilter", () => {
  const _filter = (koala: KoalaLike) => new KoalaFilter({ accessKey: "test", koala: () => koala });
  const _audio = () => {
    const a = new Uint8Array(512);
    for (let i = 0; i < 512; i += 2) a[i] = 1;
    return a;
  };

  test("test_wrong_sample_rate_is_raised_and_audio_passes_through", async () => {
    const koala = _mockKoala();
    const filter = _filter(koala);

    await expect(filter.start(24000)).rejects.toThrow(Error);

    const audio = _audio();
    expect(await filter.filter(audio)).toEqual(audio);
    expect(koala.process).not.toHaveBeenCalled();
  });

  test("test_restart_at_the_right_sample_rate_filters_again", async () => {
    const koala = _mockKoala();
    const filter = _filter(koala);

    await expect(filter.start(24000)).rejects.toThrow(Error);
    await filter.stop();
    await filter.start(16000);

    const audio = _audio();
    expect(await filter.filter(audio)).toEqual(audio);
    expect(koala.process).toHaveBeenCalledTimes(1);
  });
});
