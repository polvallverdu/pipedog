# @pipedog/keenable

Keenable web search for pipedog: `KeenableWebSearch`, free low-latency web search tools for voice
agents. It is a thin wrapper around `MCPClient` (`@pipedog/mcp-client`) for Keenable's hosted MCP
server (`https://api.keenable.ai/mcp`), whose tools (`search_web_pages` and `fetch_page_content`)
`tools()` returns as a `ToolsSchema` with handlers attached. The LLM service registers the handlers
when the context's tools are advertised.

A port of Pipecat's `pipecat.services.keenable`. The subpath mirrors upstream:
`@pipedog/keenable/search`.

## Install

```sh
bun add @pipedog/core @pipedog/mcp-client @pipedog/keenable
```

## Usage

```ts
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { KeenableWebSearch } from "@pipedog/keenable/search";

// No key needed: keyless requests use `pro` mode.
const search = new KeenableWebSearch();
// With a key: higher rate limits, and `realtime` mode (lower latency) is the default.
// const search = new KeenableWebSearch({ apiKey: process.env.KEENABLE_API_KEY, mode: "realtime" });

const context = new LLMContext({ messages: [...], tools: await search.tools() });
```

The connection is opened on the first `tools()` call (or `start()`) and closed at pipeline teardown;
call `close()` to release it earlier. The `mode` is pinned per call and hidden from the model.

## Runtimes

Bun, Node.js 22+, Deno and Cloudflare Workers: the connection is Streamable HTTP through the MCP
SDK.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
