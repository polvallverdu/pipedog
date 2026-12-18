# @pipedog/audio-aic-quail-vad

Standalone [ai-coustics](https://ai-coustics.com) voice activity detection for pipedog:
`AICQuailVADAnalyzer`, a `VADAnalyzer` that runs a dedicated ai-coustics VAD model and returns its
raw speech probability. The base `VADAnalyzer` state machine does the thresholding with your
`VADParams`, so the SDK's own sensitivity and speech-hold settings are bypassed.

A port of Pipecat's `pipecat.audio.vad.aic_quail_vad`. Subpaths mirror upstream:
`@pipedog/audio-aic-quail-vad/aic_quail_vad`.

## The SDK is not bundled

Upstream calls the native `aic_sdk` Python package, which has no JavaScript equivalent yet. The
analyzer is written against the `AicSdk` interface (`modelFromFile`, `modelDownload`, `createVad`,
`setSdkId`), and the default throws "not ported yet". Pass your own binding as the `sdk` option.
The deprecated `speech_hold_duration`, `minimum_speech_duration` and `sensitivity` parameters are
not ported.

## Install

```sh
bun add @pipedog/core @pipedog/audio-aic-quail-vad
```

The package also imports `@pipedog/asyncio`; install it too.

## Usage

```ts
import { AICQuailVADAnalyzer } from "@pipedog/audio-aic-quail-vad/aic_quail_vad";
import { LLMUserAggregatorParams } from "@pipedog/core/processors/aggregators/llm_response_universal";

const vad = new AICQuailVADAnalyzer({
  licenseKey: process.env.AIC_SDK_LICENSE ?? "",
  sdk: mySdkBinding, // an AicSdk implementation
});
const userParams = new LLMUserAggregatorParams({ vadAnalyzer: vad });
```

`modelId` defaults to `vad-ms-2.1-xxs-16khz`; `modelPath` overrides it. Models download into
`modelDownloadDir` (default `~/.cache/pipecat/aic-models`). The model loads in the constructor.
If `AICFilter` enhances the transport's input, the VAD sees enhanced audio, which the SDK does not
recommend for VAD.

## Runtimes

The package itself is plain TypeScript and imports no `node:*` module. Whether it runs on a runtime
depends on your `AicSdk` binding, which is typically native, so it is not verified on any runtime
and is not for Cloudflare Workers.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
