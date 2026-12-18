# @pipedog/s3

`S3RecordingStorage` for pipedog: stores `AudioBufferProcessor` recordings as WAV files in an S3
bucket. Audio is uploaded as the call runs in 5 MiB parts of an S3 multipart upload, so the process
holds about 10 MiB of a recording at most; the first part, which carries the WAV header, is
uploaded last once the size is known, and a recording under 5 MiB goes up in one request. It also
works with S3-compatible services through `endpointUrl`.

A port of Pipecat's `pipecat.audio.recording.s3`. The subpath mirrors upstream:
`@pipedog/s3/s3`.

Difference from upstream: there is no aiobotocore. The storage talks to the S3 REST API with
SigV4-signed `fetch` (path-style URLs) through `@pipedog/aws`. There is no botocore credential
chain: keys come from the options, the `AWS_*` environment variables, or `credentialsProvider`
(called for every request). The checksum settings upstream passes to botocore have no counterpart.
Credentials need `s3:PutObject` and `s3:AbortMultipartUpload` on the bucket.

If the process stops mid-recording its uploaded parts stay in the bucket without forming a file; add
a bucket lifecycle rule that aborts incomplete multipart uploads. A WAV holds at most 4 GiB of audio
(about 9 hours at 16 kHz stereo). Give each `AudioBufferProcessor` its own instance.

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/aws @pipedog/s3
```

## Usage

```ts
import { AudioBufferProcessor } from "@pipedog/core/processors/audio/audio_buffer_processor";
import { S3RecordingStorage } from "@pipedog/s3/s3";

const storage = new S3RecordingStorage({
  bucket: "my-recordings",
  region: "eu-west-1", // defaults to AWS_REGION, then us-east-1
  key: "calls/{start_time}-{recording_id}.wav", // the default is "recordings/{start_time}-{recording_id}.wav"
});
storage.addEventHandler("on_recording_stored", (_storage, location) => {
  console.log("stored", location);
});

const recorder = new AudioBufferProcessor({ numChannels: 2, storage });
// new Pipeline([transport.input(), ..., transport.output(), recorder])
```

## Runtimes

Bun, Node.js 22+, Deno and Cloudflare Workers: SigV4 signing and `fetch` only.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
