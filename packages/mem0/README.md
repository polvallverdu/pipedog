# @pipedog/mem0

Mem0 long-term memory for pipedog: `Mem0MemoryService`, a frame processor that stores the
conversation in [Mem0](https://mem0.ai) and, on each `LLMContextFrame`, searches Mem0 for memories
relevant to the latest user message and inserts them into the context before it goes downstream.
`Mem0MemoryService.InputParams` sets `searchLimit` (10), `searchThreshold` (0.1), `systemPrompt`,
`addAsSystemMessage` and `position` of the inserted message.

A port of Pipecat's `pipecat.services.mem0`. The subpath mirrors upstream: `@pipedog/mem0/memory`.

The Mem0 platform API is reached through `Mem0CloudClient`, a small `fetch` client (no `mem0ai`
package is needed). Any object implementing `Mem0Client` can be passed as `memoryClient`, for
example a wrapper around the `mem0ai/oss` `Memory`. Upstream's `local_config` has no built-in
implementation: passing `localConfig` without a `memoryClient` throws "not ported yet". The
deprecated `api_version` parameter is not ported.

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/mem0
```

## Usage

```ts
import { Mem0MemoryService } from "@pipedog/mem0/memory";

const memory = new Mem0MemoryService({
  apiKey: process.env.MEM0_API_KEY, // or set MEM0_API_KEY
  userId: "user-123", // at least one of userId, agentId, runId is required
  params: new Mem0MemoryService.InputParams({ searchLimit: 5, searchThreshold: 0.3 }),
});
// new Pipeline([transport.input(), stt, userAggregator, memory, llm, tts, transport.output(), ...])
```

Place it after the user aggregator and before the LLM.

## Runtimes

Bun, Node.js 22+, Deno and Cloudflare Workers: the cloud client uses `fetch`.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
