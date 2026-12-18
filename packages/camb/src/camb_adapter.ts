// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/adapters/tts/services/camb_adapter.py

/** Camb.ai expression adapter for Pipecat. */

import {
  BaseExpressionAdapter,
  deliveryTags,
} from "@pipedog/core/adapters/tts/base_expression_adapter";
import {
  ExpressionCapabilities,
  ExpressionDelivery,
  ExpressionSound,
  ExpressionTerm,
} from "@pipedog/core/expressive/expression";

// The inline tags mars-instruct performs that Pipecat has a universal name for, from
// Camb's emotional voice control guide. Its gradation ladders list further shades
// of these that no universal name covers.
const _DELIVERY = (
  "affectionate amazed angry annoyed anxious ashamed bored calm confident confused " +
  "curious delighted depressed determined disgusted doubtful embarrassed empathetic " +
  "excited fearful frustrated grateful guilty happy hesitant ironic melancholic mocking " +
  "nervous panicked peaceful playful proud relaxed relieved resigned sad sarcastic " +
  "satisfied scared serene shouting skeptical surprised uncertain urgent warm whispering"
)
  .split(/\s+/)
  .map((name) => new ExpressionTerm({ name }));

// The sound effect tags mars-instruct performs within a sentence.
const _SOUNDS = [new ExpressionTerm({ name: "laughing" }), new ExpressionTerm({ name: "sighing" })];

function sameTags(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((tag, i) => tag === b[i]);
}

/**
 * Performs expression tags with Camb.ai's mars-instruct model.
 *
 * Part of expressive conversation (alpha). Delivery and sounds are inline tags
 * in the text, such as `[happy]` or `[laughing]`, which guide the words after
 * them, so a delivery can change anywhere. Several deliveries at once are written
 * as one comma-separated tag, `[happy, excited]`. Its tags are the ones Camb
 * documents for `mars-instruct`. Pauses are `<break>` tags. There is no tag
 * for the voice's baseline, so a return to it writes none and the delivery before
 * it continues to the end of the request. It doesn't stress words.
 */
export class CambExpressionAdapter extends BaseExpressionAdapter {
  /** Camb's emotion and delivery tags, its two sounds, and pauses. */
  override capabilities(): ExpressionCapabilities {
    return new ExpressionCapabilities({
      sounds: [..._SOUNDS],
      delivery: [..._DELIVERY],
      // Pipecat clamps a requested pause into this range. Camb documents no
      // bounds, so it matches Inworld's, the other service taking <break> tags.
      pauseRangeMs: [100, 10000],
      serviceVocabulary: {
        [ExpressionDelivery.SYMPATHETIC]: ["empathetic"],
        [ExpressionSound.LAUGH]: ["laughing"],
        [ExpressionSound.SIGH]: ["sighing"],
      },
    });
  }

  /** Prefix one tag where the delivery changes. */
  override formatText(text: string, delivery: string[], previousDelivery: string[] | null): string {
    const tags = deliveryTags(delivery, {});
    if (tags.length > 0 && !sameTags(tags, deliveryTags(previousDelivery, {}))) {
      return `[${tags.join(", ")}] ${text}`;
    }
    return text;
  }

  /** Format a sound tag, set apart from the words. */
  override formatSound(name: string): string {
    return ` [${name}] `;
  }

  /** Format a break as Camb's guide writes it, set apart from the words. */
  override formatPause(durationMs: number): string {
    return ` <break time='${durationMs}ms'/> `;
  }
}
