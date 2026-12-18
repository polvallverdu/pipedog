# @pipedog/transport-tavus

Tavus for pipedog: a port of Pipecat's `pipecat.transports.tavus`. `TavusTransport` starts a Tavus
conversation through `TavusApi` and joins its Daily room, so the bot, the Tavus avatar and the user
share one room. Bot audio is sent to the replica as `conversation.echo` app messages (`personaId`
defaults to `"pipecat0"`, which makes Tavus use the bot's TTS voice). Events: `on_connected`,
`on_client_connected`, `on_client_disconnected`.

Also exported: `TavusParams` (a `DailyParams` with `audioOutSkipPacing`, on by default),
`TavusTransportClient`, `TavusInputTransport`, `TavusOutputTransport`, `TavusCallbacks`, `TavusApi`,
`TavusEmotion`, `tavusPolicyWarning`. For the avatar as a pipeline service in a separate user room,
see `@pipedog/tavus`.

The subpath mirrors upstream: `@pipedog/transport-tavus/transport`. Upstream's aiohttp session is
replaced by an optional `fetch`; the deprecated `audio_out_faster_than_realtime` param is not ported.
For development, the `TAVUS_SAMPLE_ROOM_URL` environment variable makes `TavusApi` skip the Tavus API and use that room.

It runs on `@pipedog/transport-daily`, whose native Daily SDK is not bundled: you must provide one
with `setDaily()` before the transport can join a room (see that package).

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/transport-daily @pipedog/transport-tavus
```

## Usage

```ts
import { TavusParams, TavusTransport } from "@pipedog/transport-tavus/transport";

const transport = new TavusTransport({
  botName: "bot",
  apiKey: process.env.TAVUS_API_KEY ?? "",
  replicaId: process.env.TAVUS_REPLICA_ID ?? "",
  params: new TavusParams(),
});
transport.eventHandler("on_client_connected", async (_transport, participant) => {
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
