---
"@pipedog/core": minor
"@pipedog/cli": minor
"@pipedog/transport-websocket": minor
"@pipedog/serializer-twilio": minor
"@pipedog/serializer-telnyx": minor
"@pipedog/serializer-plivo": minor
"@pipedog/serializer-exotel": minor
"@pipedog/serializer-vonage": minor
"@pipedog/serializer-genesys": minor
"@pipedog/serializer-protobuf": minor
"@pipedog/serializer-rtvi-client": minor
"@pipedog/audio-rnnoise-filter": minor
"@pipedog/mistral": minor
---

Ported to upstream Pipecat 595cbf52 (2026-12-17, after 1.18.0): the upstream changes since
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
