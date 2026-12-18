# @pipedog/audio-krisp-viva-filter

[Krisp VIVA](https://krisp.ai) noise reduction for pipedog: `KrispVivaFilter`, a `BaseAudioFilter`
that cleans the transport's input audio with a Krisp `.kef` model. `FilterEnableFrame` switches it
on and off. Optionally, a Krisp TTS detector (`ttsModelPath`, `ttsThreshold`, `ttsDetectionTimeout`)
delays noise reduction until the bot's own speech playback has stopped.

A port of Pipecat's `pipecat.audio.filters.krisp_viva_filter`. Subpaths mirror upstream:
`@pipedog/audio-krisp-viva-filter/krisp_viva_filter`.

## The SDK is not bundled

Upstream calls the native `krisp_audio` module, which has no JavaScript binding here. The filter is
written against the `KrispFilterSdk` interface, and the default throws "not ported yet". Supply a
binding with the `krispAudio` option. The shared SDK lifecycle (`KrispVivaSDKManager` in core) has
its own hook, `setKrispAudioSdk()` from `@pipedog/core/audio/krisp_instance`; install the same
binding there.

The deprecated `KRISP_VIVA_MODEL_PATH` environment variable is not ported; use
`KRISP_VIVA_FILTER_MODEL_PATH`. The model file is checked through `node:fs` when the runtime has it;
pass `fileExists` on other runtimes.

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/audio-krisp-viva-filter
```

## Usage

```ts
import { setKrispAudioSdk } from "@pipedog/core/audio/krisp_instance";
import { KrispVivaFilter } from "@pipedog/audio-krisp-viva-filter/krisp_viva_filter";

setKrispAudioSdk(myKrispBinding);

const filter = new KrispVivaFilter({
  modelPath: "/models/krisp-nc.kef", // or KRISP_VIVA_FILTER_MODEL_PATH
  apiKey: process.env.KRISP_VIVA_API_KEY,
  noiseSuppressionLevel: 100,
  krispAudio: myKrispFilterSdk, // a KrispFilterSdk implementation
});

const transportParams = new TransportParams({ audioInEnabled: true, audioInFilter: filter });
```

The constructor throws if the model path is missing, does not end in `.kef`, or does not exist.
To build the filter only when Krisp is usable, see `@pipedog/audio-krisp-viva-availability`.

## Runtimes

Bun and Node.js, where the Krisp binding is available. It needs a native SDK, so it does not run on
Cloudflare Workers.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
