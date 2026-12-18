# @pipedog/transport-sip

SIP for pipedog: a port of Pipecat's `pipecat.transports.sip`. `SIPTransport` makes a pipeline a SIP
endpoint: it registers to a SIP server (or runs registration-less against a trunk), answers and
places calls, and exchanges audio, VP8 video and DTMF with the pipeline. Its events and methods
follow `DailyTransport`'s dial-in and dial-out surface (`on_dialin_*`, `on_dialout_*`,
`on_dtmf_event`, `startDialout`, `sendDtmf`, `sipRefer`), plus SIP-only ones (`on_sip_info`,
`sipAttendedTransfer`, `setHangupHeaders`); methods return an error string or null and never throw.

- `SIPConnection`: the account and stack settings (user, domain, password, transport, registrar,
  codecs, DTMF mode, jitter buffer, `mediaEncryption`); you build it and pass it to the transport.
- `SIPParams`: `autoAnswer` and `trunk`. `SIPMediaEncryption` (`NONE`, `SRTP`).
- `SIPTransport`, `SIPInputTransport`, `SIPOutputTransport`.

Subpaths mirror upstream: `@pipedog/transport-sip/transport`, `/connection`, `/baresip`,
`/media_encryption`.

`sipCallTransfer` is rejected with an error (Daily's version re-anchors the call in its cloud;
only REFER-based `sipRefer` and `sipAttendedTransfer` exist, and they need a PBX or registrar,
not a carrier PSTN trunk). Video is converted from and to I420 in plain TypeScript instead of
OpenCV.

## The baresip binding is not ported

Upstream sits on `baresip` (baresip-python), a native SIP and RTP stack. There is no JavaScript
equivalent, so `@pipedog/transport-sip/baresip` holds the binding's interface and two stubs,
`Runtime.start()` and `UserAgent.create()`, which throw "not ported yet" (`NotPortedYetError`).
`SIPConnection` and `SIPTransport` are a complete port above it: a real backend replaces the two
stubs (or that module) without touching them. Until then `connection.connect()` fails, so the
transport cannot place or receive calls.

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/transport-sip
```

## Usage

```ts
import { SIPConnection } from "@pipedog/transport-sip/connection";
import { SIPParams, SIPTransport } from "@pipedog/transport-sip/transport";

const connection = new SIPConnection({ user: "1001", domain: "example.com", password: "..." });
const transport = new SIPTransport(
  connection,
  new SIPParams({ audioInEnabled: true, audioOutEnabled: true }),
);
transport.eventHandler("on_client_connected", async (_transport, participant) => {
  // ...
});
// new Pipeline([transport.input(), stt, ..., tts, transport.output()])
```

## Runtimes

The package imports no `node:*` modules, but a working SIP stack needs a native baresip backend,
which does not exist yet. Cloudflare Workers can't host one.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
