# @pipedog/audio-krisp-viva-vad

[Krisp VIVA](https://krisp.ai) voice activity detection for pipedog: `KrispVivaVadAnalyzer`, a
`VADAnalyzer` that runs a Krisp `.kef` VAD model. It supports 8, 16, 32, 44.1 and 48 kHz audio.

A port of Pipecat's `pipecat.audio.vad.krisp_viva_vad`. Subpaths mirror upstream:
`@pipedog/audio-krisp-viva-vad/krisp_viva_vad`.

## The SDK is not bundled

Upstream calls the native `krisp_audio` module (`VadFloat.create`), which has no JavaScript binding
here. Pass a `KrispVadSdk` as the `sdk` option, or install one for all analyzers with
`setKrispVadSdk()`; the default throws "not ported yet" when a session is created. The shared SDK
lifecycle is core's `KrispVivaSDKManager`, so also install the base binding with
`setKrispAudioSdk()` from `@pipedog/core/audio/krisp_instance`.

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/audio-krisp-viva-vad
```

## Usage

```ts
import { setKrispAudioSdk } from "@pipedog/core/audio/krisp_instance";
import { KrispVivaVadAnalyzer } from "@pipedog/audio-krisp-viva-vad/krisp_viva_vad";
import { LLMUserAggregatorParams } from "@pipedog/core/processors/aggregators/llm_response_universal";

setKrispAudioSdk(myKrispBinding);

const vad = new KrispVivaVadAnalyzer({
  modelPath: "/models/krisp-vad.kef", // or KRISP_VIVA_VAD_MODEL_PATH
  frameDuration: 10,
  sdk: myKrispVadSdk,
});
const userParams = new LLMUserAggregatorParams({ vadAnalyzer: vad });
```

The constructor throws if the model path is missing, does not end in `.kef`, or does not exist. The
file check uses `node:fs` when the runtime has it, and is skipped otherwise (or pass `fileExists`).

## Runtimes

Needs a native Krisp binding, so it is not verified on any runtime and is not for Cloudflare Workers.
The package itself imports no `node:*` module.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
