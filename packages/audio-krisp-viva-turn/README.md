# @pipedog/audio-krisp-viva-turn

[Krisp VIVA](https://krisp.ai) end-of-turn detection for pipedog: `KrispVivaTurn`, a
`BaseTurnAnalyzer` on Krisp's turn detection (Tt) API. It takes the VAD result alongside each audio
frame and reports the turn complete when the model's probability crosses `threshold`.
`KrispTurnParams` sets `threshold` (default 0.5) and `frameDurationMs` (10, 15, 20, 30 or 32;
default 20).

A port of Pipecat's `pipecat.audio.turn.krisp_viva_turn`. Subpaths mirror upstream:
`@pipedog/audio-krisp-viva-turn/krisp_viva_turn`. It uses a different model than the noise filter.

## The SDK is not bundled

Upstream calls the native `krisp_audio` module, which has no JavaScript binding here. The analyzer is
written against the `KrispTtSdk` interface; install a binding with `setKrispTtSdk()`, and the base
SDK with `setKrispAudioSdk()` from `@pipedog/core/audio/krisp_instance`. Until then, creating a
session throws "not ported yet".

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/audio-krisp-viva-turn
```

## Usage

```ts
import { setKrispAudioSdk } from "@pipedog/core/audio/krisp_instance";
import { TurnAnalyzerUserTurnStopStrategy } from "@pipedog/core/turns/user_stop/turn_analyzer_user_turn_stop_strategy";
import { UserTurnStrategies } from "@pipedog/core/turns/user_turn_strategies";
import {
  KrispTurnParams,
  KrispVivaTurn,
  setKrispTtSdk,
} from "@pipedog/audio-krisp-viva-turn/krisp_viva_turn";

setKrispAudioSdk(myKrispBinding);
setKrispTtSdk(myKrispTtBinding);

const turnStrategies = new UserTurnStrategies({
  stop: [
    new TurnAnalyzerUserTurnStopStrategy({
      turnAnalyzer: new KrispVivaTurn({
        modelPath: "/models/krisp-turn.kef", // or KRISP_VIVA_TURN_MODEL_PATH
        params: new KrispTurnParams({ threshold: 0.6 }),
      }),
    }),
  ],
});
```

The constructor throws if the model path is missing, does not end in `.kef`, or does not exist, or if
the SDK fails to initialize. `apiKey` falls back to `KRISP_VIVA_API_KEY`. The file check uses `node:fs`
when the runtime has it, and is skipped otherwise (or pass `isFile`).

## Runtimes

Needs a native Krisp binding, so it is not verified on any runtime and is not for Cloudflare Workers.
The package itself imports no `node:*` module.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
