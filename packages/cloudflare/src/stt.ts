// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause

/**
 * Deepgram Nova-3 streaming speech-to-text on Workers AI (`@cf/deepgram/nova-3`).
 *
 * Workers AI proxies Deepgram's `/v1/listen` WebSocket protocol for Nova-3:
 * raw audio in, `Results` / `SpeechStarted` / `UtteranceEnd` JSON out, and
 * the `Finalize`, `KeepAlive` and `CloseStream` control messages. So this is
 * `DeepgramSTTService` (from `@pipedog/deepgram`) with a client that opens
 * the socket through Workers AI instead of `api.deepgram.com`. The model is
 * in the URL path (or the binding call); every other Deepgram parameter is
 * sent as the session's input.
 */

import { rethrowIfCancelled } from "@pipedog/asyncio";
import { State } from "@pipedog/core/services/websocket_service";
import { logger } from "@pipedog/core/utils/logger";
import { describeRefusal } from "@pipedog/deepgram/_errors";
import {
  DeepgramSTTService,
  type DeepgramSTTServiceOptions,
  DeepgramSTTSettings,
} from "@pipedog/deepgram/stt";
import {
  splitConnectionOptions,
  type WorkersAIClient,
  type WorkersAIConnectionOptions,
  type WorkersAIWebSocketParams,
} from "./client.ts";

/** The Nova-3 model on Workers AI. */
export const WORKERS_AI_NOVA_3_MODEL = "@cf/deepgram/nova-3";

/** Settings for `WorkersAINova3STTService`: Deepgram's, with `model` a Workers AI model ID. */
export class WorkersAINova3STTSettings extends DeepgramSTTSettings {}

export interface WorkersAINova3STTServiceOptions
  extends Omit<DeepgramSTTServiceOptions, "apiKey" | "baseUrl" | "webSocketFactory" | "settings">,
    WorkersAIConnectionOptions {
  /**
   * Runtime-updatable settings (Deepgram's). `model` is the Workers AI model
   * ID, `"@cf/deepgram/nova-3"` by default.
   */
  settings?: DeepgramSTTSettings | null;
}

/**
 * Deepgram Nova-3 streaming speech-to-text on Workers AI.
 *
 * Behaves like `DeepgramSTTService`: interim and final transcriptions,
 * `Finalize` when the user stops speaking, keepalives, and reconnects. Use
 * it with a VAD and a turn strategy (or Smart Turn), as with Deepgram.
 *
 * @example
 * const stt = new WorkersAINova3STTService({ ai: env.AI });
 */
export class WorkersAINova3STTService extends DeepgramSTTService {
  static override Settings: typeof WorkersAINova3STTSettings = WorkersAINova3STTSettings;

  protected _workersAI: WorkersAIClient;

  constructor(options: WorkersAINova3STTServiceOptions) {
    const [client, rest] = splitConnectionOptions(options);
    const settings = new WorkersAINova3STTSettings({ model: WORKERS_AI_NOVA_3_MODEL });
    if (options.settings !== undefined && options.settings !== null) {
      settings.applyUpdate(options.settings);
    }
    super({ ...rest, apiKey: "", settings });
    this._workersAI = client;
  }

  /** The client the service reaches Workers AI with. */
  get workersAI(): WorkersAIClient {
    return this._workersAI;
  }

  /** Open the Deepgram session through the binding or the REST WebSocket. */
  override async _connectWebsocket(): Promise<void> {
    try {
      if (this._websocket && this._websocket.state === State.OPEN) {
        return;
      }
      logger.debug(`${this}: Connecting to Workers AI`);
      // The model is the session's model ID, not a query parameter; every
      // other Deepgram parameter is sent as the session's input.
      let modelId = WORKERS_AI_NOVA_3_MODEL;
      const session: Record<string, string | string[]> = {};
      for (const [key, value] of this._queryParams()) {
        if (key === "model") {
          if (value.startsWith("@")) modelId = value;
          continue;
        }
        const current = session[key];
        if (current === undefined) {
          session[key] = value;
        } else if (Array.isArray(current)) {
          current.push(value);
        } else {
          session[key] = [current, value];
        }
      }
      this._websocket = await this._workersAI.connectWebSocket(modelId, session);
      logger.debug(`${this}: Workers AI session opened (${this._workersAI.mode})`);
      await this._callEventHandler("on_connected");
    } catch (e) {
      rethrowIfCancelled(e);
      this._websocket = null;
      const refusal = describeRefusal(e);
      await this.pushError(
        refusal ?? `Unable to connect to Workers AI: ${e instanceof Error ? e.message : String(e)}`,
        { exception: e },
      );
      await this._callEventHandler(
        "on_connection_error",
        refusal ?? (e instanceof Error ? e.message : String(e)),
      );
    }
  }
}
