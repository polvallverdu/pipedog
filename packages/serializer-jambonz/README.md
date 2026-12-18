# @pipedog/serializer-jambonz

`JambonzFrameSerializer` for pipedog, a port of Pipecat's `pipecat.serializers.jambonz`. It speaks
the WebSocket protocol of jambonz's [`listen` verb](https://docs.jambonz.org/verbs/verbs/listen).
The subpath mirrors upstream: `@pipedog/serializer-jambonz/jambonz`.

Unlike the other telephony serializers, audio has no envelope: it is raw 16-bit little-endian mono
PCM in binary frames, and text frames carry JSON (a preamble first, then events). The sample rate is
read from the preamble rather than configured; `DTMF` (with `passDtmf`) is read from events; an
interruption sends `killAudio`; and on `EndFrame` or `CancelFrame` it sends `disconnect`, which ends
the `listen` verb (so jambonz runs its `actionHook` or hangs up) with no API credentials. Only
`mixType: "mono"` is handled; `stereo` and `mixed` are refused. After the preamble the serializer
exposes `callSid`, `traceId`, `mixType` and `callMeta`.

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/serializer-jambonz @pipedog/transport-websocket
```

## Usage

Point the verb at your WebSocket with three settings stated explicitly. Mismatched rates make
playback run fast or slow:

```json
{
  "verb": "listen",
  "url": "wss://your-bot.example.com/ws",
  "sampleRate": 16000,
  "mixType": "mono",
  "bidirectionalAudio": { "enabled": true, "streaming": true, "sampleRate": 16000 }
}
```

`streaming` defaults to false, in which case jambonz silently ignores the audio sent back.
`bidirectionalAudio.sampleRate` is not reported on the connection: set it equal to `sampleRate`, or
set `audioOutSampleRate` on the serializer's params.

```ts
import { JambonzFrameSerializer } from "@pipedog/serializer-jambonz/jambonz";
import {
  FastAPIWebsocketParams,
  FastAPIWebsocketTransport,
} from "@pipedog/transport-websocket/fastapi";
import { websocketFetchHandler } from "@pipedog/transport-websocket/fetch";

export default websocketFetchHandler(async (websocket) => {
  const serializer = new JambonzFrameSerializer({
    params: new JambonzFrameSerializer.InputParams({ disconnectOnEnd: true }),
  });
  const transport = new FastAPIWebsocketTransport(
    websocket,
    new FastAPIWebsocketParams({
      audioInEnabled: true,
      audioOutEnabled: true,
      addWavHeader: false,
      serializer,
    }),
  );
  // ... a pipeline with transport.input() and transport.output()
});
```

## Runtimes

Bun, Node.js 22+, Deno and Cloudflare Workers: the serializer is pure TypeScript over core.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
