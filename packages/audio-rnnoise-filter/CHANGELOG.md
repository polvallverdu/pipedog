# @pipedog/audio-rnnoise-filter

## 0.12.0

### Minor Changes

- [#118](https://github.com/polvallverdu/pipedog/pull/118) [`0f2f573`](https://github.com/polvallverdu/pipedog/commit/0f2f573b3579640f8b4918df93bf07c896af4d98) Thanks [@polvallverdu](https://github.com/polvallverdu)! - Ported to upstream Pipecat 595cbf52 (2026-12-17, after 1.18.0): the upstream changes since
  8c3558bd in core and every provider, transport and tool package, with their tests. Breaking, as
  upstream:
  
  - `FrameSerializer.serialize()` returns a list of payloads and `deserialize()` a list of frames
    (empty when there is nothing to send or nothing was decoded), in place of a value or `null`.
  - `BaseOutputTransport` writes through a single `writeFrame(frame)`. The deprecated
    `writeAudioFrame`, `writeVideoFrame`, `sendMessage`, `writeTransportFrame` and `writeDtmf`
    overrides are gone, and `audioOutWriteTimeoutSecs` is now `writeTimeoutSecs`.
  - Resampling: `createFileResampler()` / `createStreamResampler()` return windowed-sinc resamplers,
    in pure TypeScript on every runtime. `SOXRAudioResampler` and `SOXRStreamAudioResampler` are
    removed, the G.711 helpers moved from `audio/utils` to `audio/g711`, and `RNNoiseFilter`'s
    `resamplerQuality` is gone. `RNNoiseFilter.start()` now throws if RNNoise fails to load.
  - `PipelineWorker` adds an `RTVIProcessor` by default (`enableRtvi: false` turns it off).
  - Other deprecated APIs dropped upstream are removed: `recommendedUserTurnStrategies` (use
    `eagerUserTurnStrategies()`), `turns/user_turn_completion_mixin` (now `turns/user_turn_completion`),
    Speechmatics `speakerActiveFormat` (`speakerFormat`), Gladia `region` (`url`), Vonage
    `vonageSampleRate` (`audioInSampleRate` / `audioOutSampleRate`), and the classifiers' `images`
    (`inputs`).
  - New defaults follow upstream, among them Novita, SambaNova, Sarvam, AssemblyAI, Gemini Live STT
    and Gemini TTS models.
  - `pipedog init` writes `AGENTS.md` (no `CLAUDE.md`), asks fewer questions, and enables evals by
    default.
  - Mistral's TTS expression adapter moved to `@pipedog/mistral/mistral_tts_adapter`.

### Patch Changes

- Updated dependencies [[`ca1bcf4`](https://github.com/polvallverdu/pipedog/commit/ca1bcf4e0fea10bfb5b3a0637c50612a47130006), [`0f2f573`](https://github.com/polvallverdu/pipedog/commit/0f2f573b3579640f8b4918df93bf07c896af4d98)]:
  - @pipedog/core@0.12.0
  - @pipedog/asyncio@0.12.0

## 0.11.0

### Patch Changes

- Updated dependencies [[`96b2e45`](https://github.com/polvallverdu/pipedog/commit/96b2e4550f18d47a683ea635c33db458b0acb5dd), [`c23ef57`](https://github.com/polvallverdu/pipedog/commit/c23ef572ea1dd9c8a1ac81a83bf6337df7e1c191), [`c23ef57`](https://github.com/polvallverdu/pipedog/commit/c23ef572ea1dd9c8a1ac81a83bf6337df7e1c191), [`5ef8dd8`](https://github.com/polvallverdu/pipedog/commit/5ef8dd8e7d72903e690f43b3ed9dcee09e78c937), [`bddb1c5`](https://github.com/polvallverdu/pipedog/commit/bddb1c568cfd5b0e9818bc19538b73d5fc83cd40), [`a25889f`](https://github.com/polvallverdu/pipedog/commit/a25889fdb51beffacee1e5e26404dafad662b7d2), [`f57c63e`](https://github.com/polvallverdu/pipedog/commit/f57c63e8b670789bb15574e4ebe3a4ede1eb61c8), [`c23ef57`](https://github.com/polvallverdu/pipedog/commit/c23ef572ea1dd9c8a1ac81a83bf6337df7e1c191)]:
  - @pipedog/core@0.11.0
  - @pipedog/asyncio@0.11.0

## 0.10.0

### Patch Changes

- Updated dependencies [[`1840a07`](https://github.com/polvallverdu/pipedog/commit/1840a07cff7db6baaab583286f94c1368eba2c3e), [`1840a07`](https://github.com/polvallverdu/pipedog/commit/1840a07cff7db6baaab583286f94c1368eba2c3e)]:
  - @pipedog/core@0.10.0
  - @pipedog/asyncio@0.10.0

## 0.9.0

### Patch Changes

- Updated dependencies [[`72c00c8`](https://github.com/polvallverdu/pipedog/commit/72c00c876904bd26adb007678179f35e57822557), [`f7dc044`](https://github.com/polvallverdu/pipedog/commit/f7dc044b41e91f3d7d504fb0ae43a7af7fc0ac7d)]:
  - @pipedog/core@0.9.0
  - @pipedog/asyncio@0.9.0

## 0.8.0

### Patch Changes

- [#69](https://github.com/polvallverdu/pipedog/pull/69) [`d6e6f45`](https://github.com/polvallverdu/pipedog/commit/d6e6f45c41c7a0aff8f8bdf551f43a8222dc90a8) Thanks [@polvallverdu](https://github.com/polvallverdu)! - Fixes for apps bundled with `bun build` (and `bun build --compile`) and run without `node_modules`:
  
  - `@pipedog/transport-smallwebrtc` loads `reflect-metadata` first itself (a new dependency, pinned). werift's X.509 code needs it before `tsyringe`, and a bundle that loads the transport lazily, as `@pipedog/runner` does, could put the import after it, which disabled the runner's WebRTC routes. Hosts don't import or externalize `reflect-metadata`; it does not belong in core.
  - `@pipedog/runner` counts its own transports (`@pipedog/transport-websocket`, `@pipedog/transport-smallwebrtc`) as available instead of resolving them by name, which fails in a bundle: every telephony and WebSocket route answered 404.
  - Silero, Smart Turn and RNNoise read their default model or `.wasm` file next to the package's source, which a bundle does not copy. The error now names the `model` option (or `initRnnoise()`) and the `with { type: "file" }` import that fixes it, instead of a bare file-not-found for a path nobody recognizes.
  - Core's Smart Turn fallback warning says that a bundled app has to pass `createLocalSmartTurnAnalyzerV3()` to the turn strategy, since a bundler can't see core's by-name import.
  
  Docs: a Bundling page under Deployment, with the tested `bun build` recipe, a snippet per asset, and what has to stay outside the bundle and why. `examples/bundle-check` bundles and runs a sample bot per configuration in CI.
- Updated dependencies [[`d6e6f45`](https://github.com/polvallverdu/pipedog/commit/d6e6f45c41c7a0aff8f8bdf551f43a8222dc90a8)]:
  - @pipedog/core@0.8.0
  - @pipedog/asyncio@0.8.0

## 0.7.0

### Minor Changes

- [#52](https://github.com/polvallverdu/pipedog/pull/52) [`84f2ad1`](https://github.com/polvallverdu/pipedog/commit/84f2ad14d46caf4214cd9a5ddd9d8d3038c39e9e) Thanks [@polvallverdu](https://github.com/polvallverdu)! - Five more upstream modules.
  
  - `@pipedog/audio-smart-turn`: `HttpSmartTurnAnalyzer`, Smart Turn over HTTP. It needs only `fetch`, so it runs on every runtime, Workers included, and takes a `fetch` option where upstream takes an aiohttp session.
  - `@pipedog/audio-rnnoise-filter` (new): `RNNoiseFilter`. RNNoise 0.2 runs as WebAssembly (the module `@jitsi/rnnoise-wasm` builds, 1.4 MB, shipped in the package) instead of the native `pyrnnoise`, so it works on Bun, Node, Deno and Cloudflare Workers.
  - `@pipedog/audio-soundfile-mixer` (new): `SoundfileMixer`. WAV only, parsed in pure TypeScript instead of libsndfile. Sounds can be bytes, a URL or a path (a path needs a filesystem).
  - `@pipedog/transport-whatsapp` (new): `WhatsAppClient` and `WhatsAppApi` for WhatsApp Business calling: Meta's webhooks, HMAC signature checks, `pre_accept`, `accept`, `reject` and `terminate`, on SmallWebRTC. Whole calls run on Bun, Node and Deno. On Workers only the webhook verification, signature check and API calls work.
  - `@pipedog/transport-local` (new): `LocalAudioTransport`, the machine's microphone and speakers through `sox` or `ffmpeg` child processes, with no native addon. Bun, Node and Deno only. It throws a clear error when neither tool is installed.
  
  Docs: a new Audio filters & mixers section, the HTTP Smart Turn section of the turn detection page, WhatsApp and Local audio transport pages, and a per-package runtime matrix that also says what each runtime needs. Not ported, on purpose: `local_smart_turn_v2`, `local_coreml_smart_turn` (Smart Turn v3 replaces them) and the Tkinter transport.

### Patch Changes

- Updated dependencies [[`20a84e7`](https://github.com/polvallverdu/pipedog/commit/20a84e741d546e66e0eb7ad9a163c3968a4c042f)]:
  - @pipedog/core@0.7.0
  - @pipedog/asyncio@0.7.0
