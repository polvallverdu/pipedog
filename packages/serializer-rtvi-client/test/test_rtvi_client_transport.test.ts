// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_rtvi_client_transport.py

/**
 * Tests for `RTVIClientTransport` (transports/websocket/rtvi_client).
 *
 * `TestRTVIClientTransportHandshake` covers the RTVI-specific bits added on top of
 * the WebSocket client transport (the `client-ready` handshake message and
 * `bot-ready` detection). `TestRTVIClientTransportIntegration` runs the transport
 * in a real pipeline against a tiny RTVI WebSocket server and asserts the bot's
 * server messages arrive as raw messages, in order and downstream only.
 */

import { describe, expect, test } from "bun:test";

import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  type Frame,
  InputTransportMessageFrame,
  OutputAudioRawFrame,
} from "@pipedog/core/frames/frames";
import { BotCapabilities } from "@pipedog/core/pipeline/capabilities";
import {
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import * as RTVI from "@pipedog/core/processors/frameworks/rtvi/models";
import type { SerializedData } from "@pipedog/core/serializers/base_serializer";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { WebsocketClientParams } from "../../transport-websocket/src/client.ts";
import { RTVIClientTransport } from "../../transport-websocket/src/rtvi_client.ts";
import { type WebsocketServer, websocketServe } from "../../transport-websocket/src/serve.ts";
import type { WebsocketConnection } from "../../transport-websocket/src/socket.ts";
import { RTVIClientSerializer } from "../src/rtvi_client.ts";

type Any = any;

function _rtvi(msgType: string, data: Record<string, unknown> | null = null): string {
  return JSON.stringify({ label: RTVI.MESSAGE_LABEL, type: msgType, id: "x", data });
}

function _freePort(): number {
  const s = Bun.listen({ hostname: "localhost", port: 0, socket: { data() {} } });
  const port = s.port;
  s.stop(true);
  return port;
}

function b64decode(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

/** Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`. */
function frameProcessorSetup(
  taskManager: Any,
  options: Partial<FrameProcessorSetupOptions> = {},
): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    ...options,
    taskManager,
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Reject after `seconds` if `p` has not settled. */
function waitFor<T>(p: Promise<T>, seconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), seconds * 1000);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** A tiny RTVI server: on client-ready, it sends its scripted replies. */
class _BotServer {
  port: number;
  replies: string[];
  received: Record<string, unknown>[] = [];
  #queue: Record<string, unknown>[] = [];
  #waiters: ((m: Record<string, unknown>) => void)[] = [];
  #server: WebsocketServer | null = null;

  constructor(port: number, replies: string[]) {
    this.port = port;
    this.replies = replies;
  }

  async #handler(ws: WebsocketConnection): Promise<void> {
    for await (const raw of ws) {
      const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
      const message = JSON.parse(text);
      this.received.push(message);
      const waiter = this.#waiters.shift();
      if (waiter) waiter(message);
      else this.#queue.push(message);
      if (message.type === "client-ready") {
        for (const reply of this.replies) {
          await ws.send(reply);
        }
      }
    }
  }

  async #get(): Promise<Record<string, unknown>> {
    const queued = this.#queue.shift();
    if (queued) return queued;
    return await new Promise((resolve) => this.#waiters.push(resolve));
  }

  /** The next message of `type` the server receives. */
  async nextMessage(type: string): Promise<Record<string, unknown>> {
    const loop = async (): Promise<Record<string, unknown>> => {
      while (true) {
        const message = await this.#get();
        if (message.type === type) return message;
      }
    };
    return await waitFor(loop(), 5);
  }

  async enter(): Promise<this> {
    this.#server = await websocketServe({
      handler: (ws) => this.#handler(ws),
      host: "localhost",
      port: this.port,
    });
    return this;
  }

  async exit(): Promise<void> {
    await this.#server?.close();
  }

  get url(): string {
    return `ws://localhost:${this.port}`;
  }
}

function _botReady(data: Record<string, unknown> | null | undefined = undefined): string {
  return _rtvi("bot-ready", data === undefined ? { version: RTVI.PROTOCOL_VERSION } : data);
}

describe("TestRTVIClientTransportHandshake", () => {
  let ready: Promise<void>;
  const cleanups: (() => Promise<void>)[] = [];

  /** A transport connected to `server` through its output, noting bot-ready. */
  async function connect(
    server: _BotServer,
    transport: RTVIClientTransport = new RTVIClientTransport(server.url),
  ): Promise<RTVIClientTransport> {
    let resolveReady!: () => void;
    ready = new Promise<void>((r) => {
      resolveReady = r;
    });

    transport.eventHandler("on_bot_ready", async (_transport) => {
      resolveReady();
    });

    const output = transport.output();
    await output.setup(frameProcessorSetup(new TaskManager(), { audioOutSampleRate: 16000 }));
    cleanups.push(() => output.cleanup());
    return transport;
  }

  /** What the transport reads from a bot-ready carrying `data`. */
  async function capabilities(
    data: Record<string, unknown> | null,
  ): Promise<BotCapabilities | null> {
    const server = await new _BotServer(_freePort(), [_rtvi("bot-ready", data)]).enter();
    try {
      const transport = await connect(server);
      await waitFor(ready, 5);
      return transport.botCapabilities;
    } finally {
      await runCleanups();
      await server.exit();
    }
  }

  async function runCleanups(): Promise<void> {
    while (cleanups.length) await cleanups.pop()!();
  }

  test("test_defaults_to_rtvi_client_serializer", () => {
    const params = new WebsocketClientParams();
    new RTVIClientTransport("ws://localhost:0", params);
    expect(params.serializer).toBeInstanceOf(RTVIClientSerializer);
  });

  test("test_raw_audio_carries_bare_pcm", async () => {
    // The audio write path sends the PCM as given: no WAV header on the wire.
    const pcm = new Uint8Array(256 * 4);
    for (let i = 0; i < pcm.length; i++) pcm[i] = i % 256;
    const server = await new _BotServer(_freePort(), []).enter();
    let sent: Any;
    try {
      const transport = await connect(server);

      expect(
        await transport
          .output()
          .writeFrame(new OutputAudioRawFrame({ audio: pcm, sampleRate: 16000, numChannels: 1 })),
      ).toBe(true);
      sent = await server.nextMessage("raw-audio");
    } finally {
      await runCleanups();
      await server.exit();
    }

    expect(b64decode(sent.data.base64Audio)).toEqual(pcm);
    expect(sent.data.sampleRate).toEqual(16000);
    expect(sent.data.numChannels).toEqual(1);
  });

  test("test_send_client_ready_message", async () => {
    const server = await new _BotServer(_freePort(), []).enter();
    let sent: Any;
    try {
      await connect(server);
      sent = await server.nextMessage("client-ready");
    } finally {
      await runCleanups();
      await server.exit();
    }

    expect(sent.label).toEqual(RTVI.MESSAGE_LABEL);
    expect(sent.data.version).toEqual(RTVI.PROTOCOL_VERSION);
    expect(sent.data.about).toHaveProperty("library");
  });

  test("test_only_a_labelled_bot_ready_completes_the_handshake", async () => {
    // Each message carries capabilities of its own, so the ones the
    // transport reports name the message that completed the handshake.
    const replies = [
      _rtvi("bot-llm-text", { capabilities: { audio_in: true } }),
      JSON.stringify({ type: "bot-ready", data: { capabilities: { video_in: true } } }),
      "not json",
      _botReady({ version: "2.0.0", capabilities: { audio_out: true } }),
      _botReady({ version: "2.0.0", capabilities: { video_out: true } }),
    ];
    const server = await new _BotServer(_freePort(), replies).enter();
    let transport: RTVIClientTransport;
    try {
      transport = await connect(server);
      await waitFor(ready, 5);
    } finally {
      await runCleanups();
      await server.exit();
    }

    expect(transport.botReady).toBe(true);
    expect(transport.botCapabilities).toEqual(new BotCapabilities({ audioOut: true }));
  });

  test("test_capabilities", async () => {
    const reported = await capabilities({
      version: "2.0.0",
      capabilities: { audio_in: false, audio_out: true },
    });

    expect(reported).toEqual(new BotCapabilities({ audioIn: false, audioOut: true }));
    expect(await capabilities({ version: "1.0.0" })).toBeNull();
    expect(await capabilities(null)).toBeNull();
    expect(await capabilities({ capabilities: { audio_in: "maybe" } })).toBeNull();
  });

  test("test_bot_ready_flag_set_on_message", async () => {
    const server = await new _BotServer(_freePort(), [_botReady()]).enter();
    let transport: RTVIClientTransport;
    try {
      transport = new RTVIClientTransport(server.url);
      expect(transport.botReady).toBe(false);
      await connect(server, transport);
      await waitFor(ready, 5);
    } finally {
      await runCleanups();
      await server.exit();
    }

    expect(transport.botReady).toBe(true);
  });
});

describe("TestRTVIClientTransportIntegration", () => {
  // Run the transport in a pipeline against a real RTVI server.

  test("test_bot_messages_arrive_as_raw_messages", async () => {
    const replies = [
      _botReady(),
      _rtvi("bot-llm-started"),
      _rtvi("bot-llm-text", { text: "Paris" }),
      _rtvi("bot-llm-stopped"),
      _rtvi("user-transcription", { text: "hello", user_id: "u", timestamp: "t", final: true }),
    ];
    const server = await new _BotServer(_freePort(), replies).enter();
    let down: Frame[];
    let up: Frame[];
    let transport: RTVIClientTransport;
    try {
      transport = new RTVIClientTransport(server.url);
      [down, up] = await runTest(transport.input(), {
        framesToSend: [new SleepFrame({ sleep: 0.5 })], // let connect/handshake/replies flow
        startTimeout: 5.0, // the input transport connects before the pipeline starts
      });
    } finally {
      await server.exit();
    }

    // The bot's reports arrived as raw messages, in the order it sent them.
    const reports = down
      .filter((f): f is InputTransportMessageFrame => f instanceof InputTransportMessageFrame)
      .map((f) => f.message as Any);
    expect(reports.map((m) => m.type)).toEqual([
      "bot-ready",
      "bot-llm-started",
      "bot-llm-text",
      "bot-llm-stopped",
      "user-transcription",
    ]);
    expect(reports[2].data.text).toEqual("Paris");
    // Downstream only: the worker's RTVIProcessor, ahead of the pipeline,
    // would take them for a client's messages to it.
    expect(up.some((f) => f instanceof InputTransportMessageFrame)).toBe(false);

    // The transport completed the handshake (the server saw client-ready).
    expect(server.received.some((m) => m.type === "client-ready")).toBe(true);
    expect(transport.botReady).toBe(true);
  });

  test("test_bot_ready_is_handled_before_the_bots_next_message", async () => {
    // The bot reports right after bot-ready; the handler, checking what the
    // bot reported, runs before any of that reaches the pipeline.
    const order: string[] = [];

    class _Recording extends RTVIClientSerializer {
      override async deserialize(data: SerializedData): Promise<Frame[]> {
        const text = typeof data === "string" ? data : new TextDecoder().decode(data);
        order.push(JSON.parse(text).type);
        return await super.deserialize(data);
      }
    }

    const server = await new _BotServer(_freePort(), [
      _botReady(),
      _rtvi("bot-llm-started"),
    ]).enter();
    try {
      const transport = new RTVIClientTransport(
        server.url,
        new WebsocketClientParams({ serializer: new _Recording() }),
      );

      transport.eventHandler("on_bot_ready", async (_transport) => {
        await sleep(100);
        order.push("on_bot_ready");
      });

      await runTest(transport.input(), {
        framesToSend: [new SleepFrame({ sleep: 0.5 })],
        startTimeout: 5.0,
      });
    } finally {
      await server.exit();
    }

    expect(order).toEqual(["on_bot_ready", "bot-ready", "bot-llm-started"]);
  });
});
