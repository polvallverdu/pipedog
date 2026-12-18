# @pipedog/aic-tyto-observer

Audio quality analysis for pipedog with the [ai-coustics](https://ai-coustics.com) Tyto model:

- `AICTytoObserver`: scores the user's audio in 5 second windows during a call and, when the call
  ends, combines the windows into one summary. Events: `on_analysis_result` (an
  `AICAudioQualityScores` and the seconds of user audio received) and `on_call_summary` (an
  `AICAudioQualitySummary`, not emitted when no window was analyzed).
- `AICAudioQualityScores` and `AICAudioQualitySummary`: `riskScore`, `noise`, `speakerReverb`,
  `speakerLoudness`, `interferingSpeech`, `packetLoss` and `codecDegradation`, each 0.0 to 1.0.

A port of Pipecat's `pipecat.observers.aic_tyto_observer`. Subpaths mirror upstream:
`@pipedog/aic-tyto-observer/aic_tyto_observer`.

## The SDK is not bundled

Upstream calls the native `aic_sdk` Python package, which has no JavaScript equivalent yet. The
analyzer and collector are declared as the `TytoSdk` interface, and the default (`notPortedTytoSdk`)
throws "not ported yet". Pass your own binding as the `sdk` option. Models are loaded with
`AICModelManager` from `@pipedog/audio-aic-filter`, so set `AICModelManager.sdk` too.

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/audio-aic-filter @pipedog/aic-tyto-observer
```

## Usage

```ts
import { AICFilter } from "@pipedog/audio-aic-filter/aic_filter";
import { AICTytoObserver } from "@pipedog/aic-tyto-observer/aic_tyto_observer";
import { PipelineWorker } from "@pipedog/core/pipeline/worker";

const licenseKey = process.env.AIC_SDK_LICENSE ?? "";
const aicFilter = new AICFilter({ licenseKey, modelId: "quail-vf-2.3-l-16khz", sdk: mySdk });
const tyto = new AICTytoObserver({ licenseKey, audioFilter: aicFilter, sdk: myTytoSdk });

tyto.addEventHandler("on_call_summary", async (_observer, summary) => {
  console.log(`Mean risk score: ${summary.mean.riskScore}`);
});

const worker = new PipelineWorker(pipeline, { observers: [tyto] });
```

Tyto must score the audio before enhancement. When an `AICFilter` is the transport's
`audioInFilter`, pass it as `audioFilter`: the filter then feeds the observer each block before it
enhances it. Without a filter the observer analyzes the `InputAudioRawFrame`s from the input
transport. `modelId` defaults to `tyto-1.2-l-16khz`; `degradedThreshold` (default 0.3) sets the
`riskScore` at which the summary counts a window as degraded.

## Runtimes

The package itself is plain TypeScript and imports no `node:*` module. Whether it runs on a runtime
depends on your SDK binding, which is typically native, so it is not verified on any runtime and is
not for Cloudflare Workers.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
