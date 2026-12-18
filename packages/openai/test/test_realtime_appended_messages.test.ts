// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_realtime_appended_messages.py

/**
 * Realtime services put an appended message into their provider's conversation.
 *
 * A speech-to-speech service adds each message of an `LLMMessagesAppendFrame`
 * to the provider's conversation as an item, with the message's role and the
 * content type the provider's API takes for that role.
 *
 * Porting notes:
 * - `patch(f"{module}.websocket_connect", ...)` becomes `mock.module` over
 *   core's `websocket_service`, replacing `websocketConnect`.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  type Frame,
  LLMContextFrame,
  LLMFullResponseStartFrame,
  LLMMessagesAppendFrame,
} from "@pipedog/core/frames/frames";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { FrameDirection, FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import * as websocketService from "@pipedog/core/services/websocket_service";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";

type Json = Record<string, any>;

let currentSocket: FakeRealtimeSocket | null = null;

mock.module("@pipedog/core/services/websocket_service", () => ({
  ...websocketService,
  websocketConnect: async () => currentSocket,
}));

// Imported after the mock, so the services see the fake `websocketConnect`.
const { OpenAIRealtimeLLMService } = await import("../src/realtime/llm.ts");
const { GrokRealtimeLLMService } = await import("../../xai/src/realtime/llm.ts");

function frameProcessorSetup(taskManager: TaskManager): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    taskManager,
  });
}

const SESSION_UPDATED = { type: "session.updated", event_id: "ev_session", session: {} };
const RESPONSE = { id: "resp_1", object: "realtime.response", status: "completed", output: [] };
const RESPONSE_DONE = { type: "response.done", event_id: "ev_done", response: RESPONSE };

/**
 * Stands in for the provider's WebSocket.
 *
 * Records what the service sends and hands it the server events a test
 * feeds, one at a time.
 */
class FakeRealtimeSocket {
  sent: Json[] = [];
  #events: (string | null)[] = [];
  #waiter: ((message: string | null) => void) | null = null;
  #idle: (() => void) | null = null;
  #isIdle = false;

  /** Hand the service a server event and wait until it has handled it. */
  async receive(event: Json): Promise<void> {
    this.#isIdle = false;
    this.#push(JSON.stringify(event));
    await new Promise<void>((resolve, reject) => {
      if (this.#isIdle) {
        resolve();
        return;
      }
      const timer = setTimeout(() => reject(new Error("timed out")), 5000);
      this.#idle = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  async send(message: string): Promise<void> {
    this.sent.push(JSON.parse(message));
  }

  async close(): Promise<void> {
    this.#push(null);
  }

  #push(message: string | null): void {
    if (this.#waiter) {
      const w = this.#waiter;
      this.#waiter = null;
      w(message);
    } else {
      this.#events.push(message);
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<string> {
    while (true) {
      if (this.#events.length === 0) {
        this.#isIdle = true;
        this.#idle?.();
        this.#idle = null;
      }
      const message =
        this.#events.length > 0
          ? this.#events.shift()!
          : await new Promise<string | null>((resolve) => {
              this.#waiter = resolve;
            });
      if (message === null) return;
      yield message;
    }
  }
}

/**
 * The checks for each service that speaks the OpenAI realtime protocol.
 *
 * Each service has its own module and its own event models, so the suite runs
 * once per service.
 */
function openAIProtocolAppendedMessageTests(suiteName: string, buildService: () => any): void {
  describe(suiteName, () => {
    let service: any;
    let socket: FakeRealtimeSocket;
    let pushed: Frame[];

    beforeEach(async () => {
      service = buildService();
      socket = new FakeRealtimeSocket();
      currentSocket = socket;
      await service.setup(frameProcessorSetup(new TaskManager()));

      pushed = [];
      service.eventHandler("on_before_push_frame", async (_service: unknown, frame: Frame) => {
        pushed.push(frame);
      });

      // The session is set up, and the first context sets up the conversation
      // and gets a response.
      await socket.receive(SESSION_UPDATED);
      await service.processFrame(
        new LLMContextFrame({ context: new LLMContext() }),
        FrameDirection.DOWNSTREAM,
      );
      await socket.receive(RESPONSE_DONE);
      socket.sent.length = 0;
      pushed.length = 0;
    });

    afterEach(async () => {
      await service.cleanup();
    });

    async function append(role: string): Promise<Json> {
      await service.processFrame(
        new LLMMessagesAppendFrame({ messages: [{ role, content: "Hello!" }] }),
        FrameDirection.DOWNSTREAM,
      );
      expect(socket.sent.length).toBe(1);
      return socket.sent[0]!.item;
    }

    test("test_an_appended_assistant_message_goes_in_as_output_text", async () => {
      const item = await append("assistant");

      expect(item.role).toEqual("assistant");
      expect(item.content[0].type).toEqual("output_text");
    });

    test("test_an_appended_user_message_goes_in_as_input_text", async () => {
      const item = await append("user");

      expect(item.role).toEqual("user");
      expect(item.content[0].type).toEqual("input_text");
    });

    test("test_an_appended_assistant_message_does_not_start_a_response", async () => {
      const item = await append("assistant");

      // The API reports every item it adds, this one included.
      await socket.receive({ type: "conversation.item.added", event_id: "ev_added", item });

      expect(pushed.some((f) => f instanceof LLMFullResponseStartFrame)).toBe(false);
    });
  });
}

openAIProtocolAppendedMessageTests(
  "TestOpenAIRealtimeAppendedMessages",
  () => new OpenAIRealtimeLLMService({ apiKey: "test" }),
);

openAIProtocolAppendedMessageTests(
  "TestGrokRealtimeAppendedMessages",
  () => new GrokRealtimeLLMService({ apiKey: "test" }),
);
