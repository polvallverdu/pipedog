# @pipedog/serializer-twilio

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

### Minor Changes

- [#104](https://github.com/polvallverdu/pipedog/pull/104) [`34d7530`](https://github.com/polvallverdu/pipedog/commit/34d7530ae607e20db11114b1a5d981bbeb71fa88) Thanks [@polvallverdu](https://github.com/polvallverdu)! - LLM and other providers brought up to pipecat main after 1.14:
  
  - ⚠️ Perplexity: `PerplexityLLMService` (Sonar chat completions) is removed, as upstream deprecates
    it; use the new `PerplexityAgentHttpLLMService` for Perplexity's Agent API, with `preset`,
    `webSearch` and `maxSteps` settings ([#5985](https://github.com/polvallverdu/pipedog/issues/5985)).
  - New `SmallestLLMService` (Smallest's Electron models, OpenAI-compatible, [#6339](https://github.com/polvallverdu/pipedog/issues/6339)).
  - OpenAI: Responses services report an empty completion and default `gpt-6.1-terra` to no
    reasoning ([#6348](https://github.com/polvallverdu/pipedog/issues/6348), [#6434](https://github.com/polvallverdu/pipedog/issues/6434)); the realtime client tolerates unknown server events ([#6329](https://github.com/polvallverdu/pipedog/issues/6329)); image
    generation takes `moderation` ([#6432](https://github.com/polvallverdu/pipedog/issues/6432)).
  - AWS Bedrock: reasoning is pushed as thought frames and round-trips with its signature, and Nova's
    `<thinking>` text no longer reaches TTS ([#6229](https://github.com/polvallverdu/pipedog/issues/6229)).
  - Azure realtime authenticates through the `_authHeaders()` hook ([#6329](https://github.com/polvallverdu/pipedog/issues/6329)).
  - Together: `reasoningEffort` ([#6437](https://github.com/polvallverdu/pipedog/issues/6437)). Inception defaults to `mercury-3` ([#6397](https://github.com/polvallverdu/pipedog/issues/6397)).
  - Twilio: `apiKeySid` / `apiKeySecret` as an alternative to `authToken` for auto hang-up; the
    runner reads `TWILIO_API_KEY`, `TWILIO_API_SECRET`, `TWILIO_REGION` and `TWILIO_EDGE` ([#6270](https://github.com/polvallverdu/pipedog/issues/6270),
    [#6293](https://github.com/polvallverdu/pipedog/issues/6293)).
  - Evals: `text_matches` expectations (failure kind `text_unmatched`, [#5991](https://github.com/polvallverdu/pipedog/issues/5991)) and the `expression`
    event ([#6303](https://github.com/polvallverdu/pipedog/issues/6303)); image requests with no registered image get an error answer ([#6350](https://github.com/polvallverdu/pipedog/issues/6350)).
  - CLI: the Perplexity entry uses `PerplexityAgentHttpLLMService`.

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

### Minor Changes

- [#35](https://github.com/polvallverdu/pipedog/pull/35) [`88ec84e`](https://github.com/polvallverdu/pipedog/commit/88ec84ee7c6b8d258825b9dc3d332b9d6fb72726) Thanks [@polvallverdu](https://github.com/polvallverdu)! - Telephony: serializers for Twilio, Plivo, Exotel, Vonage and Genesys, and the runner's telephony
  helpers.
  
  - `@pipedog/serializer-twilio`: `TwilioFrameSerializer` for Twilio Media Streams (8 kHz μ-law,
    DTMF, `clear`, hang-up through Twilio's REST API on `EndFrame`/`CancelFrame`, regional hosts and
    `baseUrl`).
  - `@pipedog/serializer-plivo`: `PlivoFrameSerializer` for Plivo audio streaming, with REST hang-up.
  - `@pipedog/serializer-exotel`: `ExotelFrameSerializer` for Exotel's Voicebot streams (8 kHz PCM).
  - `@pipedog/serializer-vonage`: `VonageFrameSerializer` for the Vonage Audio Connector (binary
    PCM, JSON events).
  - `@pipedog/serializer-genesys`: `GenesysAudioHookSerializer` for Genesys Cloud AudioHook: the
    open/ping/close handshake, pause and resume, Architect input and output variables, barge-in and
    DTMF.
  - `@pipedog/runner` (partial): `parseTelephonyWebsocket` detects Twilio, Telnyx, Plivo or Exotel
    from the first WebSocket messages and returns typed, dict-compatible `CallData`;
    `telephonyHandshake` returns the same as a typed outcome, including a caller who hangs up before
    the handshake completes.
  
  All run on Bun, Node, Deno and Cloudflare Workers, and replay golden vectors recorded from
  upstream Pipecat.

### Patch Changes

- Updated dependencies [[`b53032d`](https://github.com/polvallverdu/pipedog/commit/b53032d6a46103d5a1c1fd16b3b61dfd38a7bc2b), [`dd4712b`](https://github.com/polvallverdu/pipedog/commit/dd4712bcedc3ac408918651673743fe90520f8db)]:
  - @pipedog/asyncio@0.6.0
  - @pipedog/core@0.6.0
