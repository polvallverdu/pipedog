# @pipedog/simli

[Simli](https://www.simli.com) avatar video for pipedog: `SimliVideoService`, which sends the bot's
voice (`TTSAudioRawFrame`, or `SpeechOutputAudioRawFrame` from a streaming speech-to-speech
service) to Simli and pushes the avatar's video (`OutputImageRawFrame`) and voice back in sync, in
place of the bot's audio. Audio is resampled to Simli's 16 kHz mono, and an interruption clears
Simli's buffer.

Also: `SimliFraming` and `SimliCamera` (Trinity-2 video size, avatar position, camera, background
and foreground; `SimliVideoService.Framing` / `.Camera`), and `SimliVideoSettings`.

A port of Pipecat's `pipecat.services.simli`. Import from the subpath `@pipedog/simli/video`: the
package root (`@pipedog/simli`) exports nothing.

## Not ported: the Simli client

The Simli SDK is Python-only (aiortc based). `SimliVideoService` is written against the
`SimliClientLike` interface (`start`, `stop`, `sendSilence`, `send`, `clearBuffer`,
`getAudioStreamIterator`, `getVideoStreamIterator("rgb24")`) and **you must supply an
implementation** with `simliClient` (or `createClient`, which gets the API key, session config and
URL). The default `createSimliClient` throws "not ported yet", so the constructor fails without
one. The deprecated `params` and `isTrinityAvatar` options are not ported.

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/simli
```

## Usage

```ts
import { SimliVideoService } from "@pipedog/simli/video";
import type { SimliClientLike } from "@pipedog/simli/video";

declare const mySimliClient: SimliClientLike; // your implementation of the Simli session

const avatar = new SimliVideoService({
  apiKey: process.env.SIMLI_API_KEY ?? "",
  faceId: "your-face-id", // "faceId/emotionId" picks a Trinity emotion
  maxSessionLength: 600,
  maxIdleTime: 30,
  framing: new SimliVideoService.Framing({ streamingWidth: 1366, streamingHeight: 768 }),
  simliClient: mySimliClient,
});
// new Pipeline([transport.input(), stt, userAggregator, llm, tts, avatar, transport.output(), ...])
```

## Runtimes

Bun, Node.js 22+ and Deno, as declared by the package. The service itself imports only
`@pipedog/core` and `@pipedog/asyncio`; where it runs also depends on your `SimliClientLike`.
Cloudflare Workers is not declared.

## Links

- Docs: [Simli](https://pipedog.polv.dev/docs/services/video/simli/)
- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
