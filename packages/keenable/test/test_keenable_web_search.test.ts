// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_keenable_web_search.py

/** Tests for the Keenable web search service. */

import { afterAll, describe, expect, mock, test } from "bun:test";

import * as mcpServiceModule from "@pipedog/mcp-client/mcp_service";
import type { KeenableWebSearchOptions } from "../src/search.ts";

// Snapshot before any test mocks the module: mock.module also changes the namespace object.
const originalMcpServiceModule = { ...mcpServiceModule };

// Keenable's MCP server, and the tool on it that searches the web.
const SERVER_URL = "https://api.keenable.ai/mcp";
const SERVER_SEARCH_TOOL = "search_web_pages";

/** Records the args KeenableWebSearch builds the MCP transport with. */
class _FakeStreamableHttpParameters {
  url: string;
  headers: Record<string, string>;

  constructor(options: { url: string; headers: Record<string, string> }) {
    this.url = options.url;
    this.headers = options.headers;
  }
}

interface FakeClient {
  serverParams?: _FakeStreamableHttpParameters;
  clientKwargs?: Record<string, unknown>;
  tools: ReturnType<typeof mock>;
  start: ReturnType<typeof mock>;
  close: ReturnType<typeof mock>;
}

/**
 * Patch the module-level MCPClient / StreamableHttpParameters.
 *
 * Returns a [search module, client] pair. The mock client captures the constructor arguments it
 * was built with and exposes async `tools`/`start`/`close`.
 */
async function patchMcp() {
  const client: FakeClient = {
    tools: mock(async () => undefined as unknown),
    start: mock(async () => undefined),
    close: mock(async () => undefined),
  };

  const factory = mock((options: { serverParams: _FakeStreamableHttpParameters }) => {
    const { serverParams, ...kwargs } = options;
    client.serverParams = serverParams;
    client.clientKwargs = kwargs;
    return client;
  });
  mock.module("@pipedog/mcp-client/mcp_service", () => ({
    ...originalMcpServiceModule,
    MCPClient: factory,
    StreamableHttpParameters: _FakeStreamableHttpParameters,
  }));
  const { KeenableWebSearch } = await import("../src/search.ts");
  return { KeenableWebSearch, factory, client };
}

afterAll(() => {
  mock.module("@pipedog/mcp-client/mcp_service", () => originalMcpServiceModule);
});

/** Construction-time config: MCPClient wiring, mode resolution, headers. */
describe("TestKeenableWebSearchConfig", () => {
  async function build(options: KeenableWebSearchOptions = {}) {
    const { KeenableWebSearch, client } = await patchMcp();
    const search = new KeenableWebSearch(options);
    return { search, client };
  }

  test("test_wires_mcp_client_for_keenable_server", async () => {
    const { client } = await build();
    expect(client.serverParams?.url).toEqual(SERVER_URL);
    // Every tool the server advertises is exposed.
    expect(client.clientKwargs).not.toHaveProperty("toolsFilter");
  });

  test("test_mode_pinned_via_tools_arguments", async () => {
    const { client } = await build({ apiKey: "k", mode: "realtime" });
    expect(client.clientKwargs?.toolsArguments).toEqual({
      [SERVER_SEARCH_TOOL]: { mode: "realtime" },
    });
  });

  test("test_default_mode_pro_when_keyless", async () => {
    const { client } = await build();
    expect(client.clientKwargs?.toolsArguments).toEqual({ [SERVER_SEARCH_TOOL]: { mode: "pro" } });
  });

  test("test_default_mode_realtime_when_keyed", async () => {
    const { client } = await build({ apiKey: "k" });
    expect(client.clientKwargs?.toolsArguments).toEqual({
      [SERVER_SEARCH_TOOL]: { mode: "realtime" },
    });
  });

  test("test_explicit_mode_overrides_keyed_default", async () => {
    const { client } = await build({ apiKey: "k", mode: "pro" });
    expect(client.clientKwargs?.toolsArguments).toEqual({ [SERVER_SEARCH_TOOL]: { mode: "pro" } });
  });

  test("test_explicit_mode_honored_when_keyless", async () => {
    const { client } = await build({ mode: "realtime" });
    expect(client.clientKwargs?.toolsArguments).toEqual({
      [SERVER_SEARCH_TOOL]: { mode: "realtime" },
    });
  });

  test("test_headers_keyless", async () => {
    const { client } = await build();
    expect(client.serverParams?.headers).not.toHaveProperty("X-API-Key");
    expect(client.serverParams?.headers["User-Agent"].startsWith("pipecat/")).toBe(true);
  });

  test("test_headers_with_key", async () => {
    const { client } = await build({ apiKey: "secret" });
    expect(client.serverParams?.headers["X-API-Key"]).toEqual("secret");
  });
});

/** tools()/start()/close() delegate to the underlying MCPClient. */
describe("TestKeenableWebSearchDelegation", () => {
  test("test_tools_delegates", async () => {
    const { KeenableWebSearch, client } = await patchMcp();
    const search = new KeenableWebSearch();
    client.tools.mockResolvedValue("TOOLS_SCHEMA");
    const result = await search.tools();
    expect(client.tools).toHaveBeenCalledTimes(1);
    expect(result).toEqual("TOOLS_SCHEMA" as never);
  });

  test("test_start_and_close_delegate", async () => {
    const { KeenableWebSearch, client } = await patchMcp();
    const search = new KeenableWebSearch();
    await search.start();
    expect(client.start).toHaveBeenCalledTimes(1);
    await search.close();
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  test("test_async_context_manager_starts_and_closes", async () => {
    const { KeenableWebSearch, client } = await patchMcp();
    const search = new KeenableWebSearch();
    // `async with search:` starts on entry and closes on exit; the TS port exposes
    // `Symbol.asyncDispose` only (`start()` is called explicitly).
    await search.start();
    expect(client.start).toHaveBeenCalledTimes(1);
    await search[Symbol.asyncDispose]();
    expect(client.close).toHaveBeenCalledTimes(1);
  });
});
