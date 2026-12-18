// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/openai_realtime_helpers.py

/**
 * A fake server for the realtime LLM services that speak the OpenAI Realtime protocol.
 *
 * Upstream patches the service module's `websocket_connect`. The services here
 * connect through core's `websocketConnect()`, so the fake server is a real
 * local `Bun.serve` websocket server and `runRealtime` points the service's
 * `baseUrl` at it.
 */

import { DataFrame, type DataFrameOptions, type Frame } from "@pipedog/core/frames/frames";
import { Pipeline } from "@pipedog/core/pipeline/pipeline";
import { type FrameDirection, FrameProcessor } from "@pipedog/core/processors/frame_processor";
import { runTest } from "@pipedog/core/tests/utils";

type Json = Record<string, any>;

export interface FakeConnection {
  uri: string;
  ws: { send(message: string): void } | null;
}

/** Local port of upstream tests/openai_realtime_helpers.py `FakeRealtimeServer`. */
export class FakeRealtimeServer {
  readonly greeting: Json[];
  readonly answers: Record<string, Json[]>;
  readonly connections: FakeConnection[] = [];
  readonly sent: Json[] = [];
  #eventIds = 0;
  #server: ReturnType<typeof Bun.serve> | null = null;

  constructor(options: { greeting?: Json[]; answers?: Record<string, Json[]> } = {}) {
    this.greeting = options.greeting ?? [];
    this.answers = options.answers ?? {};
  }

  get url(): string {
    return `ws://localhost:${this.#server!.port}/v1/realtime`;
  }

  nextEventId(): string {
    return `evt_${this.#eventIds++}`;
  }

  /** Send a server event on the latest connection. */
  receive(event: Json): void {
    this.#deliver(this.connections[this.connections.length - 1]!, event);
  }

  #deliver(connection: FakeConnection, event: Json): void {
    connection.ws?.send(JSON.stringify({ event_id: this.nextEventId(), ...event }));
  }

  /** The type of every client event sent, only those given when any are. */
  sentTypes(...types: string[]): string[] {
    return this.sent
      .filter((e) => types.length === 0 || types.includes(e.type))
      .map((e) => e.type as string);
  }

  /** Every client event of a type sent. */
  events(eventType: string): Json[] {
    return this.sent.filter((e) => e.type === eventType);
  }

  async serving<T>(body: () => Promise<T>): Promise<T> {
    const connectionOf = new WeakMap<object, FakeConnection>();
    this.#server = Bun.serve({
      port: 0,
      fetch: (req, srv) => {
        const connection: FakeConnection = { uri: req.url, ws: null };
        this.connections.push(connection);
        if (srv.upgrade(req, { data: connection })) return undefined;
        return new Response("expected a websocket", { status: 400 });
      },
      websocket: {
        open: (ws) => {
          const connection = (ws.data as FakeConnection) ?? connectionOf.get(ws)!;
          connection.ws = ws;
          for (const event of this.greeting) this.#deliver(connection, event);
        },
        message: (ws, message) => {
          const connection = ws.data as FakeConnection;
          const event = JSON.parse(String(message));
          this.sent.push(event);
          for (const answer of this.answers[event.type] ?? []) this.#deliver(connection, answer);
        },
      },
    });
    try {
      return await body();
    } finally {
      await this.#server.stop(true);
    }
  }
}

/** A server event for the fake server to send to the service. */
export class ServerEventFrame extends DataFrame {
  event: Json;

  constructor(event: Json, options: DataFrameOptions = {}) {
    super(options);
    this.event = event;
  }
}

/**
 * Has the server send each ServerEventFrame's event once the service passes it on.
 *
 * Placed after the service, so the service has handled every earlier frame by then.
 */
export class ServerEventSender extends FrameProcessor {
  constructor(readonly server: FakeRealtimeServer) {
    super({ enableDirectMode: true });
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (frame instanceof ServerEventFrame) {
      this.server.receive(frame.event);
    } else {
      await this.pushFrame(frame, direction);
    }
  }
}

/** Run frames through a realtime service connected to the fake server. */
export async function runRealtime(
  service: FrameProcessor,
  server: FakeRealtimeServer,
  frames: Frame[],
): Promise<[Frame[], Frame[]]> {
  return server.serving(async () => {
    // The service connects to the fake server.
    (service as any).baseUrl = server.url;
    return runTest(new Pipeline([service, new ServerEventSender(server)]), {
      framesToSend: frames,
    });
  });
}
