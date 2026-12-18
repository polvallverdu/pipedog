// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/openclaw_fake_gateway.py

/**
 * A minimal OpenClaw Gateway, for testing the client against a real socket.
 *
 * Speaks the Gateway's framing: it challenges on connect, answers `req` frames
 * with `res` frames, and pushes `chat` events on demand. Tests drive it
 * directly, so the timing that matters (a frame arriving before the response that
 * names its run, an abort landing after a run finished) can be reproduced exactly.
 *
 * DIVERGENCE: the Python original serves with the `websockets` package; this one uses
 * `Bun.serve`. `__aenter__` / `__aexit__` are `start()` / `stop()`.
 */

import { Event, waitFor } from "@pipedog/asyncio";

type Dict = Record<string, any>;

function assistantMessage(text: string): Dict {
  return { role: "assistant", content: [{ type: "text", text }] };
}

/** A scriptable stand-in for the OpenClaw Gateway. */
export class FakeGateway {
  /** Every request frame received, in order. */
  requests: Dict[] = [];
  /** What `chat.send` reports as the run id. Null echoes the idempotency key. */
  runId: string | null = null;
  /** What `chat.abort` reports. */
  aborted = true;
  /** Methods that should answer with an error instead of a payload. */
  errors: Record<string, Dict> = {};
  onRequest: ((request: Dict) => Promise<void>) | null = null;
  url = "";

  #streamed: Record<string, string> = {};
  #server: ReturnType<typeof Bun.serve> | null = null;
  #ws: any = null;
  #arrived = new Event();
  #chain: Promise<void> = Promise.resolve();

  /** Start serving on an ephemeral loopback port. */
  async start(): Promise<this> {
    this.#server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request, server) => {
        if (server.upgrade(request, { data: {} })) return undefined;
        return new Response("upgrade failed", { status: 400 });
      },
      websocket: {
        open: (ws) => {
          this.#ws = ws;
          this.#send({ type: "event", event: "connect.challenge" });
        },
        message: (ws, raw) => {
          const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
          // Requests are served one at a time, in order, as the Python handler does.
          this.#chain = this.#chain.then(async () => {
            try {
              await this.#serve(JSON.parse(text));
            } catch {
              // The connection is gone.
            }
          });
          void ws;
        },
      },
    });
    this.url = `ws://127.0.0.1:${this.#server.port}`;
    return this;
  }

  /** Stop serving. */
  async stop(): Promise<void> {
    await this.#server?.stop(true);
  }

  //
  // Driving the client
  //

  /**
   * Push one `chat` event.
   *
   * A `delta` carries the piece just produced and, like the real Gateway,
   * the whole answer so far alongside it. Pass the piece; the rest is
   * accumulated here.
   */
  async chat(
    runId: string,
    state: string,
    message: unknown = null,
    options: { errorMessage?: string | null } = {},
  ): Promise<void> {
    const payload: Dict = { runId, state };
    if (state === "delta" && typeof message === "string") {
      payload.deltaText = message;
      this.#streamed[runId] = (this.#streamed[runId] ?? "") + message;
      payload.message = assistantMessage(this.#streamed[runId]!);
    } else if (message !== null && message !== undefined) {
      payload.message = message;
    }
    if (options.errorMessage !== undefined && options.errorMessage !== null) {
      payload.errorMessage = options.errorMessage;
    }
    this.#send({ type: "event", event: "chat", payload });
  }

  /** Close the socket, as a sandbox restart or a network blip would. */
  async drop(): Promise<void> {
    if (this.#ws) this.#ws.close();
  }

  /** Wait until a request for `method` has arrived, and return it. */
  async waitFor(method: string, timeout = 2.0): Promise<Dict> {
    const wait = async (): Promise<Dict> => {
      while (true) {
        for (const request of this.requests) {
          if (request.method === method) return request;
        }
        this.#arrived.clear();
        await this.#arrived.wait();
      }
    };
    return await waitFor(wait, timeout);
  }

  /** The params of the last request for `method`. */
  params(method: string): Dict {
    for (let i = this.requests.length - 1; i >= 0; i--) {
      const request = this.requests[i]!;
      if (request.method === method) return request.params ?? {};
    }
    throw new Error(`no ${method} request was received`);
  }

  /** How many requests for `method` arrived. */
  count(method: string): number {
    return this.requests.filter((r) => r.method === method).length;
  }

  //
  // Serving
  //

  async #serve(frame: Dict): Promise<void> {
    if (frame.type !== "req") return;
    this.requests.push(frame);
    this.#arrived.set();

    const method = frame.method as string;
    if (this.onRequest) {
      // Before the response, so a test can reproduce a chat frame that
      // arrives ahead of the response naming its run.
      await this.onRequest(frame);
    }

    const error = this.errors[method];
    if (error) {
      this.#send({ type: "res", id: frame.id, ok: false, error });
      return;
    }

    this.#send({
      type: "res",
      id: frame.id,
      ok: true,
      payload: this.#payload(method, frame.params ?? {}),
    });
  }

  #payload(method: string, params: Dict): unknown {
    if (method === "connect") return { type: "hello-ok", protocol: params.maxProtocol };
    if (method === "chat.send") return { runId: this.runId ?? params.idempotencyKey };
    if (method === "sessions.steer") {
      return {
        status: "started",
        interruptedActiveRun: true,
        runId: this.runId ?? params.idempotencyKey,
      };
    }
    if (method === "chat.abort") {
      return { ok: true, aborted: this.aborted, runIds: this.aborted ? [params.runId] : [] };
    }
    return {};
  }

  #send(frame: Dict): void {
    if (this.#ws) this.#ws.send(JSON.stringify(frame));
  }
}
