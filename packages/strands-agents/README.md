# @pipedog/strands-agents

[Strands Agents](https://strandsagents.com) for pipedog: `StrandsAgentsProcessor` takes the latest
user message of each `LLMContextFrame`, runs it through a Strands `Agent` (streamed) or a
multi-agent `Graph` (awaited, then the exit node's text is emitted), and pushes the answer as
`LLMTextFrame`s between `LLMFullResponseStartFrame` and `LLMFullResponseEndFrame`. It reports
time-to-first-byte, processing time and token usage. Other frames pass through.

A port of Pipecat's `pipecat.processors.frameworks.strands_agents`. The subpath mirrors upstream:
`@pipedog/strands-agents/strands_agents`.

No Strands SDK is bundled or required. The processor is written against small structural
interfaces (`StrandsAgent`, `StrandsGraph`, `StrandsGraphResult`) describing the parts it uses, so any
compatible object, for example one from `@strands-agents/sdk`, can be passed. Only plain-text
user messages are handled, as upstream.

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/strands-agents
```

## Usage

```ts
import { StrandsAgentsProcessor } from "@pipedog/strands-agents/strands_agents";

// `agent` is a Strands agent: an object with `streamAsync(text)` yielding events.
const llm = new StrandsAgentsProcessor({ agent });

// A graph needs its exit node: new StrandsAgentsProcessor({ graph, graphExitNode: "writer" })
// new Pipeline([transport.input(), stt, userAggregator, llm, tts, transport.output(), assistantAggregator])
```

The constructor throws if neither `agent` nor `graph` is given, or if `graph` has no `graphExitNode`.

## Runtimes

The package itself imports only `@pipedog/core` and `@pipedog/asyncio`, so it is runtime-agnostic
(Bun, Node, Deno, Workers). Where the agent runs depends on the Strands SDK you bring.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
