// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/pipeline/service_switcher_request_tracker.py

/** Track the request a service switcher is answering, to retry it after a failover. */

import { ErrorFrame, Frame } from "../frames/frames.ts";
import type { FrameDirection, FrameProcessor } from "../processors/frame_processor.ts";
import type { ServiceSwitcherStrategy } from "./service_switcher.ts";

export interface _ServiceSwitcherRequestOptions {
  /** The frame that asked for the work. */
  frame: Frame;
  /** The direction the frame travelled. */
  direction: FrameDirection;
  /** The service that was active when the frame arrived. */
  service: FrameProcessor;
  /** Whether the service has started answering it. Defaults to false. */
  answered?: boolean;
}

/**
 * A request the active service of a switcher is answering.
 *
 * - `frame`: the frame that asked for the work.
 * - `direction`: the direction the frame travelled.
 * - `service`: the service that was active when the frame arrived.
 * - `answered`: whether the service has started answering it.
 */
export class _ServiceSwitcherRequest {
  frame: Frame;
  direction: FrameDirection;
  service: FrameProcessor;
  answered: boolean;

  constructor(options: _ServiceSwitcherRequestOptions) {
    this.frame = options.frame;
    this.direction = options.direction;
    this.service = options.service;
    this.answered = options.answered ?? false;
  }
}

export interface _FailedRequestDoneFrameOptions {
  /** The request that failed. */
  request: _ServiceSwitcherRequest;
  /** The service the switcher failed over to. */
  target: FrameProcessor;
}

/**
 * Queued behind a failed request on the service that failed it.
 *
 * A service handles frames in order, so when this frame comes out of it, the
 * service is done with the request: it has pushed everything for it. The
 * request can then be sent to the new active service.
 *
 * - `request`: the request that failed.
 * - `target`: the service the switcher failed over to.
 */
export class _FailedRequestDoneFrame extends Frame {
  request: _ServiceSwitcherRequest;
  target: FrameProcessor;

  constructor(options: _FailedRequestDoneFrameOptions) {
    super(options);
    this.request = options.request;
    this.target = options.target;
  }
}

/**
 * Tracks the request a switcher's active service is answering, to retry it after a failover.
 *
 * The switcher decides what a request is, what answers it and how to send it
 * again; the tracker keeps the request and decides when a retry is due.
 *
 * A retry goes through three steps:
 *
 * 1. `findFailedRequest` finds the request an error leaves unanswered.
 * 2. `waitUntilFailedServiceFinishes` queues a frame behind it on the failed
 *    service, once the switcher has failed over. There is no time limit: a
 *    service stuck on the request holds the frame until it gives up. The
 *    failed service is inactive, so an interruption doesn't reach it; it makes
 *    the request outdated instead, and the retry is dropped when the frame
 *    comes out.
 * 3. When that frame comes out of the failed service,
 *    `isFailedServiceFinished` recognizes it and `requestToRetry` returns the
 *    request, unless an interruption or another switch since the failure has
 *    made it outdated. The switcher then sends it again, and passes the frame
 *    it sends to `rememberRetry`, so `shouldDropRetry` can drop it if it
 *    becomes outdated before the switcher processes it.
 */
export class _ServiceSwitcherRequestTracker {
  protected _strategy: ServiceSwitcherStrategy;
  protected _request: _ServiceSwitcherRequest | null = null;
  // Only one retry is pending at a time: a new one replaces it.
  protected _retry: [number, _ServiceSwitcherRequest, FrameProcessor] | null = null;

  /**
   * Initialize the tracker.
   *
   * @param strategy The switcher's strategy, which knows the active service.
   */
  constructor(strategy: ServiceSwitcherStrategy) {
    this._strategy = strategy;
  }

  /** The request the active service is answering, if any. */
  get trackedRequest(): _ServiceSwitcherRequest | null {
    return this._request;
  }

  /**
   * Track a new request, for the service active now.
   *
   * @param frame The frame that asks for the work.
   * @param direction The direction the frame travels.
   */
  trackRequest(frame: Frame, direction: FrameDirection): void {
    this._request = new _ServiceSwitcherRequest({
      frame,
      direction,
      service: this._strategy.activeService,
    });
  }

  /** Stop tracking the request, such as after an interruption. */
  forgetRequest(): void {
    this._request = null;
  }

  /** Record that the active service has started answering the request. */
  markRequestAnswered(): void {
    if (this._request) {
      this._request.answered = true;
    }
  }

  /**
   * The request an error leaves unanswered, if any.
   *
   * Upstream also skips an error with the deprecated `ErrorFrame.fatal` set;
   * that field isn't ported, so no error here is fatal.
   *
   * @param frame A frame pushed out of the switcher.
   * @returns The request, if the frame is a non-fatal error from the service
   *   answering it that leaves that service unable to do its job before it
   *   started answering; null otherwise.
   */
  findFailedRequest(frame: Frame): _ServiceSwitcherRequest | null {
    const request = this._request;
    if (
      !(frame instanceof ErrorFrame) ||
      request === null ||
      request.answered ||
      frame.processor !== request.service ||
      request.service.isUsable
    ) {
      return null;
    }
    return request;
  }

  /**
   * Queue a frame behind the failed request, if the switcher failed over.
   *
   * @param request The request that failed.
   */
  async waitUntilFailedServiceFinishes(request: _ServiceSwitcherRequest): Promise<void> {
    const target = this._strategy.activeService;
    if (target === request.service) {
      return;
    }
    await request.service.queueFrame(new _FailedRequestDoneFrame({ request, target }));
  }

  /**
   * Whether a frame is the one queued behind a failed request.
   *
   * The switcher consumes it rather than pushing it on.
   *
   * @param frame A frame pushed out of the switcher.
   */
  static isFailedServiceFinished(frame: Frame): boolean {
    return frame instanceof _FailedRequestDoneFrame;
  }

  /**
   * The request to send again, now that the failed service is done with it.
   *
   * @param frame A frame for which `isFailedServiceFinished` is true.
   * @returns The request, or null if it has become outdated.
   */
  requestToRetry(frame: Frame): _ServiceSwitcherRequest | null {
    if (!(frame instanceof _FailedRequestDoneFrame)) {
      return null;
    }
    if (this._isOutdated(frame.request, frame.target)) {
      return null;
    }
    return frame.request;
  }

  /**
   * Remember the frame that sends a request again, to check it on arrival.
   *
   * @param frame The frame the switcher is about to queue.
   * @param request The request it sends again.
   */
  rememberRetry(frame: Frame, request: _ServiceSwitcherRequest): void {
    this._retry = [frame.id, request, this._strategy.activeService];
  }

  /**
   * Whether a frame sends a request again that has become outdated since.
   *
   * @param frame A frame the switcher is processing.
   */
  shouldDropRetry(frame: Frame): boolean {
    if (this._retry === null || this._retry[0] !== frame.id) {
      return false;
    }
    const [, request, target] = this._retry;
    this._retry = null;
    return this._isOutdated(request, target);
  }

  /** Whether an interruption or another switch since the failure leaves a retry unwanted. */
  protected _isOutdated(request: _ServiceSwitcherRequest, target: FrameProcessor): boolean {
    return this._request !== request || this._strategy.activeService !== target;
  }
}
