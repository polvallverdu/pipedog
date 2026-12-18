// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/transports/lemonslice/api.py

/**
 * LemonSlice API utilities for session management.
 *
 * This module provides helper classes for interacting with the LemonSlice API,
 * including session creation and termination.
 *
 * Porting notes: upstream takes an `aiohttp.ClientSession`; here the session is
 * a `fetch` function (the global one by default). An agent image is passed as
 * PNG-encoded bytes (upstream encodes a PIL image as PNG itself).
 */

import { abortable, currentSignal } from "@pipedog/asyncio";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps } from "@pipedog/core/utils/py_json";

/** The function used to make HTTP requests, in place of an aiohttp session. */
export type FetchSession = typeof fetch;

/** The options of `LemonSliceApi.createSession`. */
export interface CreateSessionOptions {
  /** URL to an agent image. */
  agentImageUrl?: string | null;
  /** ID of a LemonSlice agent. */
  agentId?: string | null;
  /** PNG-encoded image of the agent. */
  agentImage?: Uint8Array | null;
  /**
   * A high-level system prompt that subtly influences the avatar's
   * movements, expressions, and emotional demeanor.
   */
  agentPrompt?: string | null;
  /** Idle timeout in seconds. */
  idleTimeout?: number | null;
  /**
   * Sample rate the avatar captures and plays back the audio at.
   * One of 16000, 22050, 24000, 44100 or 48000.
   */
  audioSampleRate?: number | null;
  /** The LemonSlice model to run the avatar on. Uses the default model when null. */
  model?: string | null;
  /** Daily room URL to use for the session. */
  dailyRoomUrl?: string | null;
  /** Daily token for authenticating with the room. */
  dailyToken?: string | null;
  /** Additional connection properties to pass to the session. */
  connectionProperties?: Record<string, unknown> | null;
  /** Additional properties to pass to the session. */
  extraProperties?: Record<string, unknown> | null;
  /** LemonSlice API URL override. */
  apiUrl?: string | null;
}

/**
 * Helper class for interacting with the LemonSlice API.
 *
 * Provides methods for creating and managing sessions with LemonSlice avatars.
 */
export class LemonSliceApi {
  static readonly LEMONSLICE_URL = "https://lemonslice.com/api/liveai/sessions";

  #apiKey: string;
  #session: FetchSession;
  #headers: Record<string, string>;

  /**
   * Initialize the LemonSliceApi client.
   *
   * @param apiKey LemonSlice API key for authentication.
   * @param session The function used to make HTTP requests (global `fetch` by default).
   */
  constructor(apiKey: string, session: FetchSession = (...args) => fetch(...args)) {
    this.#apiKey = apiKey;
    this.#session = session;
    this.#headers = { "Content-Type": "application/json", "x-api-key": this.#apiKey };
  }

  /**
   * Create a new session with the specified agentId, agentImageUrl, or agentImage.
   *
   * @param options The session options.
   * @returns Dictionary containing session_id, room_url, and control_url.
   * @throws Error If zero or more than one of agentId, agentImageUrl, or agentImage
   *   is provided.
   */
  async createSession(options: CreateSessionOptions = {}): Promise<Record<string, any>> {
    const agentId = options.agentId ?? null;
    const agentImageUrl = options.agentImageUrl ?? null;
    const agentImage = options.agentImage ?? null;

    const givenSources = [agentId, agentImageUrl, agentImage].filter((source) => source !== null);
    if (givenSources.length === 0) {
      throw new Error("Provide exactly one of agent_id, agent_image_url, or agent_image");
    }
    if (givenSources.length > 1) {
      throw new Error("Provide exactly one of agent_id, agent_image_url, or agent_image");
    }

    logger.debug(
      `Creating LemonSlice session: agent_id=${agentId ?? "None"}, ` +
        `agent_image_url=${agentImageUrl ?? "None"}, agent_image=${agentImage ? "set" : "None"}`,
    );
    const payload: Record<string, unknown> = { transport_type: "daily" };
    if (agentId !== null) payload.agent_id = agentId;
    if (agentImageUrl !== null) payload.agent_image_url = agentImageUrl;
    if (options.agentPrompt != null) payload.agent_prompt = options.agentPrompt;
    if (options.idleTimeout != null) payload.idle_timeout = options.idleTimeout;
    if (options.audioSampleRate != null) payload.audio_sample_rate = options.audioSampleRate;
    if (options.model != null) payload.model = options.model;
    const propertiesDict: Record<string, unknown> = options.connectionProperties
      ? { ...options.connectionProperties }
      : {};
    if (options.dailyRoomUrl != null) propertiesDict.daily_url = options.dailyRoomUrl;
    if (options.dailyToken != null) propertiesDict.daily_token = options.dailyToken;
    if (Object.keys(propertiesDict).length > 0) payload.properties = propertiesDict;
    if (options.extraProperties && Object.keys(options.extraProperties).length > 0) {
      Object.assign(payload, options.extraProperties);
    }

    const url = options.apiUrl ?? LemonSliceApi.LEMONSLICE_URL;
    const response = await this._post(url, payload, { imageBytes: agentImage });
    logger.debug(`Created LemonSlice session: ${pyJsonDumps(response)}`);
    return response;
  }

  /**
   * POST to the LemonSlice API as JSON or multipart form data.
   *
   * @param url Request URL.
   * @param payload JSON payload for the session request.
   * @param options.imageBytes Optional PNG-encoded image.
   * @returns Parsed JSON response body.
   */
  protected async _post(
    url: string,
    payload: Record<string, unknown>,
    options: { imageBytes?: Uint8Array | null } = {},
  ): Promise<Record<string, any>> {
    const headers: Record<string, string> = { "x-api-key": this.#apiKey };
    if (options.imageBytes != null) {
      // Built by hand, as aiohttp's FormData does: the "payload" part is a
      // plain field (no filename) with an application/json content type,
      // which the web FormData can't express (a Blob part gets filename="blob").
      const { body, contentType } = encodeMultipart([
        { name: "payload", contentType: "application/json", data: pyJsonDumps(payload) },
        {
          name: "image",
          filename: "image.png",
          contentType: "image/png",
          data: options.imageBytes,
        },
      ]);
      headers["Content-Type"] = contentType;
      const r = await abortable(
        this.#session(url, {
          method: "POST",
          headers,
          body: body as BodyInit,
          signal: currentSignal(),
        }),
      );
      raiseForStatus(r);
      return (await abortable(r.json())) as Record<string, any>;
    }

    headers["Content-Type"] = "application/json";
    const r = await abortable(
      this.#session(url, {
        method: "POST",
        headers,
        body: pyJsonDumps(payload),
        signal: currentSignal(),
      }),
    );
    raiseForStatus(r);
    return (await abortable(r.json())) as Record<string, any>;
  }

  /**
   * End an existing session.
   *
   * @param sessionId ID of the session to end.
   * @param controlUrl The control URL from the createSession response.
   */
  async endSession(sessionId: string, controlUrl: string): Promise<void> {
    const payload = { event: "terminate" };
    const r = await abortable(
      this.#session(controlUrl, {
        method: "POST",
        headers: this.#headers,
        body: pyJsonDumps(payload),
        signal: currentSignal(),
      }),
    );
    raiseForStatus(r);
    logger.debug(`Ended LemonSlice session ${sessionId}`);
  }
}

/** Throw on a non-2xx response, as aiohttp's `raise_for_status`. */
function raiseForStatus(r: Response): void {
  if (!r.ok) {
    throw new Error(`${r.status}, message='${r.statusText}', url='${r.url}'`);
  }
}

interface MultipartPart {
  name: string;
  filename?: string;
  contentType: string;
  data: string | Uint8Array;
}

/** Encode `multipart/form-data` the way aiohttp's `FormData` does. */
function encodeMultipart(parts: MultipartPart[]): { body: Uint8Array; contentType: string } {
  const random = new Uint8Array(16);
  crypto.getRandomValues(random);
  const boundary = Array.from(random, (b) => b.toString(16).padStart(2, "0")).join("");
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  for (const part of parts) {
    let head = `--${boundary}\r\nContent-Type: ${part.contentType}\r\n`;
    head += `Content-Disposition: form-data; name="${part.name}"`;
    if (part.filename !== undefined) head += `; filename="${part.filename}"`;
    head += "\r\n\r\n";
    chunks.push(encoder.encode(head));
    chunks.push(typeof part.data === "string" ? encoder.encode(part.data) : part.data);
    chunks.push(encoder.encode("\r\n"));
  }
  chunks.push(encoder.encode(`--${boundary}--\r\n`));
  const body = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}
