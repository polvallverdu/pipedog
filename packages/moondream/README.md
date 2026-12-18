# @pipedog/moondream

Moondream vision for pipedog: `MoondreamService`, a `VisionService` that answers a question about a
`UserImageRawFrame` with the [Moondream](https://moondream.ai) vision-language model, pushing
`VisionFullResponseStartFrame`, `VisionTextFrame` and `VisionFullResponseEndFrame`. The model
defaults to `vikhyatk/moondream2` at revision `2025-06-21`; `MoondreamSettings` holds the model.

A port of Pipecat's `pipecat.services.moondream`. The subpath mirrors upstream:
`@pipedog/moondream/vision`.

## Not ported: model inference

Upstream runs the model in-process with PyTorch and Hugging Face `transformers`, which have no JS
equivalent. `detectDevice()` and `loadModel()` are stubs that throw "not ported yet". You must
supply the model: pass `modelLoader` (a function returning a `MoondreamModel`, anything with
`encodeImage(image)` and `query(embeds, text)` returning `{ answer }`). Without it the constructor
throws. `useCpu: true` skips device detection; otherwise pass `deviceDetector` too.

## Install

```sh
bun add @pipedog/core @pipedog/moondream
```

## Usage

```ts
import { MoondreamService } from "@pipedog/moondream/vision";
import type { MoondreamModel } from "@pipedog/moondream/vision";

declare const myMoondream: MoondreamModel; // e.g. a client for a Moondream server you run

const vision = new MoondreamService({
  useCpu: true,
  modelLoader: () => myMoondream,
});
// new Pipeline([transport.input(), vision, ...])
```

## Runtimes

The service imports only `@pipedog/core`; where it runs depends on the model you supply. No runtime
is declared for the package.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
