# @pipedog/audio-aic-filter

[ai-coustics](https://ai-coustics.com) speech enhancement for pipedog:

- `AICFilter`: a `BaseAudioFilter` that enhances the transport's input audio in real time with the
  AIC SDK. It buffers audio to the model's block size and honors `FilterEnableFrame`.
  `setPreProcessTap()` hands it the audio before enhancement, which `AICTytoObserver` uses.
- `AICModelManager`: a reference-counted cache of loaded models, shared by every filter that uses
  the same model path or model id.
- The SDK interfaces (`AicSdk`, `AicModel`, `AicProcessor`) that a binding implements.

A port of Pipecat's `pipecat.audio.filters.aic_filter`. Subpaths mirror upstream:
`@pipedog/audio-aic-filter/aic_filter`.

## The SDK is not bundled

Upstream calls the native `aic_sdk` Python package, which has no JavaScript equivalent yet. The filter
is written against the `AicSdk` interface, and the default (`notPortedSdk`) throws "not ported yet".
Supply your own binding with the `sdk` option, or set `AICModelManager.sdk` once.

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/audio-aic-filter
```

## Usage

```ts
import { AICFilter } from "@pipedog/audio-aic-filter/aic_filter";

const filter = new AICFilter({
  licenseKey: process.env.AIC_SDK_LICENSE ?? "",
  modelId: "quail-vf-2.3-l-16khz", // or modelPath: "/models/quail.aicmodel"
  enhancementLevel: 0.8,
  sdk: mySdkBinding, // an AicSdk implementation
});

const transportParams = new TransportParams({ audioInEnabled: true, audioInFilter: filter });
```

Either `modelId` (downloaded into `modelDownloadDir`, default `~/.cache/pipecat/aic-models`) or
`modelPath` is required, and `enhancementLevel` must be between 0 and 1. If the processor cannot be
created (for example, a rejected license key), `start()` throws and `filter()` passes audio through
unchanged.

## Runtimes

The package itself is plain TypeScript and imports no `node:*` module. Whether it runs on a runtime
depends on your `AicSdk` binding, which is typically native, so it is not verified on any runtime and
is not for Cloudflare Workers.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
