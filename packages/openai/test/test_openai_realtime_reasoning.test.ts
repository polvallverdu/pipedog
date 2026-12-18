// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_openai_realtime_reasoning.py

/**
 * Tests for OpenAI Realtime reasoning support (gpt-realtime-2).
 *
 * Covers:
 * - `SessionProperties.reasoning` round-trips through the model layer.
 * - Compatibility heuristic warns when reasoning is configured on a model
 *   that isn't known to support it, and stays quiet otherwise.
 * - Runtime `LLMUpdateSettingsFrame` carrying reasoning triggers a
 *   `session.update` and the outgoing event includes the new reasoning.
 */

import { expect, test } from "bun:test";

import {
  DataFrame,
  type DataFrameOptions,
  type Frame,
  LLMUpdateSettingsFrame,
} from "@pipedog/core/frames/frames";
import { Pipeline } from "@pipedog/core/pipeline/pipeline";
import { type FrameDirection, FrameProcessor } from "@pipedog/core/processors/frame_processor";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { logger } from "@pipedog/core/utils/logger";

import * as events from "../src/realtime/events.ts";
import { OpenAIRealtimeLLMService } from "../src/realtime/llm.ts";

type Json = Record<string, any>;

const SESSION_CREATED: Json = { type: "session.created", session: {} };

// Porting note: upstream's `FakeRealtimeServer` (tests/openai_realtime_helpers.py)
// patches the service module's `websocket_connect`. The service here connects
// through core's `websocketConnect()`, so the fake server is a real local
// `Bun.serve` websocket server, ported locally together with `ServerEventFrame`,
// `ServerEventSender` and `run_realtime`.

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

  /** Every client event of a type sent. */
  events(eventType: string): Json[] {
    return this.sent.filter((e) => e.type === eventType);
  }

  async serving<T>(body: () => Promise<T>): Promise<T> {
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
          const connection = ws.data as FakeConnection;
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

/** Has the server send each ServerEventFrame's event once the service passes it on. */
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

// ---------------------------------------------------------------------------
// Pure data: SessionProperties round-trip
// ---------------------------------------------------------------------------

test("test_session_properties_accepts_reasoning_object", () => {
  const sp = new events.SessionProperties({ reasoning: new events.Reasoning({ effort: "high" }) });
  expect(sp.reasoning).not.toBeNull();
  expect(sp.reasoning!.effort).toBe("high");
});

test("test_session_properties_coerces_reasoning_dict", () => {
  // Nested dicts are coerced into Reasoning automatically.
  const sp = events.SessionProperties.modelValidate({ reasoning: { effort: "low" } });
  expect(sp.reasoning).toBeInstanceOf(events.Reasoning);
  expect(sp.reasoning!.effort).toBe("low");
});

test("test_reasoning_accepts_future_effort_strings", () => {
  // Forward compat: unknown effort strings pass through (the field accepts `| string`).
  const r = new events.Reasoning({ effort: "ultra" }); // not in the today's literal set
  expect(r.effort).toBe("ultra");
});

test("test_reasoning_serializes_into_session_update", () => {
  // Confirm the wire shape sent to OpenAI matches the documented schema.
  const sp = new events.SessionProperties({
    reasoning: new events.Reasoning({ effort: "medium" }),
  });
  const dumped = new events.SessionUpdateEvent({ session: sp }).modelDump({ excludeNone: true });
  expect(dumped.session.reasoning).toEqual({ effort: "medium" });
});

// ---------------------------------------------------------------------------
// Strip-on-the-client compatibility behavior
// ---------------------------------------------------------------------------

/** Attach a fresh log sink that captures WARNING-and-above messages. */
function _captureWarnings(): { sink: { value: string }; remove: () => void } {
  const sink = { value: "" };
  const remove = logger.addSink((record) => {
    if (["WARNING", "ERROR", "CRITICAL"].includes(record.level)) {
      sink.value += `${record.message}\n`;
    }
  });
  return { sink, remove };
}

/**
 * Connect the service, run frames through it and return the sessions it sends.
 *
 * The server greets the service with `session.created`, which it answers
 * with its first `session.update`.
 */
async function _sessionUpdates(
  service: OpenAIRealtimeLLMService,
  ...frames: Frame[]
): Promise<events.SessionProperties[]> {
  const server = new FakeRealtimeServer({ greeting: [SESSION_CREATED] });
  await runRealtime(service, server, [
    new SleepFrame({ sleep: 0.05 }),
    ...frames,
    new SleepFrame({ sleep: 0.05 }),
  ]);
  return server
    .events("session.update")
    .map((e) => events.SessionProperties.modelValidate(e.session));
}

/** Connect the service and return the session payload of its first session update. */
async function _sendAndCapture(
  service: OpenAIRealtimeLLMService,
): Promise<events.SessionProperties> {
  const sessions = await _sessionUpdates(service);
  expect(sessions.length).toBe(1);
  return sessions[0]!;
}

function _serviceSettings(
  service: OpenAIRealtimeLLMService,
): InstanceType<typeof OpenAIRealtimeLLMService.Settings> {
  expect(service.settings).toBeInstanceOf(OpenAIRealtimeLLMService.Settings);
  return service.settings as InstanceType<typeof OpenAIRealtimeLLMService.Settings>;
}

test("test_outgoing_session_update_strips_reasoning_on_unsupported_model", async () => {
  const service = new OpenAIRealtimeLLMService({
    apiKey: "test-key",
    settings: new OpenAIRealtimeLLMService.Settings({
      model: "gpt-realtime-1.5",
      systemInstruction: "be helpful",
      sessionProperties: new events.SessionProperties({
        reasoning: new events.Reasoning({ effort: "high" }),
      }),
    }),
  });

  const { sink, remove } = _captureWarnings();
  let outgoing: events.SessionProperties;
  try {
    outgoing = await _sendAndCapture(service);
  } finally {
    remove();
  }

  // Stripped on the wire.
  expect(outgoing.reasoning).toBeNull();
  // Warning surfaced for visibility.
  const text = sink.value;
  expect(text).toContain("stripping `reasoning`");
  expect(text).toContain("gpt-realtime-1.5");
  // Stored config preserved: the strip happens on a copy.
  const sessionProperties = _serviceSettings(service).sessionProperties;
  expect(sessionProperties).toBeInstanceOf(events.SessionProperties);
  const stored = sessionProperties as events.SessionProperties;
  expect(stored.reasoning).not.toBeNull();
  expect(stored.reasoning!.effort).toBe("high");
});

test("test_outgoing_session_update_keeps_reasoning_on_supported_model", async () => {
  const service = new OpenAIRealtimeLLMService({
    apiKey: "test-key",
    settings: new OpenAIRealtimeLLMService.Settings({
      model: "gpt-realtime-2",
      systemInstruction: "be helpful",
      sessionProperties: new events.SessionProperties({
        reasoning: new events.Reasoning({ effort: "high" }),
      }),
    }),
  });

  const { sink, remove } = _captureWarnings();
  let outgoing: events.SessionProperties;
  try {
    outgoing = await _sendAndCapture(service);
  } finally {
    remove();
  }

  expect(outgoing.reasoning).not.toBeNull();
  expect(outgoing.reasoning!.effort).toBe("high");
  expect(sink.value).toBe("");
});

test("test_supported_model_variant_keeps_reasoning", async () => {
  // Substring match covers variants of a supported base model (e.g. date suffixes).
  const service = new OpenAIRealtimeLLMService({
    apiKey: "test-key",
    settings: new OpenAIRealtimeLLMService.Settings({
      model: "gpt-realtime-2-some-variant",
      systemInstruction: "be helpful",
      sessionProperties: new events.SessionProperties({
        reasoning: new events.Reasoning({ effort: "high" }),
      }),
    }),
  });

  const { sink, remove } = _captureWarnings();
  let outgoing: events.SessionProperties;
  try {
    outgoing = await _sendAndCapture(service);
  } finally {
    remove();
  }

  expect(outgoing.reasoning).not.toBeNull();
  expect(outgoing.reasoning!.effort).toBe("high");
  expect(sink.value).toBe("");
});

test("test_no_warning_when_reasoning_is_unset_on_unsupported_model", async () => {
  const service = new OpenAIRealtimeLLMService({
    apiKey: "test-key",
    settings: new OpenAIRealtimeLLMService.Settings({
      model: "gpt-realtime-1.5",
      systemInstruction: "be helpful",
    }),
  });

  const { sink, remove } = _captureWarnings();
  let outgoing: events.SessionProperties;
  try {
    outgoing = await _sendAndCapture(service);
  } finally {
    remove();
  }

  expect(outgoing.reasoning).toBeNull();
  expect(sink.value).toBe("");
});

// ---------------------------------------------------------------------------
// Runtime updates via LLMUpdateSettingsFrame
// ---------------------------------------------------------------------------

test("test_runtime_settings_update_with_reasoning_triggers_session_update", async () => {
  const service = new OpenAIRealtimeLLMService({
    apiKey: "test-key",
    settings: new OpenAIRealtimeLLMService.Settings({
      model: "gpt-realtime-2",
      systemInstruction: "be helpful",
      sessionProperties: new events.SessionProperties({
        reasoning: new events.Reasoning({ effort: "low" }),
      }),
    }),
  });

  // Send a runtime update that changes reasoning effort.
  const newSp = new events.SessionProperties({
    reasoning: new events.Reasoning({ effort: "high" }),
  });
  const delta = new OpenAIRealtimeLLMService.Settings({ sessionProperties: newSp });
  const sessionUpdates = await _sessionUpdates(service, new LLMUpdateSettingsFrame({ delta }));

  // The first update is sent on connect, the second for the runtime update.
  expect(sessionUpdates.length).toBe(2);
  const sentSession = sessionUpdates[1]!;
  expect(sentSession.reasoning).not.toBeNull();
  expect(sentSession.reasoning!.effort).toBe("high");
});

test("test_runtime_settings_update_strips_reasoning_on_unsupported_model", async () => {
  // Runtime updates honor the same strip-on-the-client rule as init-time.
  const service = new OpenAIRealtimeLLMService({
    apiKey: "test-key",
    settings: new OpenAIRealtimeLLMService.Settings({
      model: "gpt-realtime-1.5",
      systemInstruction: "be helpful",
    }),
  });

  const newSp = new events.SessionProperties({
    reasoning: new events.Reasoning({ effort: "high" }),
  });
  const delta = new OpenAIRealtimeLLMService.Settings({ sessionProperties: newSp });

  const { sink, remove } = _captureWarnings();
  let sessionUpdates: events.SessionProperties[];
  try {
    sessionUpdates = await _sessionUpdates(service, new LLMUpdateSettingsFrame({ delta }));
  } finally {
    remove();
  }

  expect(sessionUpdates.length).toBe(2);
  expect(sessionUpdates[1]!.reasoning).toBeNull();
  expect(sink.value).toContain("stripping `reasoning`");
});
