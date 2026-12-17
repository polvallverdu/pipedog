// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/rime/realtime/_history.py

/** Append-only Prism history writes. */

import { Lock, rethrowIfCancelled } from "@pipedog/asyncio";
import { type RealtimeSession, RimeInputError, RimeRealtimeError, ValueError } from "../_sdk.ts";
import { historyItems } from "./_adapter.ts";

/**
 * A rejected, partially applied, or uncertain history append.
 *
 * `status` is `"rejected"` when nothing was written, `"partial"` when some items
 * were written, or `"uncertain"` when the outcome is unknown. `recoverable` tells
 * whether the conversation can continue.
 */
export class PrismHistoryUpdateError extends Error {
  override name = "PrismHistoryUpdateError";
  status: string;
  recoverable: boolean;

  /** Describe an append without exposing conversation text in its message. */
  constructor(status: string, options?: ErrorOptions) {
    super(`Prism history update ${status}`, options);
    this.status = status;
    this.recoverable = status !== "uncertain";
  }
}

/**
 * Append context messages to one Prism conversation's history.
 *
 * Each append is validated as a whole before anything is written. Writes are
 * serialized with tool result submission through `lock`.
 */
export class History {
  session: RealtimeSession;
  lock = new Lock();

  /** Bind the history to its conversation. */
  constructor(session: RealtimeSession) {
    this.session = session;
  }

  /** Write messages to the end of the provider history, in order. */
  async append(messages: readonly unknown[]): Promise<void> {
    await this.lock.run(async () => {
      let writes = 0;
      try {
        for (const item of historyItems(messages)) {
          await this.session.createItem(item);
          writes += 1;
        }
      } catch (error) {
        rethrowIfCancelled(error);
        const known =
          error instanceof ValueError ||
          error instanceof TypeError ||
          error instanceof RimeInputError ||
          (error instanceof RimeRealtimeError && error.fault.scope === "event");
        const status = known ? (writes ? "partial" : "rejected") : "uncertain";
        throw new PrismHistoryUpdateError(status, { cause: error });
      }
    });
  }
}
