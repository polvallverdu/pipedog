# @pipedog/plivo

Plivo text-to-speech for pipedog, using Plivo's Koyal model.

- `PlivoTTSService`: the Realtime API over a WebSocket, with word timestamps. Each turn is a
  context on a connection the turns share; a new model, voice or language mid-turn starts a new
  context. Text aggregation defaults to `TextAggregationMode.TOKEN`.
- `PlivoHttpTTSService`: the Batch API, one request per sentence.
- `PlivoTTSSettings`: `model` (`koyal-v1`), `voice`, `language`, `speed` (0.7 to 1.2), `volume`
  (0.5 to 2.0), `pronunciationDictionaryId`, `seed`, `continuation` and `textNormalization`.
- `languageToPlivoLanguage()` and `formatPlivoPronunciation()` helpers.

A port of Pipecat's `pipecat.services.plivo`. The subpath mirrors upstream: `@pipedog/plivo/tts`.

Differences from upstream: `PlivoHttpTTSService` takes an optional `fetch` in place of a required
`aiohttp_session`, and its timeout is the one your `fetch` applies. The runtime's `WebSocket` does
not expose the handshake's API ID header or a refusal body, so the "Plivo API ID" debug line and the
body of a refused handshake are logged only with a custom connect.

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/plivo
```

## Usage

```ts
import { PlivoTTSService } from "@pipedog/plivo/tts";

const tts = new PlivoTTSService({
  authId: process.env.PLIVO_AUTH_ID ?? "",
  authToken: process.env.PLIVO_AUTH_TOKEN ?? "",
  sampleRate: 24000,
  settings: new PlivoTTSService.Settings({ speed: 1.1 }),
});
// new Pipeline([transport.input(), stt, userAggregator, llm, tts, transport.output(), ...])
```

For the Batch API use `PlivoHttpTTSService` with the same `authId` and `authToken`.

## Runtimes

Bun, Node.js 22+, Deno and Cloudflare Workers: `WebSocket` and `fetch` only.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
