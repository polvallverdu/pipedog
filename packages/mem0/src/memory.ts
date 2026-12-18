// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/mem0/memory.py

/**
 * Mem0 memory service integration for Pipecat.
 *
 * This module provides a memory service that integrates with Mem0 to store
 * and retrieve conversational memories, enhancing LLM context with relevant
 * historical information.
 *
 * Porting notes:
 * - The deprecated `InputParams.api_version` is not ported.
 * - DIVERGENCE: upstream builds a `mem0` `MemoryClient` / `Memory` itself. Here
 *   the cloud client is a small `fetch` client (`Mem0CloudClient`, runs on every
 *   runtime), and any object implementing `Mem0Client` can be passed as
 *   `memoryClient` (e.g. a wrapper around the `mem0ai/oss` `Memory`). The local
 *   configuration (`localConfig`) has no built-in implementation: it needs
 *   such an injected client (stub, "not ported yet").
 * - There are no threads, so the blocking calls run as plain async calls.
 */

import { rethrowIfCancelled } from "@pipedog/asyncio";
import { type Frame, LLMContextFrame } from "@pipedog/core/frames/frames";
import {
  type LLMContext,
  LLMSpecificMessage,
  type LLMStandardMessage,
} from "@pipedog/core/processors/aggregators/llm_context";
import {
  type FrameDirection,
  FrameProcessor,
  type FrameProcessorOptions,
} from "@pipedog/core/processors/frame_processor";
import { logger } from "@pipedog/core/utils/logger";

/** A Mem0 memory record. Contains at least a `memory` key with the memory text. */
export type Mem0Memory = Record<string, any>;

/**
 * The part of the Mem0 client the service uses. Entity filters are passed in
 * `filters`; `isLocal` tells the service which filter shape to build (flat
 * keys for the local client, an `OR` of clauses for the cloud client).
 */
export interface Mem0Client {
  /** True for the local (`Memory`) client, false for the cloud client. */
  readonly isLocal: boolean;
  add(params: Record<string, any>): Promise<unknown>;
  search(
    query: string,
    options: { filters: Record<string, any>; topK: number; threshold: number },
  ): Promise<unknown>;
  getAll(options: { filters: Record<string, any> }): Promise<unknown>;
}

export interface Mem0CloudClientOptions {
  /** The Mem0 API key. */
  apiKey?: string | null;
  /** The host of the Mem0 server. Defaults to `https://api.mem0.ai`. */
  host?: string | null;
  /** Custom `fetch` implementation. */
  fetch?: typeof fetch;
}

/** A minimal `fetch` client for the Mem0 platform API. */
export class Mem0CloudClient implements Mem0Client {
  readonly isLocal = false;
  #apiKey: string;
  #host: string;
  #fetch: typeof fetch;

  constructor(options: Mem0CloudClientOptions = {}) {
    let apiKey = options.apiKey ?? null;
    if (!apiKey) {
      apiKey = (globalThis as any).process?.env?.MEM0_API_KEY ?? null;
    }
    if (!apiKey) {
      throw new Error(
        "Mem0 API key not provided. Pass `apiKey` or set the environment variable MEM0_API_KEY.",
      );
    }
    this.#apiKey = apiKey;
    this.#host = (options.host ?? "https://api.mem0.ai").replace(/\/+$/, "");
    this.#fetch = options.fetch ?? ((...args) => globalThis.fetch(...args));
  }

  async #post(path: string, body: Record<string, any>): Promise<unknown> {
    const response = await this.#fetch(`${this.#host}${path}`, {
      method: "POST",
      headers: { Authorization: `Token ${this.#apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      throw new Error(`Mem0 API error ${response.status}: ${await response.text()}`);
    }
    return await response.json();
  }

  async add(params: Record<string, any>): Promise<unknown> {
    return await this.#post("/v1/memories/", params);
  }

  async search(
    query: string,
    options: { filters: Record<string, any>; topK: number; threshold: number },
  ): Promise<unknown> {
    return await this.#post("/v2/memories/search/", {
      query,
      filters: options.filters,
      top_k: options.topK,
      threshold: options.threshold,
    });
  }

  async getAll(options: { filters: Record<string, any> }): Promise<unknown> {
    return await this.#post("/v2/memories/", { filters: options.filters });
  }
}

export interface Mem0MemoryServiceInputParamsOptions {
  searchLimit?: number;
  searchThreshold?: number;
  systemPrompt?: string;
  addAsSystemMessage?: boolean;
  position?: number;
}

/**
 * Configuration parameters for Mem0 memory service.
 *
 * - `searchLimit`: Maximum number of memories to retrieve per query (>= 1).
 * - `searchThreshold`: Minimum similarity threshold for memory retrieval (0.0 to 1.0).
 * - `systemPrompt`: Prefix text for memory context messages.
 * - `addAsSystemMessage`: Whether to add memories as instruction messages
 *   ("developer" role) rather than user messages. Providers without a
 *   "developer" role receive them as "user".
 * - `position`: Position to insert memory messages in context.
 */
export class Mem0MemoryServiceInputParams {
  searchLimit: number;
  searchThreshold: number;
  systemPrompt: string;
  addAsSystemMessage: boolean;
  position: number;

  constructor(options: Mem0MemoryServiceInputParamsOptions = {}) {
    this.searchLimit = options.searchLimit ?? 10;
    this.searchThreshold = options.searchThreshold ?? 0.1;
    this.systemPrompt = options.systemPrompt ?? "Based on previous conversations, I recall: \n\n";
    this.addAsSystemMessage = options.addAsSystemMessage ?? true;
    this.position = options.position ?? 1;
    if (!Number.isInteger(this.searchLimit) || this.searchLimit < 1) {
      throw new RangeError("searchLimit must be an integer >= 1");
    }
    if (!(this.searchThreshold >= 0 && this.searchThreshold <= 1)) {
      throw new RangeError("searchThreshold must be between 0.0 and 1.0");
    }
  }
}

export interface Mem0MemoryServiceOptions extends FrameProcessorOptions {
  /** The API key for accessing Mem0's cloud API. */
  apiKey?: string | null;
  /** Local configuration for the Mem0 client (alternative to the cloud API). Needs `memoryClient`. */
  localConfig?: Record<string, any> | null;
  /** The user ID to associate with memories in Mem0. */
  userId?: string | null;
  /** The agent ID to associate with memories in Mem0. */
  agentId?: string | null;
  /** The run ID to associate with memories in Mem0. */
  runId?: string | null;
  /** Configuration parameters for memory retrieval and storage. */
  params?: Mem0MemoryServiceInputParams | null;
  /** The host of the Mem0 server. */
  host?: string | null;
  /** A ready Mem0 client; takes the place of the one built from `apiKey`/`host`. */
  memoryClient?: Mem0Client | null;
}

/**
 * A standalone memory service that integrates with Mem0.
 *
 * This service intercepts message frames in the pipeline, stores them in Mem0,
 * and enhances context with relevant memories before passing them downstream.
 * Supports both local and cloud-based Mem0 configurations.
 */
export class Mem0MemoryService extends FrameProcessor {
  static InputParams = Mem0MemoryServiceInputParams;

  memoryClient: Mem0Client;
  userId: string | null;
  agentId: string | null;
  runId: string | null;
  searchLimit: number;
  searchThreshold: number;
  systemPrompt: string;
  addAsSystemMessage: boolean;
  position: number;
  lastQuery: string | null;

  /**
   * Initialize the Mem0 memory service.
   *
   * @throws Error If none of userId, agentId, or runId are provided.
   */
  constructor(options: Mem0MemoryServiceOptions = {}) {
    // Important: Call the parent class constructor first
    super(options);

    const localConfig = options.localConfig ?? {};
    const params = options.params ?? new Mem0MemoryServiceInputParams();

    if (options.memoryClient) {
      this.memoryClient = options.memoryClient;
    } else if (Object.keys(localConfig).length > 0) {
      // PORTING stub: Memory.from_config(local_config) needs the Mem0 OSS SDK.
      throw new Error(
        "Mem0 local_config: not ported yet. Pass `memoryClient` (a Mem0Client wrapping the mem0ai/oss Memory).",
      );
    } else {
      this.memoryClient = new Mem0CloudClient({ apiKey: options.apiKey, host: options.host });
    }
    // At least one of userId, agentId, or runId must be provided
    if (!options.userId && !options.agentId && !options.runId) {
      throw new Error("At least one of user_id, agent_id, or run_id must be provided");
    }

    this.userId = options.userId ?? null;
    this.agentId = options.agentId ?? null;
    this.runId = options.runId ?? null;
    this.searchLimit = params.searchLimit;
    this.searchThreshold = params.searchThreshold;
    this.systemPrompt = params.systemPrompt;
    this.addAsSystemMessage = params.addAsSystemMessage;
    this.position = params.position;
    this.lastQuery = null;
    logger.info(
      `Initialized Mem0MemoryService with user_id=${pyRepr(this.userId)}, agent_id=${pyRepr(this.agentId)}, run_id=${pyRepr(this.runId)}`,
    );
  }

  /** Entity filters in the shape the configured client expects. */
  #buildFilters(): Record<string, any> {
    const idPairs: [string, string | null][] = [
      ["user_id", this.userId],
      ["agent_id", this.agentId],
      ["run_id", this.runId],
    ];
    if (this.memoryClient.isLocal) {
      // Mem0 2.0.0 requires entity IDs inside `filters` (as flat top-level
      // keys for the local client) rather than as kwargs.
      const filters: Record<string, any> = {};
      for (const [name, value] of idPairs) {
        if (value !== null) filters[name] = value;
      }
      return filters;
    }
    const clauses = idPairs.filter(([, v]) => v !== null).map(([name, v]) => ({ [name]: v }));
    return clauses.length > 0 ? { OR: clauses } : {};
  }

  /**
   * Retrieve all stored memories for the configured user/agent/run IDs.
   *
   * This is a convenience method for accessing memories outside the pipeline,
   * e.g. to build a personalized greeting at connection time.
   *
   * @returns List of memory objects. Each contains at least a `memory` key
   * with the memory text. Returns an empty list on error.
   */
  async getMemories(): Promise<Mem0Memory[]> {
    try {
      const memories: any = await this.memoryClient.getAll({ filters: this.#buildFilters() });
      return isPlainObject(memories) ? (memories.results ?? []) : memories;
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`Error retrieving memories from Mem0: ${errorMessage(e)}`);
      return [];
    }
  }

  /**
   * Store messages in Mem0.
   *
   * @param messages List of message objects to store in memory.
   */
  protected async _storeMessages(messages: LLMStandardMessage[]): Promise<void> {
    try {
      logger.debug(`Storing ${messages.length} messages in Mem0`);
      const params: Record<string, any> = {
        messages,
        metadata: { platform: "pipecat" },
      };
      if (this.userId) params.user_id = this.userId;
      if (this.agentId) params.agent_id = this.agentId;
      if (this.runId) params.run_id = this.runId;

      await this.memoryClient.add(params);
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`Error storing messages in Mem0: ${errorMessage(e)}`);
    }
  }

  /**
   * Retrieve relevant memories from Mem0.
   *
   * @param query The query to search for relevant memories.
   * @returns List of relevant memory objects matching the query.
   */
  protected async _retrieveMemories(query: string): Promise<Mem0Memory[]> {
    try {
      logger.debug(`Retrieving memories for query: ${query}`);
      let results: any = await this.memoryClient.search(query, {
        filters: this.#buildFilters(),
        topK: this.searchLimit,
        threshold: this.searchThreshold,
      });

      // Mem0 2.x returns {"results": [...]} from search(); older/cloud
      // versions may return a bare list. Normalize to a list so callers
      // get a consistent shape (matches getAll() handling above).
      results = isPlainObject(results) ? (results.results ?? []) : results;
      logger.debug(`Retrieved ${results.length} memories from Mem0`);
      return results;
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`Error retrieving memories from Mem0: ${errorMessage(e)}`);
      return [];
    }
  }

  /**
   * Enhance the LLM context with relevant memories.
   *
   * @param context The LLM context to enhance with memory information.
   * @param query The query to search for relevant memories.
   */
  protected async _enhanceContextWithMemories(context: LLMContext, query: string): Promise<void> {
    // Skip if this is the same query we just processed
    if (this.lastQuery === query) return;

    this.lastQuery = query;

    const memories = await this._retrieveMemories(query);
    if (memories.length === 0) return;

    // Format memories as a message
    let memoryText = this.systemPrompt;
    memories.forEach((memory, i) => {
      memoryText += `${i + 1}. ${memory.memory ?? ""}\n\n`;
    });

    // Add memories as a developer message or user message based on configuration
    const memoryMessage: LLMStandardMessage = this.addAsSystemMessage
      ? { role: "developer", content: memoryText }
      : { role: "user", content: memoryText };

    const messages = context.getMessages();
    const position = Math.max(0, Math.min(this.position, messages.length));
    messages.splice(position, 0, memoryMessage);
    context.setMessages(messages);

    logger.debug(`Enhanced context with ${memories.length} memories`);
  }

  /**
   * Process incoming frames, intercept context frames for memory integration.
   *
   * @param frame The incoming frame to process.
   * @param direction The direction of frame flow in the pipeline.
   */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);

    if (frame instanceof LLMContextFrame) {
      const context = frame.context;
      try {
        // Get the latest user message to use as a query for memory retrieval
        const contextMessages = context.getMessages();
        let latestUserMessage: string | null = null;

        for (let i = contextMessages.length - 1; i >= 0; i--) {
          const message = contextMessages[i];
          if (message instanceof LLMSpecificMessage) continue;
          const content = message.content;
          if (message.role === "user" && typeof content === "string") {
            latestUserMessage = content;
            break;
          }
        }

        if (latestUserMessage) {
          // Filter to only user/assistant messages: Mem0 API
          // doesn't accept other roles (system, developer, etc.)
          const messagesToStore = contextMessages.filter(
            (m): m is LLMStandardMessage =>
              !(m instanceof LLMSpecificMessage) && (m.role === "user" || m.role === "assistant"),
          );
          // Enhance context with memories before passing it downstream
          await this._enhanceContextWithMemories(context, latestUserMessage);
          // Store the conversation in Mem0 as a background task
          this.createTask(() => this._storeMessages(messagesToStore), "mem0_store");
        }

        // Pass the enhanced context frame downstream
        await this.pushFrame(frame);
      } catch (e) {
        rethrowIfCancelled(e);
        await this.pushError(`Error processing with Mem0: ${errorMessage(e)}`, { exception: e });
        await this.pushFrame(frame); // Still pass the original frame through
      }
    } else {
      await this.pushFrame(frame, direction);
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Python `repr()` of an optional string, as `{x=}` in an f-string prints it. */
function pyRepr(value: string | null): string {
  return value === null ? "None" : `'${value}'`;
}
