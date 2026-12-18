// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/serializers/rtvi_client.py

/**
 * Frame serializer for a Pipecat pipeline acting as an RTVI *client*.
 *
 * This is the client-side mirror of how a bot emits RTVI. It hands the RTVI
 * *server* messages a bot sends to the pipeline, and serializes a client's
 * outgoing frames (audio, and RTVI client messages the caller builds) onto the
 * wire. Pair it with a WebSocket client transport to let a Pipecat pipeline talk
 * to a bot that runs an RTVI *server* transport (e.g. the eval transport).
 *
 * It is the inverse of `RTVIObserver`, which turns pipeline frames into server
 * messages on the bot side.
 *
 * Every message from the bot stays a raw message, an
 * `InputTransportMessageFrame`. The bot's messages are about the bot (its
 * speaking, its LLM's text, its function calls, ...) or about this pipeline as
 * the bot sees it (its `user-transcription`), and this pipeline's own frames
 * would pass them off as its own: a `BotStartedSpeakingFrame` here means this
 * pipeline's output started playing. Kept as one kind of frame, they also reach
 * the pipeline in the order the bot sent them.
 *
 * @module
 */

import {
  type Frame,
  InputTransportMessageFrame,
  OutputAudioRawFrame,
  OutputTransportMessageFrame,
  OutputTransportMessageUrgentFrame,
} from "@pipedog/core/frames/frames";
import * as RTVI from "@pipedog/core/processors/frameworks/rtvi/models";
import {
  FrameSerializer,
  type FrameSerializerOptions,
  type SerializedData,
} from "@pipedog/core/serializers/base_serializer";
import { bytesToBase64 } from "@pipedog/core/utils/base64";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps as jsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";

type Dict = Record<string, unknown>;

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Python's `dict.get(key, default)`. */
function get(dict: Dict, key: string, fallback: unknown = null): unknown {
  return Object.hasOwn(dict, key) ? dict[key] : fallback;
}

/** Python's `type(value).__name__` for JSON values. */
function pyTypeName(value: unknown): string {
  if (value === null || value === undefined) return "NoneType";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
  if (typeof value === "string") return "str";
  if (Array.isArray(value)) return "list";
  if (isDict(value)) return "dict";
  return typeof value;
}

/** Options for {@link RTVIClientSerializer}. */
export interface RTVIClientSerializerOptions extends Omit<FrameSerializerOptions, "params"> {}

/** Bridge pipeline frames and RTVI wire messages from the client side. */
export class RTVIClientSerializer extends FrameSerializer {
  protected _nextId: number;

  /**
   * Initialize the serializer.
   *
   * @param options Additional arguments passed to `FrameSerializer`.
   */
  constructor(options: RTVIClientSerializerOptions = {}) {
    // We must not ignore RTVI messages: the caller builds RTVI client messages
    // (client-ready, send-text, ...) as transport-message frames for us to emit.
    super({
      ...options,
      params: new FrameSerializer.InputParams({ ignoreRtviMessages: false }),
    });
    this._nextId = 0;
  }

  protected _messageId(): string {
    this._nextId += 1;
    return String(this._nextId);
  }

  /**
   * Serialize an outgoing client frame to an RTVI wire message.
   *
   * @param frame The frame to serialize.
   * @returns The JSON message, or an empty list for frames that have no
   *   client-side wire form.
   */
  override async serialize(frame: Frame): Promise<SerializedData[]> {
    // An RTVI client message the caller built directly (client-ready, send-text,
    // dtmf, eval-*): emit its envelope as-is.
    if (
      frame instanceof OutputTransportMessageFrame ||
      frame instanceof OutputTransportMessageUrgentFrame
    ) {
      const message = frame.message;
      if (isDict(message) && get(message, "label") === RTVI.MESSAGE_LABEL) {
        return [jsonDumps(message)];
      }
      return [];
    }
    // The pipeline's audio output (e.g. the user-side TTS) -> raw-audio to the bot.
    if (frame instanceof OutputAudioRawFrame) {
      return [
        jsonDumps({
          label: RTVI.MESSAGE_LABEL,
          type: "raw-audio",
          id: this._messageId(),
          data: {
            base64Audio: bytesToBase64(frame.audio),
            sampleRate: frame.sampleRate,
            numChannels: frame.numChannels,
          },
        }),
      ];
    }
    return [];
  }

  /**
   * Deserialize an incoming RTVI server message, as the raw message it is.
   *
   * @param data JSON text (or bytes) sent by the bot.
   * @returns The bot's message as an `InputTransportMessageFrame`, or an empty
   *   list if it is not an RTVI message.
   */
  override async deserialize(data: SerializedData): Promise<Frame[]> {
    // Python's json.loads decodes bytes strictly: invalid UTF-8 raises
    // UnicodeDecodeError, which upstream does not catch.
    const text =
      typeof data === "string" || !(data instanceof Uint8Array)
        ? data
        : new TextDecoder("utf-8", { fatal: true }).decode(data);
    let message: unknown;
    try {
      if (typeof text !== "string") {
        throw new TypeError(
          `the JSON object must be str, bytes or bytearray, not ${pyTypeName(text)}`,
        );
      }
      message = pyJsonLoads(text);
    } catch (e) {
      if (!(e instanceof SyntaxError || e instanceof TypeError)) throw e;
      logger.warning(`RTVIClientSerializer: dropping non-JSON message: ${e.message}`);
      return [];
    }

    if (!isDict(message) || get(message, "label") !== RTVI.MESSAGE_LABEL) {
      return [];
    }

    return [new InputTransportMessageFrame({ message })];
  }
}
