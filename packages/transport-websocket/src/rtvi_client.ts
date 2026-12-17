// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/transports/websocket/rtvi_client.py

/**
 * A Pipecat pipeline acting as an RTVI *client*.
 *
 * `RTVIClientTransport` connects to a bot that runs an RTVI *server* transport
 * (e.g. the eval transport) and exchanges frames with it: the bot's RTVI server
 * messages arrive as pipeline frames, and outgoing frames (audio, pre-built RTVI
 * client messages) are sent to the bot. It is the client-side counterpart to a bot
 * running an RTVI server transport, and the foundation for the eval harness and
 * eval simulations (see `docs/design/eval-simulations.md`).
 *
 * It wraps `WebsocketClientTransport`, defaulting its serializer to
 * `RTVIClientSerializer` and adding the `client-ready` / `bot-ready` handshake.
 */

import type { InputTransportMessageFrame } from "@pipedog/core/frames/frames";
import { BotCapabilities } from "@pipedog/core/pipeline/capabilities";
import * as RTVI from "@pipedog/core/processors/frameworks/rtvi/models";
import { pyJsonLoads } from "@pipedog/core/utils/py_json";
import { RTVIClientSerializer } from "@pipedog/serializer-rtvi-client/rtvi_client";
import {
  WebsocketClientInputTransport,
  WebsocketClientParams,
  WebsocketClientTransport,
} from "./client.ts";
import type { WebsocketConnection, WebsocketData } from "./socket.ts";

/**
 * Input transport that hands the bot's RTVI messages to the pipeline downstream only.
 *
 * A `PipelineWorker` puts its own `RTVIProcessor` ahead of the pipeline, and
 * it takes any `InputTransportMessageFrame` reaching it for a client's message
 * to it. The bot's messages must not reach it: it would answer them with
 * errors sent back to the bot.
 */
export class RTVIClientInputTransport extends WebsocketClientInputTransport {
  /**
   * Push the bot's message downstream, past nothing upstream of the input.
   *
   * @param frame The bot's message, as the serializer deserialized it.
   */
  protected override async _pushTransportMessage(frame: InputTransportMessageFrame): Promise<void> {
    await this.pushFrame(frame);
  }
}

const CAPABILITY_FIELDS = [
  ["audio_in", "audioIn"],
  ["audio_out", "audioOut"],
  ["video_in", "videoIn"],
  ["screen_in", "screenIn"],
  ["video_out", "videoOut"],
  ["metrics", "metrics"],
] as const;

const TRUE_STRINGS = new Set(["1", "on", "t", "true", "y", "yes"]);
const FALSE_STRINGS = new Set(["0", "off", "f", "false", "n", "no"]);

/**
 * Pydantic's lax-mode `bool` validation: booleans, the numbers 0 and 1, and
 * the strings pydantic reads as booleans. `null` if `value` is none of them.
 */
function laxBool(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
    return null;
  }
  if (typeof value === "string") {
    const s = value.toLowerCase();
    if (TRUE_STRINGS.has(s)) return true;
    if (FALSE_STRINGS.has(s)) return false;
  }
  return null;
}

/**
 * WebSocket transport that speaks RTVI as a client to a bot.
 *
 * Event handlers available:
 *
 * - on_connected: the WebSocket connection was established
 * - on_disconnected: the WebSocket connection was closed
 * - on_bot_ready: the bot answered the `client-ready` handshake with `bot-ready`.
 *   The handler runs before any later message from the bot is dispatched, so
 *   it acts on what the bot reported before it hears anything else from it.
 *   It runs in the loop that reads from the bot, so it must return quickly
 *   and must not wait for anything the bot sends next.
 *
 * @example
 * const transport = new RTVIClientTransport("ws://localhost:7860");
 *
 * transport.eventHandler("on_bot_ready", async (transport) => {
 *   ...
 * });
 */
export class RTVIClientTransport extends WebsocketClientTransport {
  protected _botReady = false;
  protected _botCapabilities: BotCapabilities | null = null;

  /**
   * Initialize the RTVI client transport.
   *
   * @param uri The WebSocket URI of the bot's RTVI server transport.
   * @param params Optional transport parameters. The serializer defaults to
   *   `RTVIClientSerializer` when not provided.
   */
  constructor(uri: string, params: WebsocketClientParams | null = null) {
    const p = params ?? new WebsocketClientParams();
    p.serializer = p.serializer ?? new RTVIClientSerializer();
    // An RTVI raw-audio message carries bare PCM with its own sample rate and
    // channel count, so a WAV header is never valid on this wire.
    p.addWavHeader = false;
    super(uri, p);

    this._botReady = false;
    this._botCapabilities = null;
    // Run inline: the bot can send its first reports right after bot-ready,
    // and they must not reach the pipeline before the handler has run.
    this._registerEventHandler("on_bot_ready", true);
  }

  /**
   * Get the input transport, which hands the bot's messages downstream only.
   *
   * @returns The RTVI client input transport instance.
   */
  override input(): WebsocketClientInputTransport {
    if (!this._input) {
      this._input = new RTVIClientInputTransport(this, this._session, this._params);
    }
    return this._input;
  }

  /** Whether the bot has answered the handshake with `bot-ready`. */
  get botReady(): boolean {
    return this._botReady;
  }

  /**
   * What the bot reported it does in `bot-ready`.
   *
   * `null` before `bot-ready`, and when the bot reported nothing readable, as
   * bots on Pipecat before 1.13 do.
   */
  get botCapabilities(): BotCapabilities | null {
    return this._botCapabilities;
  }

  /** On connect, fire the user's handler and start the RTVI handshake. */
  protected override async _onConnected(websocket: WebsocketConnection): Promise<void> {
    await super._onConnected(websocket);
    await this._sendClientReady();
  }

  /** Watch for `bot-ready` to complete the handshake, then dispatch normally. */
  protected override async _onMessage(
    websocket: WebsocketConnection,
    message: WebsocketData,
  ): Promise<void> {
    if (!this._botReady && RTVIClientTransport._isBotReady(message)) {
      this._botReady = true;
      this._botCapabilities = RTVIClientTransport._capabilities(message);
      await this._callEventHandler("on_bot_ready");
    }
    await super._onMessage(websocket, message);
  }

  /** Send the RTVI `client-ready` message that starts the handshake. */
  protected async _sendClientReady(): Promise<void> {
    const message = new RTVI.Message({
      type: "client-ready",
      id: "client-ready",
      data: new RTVI.ClientReadyData({
        version: RTVI.PROTOCOL_VERSION,
        about: new RTVI.AboutClientData({ library: "pipecat" }),
      }).modelDump(),
    });
    await this._session.send(JSON.stringify(message.modelDump()));
  }

  /** Return true if `message` is an RTVI `bot-ready` message. */
  protected static _isBotReady(message: unknown): boolean {
    let data: unknown;
    try {
      if (typeof message === "string") {
        data = pyJsonLoads(message);
      } else if (message instanceof Uint8Array) {
        data = pyJsonLoads(new TextDecoder().decode(message));
      } else {
        return false;
      }
    } catch (e) {
      if (e instanceof SyntaxError || e instanceof TypeError) return false;
      throw e;
    }
    return (
      typeof data === "object" &&
      data !== null &&
      !Array.isArray(data) &&
      (data as Record<string, unknown>).label === RTVI.MESSAGE_LABEL &&
      (data as Record<string, unknown>).type === "bot-ready"
    );
  }

  /** Return the capabilities a `bot-ready` message reports, or `null` if none. */
  protected static _capabilities(botReady: WebsocketData): BotCapabilities | null {
    const text = typeof botReady === "string" ? botReady : new TextDecoder().decode(botReady);
    const data = (pyJsonLoads(text) as Record<string, unknown>).data;
    const capabilities =
      typeof data === "object" && data !== null && !Array.isArray(data)
        ? (data as Record<string, unknown>).capabilities
        : null;
    if (capabilities === null || capabilities === undefined) {
      return null;
    }
    // Pydantic validation: an object whose known fields are each a boolean
    // (in pydantic's lax mode) or null.
    if (typeof capabilities !== "object" || Array.isArray(capabilities)) {
      return null;
    }
    const raw = capabilities as Record<string, unknown>;
    const options: Record<string, boolean | null> = {};
    for (const [wireKey, field] of CAPABILITY_FIELDS) {
      const value = raw[wireKey];
      if (value === undefined || value === null) {
        options[field] = null;
        continue;
      }
      const parsed = laxBool(value);
      if (parsed === null) {
        return null;
      }
      options[field] = parsed;
    }
    return new BotCapabilities(options);
  }
}
