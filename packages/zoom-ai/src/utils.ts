// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/zoom_ai/utils.py

/**
 * Helpers shared by the Zoom AI services.
 *
 * Porting notes:
 * - `uuid.uuid4()` is the global `crypto.randomUUID()`; `pipecat.version()` is `version()`
 *   from `@pipedog/core` (the pipedog version); the `User-Agent` keeps upstream's
 *   `pipecat/<version>` shape.
 * - `urlparse` is `new URL()`, with a scheme-only fallback when the URL doesn't parse.
 */

import { rethrowIfCancelled } from "@pipedog/asyncio";
import { version as pipecatVersion } from "@pipedog/core";
import { logger } from "@pipedog/core/utils/logger";

const PLAINTEXT_SCHEMES: readonly string[] = ["http", "ws"];
const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "::1"];

/**
 * Return a new `x-zm-trackingid`, which Zoom support uses to find a request or session.
 *
 * @returns The new tracking ID.
 */
export function newTrackingId(): string {
  return `zoom_ai_community_pipecat_${crypto.randomUUID()}`;
}

/**
 * Return the headers every Zoom AI Services request carries.
 *
 * @param apiKey Zoom AI Services API key or JWT.
 * @param trackingId The request's `x-zm-trackingid`.
 * @returns The request headers.
 */
export function requestHeaders(apiKey: string, trackingId: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    "User-Agent": `pipecat/${pipecatVersion()}`,
    "x-zm-trackingid": trackingId,
  };
}

export interface CheckUrlOptions {
  /** The service's name, for the warning. */
  service: string;
  /** What the service sends besides the API key, for the warning. */
  data: string;
}

/**
 * Return `url`, warning if it sends the API key unencrypted to a remote host.
 *
 * @param url The endpoint URL to check.
 * @param options.service The service's name, for the warning.
 * @param options.data What the service sends besides the API key, for the warning.
 * @returns `url`, unchanged.
 */
export function checkUrl(url: string, options: CheckUrlOptions): string {
  let scheme = "";
  let hostname: string | null = null;
  try {
    const parsed = new URL(url);
    scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
    hostname = parsed.hostname.replace(/^\[(.*)\]$/, "$1");
  } catch (e) {
    rethrowIfCancelled(e);
    const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url);
    scheme = (match?.[1] ?? "").toLowerCase();
  }
  if (PLAINTEXT_SCHEMES.includes(scheme) && !LOOPBACK_HOSTS.includes(hostname ?? "")) {
    logger.warning(
      `${options.service} url is not encrypted (${scheme}://); ` +
        `the API key and ${options.data} are sent in plaintext`,
    );
  }
  return url;
}
