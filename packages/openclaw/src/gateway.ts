// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/openclaw/gateway.py

/** A pipeline service for the OpenClaw Gateway. */

import { rethrowIfCancelled, type Task } from "@pipedog/asyncio";
import type { CancelFrame, EndFrame, Frame } from "@pipedog/core/frames/frames";
import type { FrameDirection, FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { AIService, type AIServiceOptions } from "@pipedog/core/services/ai_service";
import { ServiceSettings } from "@pipedog/core/services/settings";
import { logger } from "@pipedog/core/utils/logger";
import {
  DEFAULT_CONNECT_TIMEOUT,
  DEFAULT_GATEWAY_URL,
  DEFAULT_MAX_MESSAGE_SIZE,
  DEFAULT_REQUEST_TIMEOUT,
  DEFAULT_ROLE,
  DEFAULT_RUN_TIMEOUT,
  DEFAULT_SESSION_KEY,
  OpenClawGatewayClient,
  type OpenClawRun,
} from "./client.ts";
import {
  OpenClawAbortFrame,
  OpenClawEndFrame,
  OpenClawSendFrame,
  OpenClawStartedFrame,
  OpenClawSteerFrame,
  OpenClawTextFrame,
} from "./frames.ts";

export interface OpenClawGatewayServiceOptions extends Omit<AIServiceOptions, "settings"> {
  /** The Gateway websocket, or the port a NemoClaw sandbox republishes it on. */
  url?: string;
  /** The Gateway's shared token. Required even on loopback. */
  token?: string | null;
  /** Gateway password, if the deployment uses one instead. */
  password?: string | null;
  /** Which OpenClaw session to run in. */
  sessionKey?: string;
  /** Seconds to wait for the handshake. */
  connectTimeout?: number;
  /** Seconds to wait for a Gateway method to answer. */
  requestTimeout?: number;
  /** Seconds the agent is given to finish a run. */
  runTimeout?: number;
  /** Handshake scopes. */
  scopes?: string[] | null;
  /** Handshake role. */
  role?: string;
  /** Largest websocket frame to accept. */
  maxMessageSize?: number;
  /** Whether to reconnect after the socket fails. */
  reconnectOnError?: boolean;
}

/**
 * Turns OpenClaw Gateway traffic into frames, and frames into Gateway calls.
 *
 * Downstream, `OpenClawSendFrame` starts a run, `OpenClawSteerFrame` redirects
 * the one in flight, and `OpenClawAbortFrame` stops it. What the Gateway
 * streams back is pushed as `OpenClawTextFrame` between an
 * `OpenClawStartedFrame` and one `OpenClawEndFrame`.
 *
 * An agent run is not a spoken turn: it can take minutes and it answers in
 * prose. What that should sound like belongs to whatever wraps this, which is
 * why nothing here reads or writes conversational frames.
 *
 * A session runs one turn at a time, so a send arriving while a run is live
 * stops that run first. Every started frame is followed by exactly one end
 * frame.
 *
 * See `OpenClawGatewayClient` for what each option means to the Gateway.
 *
 * @example
 * const service = new OpenClawGatewayService({ token: process.env.OPENCLAW_TOKEN });
 */
export class OpenClawGatewayService extends AIService {
  #client: OpenClawGatewayClient;
  #run: OpenClawRun | null = null;
  #streamTask: Task<unknown> | null = null;
  #runEnded = true;

  /**
   * Initialize the service and the client it drives.
   *
   * Additional options are passed to `AIService`.
   */
  constructor(options: OpenClawGatewayServiceOptions = {}) {
    const {
      url = DEFAULT_GATEWAY_URL,
      token = null,
      password = null,
      sessionKey = DEFAULT_SESSION_KEY,
      connectTimeout = DEFAULT_CONNECT_TIMEOUT,
      requestTimeout = DEFAULT_REQUEST_TIMEOUT,
      runTimeout = DEFAULT_RUN_TIMEOUT,
      scopes = null,
      role = DEFAULT_ROLE,
      maxMessageSize = DEFAULT_MAX_MESSAGE_SIZE,
      reconnectOnError = true,
      ...rest
    } = options;
    super({ ...rest, settings: new ServiceSettings({ model: null }) });
    this.#client = new OpenClawGatewayClient({
      url,
      token,
      password,
      sessionKey,
      connectTimeout,
      requestTimeout,
      runTimeout,
      scopes,
      role,
      maxMessageSize,
      reconnectOnError,
    });
  }

  /** The Gateway client this service drives. */
  get client(): OpenClawGatewayClient {
    return this.#client;
  }

  /**
   * Wire the client up with the pipeline's task manager, and connect.
   *
   * Connecting here rather than on the `StartFrame` overlaps the Gateway
   * handshake with the rest of the pipeline setting up.
   *
   * @param setup Configuration parameters for the frame processor.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    await this.#client.setup(setup.taskManager);

    this.#client.eventHandler(
      "on_connection_error",
      async (_client: unknown, message: string, forceTreatAsPermanent: boolean) => {
        await this.pushError(message, { forceTreatAsPermanent });
      },
    );

    await this.#connect();
  }

  /**
   * Stop the run in flight and close the connection.
   *
   * @param frame The end frame.
   */
  override async stop(frame: EndFrame): Promise<void> {
    await super.stop(frame);
    await this.#shutdown();
  }

  /**
   * Stop the run in flight and close the connection, at once.
   *
   * @param frame The cancel frame.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    await super.cancel(frame);
    await this.#shutdown();
  }

  /** Release the run in flight and the connection. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this.#shutdown();
    await this.#client.cleanup();
  }

  /** Stop whatever is in flight and let go of the connection. */
  async #shutdown(): Promise<void> {
    await this.#stopRun({ notify: false });
    await this.#client.disconnect();
  }

  /**
   * Process a frame, driving the Gateway from the ones addressed to it.
   *
   * @param frame The frame to process.
   * @param direction The direction the frame is travelling.
   */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);

    if (frame instanceof OpenClawSendFrame) {
      await this.#send(frame);
    } else if (frame instanceof OpenClawSteerFrame) {
      await this.#steer(frame);
    } else if (frame instanceof OpenClawAbortFrame) {
      // An abort is a system frame, so it must not hold the system frame
      // path open for a Gateway round trip.
      this.createTask(() => this.#abort(frame), `${this}::abort`);
    } else {
      await this.pushFrame(frame, direction);
    }
  }

  /** Open the connection, reporting a Gateway that cannot be reached. */
  async #connect(): Promise<void> {
    try {
      await this.#client.connect();
    } catch (e) {
      rethrowIfCancelled(e);
      await this.pushError(`${this} could not reach the OpenClaw Gateway: ${errorText(e)}`, {
        exception: e,
      });
    }
  }

  /** Start a run and stream it downstream. */
  async #send(frame: OpenClawSendFrame): Promise<void> {
    await this.#stopRun({ notify: true });
    let run: OpenClawRun;
    try {
      run = await this.#client.start(frame.message, { sessionKey: frame.sessionKey });
    } catch (e) {
      rethrowIfCancelled(e);
      await this.pushError(`${this} could not start an OpenClaw run: ${errorText(e)}`, {
        exception: e,
      });
      return;
    }

    this.#run = run;
    this.#runEnded = false;
    await this.pushFrame(new OpenClawStartedFrame({ runId: run.runId }));
    this.#streamTask = this.createTask(() => this.#stream(run), `${this}::stream`);
  }

  /** Redirect the run in flight. */
  async #steer(frame: OpenClawSteerFrame): Promise<void> {
    if (!this.#run) {
      logger.warning(`${this} ignoring a steer with no run in flight`);
      return;
    }
    try {
      await this.#client.steer(this.#run, frame.message);
    } catch (e) {
      rethrowIfCancelled(e);
      await this.pushError(`${this} could not steer the OpenClaw run: ${errorText(e)}`, {
        exception: e,
      });
    }
  }

  /**
   * Stop the run in flight.
   *
   * The Gateway reports the stop on the run's event stream, so the terminal
   * frame comes from `#stream` rather than from here.
   */
  async #abort(frame: OpenClawAbortFrame): Promise<void> {
    if (!this.#run) {
      return;
    }
    try {
      await this.#client.abort(this.#run, frame.reason);
    } catch (e) {
      rethrowIfCancelled(e);
      await this.pushError(`${this} could not abort the OpenClaw run: ${errorText(e)}`, {
        exception: e,
      });
    }
  }

  /** Push a run's events downstream until it ends. */
  async #stream(run: OpenClawRun): Promise<void> {
    for await (const event of this.#client.events(run)) {
      if (event.kind === "text_delta") {
        await this.pushFrame(new OpenClawTextFrame({ text: event.text, runId: run.runId }));
      } else if (
        event.kind === "completed" ||
        event.kind === "cancelled" ||
        event.kind === "failed"
      ) {
        await this.#end(
          new OpenClawEndFrame({ runId: run.runId, status: event.kind, text: event.text }),
        );
        if (event.kind === "failed") {
          // A run the Gateway gave up on is the pipeline's business
          // too, not just the caller's.
          await this.pushError(`${this} OpenClaw run failed: ${event.text}`);
        }
      }
    }
  }

  /**
   * Push a run's terminal frame and let go of the run.
   *
   * The service stops holding a finished run so that a steer or an abort
   * arriving afterwards has nothing to act on. Steering a run the Gateway has
   * already finished would start a replacement nobody is streaming.
   */
  async #end(frame: Frame): Promise<void> {
    this.#run = null;
    this.#streamTask = null;
    this.#runEnded = true;
    await this.pushFrame(frame);
  }

  /**
   * Stop whatever is in flight and stop streaming it.
   *
   * @param options.notify Whether to report a run that never reached a
   *   terminal frame as cancelled. A pipeline that is ending has nowhere to
   *   report it.
   */
  async #stopRun(options: { notify: boolean }): Promise<void> {
    const run = this.#run;
    this.#run = null;
    if (run && !run.done) {
      try {
        await this.#client.abort(run, "the service stopped the run");
      } catch (e) {
        rethrowIfCancelled(e);
      }
    }
    if (this.#streamTask) {
      await this.cancelTask(this.#streamTask);
      this.#streamTask = null;
    }
    if (run && !this.#runEnded) {
      this.#runEnded = true;
      if (options.notify) {
        await this.pushFrame(new OpenClawEndFrame({ runId: run.runId, status: "cancelled" }));
      }
    }
  }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
