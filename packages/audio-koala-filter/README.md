# @pipedog/audio-koala-filter

[Picovoice Koala](https://picovoice.ai/platform/koala/) noise suppression for pipedog:
`KoalaFilter`, a `BaseAudioFilter` that buffers input audio to Koala's frame length and denoises it.
`FilterEnableFrame` switches it on and off.

A port of Pipecat's `pipecat.audio.filters.koala_filter`. Subpaths mirror upstream:
`@pipedog/audio-koala-filter/koala_filter`.

## The engine is not bundled

Upstream calls the native `pvkoala` library. Here the engine is injected: the `koala` option is a
factory `(accessKey) => KoalaLike` (`sampleRate`, `frameLength`, `process(Int16Array)`, `reset()`),
which a thin wrapper over `@picovoice/koala-node` or `@picovoice/koala-web` satisfies. The default
factory throws "not ported yet".

## Install

```sh
bun add @pipedog/core @pipedog/audio-koala-filter
```

## Usage

```ts
import { KoalaFilter } from "@pipedog/audio-koala-filter/koala_filter";

const filter = new KoalaFilter({
  accessKey: process.env.PICOVOICE_ACCESS_KEY ?? "",
  koala: (accessKey) => createMyKoalaEngine(accessKey),
});

const transportParams = new TransportParams({ audioInEnabled: true, audioInFilter: filter });
```

The transport's sample rate must equal the engine's `sampleRate`: otherwise `start()` throws and
`filter()` passes audio through unchanged. `stop()` resets the engine.

## Runtimes

The package itself is plain TypeScript and imports no `node:*` module. Whether it runs on a runtime
depends on the Koala engine you inject, so it is not verified on any runtime.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
