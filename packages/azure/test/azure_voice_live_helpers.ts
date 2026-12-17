// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/azure_voice_live_helpers.py

/**
 * A fake Voice Live connection for the Azure Voice Live tests.
 *
 * Porting notes: upstream patches the module's `websocket_connect`; here the
 * service's `_websocketConnect` is replaced. The `connected()` async context
 * manager takes the test body as a callback.
 */

import { Event, Queue, sleep, timeout, waitFor } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import { ErrorFrame, type Frame, LLMContextFrame } from "@pipedog/core/frames/frames";
import type { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import {
  FrameDirection,
  type FrameProcessor,
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { bytesToBase64 } from "@pipedog/core/utils/base64";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";

import type * as events from "../src/voice_live/events.ts";
import {
  AzureVoiceLiveLLMService,
  type AzureVoiceLiveLLMServiceOptions,
} from "../src/voice_live/llm.ts";

type Dict = Record<string, any>;

export const RESPONSE_ID = "resp_1";
export const ITEM_ID = "msg_1";

export const SESSION_CREATED: Dict = {
  type: "session.created",
  event_id: "ev_session",
  session: {},
};
export const SESSION_UPDATED: Dict = {
  type: "session.updated",
  event_id: "ev_session_updated",
  session: {},
};

export function responseCreated(responseId: string = RESPONSE_ID): Dict {
  return { type: "response.created", event_id: "ev_created", response: { id: responseId } };
}

export function responseDone(status = "completed", responseId: string = RESPONSE_ID): Dict {
  return {
    type: "response.done",
    event_id: "ev_done",
    response: {
      object: "realtime.response",
      id: responseId,
      status,
      status_details: null,
      output: [],
    },
  };
}

export function audioDelta(
  payload: Uint8Array = new Uint8Array([0, 1, 2, 3]),
  options: { itemId?: string; responseId?: string } = {},
): Dict {
  return {
    type: "response.audio.delta",
    event_id: "ev_audio",
    response_id: options.responseId ?? RESPONSE_ID,
    item_id: options.itemId ?? ITEM_ID,
    output_index: 0,
    content_index: 0,
    delta: bytesToBase64(payload),
  };
}

export function audioDone(itemId: string = ITEM_ID): Dict {
  return {
    type: "response.audio.done",
    event_id: "ev_audio_done",
    response_id: RESPONSE_ID,
    item_id: itemId,
    output_index: 0,
    content_index: 0,
  };
}

export function assistantItemAdded(): Dict {
  return {
    type: "response.output_item.added",
    event_id: "ev_item",
    response_id: RESPONSE_ID,
    output_index: 0,
    item: {
      id: ITEM_ID,
      object: "realtime.item",
      type: "message",
      status: "incomplete",
      role: "assistant",
      content: [],
    },
  };
}

export function transcriptionCompleted(transcript: string, itemId = "item_u"): Dict {
  return {
    type: "conversation.item.input_audio_transcription.completed",
    event_id: "ev_transcription",
    item_id: itemId,
    content_index: 0,
    transcript,
  };
}

/**
 * An open Voice Live connection that records what is sent and receives what a test feeds.
 *
 * `feed()` returns once the service has handled the events and is waiting
 * for the next one.
 */
export class FakeVoiceLiveSocket {
  sent: Dict[] = [];
  sendError: unknown = null;
  closeError: unknown = null;
  readonly #events = new Queue<string | Error | null>();
  readonly #idle = new Event();

  /** Hand the service server events and wait until it has handled them. */
  async feed(...events: Dict[]): Promise<void> {
    for (const event of events) {
      this.#idle.clear();
      this.#events.putNowait(pyJsonDumps(event));
      await waitFor(this.#idle.wait(), 5);
    }
  }

  /** End the connection from the server's side, with an error if given. */
  end(error: Error | null = null): void {
    this.#events.putNowait(error);
  }

  /** The client events sent of one type, such as `response.create`. */
  ofType(eventType: string): Dict[] {
    return this.sent.filter((e) => e.type === eventType);
  }

  /** The type of every client event sent. */
  kinds(): string[] {
    return this.sent.map((e) => e.type);
  }

  /** The text of every user message item sent. */
  userTexts(): string[] {
    const texts: string[] = [];
    for (const event of this.ofType("conversation.item.create")) {
      if (event.item.role === "user") {
        for (const c of event.item.content ?? []) {
          if (c.text) {
            texts.push(c.text);
          }
        }
      }
    }
    return texts;
  }

  /** The `[callId, output]` of every tool result sent. */
  toolOutputs(): [string, string][] {
    return this.ofType("conversation.item.create")
      .filter((e) => e.item.type === "function_call_output")
      .map((e) => [e.item.call_id, e.item.output]);
  }

  async send(message: string): Promise<void> {
    if (this.sendError) {
      throw this.sendError;
    }
    this.sent.push(pyJsonLoads(message) as Dict);
  }

  async close(): Promise<void> {
    if (this.closeError) {
      throw this.closeError;
    }
    this.#events.putNowait(null);
    // A real close waits for the closing handshake.
    await sleep(0);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<string> {
    while (true) {
      if (this.#events.empty()) {
        this.#idle.set();
      }
      const event = await this.#events.get();
      if (event === null) {
        return;
      }
      if (event instanceof Error) {
        throw event;
      }
      yield event;
    }
  }
}

/** A service connected to fake Voice Live connections, with the frames it pushes. */
export class VoiceLive {
  // The protected members tests reach into, as upstream does.
  readonly service: any;
  sockets: FakeVoiceLiveSocket[] = [];
  connections: [string, Record<string, string>][] = [];
  connectError: unknown = null;
  frames: Frame[] = [];

  constructor(service: AzureVoiceLiveLLMService) {
    this.service = service;
  }

  /** The most recent connection. */
  get socket(): FakeVoiceLiveSocket {
    return this.sockets[this.sockets.length - 1]!;
  }

  get errors(): ErrorFrame[] {
    return this.ofTypes(ErrorFrame);
  }

  /** The frames pushed of the given types. */
  ofTypes<T>(...types: (abstract new (...args: any[]) => T)[]): T[] {
    return this.frames.filter((f) => types.some((t) => f instanceof t)) as T[];
  }

  readonly connect = async (
    uri: string,
    options: { additionalHeaders?: Record<string, string> } = {},
  ): Promise<FakeVoiceLiveSocket> => {
    this.connections.push([uri, options.additionalHeaders ?? {}]);
    if (this.connectError) {
      throw this.connectError;
    }
    this.sockets.push(new FakeVoiceLiveSocket());
    return this.socket;
  };

  /** Process a frame in the service. */
  async send(frame: Frame, direction: FrameDirection = FrameDirection.DOWNSTREAM): Promise<void> {
    await this.service.processFrame(frame, direction);
  }

  /**
   * Hand the service its first context and let the response it asks for finish.
   *
   * Clears what was sent and pushed so far.
   */
  async startConversation(context: LLMContext): Promise<void> {
    await this.send(new LLMContextFrame({ context }));
    await this.socket.feed(responseCreated("resp_0"), responseDone("completed", "resp_0"));
    this.socket.sent.length = 0;
    this.frames.length = 0;
  }

  /** Wait until a condition holds, such as a background task having run. */
  async waitFor(condition: () => boolean): Promise<void> {
    await timeout(5, async () => {
      while (!condition()) {
        await sleep(0.01);
      }
    });
  }
}

/** Build a service with a test key, optionally with its session properties. */
export function voiceLiveService(
  session: events.SessionProperties | null = null,
  options: Partial<AzureVoiceLiveLLMServiceOptions> = {},
): AzureVoiceLiveLLMService {
  const opts: Partial<AzureVoiceLiveLLMServiceOptions> = {
    apiKey: "test-key",
    endpoint: "https://my-resource.services.ai.azure.com",
    ...options,
  };
  if (session !== null) {
    opts.settings = new AzureVoiceLiveLLMService.Settings({ sessionProperties: session });
  }
  return new AzureVoiceLiveLLMService(opts as AzureVoiceLiveLLMServiceOptions);
}

export interface ConnectedOptions extends Partial<Omit<FrameProcessorSetupOptions, "taskManager">> {
  /** Whether to report the session configured, so the service can create responses. */
  sessionReady?: boolean;
  /** An error every connection attempt raises. */
  connectError?: unknown;
}

/**
 * Set a service up against fake Voice Live connections, and run `body` with it.
 *
 * @param service The service to set up.
 * @param options.sessionReady Whether to report the session configured, so the
 *   service can create responses.
 * @param options.connectError An error every connection attempt raises.
 * @param options Any other `FrameProcessorSetup` field, such as sample rates.
 */
export async function connected(
  service: AzureVoiceLiveLLMService,
  options: ConnectedOptions,
  body: (live: VoiceLive) => Promise<void>,
): Promise<void> {
  const { sessionReady = true, connectError = null, ...setupOptions } = options;
  const live = new VoiceLive(service);
  live.connectError = connectError;

  service.addEventHandler(
    "on_before_push_frame",
    async (_processor: FrameProcessor, frame: Frame) => {
      live.frames.push(frame);
    },
  );

  const taskManager = new TaskManager();
  // A function call reads its resources from the pipeline worker.
  const setup = new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: { appResources: null, workerRunner: null } as any,
    ...setupOptions,
    taskManager,
  });
  (service as any)._websocketConnect = live.connect;
  await service.setup(setup);
  try {
    if (sessionReady && live.sockets.length > 0) {
      await live.socket.feed(SESSION_UPDATED);
    }
    await body(live);
  } finally {
    for (const socket of live.sockets) {
      socket.closeError = null;
    }
    await service.cleanup();
    for (const task of [...taskManager.currentTasks()]) {
      await taskManager.cancelTask(task);
    }
  }
}

/** The session properties a service holds in its settings. */
export function sessionProperties(service: AzureVoiceLiveLLMService): events.SessionProperties {
  const settings = service.settings;
  if (!(settings instanceof AzureVoiceLiveLLMService.Settings)) {
    throw new Error("AssertionError: settings is not AzureVoiceLiveLLMService.Settings");
  }
  const props = settings.sessionProperties;
  if (props === null || props === undefined) {
    throw new Error("AssertionError: session_properties is not SessionProperties");
  }
  return props as events.SessionProperties;
}
