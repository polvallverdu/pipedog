// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/inworld_tts_helpers.py

/**
 * A fake Inworld WebSocket TTS connection for the Inworld TTS tests.
 *
 * Porting notes: `monkeypatch.setattr("...websocket_connect", connect)` becomes
 * a replacement of `WebsocketService.prototype._websocketConnect`, restored by
 * `restoreInworld()` (call it in `afterEach`).
 */

import { Queue } from "@pipedog/asyncio";
import { State } from "@pipedog/core/services/websocket_service";
import { bytesToBase64 } from "@pipedog/core/utils/base64";
import { InworldTTSService } from "../src/tts.ts";

type Dict = Record<string, any>;

/** Open connection that records what is sent and, if asked, answers like Inworld.
 *
 * Without answers it receives nothing until closed, so every context the
 * service opens stays open on the server.
 */
export class FakeInworldWebsocket {
  state: State = State.OPEN;
  #sent: Dict[];
  #answer: boolean;
  #wordAlignment: Dict | null;
  #received = new Queue<string | null>();

  constructor(sent: Dict[], options: { answer: boolean; wordAlignment: Dict | null }) {
    this.#sent = sent;
    this.#answer = options.answer;
    this.#wordAlignment = options.wordAlignment;
  }

  async send(message: string): Promise<void> {
    const parsed = JSON.parse(message) as Dict;
    this.#sent.push(parsed);
    if (this.#answer) this.#reply(parsed);
  }

  async close(): Promise<void> {
    this.state = State.CLOSED;
    this.#received.putNowait(null);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<string, void, unknown> {
    while (true) {
      const message = await this.#received.get();
      if (message === null) return;
      yield message;
    }
  }

  #reply(message: Dict): void {
    const contextId = message.contextId ?? null;
    if ("create" in message) {
      this.#result(contextId, { contextCreated: {} });
    } else if ("send_text" in message && message.send_text.text) {
      const chunk: Dict = { audioContent: bytesToBase64(new Uint8Array(960)) };
      if (this.#wordAlignment && Object.keys(this.#wordAlignment).length > 0) {
        chunk.timestampInfo = { wordAlignment: this.#wordAlignment };
      }
      this.#result(contextId, { audioChunk: chunk });
    } else if ("flush_context" in message) {
      this.#result(contextId, { flushCompleted: {} });
    } else if ("close_context" in message) {
      this.#result(contextId, { contextClosed: {} });
    }
  }

  #result(contextId: string | null, result: Dict): void {
    this.#received.putNowait(JSON.stringify({ result: { contextId, ...result } }));
  }
}

let restore: (() => void) | null = null;

/** Undo `fakeInworld()`. */
export function restoreInworld(): void {
  restore?.();
  restore = null;
}

/**
 * Connect Inworld services to fake connections and return what they are sent.
 *
 * @param options.answer Whether the fake server answers the messages it is sent.
 * @param options.wordAlignment Word timestamps to send with every audio chunk.
 * @returns Every message sent, decoded, across all connections.
 */
export function fakeInworld(
  options: { answer?: boolean; wordAlignment?: Dict | null } = {},
): Dict[] {
  restoreInworld();
  const sent: Dict[] = [];
  const proto = InworldTTSService.prototype as any;
  const original = proto._websocketConnect;
  proto._websocketConnect = async () =>
    new FakeInworldWebsocket(sent, {
      answer: options.answer ?? true,
      wordAlignment: options.wordAlignment ?? null,
    });
  restore = () => {
    if (Object.hasOwn(proto, "_websocketConnect") && original === undefined) {
      delete proto._websocketConnect;
    } else {
      proto._websocketConnect = original;
    }
  };
  return sent;
}

/** The kind of every message sent, such as `create` or `send_text`. */
export function messageKinds(sent: Dict[]): string[] {
  return sent.map((m) => Object.keys(m).find((k) => k !== "contextId") as string);
}
