# @pipedog/gstreamer

`GStreamerPipelineSource` for pipedog: a frame processor that plays a GStreamer pipeline
description (a file, a URL, a test source) and pushes its audio as `OutputAudioRawFrame`s (16-bit
interleaved PCM) and its video as `OutputImageRawFrame`s (RGB). `OutputParams` sets the video
size (1280x720 by default), the audio sample rate and channels, and whether output is synchronized
to the pipeline clock.

A port of Pipecat's `pipecat.processors.gstreamer`. The subpath mirrors upstream:
`@pipedog/gstreamer/pipeline_source`.

## Not ported: the GStreamer binding

Upstream uses the Python `gi` bindings, and GStreamer has no portable JS equivalent. The processor
is written against the small `GstBinding` interface (the `Gst` calls upstream makes: `init`,
`createPipeline`, `parseBinFromDescription`, `makeElement`, `makeAppSink`, `capsFromString`),
and **you must supply an implementation** through the `gst` option. The default binding is a stub
that throws "not ported yet", so constructing the processor without `gst` fails.

## Install

```sh
bun add @pipedog/core @pipedog/gstreamer
```

## Usage

```ts
import { GStreamerPipelineSource, OutputParams } from "@pipedog/gstreamer/pipeline_source";
import type { GstBinding } from "@pipedog/gstreamer/pipeline_source";

declare const myGstBinding: GstBinding; // your adapter over a native GStreamer binding

const source = new GStreamerPipelineSource({
  pipeline: "filesrc location=intro.mp4",
  outParams: new OutputParams({ videoWidth: 1280, videoHeight: 720, audioChannels: 1 }),
  gst: myGstBinding,
});
// new Pipeline([source, transport.output()])
```

The source decodes with `decodebin`; the audio rate defaults to the pipeline's output rate.

## Runtimes

The processor imports only `@pipedog/core`, but it is only as portable as the binding you give it.
GStreamer is native code, so this is for server runtimes with such a binding, not Cloudflare
Workers.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
