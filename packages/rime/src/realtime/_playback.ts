// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/rime/realtime/_playback.py

/** Ordered zero-played receipts for conversations that discard all audio. */

import { Lock } from "@pipedog/asyncio";
import type { RealtimeSession, ResponseHold, ResponseRef } from "../_sdk.ts";

/** Report completed discarded responses in their creation order. */
export class DiscardPlayback {
  #sdk: RealtimeSession;
  #pending = new Map<string, [ResponseRef, ResponseHold, boolean]>();
  #lock = new Lock();

  constructor(sdk: RealtimeSession) {
    this.#sdk = sdk;
  }

  /** Keep a response until its receipt can follow all earlier output. */
  start(response: ResponseRef): void {
    if (this.#pending.size >= 128) {
      throw new Error("Prism pending discard receipt limit exceeded");
    }
    this.#pending.set(response.responseId, [response, this.#sdk.holdResponse(response), false]);
  }

  /** Record completion before another reply can start admission. */
  end(response: ResponseRef): void {
    const entry = this.#pending.get(response.responseId);
    if (entry === undefined) {
      return;
    }
    this.#pending.set(response.responseId, [entry[0], entry[1], true]);
  }

  /** Send receipts once this and all earlier responses have ended. */
  async settle(): Promise<void> {
    await this.#lock.run(async () => {
      while (this.#pending.size > 0) {
        const [key, [ref, hold, ended]] = this.#pending.entries().next().value as [
          string,
          [ResponseRef, ResponseHold, boolean],
        ];
        if (!ended) {
          break;
        }
        try {
          await this.#sdk.reportPlayback({ response: ref, playedMs: 0 });
        } finally {
          this.#pending.delete(key);
          hold.release();
        }
      }
    });
  }

  /** Release pending references without claiming playback completion. */
  close(): void {
    for (const [, hold] of this.#pending.values()) {
      hold.release();
    }
    this.#pending.clear();
  }
}
