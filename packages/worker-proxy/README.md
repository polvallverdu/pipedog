# @pipedog/worker-proxy

WebSocket proxy workers for pipedog. `WebSocketProxyServer` is a worker that accepts a WebSocket
connection and forwards bus messages between a remote client and a local worker: messages from the
local worker targeted at the remote worker go out, and inbound messages targeted at the local worker
come in. `forwardMessages` adds message types (such as `BusFrameMessage`) that are forwarded by
source alone. It tells the remote side when the local worker is ready (a `BusWorkerRegistryMessage`)
and fires `on_client_connected` and `on_client_disconnected`. Messages use `JSONMessageSerializer`
unless you pass another `serializer`.

A port of Pipecat's `pipecat.workers.proxy.websocket.server`. The subpath mirrors upstream:
`@pipedog/worker-proxy/websocket/server`.

Upstream takes a Starlette `WebSocket`; here the socket is `ProxyServerWebSocket`, the subset the
proxy uses. A `WebsocketConnection` from `@pipedog/transport-websocket/socket` satisfies it.

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/transport-websocket @pipedog/worker-proxy
```

## Usage

```ts
import { WebSocketProxyServer } from "@pipedog/worker-proxy/websocket/server";

// `websocket` is an accepted connection, `runner` a WorkerRunner.
const proxy = new WebSocketProxyServer({
  name: "gateway",
  websocket,
  workerName: "worker",
  remoteWorkerName: "voice",
});

proxy.eventHandler("on_client_connected", async (_worker, websocket) => {
  console.log("client connected");
});

await runner.addWorkers(proxy);
```

## Runtimes

Bun, Node, Deno and Cloudflare Workers: the package imports no `node:*` modules. Where the socket
comes from depends on the runtime (see `@pipedog/transport-websocket`).

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
