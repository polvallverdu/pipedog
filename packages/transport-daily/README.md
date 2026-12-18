# @pipedog/transport-daily

Daily for pipedog: a port of Pipecat's `pipecat.transports.daily`. The bot joins a Daily room as a
participant with audio in and out, video in and out (camera, screen share, custom tracks),
transcription and recording, dial-in and dial-out, SIP transfer and DTMF, and app messages.

- `DailyTransport` (with `DailyParams`, `DailyInputTransport`, `DailyOutputTransport`,
  `DailyTransportClient`, `DailyCallbacks`, `WebRTCVADAnalyzer`, the `Daily*Frame` classes).
- `DailyRESTHelper`: create, look up and delete rooms, mint meeting tokens, manage SIP clients
  (`DailyRoomParams`, `DailyRoomProperties`, `DailyMeetingTokenParams`, `DailySIPClientParams`, ...).
  It takes an optional `fetch` in place of upstream's aiohttp session.

Subpaths mirror upstream: `@pipedog/transport-daily/daily`, `/transport`, `/utils`.

## The Daily SDK is not bundled

Upstream drives `daily-python`, a native (Rust) library with WebRTC and virtual audio and video
devices. There is no JavaScript equivalent for a server (`daily-js` needs a browser), so the
transport is ported against the `DailySdk` interface in `@pipedog/transport-daily/daily`, which
mirrors `daily-python`'s API, and the SDK itself is a stub: until you register an implementation
with `setDaily()`, creating a `DailyTransportClient` (and so joining a room) throws "not ported
yet". `DailyRESTHelper` needs no SDK.

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/transport-daily
```

## Usage

```ts
import { setDaily } from "@pipedog/transport-daily/daily";
import { DailyParams, DailyTransport } from "@pipedog/transport-daily/transport";
import { DailyRESTHelper, DailyRoomParams } from "@pipedog/transport-daily/utils";

setDaily(myDailySdk); // an implementation of the DailySdk interface (Daily, CallClient, ...)

const rest = new DailyRESTHelper({ dailyApiKey: process.env.DAILY_API_KEY ?? "" });
const room = await rest.createRoom(new DailyRoomParams());
const token = await rest.getToken(room.url);

const transport = new DailyTransport({
  roomUrl: room.url,
  token,
  botName: "bot",
  params: new DailyParams({ audioInEnabled: true, audioOutEnabled: true }),
});
transport.eventHandler("on_first_participant_joined", async (_transport, participant) => {
  // ...
});
// new Pipeline([transport.input(), stt, ..., tts, transport.output()])
```

## Runtimes

Importing the package works everywhere: it imports no `node:*` modules, and `DailyRESTHelper` uses
`fetch`. `DailyTransport` runs wherever the `DailySdk` implementation you register does. A native
binding rules out Cloudflare Workers.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
