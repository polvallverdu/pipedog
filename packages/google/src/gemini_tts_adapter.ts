// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/adapters/tts/services/gemini_adapter.py

/**
 * Gemini TTS expression adapter for Pipecat.
 *
 * DIVERGENCE: upstream's `pipecat/adapters/tts/services/gemini_adapter.py`
 * would map to `gemini_adapter.ts`, which is already the Gemini LLM adapter
 * (`pipecat/adapters/llm/services/gemini_adapter.py`). This module lives in
 * `gemini_tts_adapter.ts` so neither overwrites the other.
 */

import {
  BaseExpressionAdapter,
  deliveryTags,
} from "@pipedog/core/adapters/tts/base_expression_adapter";
import {
  DeliveryScope,
  EMPHASIS_DELIVERY,
  ExpressionCapabilities,
  ExpressionSound,
  ExpressionTerm,
  FAST_DELIVERY,
  SLOW_DELIVERY,
  SPEED_DELIVERY,
} from "@pipedog/core/expressive/expression";

// How each speed delivery is described in a request's style.
const SPEED_STYLES: Record<string, string> = {
  [SLOW_DELIVERY]: "speaking slowly",
  [FAST_DELIVERY]: "speaking quickly",
};

// The audio tags in Gemini 3.8's speech generation guide that a voice makes,
// leaving out interjections, such as <phew>, and those naming a delivery, such as
// <whispering>.
const SOUNDS: ExpressionTerm[] = [
  "laugh",
  "chuckle",
  "giggle",
  "cackle",
  "sigh",
  "breath",
  "heavy breath",
  "exhales",
  "gasp",
  "pant",
  "cough",
  "throat-clearing",
  "sneeze",
  "yawn",
  "snort",
  "groan",
  "grunt",
  "moan",
  "growl",
  "hiss",
  "sob",
  "cry",
  "whimper",
  "shriek",
].map((name) => new ExpressionTerm({ name }));

/**
 * Performs expression tags with Gemini 3.8 TTS models.
 *
 * Part of expressive conversation (alpha). Gemini 3.8 reads its text as a
 * verbatim transcript and takes delivery as a free-text style with each
 * request, so it performs any delivery described in a few words, such as
 * `calm, speaking slowly`, and a delivery can change only between sentences.
 * Sounds and pauses are its inline audio tags, such as `<laugh>` and
 * `<short pause>`, and emphasis is written in capitals.
 */
export class Gemini38ExpressionAdapter extends BaseExpressionAdapter {
  /** Free-text delivery, Gemini's audio tags, emphasis and approximate pauses. */
  override capabilities(): ExpressionCapabilities {
    return new ExpressionCapabilities({
      sounds: [...SOUNDS],
      delivery: [...SPEED_DELIVERY],
      allowsFreeTextDelivery: true,
      pauseRangeMs: [100, 2000],
      emphasis: true,
      deliveryScope: DeliveryScope.SENTENCE,
      serviceVocabulary: {
        [ExpressionSound.LIGHT_BREATH]: ["breath"],
        [ExpressionSound.DEEP_BREATH]: ["heavy breath"],
        [ExpressionSound.EXHALE]: ["exhales"],
        [ExpressionSound.CLEAR_THROAT]: ["throat-clearing"],
      },
    });
  }

  /** Capitalize emphasis; the delivery goes in the request's style. */
  override formatText(
    text: string,
    delivery: string[],
    _previousDelivery: string[] | null,
  ): string {
    return delivery.includes(EMPHASIS_DELIVERY) ? text.toUpperCase() : text;
  }

  /** The style a request in this delivery asks for, sent as its `speech_metadata`. */
  override requestSettings(delivery: string[]): Record<string, unknown> {
    const styles = deliveryTags(delivery, SPEED_STYLES);
    return styles.length > 0 ? { style: styles.join(", ") } : {};
  }

  /** Format an audio tag. */
  override formatSound(name: string): string {
    return ` <${name}> `;
  }

  /** Format a short pause under a second, otherwise a long pause. */
  override formatPause(durationMs: number): string {
    return durationMs < 1000 ? " <short pause> " : " <long pause> ";
  }
}
