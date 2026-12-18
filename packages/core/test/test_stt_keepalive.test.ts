// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_stt_keepalive.py

/** Tests for the STTService keepalive. */

import { expect, test } from "bun:test";

import type { Frame, StartFrame } from "../src/frames/frames.ts";
import { PipelineParams } from "../src/pipeline/worker.ts";
import { STTService, type STTServiceOptions } from "../src/services/stt_service.ts";
import { ConnectionClosedError } from "../src/services/websocket_service.ts";
import { runTest, SleepFrame } from "../src/tests/utils.ts";

const KEEPALIVE_INTERVAL = 0.01;

/** Minimal STT service that keeps its connection alive while it runs. */
class KeepaliveSTTService extends STTService {
  keepalives = 0;
  failuresLeft = 0;
  silences: Uint8Array[] = [];

  constructor(options: STTServiceOptions = {}) {
    super({
      keepaliveTimeout: KEEPALIVE_INTERVAL,
      keepaliveInterval: KEEPALIVE_INTERVAL,
      ...options,
    });
  }

  override async start(frame: StartFrame): Promise<void> {
    await super.start(frame);
    this._createKeepaliveTask();
  }

  async *runStt(_audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
    yield null;
  }

  protected override async _sendKeepalive(silence: Uint8Array): Promise<void> {
    if (this.failuresLeft) {
      this.failuresLeft -= 1;
      throw new ConnectionClosedError(null, "");
    }
    this.keepalives += 1;
    this.silences.push(silence);
  }
}

test("test_keepalive_survives_failed_send", async () => {
  // A failed send is logged and later keepalives still go out.
  const service = new KeepaliveSTTService();
  service.failuresLeft = 2;
  await runTest(service, { framesToSend: [new SleepFrame({ sleep: 0.3 })] });
  expect(service.failuresLeft).toBe(0);
  expect(service.keepalives).toBeGreaterThanOrEqual(2);
});

test("test_keepalive_silence_is_at_the_send_sample_rate", async () => {
  // The silence goes straight to the provider, so it is built at the send rate.
  // monkeypatch.setattr(KeepaliveSTTService, "send_sample_rate", property(...))
  Object.defineProperty(KeepaliveSTTService.prototype, "sendSampleRate", {
    get: () => 8000,
    configurable: true,
  });
  try {
    const service = new KeepaliveSTTService();
    await runTest(service, {
      framesToSend: [new SleepFrame({ sleep: 0.3 })],
      pipelineParams: new PipelineParams({ audioInSampleRate: 48000 }),
    });
    // 100 ms of 16-bit silence at 8 kHz.
    expect(service.silences[0]).toEqual(new Uint8Array(Math.trunc((8000 * 2) / 10)));
  } finally {
    delete (KeepaliveSTTService.prototype as { sendSampleRate?: number }).sendSampleRate;
  }
});
