// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/keenable/search.py

/**
 * Free, low-latency web search for pipedog agents.
 *
 * Exposes the tools of Keenable's hosted MCP server (`search_web_pages` and
 * `fetch_page_content`) so voice agents can look up current information and read specific pages.
 * Drop them into an `LLMContext` and the LLM auto-registers their handlers:
 *
 * @example
 * ```ts
 * import { KeenableWebSearch } from "@pipedog/keenable/search";
 *
 * const search = new KeenableWebSearch();
 * const context = new LLMContext({ messages: [...], tools: await search.tools() });
 * ```
 *
 * Search runs against a hosted MCP server powered by Keenable AI (https://keenable.ai). No API key
 * is required: keyless requests use `pro` mode. Pass `apiKey` for higher rate limits and access to
 * the lower-latency `realtime` mode (which requires an account with realtime mode enabled); select
 * it with `mode`.
 */

import { version as pipecatVersion } from "@pipedog/core";
import type { ToolsSchema } from "@pipedog/core/adapters/llm/schemas/tools_schema";
import { MCPClient, StreamableHttpParameters } from "@pipedog/mcp-client/mcp_service";

/** Search mode: `"pro"` (higher quality) or `"realtime"` (lower latency). */
export type SearchMode = "pro" | "realtime";

const SERVER_URL = "https://api.keenable.ai/mcp";

// The search tool on Keenable's MCP server, whose mode this wrapper pins.
const SERVER_SEARCH_TOOL = "search_web_pages";

/** The options of `KeenableWebSearch`. */
export interface KeenableWebSearchOptions {
  /**
   * API key for higher rate limits and `realtime` access. When unset, the keyless free tier is
   * used.
   */
  apiKey?: string | null;
  /**
   * Search mode: `"pro"` (higher quality) or `"realtime"` (lower latency, good for voice;
   * requires an account with realtime mode enabled). When unset, defaults to `"realtime"` if an
   * API key is present, else `"pro"`.
   */
  mode?: SearchMode | null;
}

/**
 * Zero-config web search tool for voice agents.
 *
 * A thin configuration wrapper around `MCPClient` for Keenable's hosted MCP server. `tools()`
 * connects to the server and returns its tool schemas (searching the web and reading a page) with
 * handlers attached, so the LLM registers them automatically when the context's tools are
 * advertised.
 *
 * The configured `pro`/`realtime` mode is pinned per call and hidden from the model. The
 * connection is closed automatically at pipeline teardown; call `close()` only to release it
 * earlier (e.g. on client disconnect).
 */
export class KeenableWebSearch {
  readonly #apiKey: string | null;
  readonly #mode: SearchMode;
  readonly #mcp: MCPClient;

  constructor(options: KeenableWebSearchOptions = {}) {
    this.#apiKey = options.apiKey ?? null;
    // realtime requires an account with it enabled, so default to it only when keyed; keyless
    // falls back to pro.
    this.#mode = options.mode || (this.#apiKey ? "realtime" : "pro");
    this.#mcp = new MCPClient({
      serverParams: new StreamableHttpParameters({
        url: SERVER_URL,
        headers: this.#buildHeaders(),
      }),
      toolsArguments: { [SERVER_SEARCH_TOOL]: { mode: this.#mode } },
    });
  }

  /**
   * Get Keenable's tool schemas, handlers attached.
   *
   * Connects to Keenable's server on first use. Pass the result to an `LLMContext` and the LLM
   * auto-registers the handlers.
   *
   * @returns A ToolsSchema containing every tool the server advertises.
   */
  async tools(): Promise<ToolsSchema> {
    return await this.#mcp.tools();
  }

  /**
   * Open the connection to Keenable's server.
   *
   * Idempotent, and called automatically by `tools()`; call it directly only to connect ahead of
   * time.
   */
  async start(): Promise<void> {
    await this.#mcp.start();
  }

  /**
   * Close the connection.
   *
   * Called automatically at pipeline teardown; call it directly only to release the connection
   * earlier. Safe to call multiple times and from any task.
   */
  async close(): Promise<void> {
    await this.#mcp.close();
  }

  /** Close the connection when the object is disposed (`await using`). */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  #buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = { "User-Agent": `pipecat/${pipecatVersion()}` };
    if (this.#apiKey) {
      headers["X-API-Key"] = this.#apiKey;
    }
    return headers;
  }
}
