# @pipedog/transport-moq

MOQ (Media over QUIC) for pipedog: a port of Pipecat's `pipecat.transports.moq`. `MOQTransport`
gives the bot bidirectional audio (Opus) and RTVI messages over a MoQ relay, or serves direct
sessions itself (`serve` mode). Each participant publishes an audio track and an RTVI JSON
transcript track under `<namespace>/<participantId>` and subscribes to its peer's. The client
redials after a dropped session and tells a peer that left from one that is briefly missing
(`connectionTimeout`). Events: `on_connected`, `on_disconnected`, `on_client_connected`,
`on_client_disconnected`, `on_track_subscribed`, `on_error`.

Also exported: `MOQParams`, `MOQTransportClient`, `MOQInputTransport`, `MOQOutputTransport`,
`MOQCallbacks`, `MOQTrack`, and the binding types (`MoqBinding` and the `Moq*` interfaces).
The subpath mirrors upstream: `@pipedog/transport-moq/transport`.

## The moq-rs binding is not bundled

Upstream uses `moq`, a UniFFI binding of moq-rs, for the QUIC session, discovery, subscriptions
and Opus encode and decode. There is no JavaScript equivalent with the same surface, so the
surface the transport uses is declared as the `MoqBinding` interface and everything else is
ported. Register an implementation with `setMoqBinding()`, or pass it as the `moq` option;
without one, constructing a transport throws "not ported yet". The deprecated `MOQParams.serve_bind`
and the legacy `(transport)`-only connect and disconnect handler form are not ported.

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/transport-moq
```

## Usage

```ts
import { MOQParams, MOQTransport, setMoqBinding } from "@pipedog/transport-moq/transport";

setMoqBinding(myMoqBinding); // an implementation of the MoqBinding interface

const transport = new MOQTransport(
  new MOQParams({ audioInEnabled: true, audioOutEnabled: true, namespace: "my-room" }),
  { host: "localhost", port: 4080 }, // or set `relayUrl` in the params
);
transport.eventHandler("on_client_connected", async (_transport, client) => {
  // client is { id: peerId }
});
// new Pipeline([transport.input(), stt, ..., tts, transport.output()])
```

## Runtimes

The package imports no `node:*` modules, but it needs a `MoqBinding` implementation, which today
means a native one. It is not Workers-compatible unless your binding is.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
