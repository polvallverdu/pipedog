// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_inworld_realtime_context.py

/**
 * Tests for Inworld Realtime context synchronization.
 *
 * Porting notes:
 * - Upstream's `FakeRealtimeServer` (tests/openai_realtime_helpers.py) patches
 *   the service module's `websocket_connect`. The service here connects through
 *   core's `websocketConnect()`, so the fake server is a real local `Bun.serve`
 *   websocket server, ported locally together with `ServerEventFrame`,
 *   `ServerEventSender` and `run_realtime`. `frame_processor_setup`
 *   (tests/frame_processor_helpers.py) is ported locally too.
 * - DIVERGENCE: upstream patches `time.time` to prove the session keys differ
 *   even at the same instant. The TS service derives its key from
 *   `crypto.randomUUID()`, so there is no clock to patch.
 */

import { describe, expect, test } from "bun:test";

import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  DataFrame,
  type DataFrameOptions,
  type Frame,
  LLMContextFrame,
  LLMUpdateSettingsFrame,
} from "@pipedog/core/frames/frames";
import { Pipeline } from "@pipedog/core/pipeline/pipeline";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import {
  type FrameDirection,
  FrameProcessor,
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { type BaseTaskManager, TaskManager } from "@pipedog/core/utils/asyncio/task_manager";

import * as events from "../src/realtime/events.ts";
import { InworldRealtimeLLMService } from "../src/realtime/llm.ts";

type Json = Record<string, any>;

const SESSION_UPDATED: Json = { type: "session.updated", session: {} };

/** Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`. */
function frameProcessorSetup(
  taskManager: BaseTaskManager,
  options: Partial<FrameProcessorSetupOptions> = {},
): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    ...options,
    taskManager,
  });
}

interface FakeConnection {
  uri: string;
  ws: { send(message: string): void } | null;
}

/** Local port of upstream tests/openai_realtime_helpers.py `FakeRealtimeServer`. */
class FakeRealtimeServer {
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
    return `ws://localhost:${this.#server!.port}/api/v1/realtime/session`;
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
class ServerEventFrame extends DataFrame {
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
class ServerEventSender extends FrameProcessor {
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
async function runRealtime(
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

/** A frame with a snapshot of the context, as it stands when the frame is sent. */
function _contextFrame(context: LLMContext): LLMContextFrame {
  return new LLMContextFrame({
    context: new LLMContext({ messages: structuredClone(context.getMessages()) }),
  });
}

describe("TestInworldRealtimeContext", () => {
  test("test_connect_generates_unique_session_keys", async () => {
    const server = new FakeRealtimeServer();

    await server.serving(async () => {
      const services = [0, 1].map(
        () => new InworldRealtimeLLMService({ apiKey: "test", baseUrl: server.url }),
      );
      for (const service of services) {
        await service.setup(
          frameProcessorSetup(new TaskManager(), {
            audioInSampleRate: 24000,
            audioOutSampleRate: 24000,
          }),
        );
        await service.cleanup();
      }
    });

    const sessionKeys = server.connections.map((c) => c.uri.split("key=", 2)[1]!.split("&", 2)[0]);
    expect(sessionKeys).toHaveLength(2);
    expect(sessionKeys[0]).not.toEqual(sessionKeys[1]);
  });

  test("test_runtime_temperature_is_sent_in_a_session_update", async () => {
    const service = new InworldRealtimeLLMService({ apiKey: "test" });
    const server = new FakeRealtimeServer();

    await runRealtime(service, server, [
      new LLMUpdateSettingsFrame({
        delta: new InworldRealtimeLLMService.Settings({ temperature: 0.3 }),
      }),
      new SleepFrame({ sleep: 0.05 }),
    ]);

    const sessionUpdates = server.events("session.update");
    expect(sessionUpdates).toHaveLength(1);
    expect(sessionUpdates[0]!.session.temperature).toBe(0.3);
    expect(service.settings).toBeInstanceOf(InworldRealtimeLLMService.Settings);
    const sessionProperties = (service.settings as any).sessionProperties;
    expect(sessionProperties).toBeInstanceOf(events.SessionProperties);
    expect(sessionProperties.temperature).toBe(0.3);
  });

  test("test_tool_update_does_not_consume_server_vad_user_turn", async () => {
    const context = new LLMContext({ messages: [{ role: "developer", content: "Be helpful." }] });
    const service = new InworldRealtimeLLMService({ apiKey: "test" });
    const server = new FakeRealtimeServer({
      greeting: [SESSION_UPDATED],
      answers: { "response.create": [{ type: "response.created", response: {} }] },
    });

    const frames: Frame[] = [
      new SleepFrame({ sleep: 0.05 }),
      // The first context sets the conversation up and creates a response.
      _contextFrame(context),
      // Server-side VAD hears the user, so the server answers the turn itself.
      new ServerEventFrame({ type: "input_audio_buffer.speech_stopped", item_id: "item-1" }),
      new SleepFrame({ sleep: 0.05 }),
    ];
    context.addMessages([
      {
        role: "assistant",
        tool_calls: [
          { id: "call-1", type: "function", function: { name: "weather", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "call-1", content: '{"temp": 22}' },
    ] as any);
    // A tool update arrives before the user's transcript.
    frames.push(_contextFrame(context));
    // The user's transcript for the turn the server already answered.
    context.addMessage({ role: "user", content: "What is the weather?" } as any);
    frames.push(_contextFrame(context));
    // The next typed user message is sent and answered.
    context.addMessage({ role: "user", content: "And tomorrow?" } as any);
    frames.push(_contextFrame(context), new SleepFrame({ sleep: 0.05 }));

    await runRealtime(service, server, frames);

    const userItems = server
      .events("conversation.item.create")
      .filter((e) => e.item.role === "user")
      .map((e) => e.item.content[0].text);
    expect(userItems).not.toContain("What is the weather?");
    expect(userItems[userItems.length - 1]).toBe("And tomorrow?");
    // One response for the first context, one for the typed message.
    expect(server.events("response.create")).toHaveLength(2);
  });
});
