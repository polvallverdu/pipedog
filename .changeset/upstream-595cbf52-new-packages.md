---
"@pipedog/aic-tyto-observer": minor
"@pipedog/audio-aic-filter": minor
"@pipedog/audio-aic-quail-vad": minor
"@pipedog/audio-koala-filter": minor
"@pipedog/audio-krisp-viva-availability": minor
"@pipedog/audio-krisp-viva-filter": minor
"@pipedog/audio-krisp-viva-turn": minor
"@pipedog/audio-krisp-viva-vad": minor
"@pipedog/bus-pgmq": minor
"@pipedog/bus-redis": minor
"@pipedog/fal": minor
"@pipedog/gstreamer": minor
"@pipedog/keenable": minor
"@pipedog/mem0": minor
"@pipedog/model": minor
"@pipedog/moondream": minor
"@pipedog/openclaw": minor
"@pipedog/plivo": minor
"@pipedog/s3": minor
"@pipedog/serializer-amazon-connect": minor
"@pipedog/serializer-jambonz": minor
"@pipedog/simli": minor
"@pipedog/spec": minor
"@pipedog/strands-agents": minor
"@pipedog/tavus": minor
"@pipedog/transport-daily": minor
"@pipedog/transport-lemonslice": minor
"@pipedog/transport-moq": minor
"@pipedog/transport-sip": minor
"@pipedog/transport-tavus": minor
"@pipedog/transport-vonage": minor
"@pipedog/worker-proxy": minor
---

New packages, ported from upstream Pipecat at 595cbf52:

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
