# @pipedog/audio-krisp-viva-availability

Optional Krisp noise reduction for pipedog. It imports without the Krisp SDK, so a bot can ask
whether Krisp is usable, or build a `KrispVivaFilter` only when it is, and run without one otherwise:

- `isKrispVivaFilterAvailable(modelPath?)`: true when a Krisp SDK binding is installed
  (`setKrispAudioSdk()`) and a `.kef` model file exists at `modelPath` or at
  `KRISP_VIVA_FILTER_MODEL_PATH`.
- `krispVivaFilterIfAvailable(options?)`: a `KrispVivaFilter` (options are its
  `KrispVivaFilterOptions`), or `null` after logging why not. A model or configuration Krisp rejects
  logs a warning and also returns `null`.

A port of Pipecat's `pipecat.audio.filters.krisp_viva_availability`. Subpaths mirror upstream:
`@pipedog/audio-krisp-viva-availability/krisp_viva_availability`.

The Krisp SDK itself is not ported: install a binding with `setKrispAudioSdk()` from
`@pipedog/core/audio/krisp_instance`, and pass the filter's `krispAudio` option through the options.
The deprecated `KRISP_VIVA_MODEL_PATH` fallback is not ported. The license is checked by the SDK when the
filter starts.

## Install

```sh
bun add @pipedog/core @pipedog/audio-krisp-viva-filter @pipedog/audio-krisp-viva-availability
```

The package also imports `@pipedog/asyncio`; install it too.

## Usage

```ts
import { krispVivaFilterIfAvailable } from "@pipedog/audio-krisp-viva-availability/krisp_viva_availability";

const transportParams = new TransportParams({
  audioInEnabled: true,
  audioInFilter: (await krispVivaFilterIfAvailable({ krispAudio: myKrispFilterSdk })) ?? undefined,
});
```

## Runtimes

Bun, Node.js and Deno read the model file through `node:fs` (via `process.getBuiltinModule`). Where there
is no filesystem, or no Krisp binding, the filter is reported as unavailable (`false`/`null`) rather
than throwing; pass `fileExists` to check files another way. The filter itself needs a native SDK,
so a working Krisp setup is not available on Cloudflare Workers.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
