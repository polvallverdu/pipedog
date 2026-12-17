// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/adapters/tts/services/inworld_adapter.py

/** Inworld expression adapter for Pipecat. */

import {
  BaseExpressionAdapter,
  deliveryTags,
} from "@pipedog/core/adapters/tts/base_expression_adapter";
import {
  EMPHASIS_DELIVERY,
  ExpressionCapabilities,
  type ExpressionDelivery,
  ExpressionSound,
  ExpressionTerm,
  SPEED_DELIVERY,
} from "@pipedog/core/expressive/expression";

// The tag that sets the delivery back to the voice's baseline. An instruction lasts
// past the sentence it is sent in, until another tag changes it.
const RESET_TAG = "[reset]";

// The non-verbal tags in Inworld's audio markup reference that a voice makes,
// leaving out those a conversation has no use for, such as [beatbox].
const SOUND_NAMES = [
  "breathe",
  "sigh",
  "gasp",
  "pant",
  "huff",
  "grunt",
  "groan",
  "moan",
  "laugh",
  "chuckle",
  "giggle",
  "cackle",
  "snort",
  "scoff",
  "cry",
  "sob",
  "whimper",
  "sniffle",
  "sniff",
  "shriek",
  "clear throat",
  "cough",
  "sneeze",
  "hiccup",
  "yawn",
  "burp",
  "snore",
  "swallow",
  "gulp",
  "tongue click",
  "lip smack",
  "shush",
  "whistle",
  "growl",
];

function sounds(): ExpressionTerm[] {
  return SOUND_NAMES.map((name) => new ExpressionTerm({ name }));
}

function soundVocabulary(): Partial<Record<ExpressionDelivery | ExpressionSound, string[]>> {
  return {
    [ExpressionSound.BREATH]: ["breathe"],
    [ExpressionSound.LIGHT_BREATH]: ["breathe"],
  };
}

/**
 * Formats expression tags as Inworld TTS-2 Flash audio markup.
 *
 * Part of expressive conversation (alpha). Inworld TTS-2 Flash performs
 * non-verbal tags, such as `[laugh]`, and `<break>` pauses, and ignores
 * instructions, so it has no delivery.
 */
export class InworldFlashExpressionAdapter extends BaseExpressionAdapter {
  /** Inworld's non-verbal sounds and pauses. */
  override capabilities(): ExpressionCapabilities {
    return new ExpressionCapabilities({
      sounds: sounds(),
      pauseRangeMs: [100, 10000],
      serviceVocabulary: soundVocabulary(),
    });
  }

  /** Format a non-verbal tag, set apart so its alignment times it as a word of its own. */
  override formatSound(name: string): string {
    return ` [${name}] `;
  }

  /** Format a break, set apart from the words. */
  override formatPause(durationMs: number): string {
    return ` <break time="${durationMs}ms"/> `;
  }
}

/**
 * Formats expression tags as Inworld TTS-2 audio markup.
 *
 * Part of expressive conversation (alpha). A delivery is an instruction tag,
 * which Inworld TTS-2 reads as free text, so it performs any delivery
 * described in a few words: `<<calm>>` is written `[calm]`, and several
 * deliveries at once, such as a slow span in a calm sentence, `[calm and
 * slow]`. An instruction lasts past the sentence it is sent in, so a return
 * to the voice's baseline within a sentence writes `[reset]`, and so does
 * the end of a sentence spoken in a delivery. Emphasis is written in capitals.
 * Sounds are its non-verbal tags, and pauses are `<break>` tags.
 */
export class InworldExpressionAdapter extends InworldFlashExpressionAdapter {
  /** Free-text delivery, Inworld's non-verbal sounds, emphasis and pauses. */
  override capabilities(): ExpressionCapabilities {
    return new ExpressionCapabilities({
      sounds: sounds(),
      delivery: [...SPEED_DELIVERY],
      allowsFreeTextDelivery: true,
      pauseRangeMs: [100, 10000],
      emphasis: true,
      serviceVocabulary: soundVocabulary(),
    });
  }

  /** Prefix an instruction where the delivery changes, and capitalize emphasis. */
  override formatText(text: string, delivery: string[], previousDelivery: string[] | null): string {
    if (delivery.includes(EMPHASIS_DELIVERY)) {
      text = text.toUpperCase();
    }
    const tags = deliveryTags(delivery, {});
    const previous = deliveryTags(previousDelivery, {});
    if (tags.length === previous.length && tags.every((t, i) => t === previous[i])) {
      return text;
    }
    if (tags.length > 0) {
      return `[${tags.join(" and ")}] ${text}`;
    }
    return `${RESET_TAG} ${text}`;
  }

  /** Set the delivery back after a sentence spoken in one. */
  override formatEnd(delivery: string[]): string {
    return deliveryTags(delivery, {}).length > 0 ? ` ${RESET_TAG}` : "";
  }
}
