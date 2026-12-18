# @pipedog/model

Pipecat's Tone and Voice Reader ONNX models for pipedog, run locally on the CPU through
`@pipedog/onnx` (with `@huggingface/tokenizers`, pure JS).

- `PipecatToneReaderModel`: reads a turn of text (and the turn before it) and returns its
  `emotion`, `move`, `sarcasm` and `backchannel` tags. `tag(text, previous)`.
- `PipecatVoiceReaderModel`: reads a clip of speech (16-bit mono PCM at 16 kHz, the last 8 seconds)
  and returns a value per output, with `tone` as the probability of each tone. `read(audio)`.
  `base` and `tiny` variants.
- `PipecatToneTaggerModel` (`@pipedog/model/tone_tagger/model`): labels each sentence of a bot
  reply, given a `TurnContext`. `tag(turn, earlier, sentence)`. `17m` and `32m` sizes.

A port of Pipecat's `pipecat.classifiers.tone.model`, `pipecat.classifiers.voice.model` and
`pipecat.expressive.processors.tone_tagger.model`. Subpaths: `@pipedog/model/model` (the reader
models) and `/tone_tagger/model`.

Differences from upstream: loading is async, so use `load(modelDir, options)` or
`download(options)` in place of the constructor, and `tag()` / `read()` return Promises.
`download()` fetches the model's files from Hugging Face (`$HF_ENDPOINT` or
`https://huggingface.co`) the first time into `~/.cache/pipedog/`.

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/onnx @pipedog/model
```

`@pipedog/onnx` needs an ONNX Runtime, an optional peer: add `onnxruntime-node` (or
`onnxruntime-web`).

## Usage

```ts
import { PipecatToneReaderModel, PipecatVoiceReaderModel } from "@pipedog/model/model";

const tone = await PipecatToneReaderModel.download({ precision: "fp16" });
const tags = await tone.tag("Sure, that sounds great.", "Can you do Friday?");
console.log(tags.emotion.label, tags.move.label, tags.sarcasm.sarcastic);

const voice = await PipecatVoiceReaderModel.download({ variant: "tiny", precision: "int8" });
const values = await voice.read(pcm16kMono); // Uint8Array of 16-bit mono PCM at 16 kHz
console.log(values.tone);
```

## Runtimes

Bun and Node.js (through `onnxruntime-node` or `onnxruntime-web`). Not verified on Deno or
Cloudflare Workers.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
