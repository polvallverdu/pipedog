# @pipedog/transport-vonage

Vonage Video for pipedog: a port of Pipecat's `pipecat.transports.vonage`.
`VonageVideoConnectorTransport` connects the bot to a Vonage Video session as a publisher and
subscriber, with audio in and out (individual per-participant audio, the session's mix, or both:
`audioInFrameSource`), video in, captions in, and subscription control (`subscribeToStream()`).
Events: `on_joined`, `on_left`, `on_error`, `on_client_connected`, `on_client_disconnected`,
`on_first_participant_joined`, `on_participant_joined`, `on_participant_left`.

Also exported: `VonageVideoConnectorTransportParams`, `SubscribeSettings`, `AudioInFrameSource`,
`VonageClient`, `VonageException`, the input and output transports, and the audio and image helpers
in `utils`. Subpaths mirror upstream: `@pipedog/transport-vonage/video_connector`, `/client`, `/utils`.

## The Vonage SDK is not bundled

Upstream drives `vonage_video_connector`, Vonage's native Python SDK, which has no JavaScript
counterpart. Its surface is described as the `VonageVideoClientLike` interface, and the SDK itself
is a stub: until you provide a client with `setVonageVideoSdk()`, connecting throws "not ported
yet". Upstream's SDK threads are gone: the SDK's callbacks are queued directly.

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/transport-vonage
```

## Usage

```ts
import { setVonageVideoSdk } from "@pipedog/transport-vonage/client";
import {
  VonageVideoConnectorTransport,
  VonageVideoConnectorTransportParams,
} from "@pipedog/transport-vonage/video_connector";

setVonageVideoSdk(() => myVonageClient); // returns a VonageVideoClientLike

const transport = new VonageVideoConnectorTransport(
  process.env.VONAGE_APPLICATION_ID ?? "",
  sessionId,
  token,
  new VonageVideoConnectorTransportParams({ audioInEnabled: true, audioOutEnabled: true }),
);
transport.eventHandler("on_client_connected", async (_transport, client) => {
  // ...
});
// new Pipeline([transport.input(), stt, ..., tts, transport.output()])
```

## Runtimes

The package imports no `node:*` modules, but it needs a `VonageVideoClientLike` implementation,
which today means a native SDK binding. It is not Workers-compatible unless your SDK is.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
