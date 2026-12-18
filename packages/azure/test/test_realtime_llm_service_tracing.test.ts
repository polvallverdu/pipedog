// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_realtime_llm_service_tracing.py

/**
 * Service-level tests for `tracedRealtimeLlm`.
 *
 * The real services connect to a fake of their provider's connection at
 * `setup()`, are fed server messages through it, and the exported
 * `llm_response` spans are checked. The services have no pipeline neighbours,
 * so the frames they push go nowhere; the tracing wrapper still sees them.
 *
 * Porting notes:
 * - Upstream patches `Client` (Gemini) and `websocket_connect` (OpenAI) in the
 *   service modules. Gemini's fake is injected as the service's `_client`; the
 *   OpenAI services connect through core's `websocketConnect()`, which is
 *   replaced with `mock.module` before the services are imported.
 * - Upstream's fakes know when the service is "waiting for a message". The
 *   Gemini receive loop reads from an internal queue, so its fake is idle
 *   once the service's `_handleServerMessage` has returned.
 * - Upstream attaches its span processor to the global tracer provider; here
 *   the registered API's `trace.getTracer` is pointed at a private provider.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Event, sleep, waitFor } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import { FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import * as websocketModule from "@pipedog/core/services/websocket_service";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import {
  getOpenTelemetry,
  type OpenTelemetryModules,
  type OtelApi,
  type OtelTracer,
  registerOpenTelemetry,
} from "@pipedog/core/utils/tracing/setup";
import { TracingContext } from "@pipedog/core/utils/tracing/tracing_context";

// Upstream skips the module unless opentelemetry is installed. The packages
// are core devDependencies; they are loaded optionally, as upstream does.
const OTEL_API = "@opentelemetry/api";
const OTEL_SDK = "@opentelemetry/sdk-trace-base";

interface ReadableSpan {
  name: string;
  attributes: Record<string, unknown>;
}

interface OtelSdk {
  BasicTracerProvider: new (
    config?: Record<string, unknown>,
  ) => {
    getTracer(name: string, version?: string): OtelTracer;
  };
  SimpleSpanProcessor: new (exporter: unknown) => unknown;
  InMemorySpanExporter: new () => {
    getFinishedSpans(): ReadableSpan[];
    reset(): void;
  };
}

let api: OtelApi | null = null;
let sdk: OtelSdk | null = null;
try {
  api = (await import(OTEL_API)) as unknown as OtelApi;
  sdk = (await import(OTEL_SDK)) as unknown as OtelSdk;
} catch {
  api = null;
  sdk = null;
}
const HAS_OPENTELEMETRY = api !== null && sdk !== null;

// The OpenAI realtime services open their socket with core's `websocketConnect`;
// the fake socket of the running test is handed out here.
let currentSocket: FakeRealtimeSocket | null = null;
mock.module("@pipedog/core/services/websocket_service", () => ({
  ...websocketModule,
  websocketConnect: async () => currentSocket,
}));

const { AzureRealtimeLLMService } = await import("../src/realtime/llm.ts");
const { GeminiLiveLLMService } = await import("@pipedog/google/gemini_live/llm");
const { OpenAIRealtimeLLMService } = await import("@pipedog/openai/realtime/llm");

type AnyService =
  | InstanceType<typeof GeminiLiveLLMService>
  | InstanceType<typeof OpenAIRealtimeLLMService>;

let exporter: InstanceType<OtelSdk["InMemorySpanExporter"]>;
let previous: OpenTelemetryModules | null = null;

function replySpans(): ReadableSpan[] {
  return exporter.getFinishedSpans().filter((s) => s.name === "llm_response");
}

/** Hands a service the messages a test feeds, one at a time. */
class FakeServer<T> {
  protected _messages: T[] = [];
  protected _waiting: ((message: T) => void) | null = null;
  protected _idle = new Event();

  /** Hand the service a message and wait until it has handled it. */
  async feed(message: T): Promise<void> {
    this._idle.clear();
    this.put(message);
    await this.waitIdle();
  }

  protected put(message: T): void {
    const waiting = this._waiting;
    if (waiting) {
      this._waiting = null;
      waiting(message);
    } else {
      this._messages.push(message);
    }
  }

  /** Wait until the service is waiting for a message. */
  async waitIdle(): Promise<void> {
    await waitFor(this._idle.wait(), 5);
  }

  async nextMessage(): Promise<T> {
    if (this._messages.length === 0) this._idle.set();
    const message = this._messages.shift();
    if (message !== undefined) return message;
    return new Promise<T>((resolve) => {
      this._waiting = resolve;
    });
  }
}

async function _setup(service: AnyService): Promise<void> {
  await service.setup(
    new FrameProcessorSetup({
      clock: new SystemClock(),
      taskManager: new TaskManager(),
      pipelineWorker: { appResources: null } as never,
      enableTracing: true,
      tracingContext: new TracingContext(),
    }),
  );
}

// ---------------------------------------------------------------------------
// Gemini Live
// ---------------------------------------------------------------------------

class _FakeServerContent {
  modelTurn = null;
  inputTranscription = null;
  outputTranscription = null;
  groundingMetadata = null;
  turnComplete: boolean;
  interrupted = false;
  interactionStatus: string | null;

  constructor(options: { turnComplete?: boolean; interactionStatus?: string | null } = {}) {
    this.turnComplete = options.turnComplete ?? false;
    this.interactionStatus = options.interactionStatus ?? null;
  }
}

function _usageMetadata(options: {
  prompt: number;
  response: number;
  thoughts?: number;
  audioPrompt?: number | null;
}) {
  let details = null;
  if (options.audioPrompt !== undefined && options.audioPrompt !== null) {
    details = [{ modality: "AUDIO", tokenCount: options.audioPrompt }];
  }
  return {
    promptTokenCount: options.prompt,
    toolUsePromptTokenCount: 0,
    responseTokenCount: options.response,
    thoughtsTokenCount: options.thoughts ?? 0,
    cachedContentTokenCount: null,
    promptTokensDetails: details,
    responseTokensDetails: null,
    cacheTokensDetails: null,
  };
}

class _FakeServerMessage {
  serverContent: unknown;
  toolCall = null;
  usageMetadata: unknown;
  sessionResumptionUpdate = null;

  constructor(serverContent: unknown = null, usageMetadata: unknown = null) {
    this.serverContent = serverContent;
    this.usageMetadata = usageMetadata;
  }
}

/** Stands in for a Gemini Live session. */
class FakeLiveSession extends FakeServer<unknown> {
  onmessage: ((message: unknown) => void) | null = null;
  #handled = 0;
  #handledWaiters: (() => void)[] = [];

  /** Count a message the service has finished handling. */
  handled(): void {
    this.#handled += 1;
    for (const waiter of this.#handledWaiters.splice(0)) waiter();
  }

  /** Hand the service a message and wait until it has handled it. */
  override async feed(message: unknown): Promise<void> {
    const target = this.#handled + 1;
    this.onmessage?.(message);
    const deadline = Date.now() + 5000;
    while (this.#handled < target) {
      if (Date.now() > deadline) throw new Error("timed out waiting for the service to go idle");
      await new Promise<void>((resolve) => {
        this.#handledWaiters.push(resolve);
        setTimeout(resolve, 10);
      });
    }
  }

  close(): void {}
}

/** A service whose session has started a spoken reply. */
async function _geminiMidReply(model = "models/gemini-3.8-live") {
  const session = new FakeLiveSession();
  let connected = false;
  const connect = async (params: { callbacks: { onmessage: (m: unknown) => void } }) => {
    session.onmessage = params.callbacks.onmessage;
    connected = true;
    return session;
  };
  const service = new GeminiLiveLLMService({
    apiKey: "test-key",
    settings: new GeminiLiveLLMService.Settings({ model }),
  });
  (service as unknown as { _client: unknown })._client = { live: { connect } };
  // The service has handled a message once its handler has returned.
  const target = service as unknown as { _handleServerMessage(m: unknown): Promise<void> };
  const handle = target._handleServerMessage.bind(service);
  target._handleServerMessage = async (m) => {
    try {
      await handle(m);
    } finally {
      session.handled();
    }
  };
  await _setup(service);
  const deadline = Date.now() + 5000;
  while (!connected || !session.onmessage) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the session to open");
    await sleep(0.01);
  }
  const data = Buffer.from(new Uint8Array(480)).toString("base64");
  await session.feed({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data, mimeType: "audio/pcm;rate=24000" } }] },
    },
  });
  return { service, session };
}

describe.skipIf(!HAS_OPENTELEMETRY)("realtime LLM service tracing", () => {
  beforeAll(() => {
    const otelSdk = sdk as OtelSdk;
    const otelApi = api as OtelApi;
    exporter = new otelSdk.InMemorySpanExporter();
    const processor = new otelSdk.SimpleSpanProcessor(exporter);
    const provider = new otelSdk.BasicTracerProvider({ spanProcessors: [processor] });
    const trace = Object.create(otelApi.trace) as OtelApi["trace"];
    trace.getTracer = (name: string, version?: string) => provider.getTracer(name, version);
    previous = getOpenTelemetry();
    registerOpenTelemetry({ api: { ...otelApi, trace, context: otelApi.context } });
  });

  afterAll(() => {
    registerOpenTelemetry(previous);
  });

  beforeEach(() => {
    exporter.reset();
  });

  test("test_gemini_turn_complete_produces_one_span_with_usage", async () => {
    const { session } = await _geminiMidReply();

    await session.feed(
      new _FakeServerMessage(
        new _FakeServerContent({ turnComplete: true }),
        _usageMetadata({ prompt: 300, response: 40, audioPrompt: 250 }),
      ),
    );

    const spans = replySpans();
    expect(spans.length).toBe(1);
    const attrs = (spans[0] as ReadableSpan).attributes;
    expect(attrs["gen_ai.provider.name"]).toBe("gcp.gemini");
    expect(attrs["gen_ai.request.model"]).toBe("models/gemini-3.8-live");
    expect(attrs["gen_ai.usage.input_tokens"]).toBe(300);
    expect(attrs["gen_ai.usage.output_tokens"]).toBe(40);
    expect(attrs["gen_ai.usage.audio.input_tokens"]).toBe(250);
    expect(attrs["llm.interrupted"]).toBe(false);
    expect(exporter.getFinishedSpans().filter((s) => s.name === "stt")).toEqual([]);
  });

  test("test_gemini_held_thinking_turn_sums_usage_of_every_chunk", async () => {
    // A thinking model reports usage per model call; the reply's span adds them up.
    //
    // This needs usage to be reported before the turn_complete frames: the
    // second report lands on the reply only while it is still open.
    const { session } = await _geminiMidReply("models/gemini-3.8-live-extended-thinking");

    await session.feed(
      new _FakeServerMessage(
        new _FakeServerContent({ turnComplete: true, interactionStatus: "IN_PROGRESS" }),
        _usageMetadata({ prompt: 3228, response: 61, thoughts: 104 }),
      ),
    );
    expect(replySpans()).toEqual([]);

    await session.feed(
      new _FakeServerMessage(
        new _FakeServerContent({ turnComplete: true, interactionStatus: "IDLE" }),
        _usageMetadata({ prompt: 3368, response: 20, thoughts: 10 }),
      ),
    );

    const spans = replySpans();
    expect(spans.length).toBe(1);
    const attrs = (spans[0] as ReadableSpan).attributes;
    expect(attrs["gen_ai.usage.input_tokens"]).toBe(3228 + 3368);
    expect(attrs["gen_ai.usage.output_tokens"]).toBe(61 + 104 + (20 + 10));
    expect(attrs["gen_ai.usage.reasoning.output_tokens"]).toBe(114);
  });

  // -------------------------------------------------------------------------
  // OpenAI Realtime and Azure Realtime
  // -------------------------------------------------------------------------

  test("test_openai_response_done_produces_one_span_with_audio_breakdown", async () => {
    const socket = await _openaiMidReply(
      new OpenAIRealtimeLLMService({
        apiKey: "test-key",
        settings: new OpenAIRealtimeLLMService.Settings({ model: "gpt-realtime" }),
      }),
    );

    await socket.feed(_responseDoneEvt(_USAGE));

    const spans = replySpans();
    expect(spans.length).toBe(1);
    const attrs = (spans[0] as ReadableSpan).attributes;
    expect(attrs["gen_ai.provider.name"]).toBe("openai");
    expect(attrs["gen_ai.request.model"]).toBe("gpt-realtime");
    expect(attrs["gen_ai.usage.input_tokens"]).toBe(60);
    expect(attrs["gen_ai.usage.output_tokens"]).toBe(40);
    expect(attrs["gen_ai.usage.cache_read.input_tokens"]).toBe(30);
    expect(attrs["gen_ai.usage.audio.input_tokens"]).toBe(40);
    expect(attrs["gen_ai.usage.audio.output_tokens"]).toBe(25);
    expect(attrs["gen_ai.usage.audio.cache_read.input_tokens"]).toBe(20);
  });

  test("test_azure_realtime_reports_its_provider_name", async () => {
    const socket = await _openaiMidReply(
      new AzureRealtimeLLMService({
        apiKey: "test-key",
        baseUrl: "wss://example.openai.azure.com/openai/realtime",
        settings: new AzureRealtimeLLMService.Settings({ model: "gpt-realtime" }),
      }),
    );

    await socket.feed(_responseDoneEvt(_USAGE));

    const spans = replySpans();
    expect(spans.length).toBe(1);
    expect((spans[0] as ReadableSpan).attributes["gen_ai.provider.name"]).toBe("azure.ai.openai");
  });
});

function _responseDoneEvt(usage: Record<string, unknown>): Record<string, unknown> {
  return {
    event_id: "ev_1",
    type: "response.done",
    response: {
      id: "resp_1",
      object: "realtime.response",
      status: "completed",
      status_details: null,
      output: [],
      usage,
    },
  };
}

const _USAGE = {
  total_tokens: 100,
  input_tokens: 60,
  output_tokens: 40,
  input_token_details: {
    cached_tokens: 30,
    text_tokens: 20,
    audio_tokens: 40,
    cached_tokens_details: { text_tokens: 10, audio_tokens: 20 },
  },
  output_token_details: { text_tokens: 15, audio_tokens: 25 },
};

/** Stands in for the OpenAI realtime WebSocket. */
class FakeRealtimeSocket extends FakeServer<string | null> {
  override async feed(message: string | null | Record<string, unknown>): Promise<void> {
    await super.feed(
      typeof message === "string" || message === null ? message : JSON.stringify(message),
    );
  }

  async send(_message: string): Promise<void> {}

  async close(): Promise<void> {
    this.put(null);
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: async () => {
        const message = await this.nextMessage();
        if (message === null) return { value: undefined, done: true };
        return { value: message, done: false };
      },
    };
  }
}

/** Connect the service to a fake socket, which starts an assistant reply. */
async function _openaiMidReply(service: AnyService): Promise<FakeRealtimeSocket> {
  const socket = new FakeRealtimeSocket();
  currentSocket = socket;
  await _setup(service);
  await socket.feed({
    type: "conversation.item.added",
    event_id: "ev_item",
    item: { id: "item_1", type: "message", role: "assistant", content: [] },
  });
  return socket;
}
