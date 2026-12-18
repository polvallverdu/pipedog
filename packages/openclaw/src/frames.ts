// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/openclaw/frames.py

/**
 * Frames carrying OpenClaw Gateway traffic through a pipeline.
 *
 * The command frames mirror the Gateway's three methods, and the run frames
 * mirror what its `chat` event stream reports.
 * `OpenClawGatewayService` is what translates between them and the socket.
 */

import { ControlFrame, DataFrame, SystemFrame } from "@pipedog/core/frames/frames";
import type { RunStatus } from "./client.ts";

export interface OpenClawSendFrameOptions {
  /** What to send the agent, verbatim. */
  message: string;
  /** Which OpenClaw session to run in. Null uses the client's. */
  sessionKey?: string | null;
}

/** Frame that starts a run. */
export class OpenClawSendFrame extends DataFrame {
  message: string;
  sessionKey: string | null;

  constructor(options: OpenClawSendFrameOptions) {
    super(options);
    this.message = options.message;
    this.sessionKey = options.sessionKey ?? null;
  }
}

export interface OpenClawSteerFrameOptions {
  /** The follow-up, verbatim. */
  message: string;
}

/**
 * Frame that redirects the run in flight onto a follow-up.
 *
 * The Gateway aborts the running turn and starts a replacement carrying the
 * follow-up. Output keeps arriving on the run that is already streaming.
 */
export class OpenClawSteerFrame extends DataFrame {
  message: string;

  constructor(options: OpenClawSteerFrameOptions) {
    super(options);
    this.message = options.message;
  }
}

export interface OpenClawAbortFrameOptions {
  /** Logged, for working out later why something was aborted. */
  reason?: string | null;
}

/**
 * Frame that stops the run in flight.
 *
 * A system frame, so it reaches the Gateway rather than queueing behind the
 * output it is meant to stop.
 */
export class OpenClawAbortFrame extends SystemFrame {
  reason: string | null;

  constructor(options: OpenClawAbortFrameOptions = {}) {
    super(options);
    this.reason = options.reason ?? null;
  }
}

export interface OpenClawStartedFrameOptions {
  /** The id the run is addressed by. */
  runId: string;
}

/**
 * Frame indicating the Gateway accepted a run.
 *
 * Followed by zero or more `OpenClawTextFrame` and exactly one
 * `OpenClawEndFrame`.
 */
export class OpenClawStartedFrame extends ControlFrame {
  runId: string;

  constructor(options: OpenClawStartedFrameOptions) {
    super(options);
    this.runId = options.runId;
  }
}

export interface OpenClawTextFrameOptions {
  /** The chunk, as the agent produced it. */
  text: string;
  /** The run that produced it. */
  runId: string;
}

/** Frame containing a chunk of a run's answer. */
export class OpenClawTextFrame extends DataFrame {
  text: string;
  runId: string;

  constructor(options: OpenClawTextFrameOptions) {
    super(options);
    this.text = options.text;
    this.runId = options.runId;
  }
}

export interface OpenClawEndFrameOptions {
  /** The run that ended. */
  runId: string;
  /** Whether it answered, was stopped, or failed. Defaults to `"completed"`. */
  status?: RunStatus;
  /** The agent's answer, or why there isn't one. */
  text?: string;
}

/**
 * Frame indicating a run ended, and how.
 *
 * Carries the whole answer, so a consumer that wants only that can ignore
 * every `OpenClawTextFrame` and stay stateless. A run that ends without one
 * leaves the text empty, and the frames that came before it are what the
 * agent managed to say.
 */
export class OpenClawEndFrame extends ControlFrame {
  runId: string;
  status: RunStatus;
  text: string;

  constructor(options: OpenClawEndFrameOptions) {
    super(options);
    this.runId = options.runId;
    this.status = options.status ?? "completed";
    this.text = options.text ?? "";
  }
}
