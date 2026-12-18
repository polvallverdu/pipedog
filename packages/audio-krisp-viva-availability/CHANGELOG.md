# @pipedog/audio-krisp-viva-availability

## 0.12.0

### Minor Changes

- [#118](https://github.com/polvallverdu/pipedog/pull/118) [`0f2f573`](https://github.com/polvallverdu/pipedog/commit/0f2f573b3579640f8b4918df93bf07c896af4d98) Thanks [@polvallverdu](https://github.com/polvallverdu)! - New packages, ported from upstream Pipecat at 595cbf52:
  
  - Services: `@pipedog/fal` (Wizper STT, image generation), `@pipedog/plivo` (Koyal TTS),
    `@pipedog/mem0`, `@pipedog/keenable` (web search), `@pipedog/moondream`, `@pipedog/model` (Tone
    models), `@pipedog/strands-agents`, `@pipedog/openclaw`, and the `@pipedog/simli` and
    `@pipedog/tavus` avatars.
  - Transports: `@pipedog/transport-daily`, `-tavus`, `-lemonslice`, `-vonage`, `-moq` and `-sip`,
    and `@pipedog/gstreamer` as a media source. Each needs its native SDK supplied by the app; SIP's
    baresip binding isn't ported yet.
  - Serializers: `@pipedog/serializer-jambonz` and `@pipedog/serializer-amazon-connect`.
  - Audio: Krisp VIVA (`@pipedog/audio-krisp-viva-filter`, `-vad`, `-turn`, `-availability`),
    ai-coustics (`@pipedog/audio-aic-filter`, `@pipedog/audio-aic-quail-vad`,
    `@pipedog/aic-tyto-observer`) and Koala (`@pipedog/audio-koala-filter`), with the vendor SDK
    supplied by the app.
  - Infrastructure: `@pipedog/bus-redis` and `@pipedog/bus-pgmq` (distributed worker buses),
    `@pipedog/worker-proxy`, `@pipedog/s3` (recording storage) and `@pipedog/spec` (the RTVI
    protocol specification).

### Patch Changes

- Updated dependencies [[`ca1bcf4`](https://github.com/polvallverdu/pipedog/commit/ca1bcf4e0fea10bfb5b3a0637c50612a47130006), [`0f2f573`](https://github.com/polvallverdu/pipedog/commit/0f2f573b3579640f8b4918df93bf07c896af4d98), [`0f2f573`](https://github.com/polvallverdu/pipedog/commit/0f2f573b3579640f8b4918df93bf07c896af4d98)]:
  - @pipedog/core@0.12.0
  - @pipedog/audio-krisp-viva-filter@0.12.0
  - @pipedog/asyncio@0.12.0
