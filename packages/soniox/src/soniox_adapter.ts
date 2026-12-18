// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/adapters/tts/services/soniox_adapter.py

/** Soniox expression adapter for Pipecat. */

import {
  BaseExpressionAdapter,
  deliveryTags,
} from "@pipedog/core/adapters/tts/base_expression_adapter";
import {
  EMPHASIS_DELIVERY,
  ExpressionCapabilities,
  ExpressionDelivery,
  ExpressionSound,
  ExpressionTerm,
  FAST_DELIVERY,
  SLOW_DELIVERY,
  SPEED_DELIVERY,
} from "@pipedog/core/expressive/expression";

// The tag each speed delivery is written as.
const _SPEED_TAGS: Readonly<Record<string, string>> = {
  [SLOW_DELIVERY]: "slowly",
  [FAST_DELIVERY]: "quickly",
};
// The tag that sets the delivery back. A tag lasts past the sentence it is sent
// in, since a stream carries a whole response.
const _NEUTRAL_TAG = "[neutral]";

// The tags in Soniox's emotion and tone reference, leaving out those that
// change over the words they cover, such as "getting louder", and the pitch
// and voice quality tags, such as "raspy".
const _DELIVERY: ExpressionTerm[] = (
  "happy sad angry excited nervous fearful surprised annoyed relieved disappointed " +
  "curious delighted calm warm stern serious playful sarcastic flirty deadpan " +
  "sincerely reassuringly dramatically mockingly whispering softly loudly shouting " +
  "muttering hesitantly"
)
  .split(/\s+/)
  .filter((name) => name.length > 0)
  .map((name) => new ExpressionTerm({ name }));

const _SOUNDS: ExpressionTerm[] = [
  "laughs",
  "chuckles",
  "giggles",
  "sobs",
  "sniffles",
  "whimpers",
  "sighs",
  "exhales",
  "gasps",
  "grunts",
  "groans",
  "clears throat",
  "coughs",
  "yawns",
].map((name) => new ExpressionTerm({ name }));

/**
 * Formats expression tags as Soniox TTS audio tags.
 *
 * Part of expressive conversation (alpha). Delivery and sounds are both tags,
 * such as `[excited]` or `[laughs]`, from Soniox's emotion and tone
 * reference; Soniox may read a tag outside it aloud. A tag lasts past the
 * sentence it is sent in, so a return to the voice's baseline within a
 * sentence writes `[neutral]`, and so does the end of a sentence spoken in a
 * delivery. Slow and fast are written as `[slowly]` and `[quickly]`,
 * emphasis as `*word*`, and a pause as a pause or a long pause, which is
 * approximate.
 */
export class SonioxExpressionAdapter extends BaseExpressionAdapter {
  /** Soniox's tags, emphasis and approximate pauses. */
  override capabilities(): ExpressionCapabilities {
    return new ExpressionCapabilities({
      sounds: [..._SOUNDS],
      delivery: [..._DELIVERY, ...SPEED_DELIVERY],
      pauseRangeMs: [100, 2000],
      emphasis: true,
      serviceVocabulary: {
        [ExpressionDelivery.SYMPATHETIC]: ["warm"],
        [ExpressionDelivery.APOLOGETIC]: ["sincerely"],
        [ExpressionDelivery.GRATEFUL]: ["warm"],
        [ExpressionDelivery.FLIRTATIOUS]: ["flirty"],
        [ExpressionDelivery.SINCERE]: ["sincerely"],
        [ExpressionDelivery.REASSURING]: ["reassuringly"],
        [ExpressionDelivery.DRAMATIC]: ["dramatically"],
        [ExpressionDelivery.MOCKING]: ["mockingly"],
        [ExpressionDelivery.SOFT]: ["softly"],
        [ExpressionDelivery.LOUD]: ["loudly"],
        [ExpressionDelivery.HESITANT]: ["hesitantly"],
        [ExpressionSound.LAUGH]: ["laughs"],
        [ExpressionSound.CHUCKLE]: ["chuckles"],
        [ExpressionSound.GIGGLE]: ["giggles"],
        [ExpressionSound.SOB]: ["sobs"],
        [ExpressionSound.SNIFFLE]: ["sniffles"],
        [ExpressionSound.WHIMPER]: ["whimpers"],
        [ExpressionSound.SIGH]: ["sighs"],
        [ExpressionSound.BREATH]: ["exhales"],
        [ExpressionSound.EXHALE]: ["exhales"],
        [ExpressionSound.GASP]: ["gasps"],
        [ExpressionSound.GRUNT]: ["grunts"],
        [ExpressionSound.GROAN]: ["groans"],
        [ExpressionSound.CLEAR_THROAT]: ["clears throat"],
        [ExpressionSound.COUGH]: ["coughs"],
        [ExpressionSound.YAWN]: ["yawns"],
      },
    });
  }

  /** Prefix tags where the delivery changes, and mark emphasis. */
  override formatText(text: string, delivery: string[], previousDelivery: string[] | null): string {
    if (delivery.includes(EMPHASIS_DELIVERY)) {
      text = `*${text}*`;
    }
    const tags = deliveryTags(delivery, _SPEED_TAGS);
    const previous = deliveryTags(previousDelivery, _SPEED_TAGS);
    if (tags.length === previous.length && tags.every((tag, i) => tag === previous[i])) {
      return text;
    }
    if (tags.length > 0) {
      return `${tags.map((tag) => `[${tag}]`).join(" ")} ${text}`;
    }
    return `${_NEUTRAL_TAG} ${text}`;
  }

  /** Set the delivery back after a sentence spoken in one. */
  override formatEnd(delivery: string[]): string {
    return deliveryTags(delivery, _SPEED_TAGS).length > 0 ? ` ${_NEUTRAL_TAG}` : "";
  }

  /** Format a tag, set apart so its timestamps time it as a word of its own. */
  override formatSound(name: string): string {
    return ` [${name}] `;
  }

  /** Format a pause under a second, otherwise a long pause, set apart like a sound. */
  override formatPause(durationMs: number): string {
    return durationMs < 1000 ? " [pause] " : " [long pause] ";
  }
}
