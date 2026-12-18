# @pipedog/serializer-telnyx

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

### Minor Changes

- [#85](https://github.com/polvallverdu/pipedog/pull/85) [`1840a07`](https://github.com/polvallverdu/pipedog/commit/1840a07cff7db6baaab583286f94c1368eba2c3e) Thanks [@polvallverdu](https://github.com/polvallverdu)! - `@pipedog/serializer-telnyx/texml` (pipedog only): the HTTP side of a Telnyx bot, on Bun, Node, Deno and Workers (`fetch` and WebCrypto only). `verifyTelnyxSignature()` checks a webhook's Ed25519 signature with a 5-minute replay window; `answerTexml()` connects an answered call to the bot's WebSocket; `parseStatusCallback()` and `parseCallCost()` read TeXML status callbacks and the `call.cost` webhook; `TelnyxTexmlClient` places outbound calls (`dial`, with status callbacks) and looks them up (`getCall`), throwing `TelnyxCallRejectedError` with `invalidDestination` when Telnyx refuses a call.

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

- Updated dependencies [[`d6e6f45`](https://github.com/polvallverdu/pipedog/commit/d6e6f45c41c7a0aff8f8bdf551f43a8222dc90a8)]:
  - @pipedog/core@0.8.0
  - @pipedog/asyncio@0.8.0

## 0.7.0

### Patch Changes

- Updated dependencies [[`20a84e7`](https://github.com/polvallverdu/pipedog/commit/20a84e741d546e66e0eb7ad9a163c3968a4c042f)]:
  - @pipedog/core@0.7.0
  - @pipedog/asyncio@0.7.0

## 0.6.1

### Patch Changes

- Updated dependencies [[`9f1ce7a`](https://github.com/polvallverdu/pipedog/commit/9f1ce7aea9ae80195d7ff8da0cb591f7910641ac)]:
  - @pipedog/asyncio@0.6.1
  - @pipedog/core@0.6.1

## 0.6.0

### Patch Changes

- Updated dependencies [[`b53032d`](https://github.com/polvallverdu/pipedog/commit/b53032d6a46103d5a1c1fd16b3b61dfd38a7bc2b), [`dd4712b`](https://github.com/polvallverdu/pipedog/commit/dd4712bcedc3ac408918651673743fe90520f8db)]:
  - @pipedog/asyncio@0.6.0
  - @pipedog/core@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies [[`70dce6f`](https://github.com/polvallverdu/pipedog/commit/70dce6fcf5ffefa49ef2c21f87bac6377f0d5a09), [`566fb45`](https://github.com/polvallverdu/pipedog/commit/566fb45374cac73be72f2a83510a12b6b8041301)]:
  - @pipedog/core@0.5.0
  - @pipedog/asyncio@0.5.0

## 0.4.0

### Patch Changes

- Updated dependencies [[`b88231a`](https://github.com/polvallverdu/pipedog/commit/b88231af79d984e191b54c30965fa062a60ec8c3)]:
  - @pipedog/core@0.4.0
  - @pipedog/asyncio@0.4.0

## 0.3.0

### Minor Changes

- [#8](https://github.com/polvallverdu/pipedog/pull/8) [`6aa3dac`](https://github.com/polvallverdu/pipedog/commit/6aa3dacb45a967e7bc147ab2905b9d8a808fa8c0) Thanks [@polvallverdu](https://github.com/polvallverdu)! - First providers and transports.
  
  - `@pipedog/google`: `GoogleSTTService` (Cloud Speech v2, Chirp 3), `GoogleTTSService` (Chirp 3 HD
    streaming), `GoogleHttpTTSService`, `GeminiTTSService` and `GeminiSTTService` (Gemini Live,
    `gemini-3.5-transcribe-live`). The Gemini classes run everywhere, Workers included; the Cloud
    classes need the optional `@google-cloud/speech` / `@google-cloud/text-to-speech` peers (Bun,
    Node, Deno).
  - `@pipedog/langchain`: `LangchainProcessor` for any LangChain `Runnable`, LangGraph graphs included.
  - `@pipedog/transport-websocket`: `WebsocketServerTransport`, `WebsocketClientTransport`,
    `FastAPIWebsocketTransport` (bring your own socket: Bun, Deno, Node `ws`, Hono, Cloudflare
    `WebSocketPair`) and `RTVIClientTransport`.
  - `@pipedog/transport-smallwebrtc`: `SmallWebRTCTransport` and its request handler, compatible with
    Pipecat's `@pipecat-ai/small-webrtc-transport` client (Bun, Node, Deno).
  - Serializers, byte-identical to upstream: `ProtobufFrameSerializer`, `RTVIClientSerializer`,
    `TelnyxFrameSerializer`.
  - `@pipedog/core`: `utils/py_json` (Python's `json.dumps`/`json.loads`) and `utils/base64`. The
    protobuf codec rejects invalid UTF-8 in string fields, and `FrameSerializer.shouldIgnoreFrame`
    raises for a transport message that is not a dict, as upstream does.

### Patch Changes

- Updated dependencies [[`6aa3dac`](https://github.com/polvallverdu/pipedog/commit/6aa3dacb45a967e7bc147ab2905b9d8a808fa8c0)]:
  - @pipedog/core@0.3.0
  - @pipedog/asyncio@0.3.0
