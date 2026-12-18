# @pipedog/openclaw

OpenClaw Gateway for pipedog, to let a voice bot drive an [OpenClaw](https://openclaw.ai) agent
(including one inside a NemoClaw sandbox that republishes the Gateway socket on the host).

- `OpenClawGatewayService`: a pipeline service that turns frames into Gateway calls and Gateway
  traffic into frames. `OpenClawSendFrame` starts a run, `OpenClawSteerFrame` redirects the one in
  flight, `OpenClawAbortFrame` stops it. Downstream it pushes an `OpenClawStartedFrame`, then
  `OpenClawTextFrame` chunks, then exactly one `OpenClawEndFrame` (status `completed`,
  `cancelled` or `failed`, carrying the whole answer). It reads and writes no conversational
  frames: what an agent run should sound like is up to whatever wraps it.
- `OpenClawGatewayClient`: the websocket client (handshake, `chat.send`, event stream,
  `sessions.steer`, `chat.abort`), dealing in `OpenClawRun`s and `OpenClawEvent`s, with
  `OpenClawError` and `collectResult()`. Targets the Gateway as OpenClaw v2026.6.1 speaks it.

A port of Pipecat's `pipecat.services.openclaw`. Subpaths mirror upstream:
`@pipedog/openclaw/gateway`, `/client`, `/frames`.

Difference from upstream: `maxMessageSize` is stored but not enforced, because the global
`WebSocket` cannot cap an incoming message's size.

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/openclaw
```

## Usage

```ts
import { OpenClawSendFrame } from "@pipedog/openclaw/frames";
import { OpenClawGatewayService } from "@pipedog/openclaw/gateway";

const openclaw = new OpenClawGatewayService({
  url: "ws://127.0.0.1:18789", // the default
  token: process.env.OPENCLAW_TOKEN, // required, even on loopback
  sessionKey: "agent:main:main", // the default
});
// new Pipeline([..., openclaw, ...])
// Push `new OpenClawSendFrame({ message: "What's on my calendar today?" })` downstream into it.
```

A session runs one turn at a time, so a send while a run is live stops that run first.

## Runtimes

Bun, Node.js 22+, Deno and Cloudflare Workers: the Gateway connection uses the global
`WebSocket`.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
