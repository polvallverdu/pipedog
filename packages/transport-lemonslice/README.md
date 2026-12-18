# @pipedog/transport-lemonslice

LemonSlice avatars for pipedog: a port of Pipecat's `pipecat.transports.lemonslice`.
`LemonSliceTransport` creates a LemonSlice session through `LemonSliceApi` and joins the Daily room
it returns, so the bot, the avatar and the user share one room. The bot's audio goes to the avatar
and the avatar's video comes back. `LemonSliceNewSessionRequest` describes the session; give exactly
one of `agentId`, `agentImageUrl` or `agentImage` (PNG bytes). Events: `on_client_connected`,
`on_client_disconnected`, `on_avatar_connected`, `on_avatar_disconnected`.

Also exported: `LemonSliceParams` (a `DailyParams`), `LemonSliceTransportClient`,
`LemonSliceInputTransport`, `LemonSliceOutputTransport`, `LemonSliceCallbacks`.

Subpaths mirror upstream: `@pipedog/transport-lemonslice/api`, `/transport`. Upstream's aiohttp
session is replaced by a `fetch` function (`session`); unknown request fields go in `extra`.

It runs on `@pipedog/transport-daily`, whose native Daily SDK is not bundled: you must provide one
with `setDaily()` before the transport can join a room (see that package).

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/transport-daily @pipedog/transport-lemonslice
```

## Usage

```ts
import {
  LemonSliceNewSessionRequest,
  LemonSliceParams,
  LemonSliceTransport,
} from "@pipedog/transport-lemonslice/transport";

const transport = new LemonSliceTransport({
  botName: "bot",
  apiKey: process.env.LEMONSLICE_API_KEY ?? "",
  sessionRequest: new LemonSliceNewSessionRequest({ agentId: "agent_..." }),
  params: new LemonSliceParams(),
});
transport.eventHandler("on_avatar_connected", async (_transport, participant) => {
  // ...
});
// new Pipeline([transport.input(), stt, ..., tts, transport.output()])
```

## Runtimes

Needs a Daily client implementation supplied through `setDaily()`. The package imports no
`node:*` modules, but it is only as portable as your Daily binding (a native binding rules out
Cloudflare Workers). HTTP uses `fetch`.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
