# @pipedog/tavus

Tavus avatar video for pipedog: `TavusVideoService` proxies the bot's speech to a Tavus replica
and receives the replica's audio and video, which flow on through the pipeline. It starts a Tavus
conversation and joins its Daily room (through `@pipedog/transport-tavus`), so the pipeline's own
user transport stays separate: the Tavus room holds the avatar and the bot, the user's room holds
the bot and the user. The replica speaks the bot's voice (`TTSAudioRawFrame` or
`SpeechOutputAudioRawFrame`); `personaId` defaults to `"pipecat0"`.

A port of Pipecat's `pipecat.services.tavus`. The subpath mirrors upstream: `@pipedog/tavus/video`.

The Daily client underneath is the seam in `@pipedog/transport-daily`: Daily's native SDK
(`daily-python`) has no JavaScript equivalent, so you must provide one with `setDaily()` before
the service can join a room (see that package). Upstream's aiohttp `session` is replaced by an
optional `fetch`.

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/transport-tavus @pipedog/tavus
```

## Usage

```ts
import { TavusVideoService } from "@pipedog/tavus/video";

const tavus = new TavusVideoService({
  apiKey: process.env.TAVUS_API_KEY ?? "",
  replicaId: process.env.TAVUS_REPLICA_ID ?? "",
});
// new Pipeline([transport.input(), stt, userAggregator, llm, tts, tavus, transport.output(), assistantAggregator])
```

## Runtimes

Needs a Daily client implementation supplied through `setDaily()` (see
`@pipedog/transport-daily`). The package itself imports no `node:*` modules, but it is not usable on
a runtime where your Daily binding is not (a native binding rules out Workers). HTTP uses `fetch`.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
