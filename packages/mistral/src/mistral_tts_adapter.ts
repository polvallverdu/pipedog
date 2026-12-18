// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/adapters/tts/services/mistral_adapter.py

/**
 * Mistral TTS expression adapter for Pipecat.
 *
 * DIVERGENCE: upstream's `pipecat/adapters/tts/services/mistral_adapter.py`
 * would map to `mistral_adapter.ts`, which is already the Mistral LLM adapter
 * (`pipecat/adapters/llm/services/mistral_adapter.py`). This module lives in
 * `mistral_tts_adapter.ts` so neither overwrites the other.
 */

import { BaseExpressionAdapter } from "@pipedog/core/adapters/tts/base_expression_adapter";
import {
  ExpressionCapabilities,
  ExpressionDelivery,
  ExpressionSound,
  ExpressionTerm,
  FAST_DELIVERY,
  SLOW_DELIVERY,
  SPEED_DELIVERY,
} from "@pipedog/core/expressive/expression";

/** The pace each speed delivery is written as, and the pace that sets it back. */
const _PACES: Readonly<Record<string, string>> = {
  [SLOW_DELIVERY]: "slow",
  [FAST_DELIVERY]: "fast",
};
const _NORMAL_PACE = "moderate";

/**
 * The emotions in Mistral's emotion tag reference, leaving out "critical", which
 * names no delivery of its own.
 */
const _EMOTIONS: ExpressionTerm[] = (
  "amused angry anxious apologetic appreciative assertive bored calm confident confused " +
  "curious determined disappointed disgusted excited frustrated grateful happy hopeful " +
  "playful proud reflective resigned sad sarcastic skeptical somber surprised tense " +
  "tired urgent warm wistful"
)
  .split(/\s+/)
  .filter((name) => name.length > 0)
  .map((name) => new ExpressionTerm({ name }));

const _SOUNDS: ExpressionTerm[] = [
  "um",
  "uh",
  "laugh",
  "laugh hard",
  "chuckle",
  "breath",
  "sigh",
  "gasp",
  "sniff",
  "cough",
  "throat clearing",
  "yawn",
].map((name) => new ExpressionTerm({ name }));

/**
 * Formats expression tags as Voxtral 3 TTS tags.
 *
 * Part of expressive conversation (alpha). A delivery is an emotion tag, such
 * as `[emotion=warm]`, from Mistral's fixed list, and slow and fast are pace
 * tags, `[pace=slow]` and `[pace=fast]`. A tag lasts until the next tag of
 * its kind or the end of the request, so a sentence states its delivery from its
 * start. Voxtral 3 has no emotion for the voice's baseline, so a return to it
 * within a sentence writes none, while a return to the normal pace writes
 * `[pace=moderate]`. A request speaks one emotion at a time, so a delivery of
 * several is spoken in the first. Sounds are tags such as `[laugh]`. Voxtral 3
 * has no pauses or emphasis.
 */
export class MistralExpressionAdapter extends BaseExpressionAdapter {
  /** Voxtral 3's emotions, paces and sounds. */
  override capabilities(): ExpressionCapabilities {
    return new ExpressionCapabilities({
      sounds: [..._SOUNDS],
      delivery: [..._EMOTIONS, ...SPEED_DELIVERY],
      serviceVocabulary: {
        [ExpressionDelivery.SYMPATHETIC]: ["warm"],
        [ExpressionDelivery.GRATEFUL]: ["grateful", "appreciative"],
        [ExpressionDelivery.CONFIDENT]: ["confident", "assertive"],
        [ExpressionDelivery.THOUGHTFUL]: ["reflective"],
        [ExpressionDelivery.CONTEMPLATIVE]: ["reflective"],
        [ExpressionDelivery.NERVOUS]: ["tense"],
        [ExpressionDelivery.WORRIED]: ["anxious"],
        [ExpressionSound.UM]: ["um", "uh"],
        [ExpressionSound.LAUGH_HARDER]: ["laugh hard"],
        [ExpressionSound.LIGHT_BREATH]: ["breath"],
        [ExpressionSound.CLEAR_THROAT]: ["throat clearing"],
      },
    });
  }

  /** Prefix an emotion tag and a pace tag where each changes. */
  override formatText(text: string, delivery: string[], previousDelivery: string[] | null): string {
    const emotion = _emotion(delivery);
    const pace = _pace(delivery);
    const previous = previousDelivery ?? [];
    let tags = "";
    if (emotion !== null && emotion !== _emotion(previous)) {
      tags += `[emotion=${emotion}]`;
    }
    if (pace !== _pace(previous)) {
      tags += `[pace=${pace ?? _NORMAL_PACE}]`;
    }
    return tags ? `${tags} ${text}` : text;
  }

  /** Format a tag. */
  override formatSound(name: string): string {
    return `[${name}]`;
  }
}

/** The first name in the delivery that is an emotion, not a pace. */
function _emotion(delivery: string[]): string | null {
  return delivery.find((name) => !Object.hasOwn(_PACES, name)) ?? null;
}

/** The pace of the delivery's first speed, or null for the normal pace. */
function _pace(delivery: string[]): string | null {
  const speed = delivery.find((name) => Object.hasOwn(_PACES, name));
  return speed === undefined ? null : (_PACES[speed] ?? null);
}
