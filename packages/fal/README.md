# @pipedog/fal

[Fal](https://fal.ai) services for pipedog. Both use `fetch`; no Fal SDK is needed.

- `FalSTTService`: segmented speech-to-text with Fal's Wizper model (`task` `"transcribe"` or
  `"translate"`, `version` default `"3"`). Buffers a speech segment, then sends it as WAV.
- `FalImageGenService`: text-to-image (default model `fal-ai/fast-sdxl`). Yields a
  `URLImageRawFrame` with the downloaded image, or an `ErrorFrame`. Settings are in
  `FalImageGenSettings` (`seed`, `numInferenceSteps`, `imageSize`, `negativePrompt`,
  `guidanceScale`, ...).

A port of Pipecat's `pipecat.services.fal`. Subpaths mirror upstream: `@pipedog/fal/stt`,
`@pipedog/fal/image`.

Differences: the upstream `aiohttp_session` becomes an optional `fetch` option. Upstream decodes the
generated image with Pillow; here PNGs are decoded with `fast-png`, and `decodeImage` can decode other
formats. The deprecated `InputParams`, `params` and `model` options are not ported; use `settings`.

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/fal
```

## Usage

```ts
import { FalImageGenService } from "@pipedog/fal/image";
import { FalSTTService } from "@pipedog/fal/stt";

const stt = new FalSTTService({ apiKey: process.env.FAL_KEY ?? "" });
// new Pipeline([transport.input(), stt, userAggregator, llm, tts, transport.output(), ...])

const imageGen = new FalImageGenService({
  key: process.env.FAL_KEY,
  settings: new FalImageGenService.Settings({ imageSize: "landscape_4_3", numInferenceSteps: 4 }),
});
```

`FalSTTService` throws without a key from `apiKey` or `FAL_KEY`. Run it with a VAD analyzer, since it
transcribes per speech segment.

## Runtimes

Bun, Node.js, Deno and Cloudflare Workers: HTTP goes through `fetch` and image decoding is pure
JavaScript.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
