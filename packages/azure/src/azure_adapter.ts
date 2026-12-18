// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/adapters/tts/services/azure_adapter.py

/** Azure expression adapter for Pipecat. */

import {
  BaseExpressionAdapter,
  deliveryTags,
} from "@pipedog/core/adapters/tts/base_expression_adapter";
import {
  ExpressionCapabilities,
  ExpressionDelivery,
  ExpressionSound,
  ExpressionTerm,
  SPEED_DELIVERY,
} from "@pipedog/core/expressive/expression";

/** The marker that returns to the voice's default style. */
const _NEUTRAL_MARKER = "[Neutral]";

/**
 * The styles in Azure's HD voice reference, leaving out those that name a sound
 * or an effort rather than a delivery, such as "laughing" and "struggling", and
 * a few with no universal name, such as "defiant". "fast" and "slow" are the
 * speed deliveries.
 */
const _STYLES: ExpressionTerm[] = (
  "amazed amused angry annoyed anxious appreciative calm cautious concerned confident " +
  "confused curious defeated determined disappointed disgusted doubtful ecstatic " +
  "encouraging excited fearful frustrated happy hesitant hurt impressed joking " +
  "optimistic panicked pleading proud quiet reassuring reflective relieved remorseful " +
  "resigned sad sarcastic serious shocked shouting shy skeptical surprised sympathetic " +
  "terrified upset urgent whispering"
)
  .split(/\s+/)
  .filter(Boolean)
  .map((name) => new ExpressionTerm({ name }));

const _SOUNDS: ExpressionTerm[] = [
  "laughter",
  "coughing",
  "throat_clearing",
  "breathing",
  "sighing",
  "yawning",
].map((name) => new ExpressionTerm({ name }));

/**
 * Formats expression tags as Azure HD voice style markers.
 *
 * Part of expressive conversation (alpha). A delivery is a style marker in the
 * text, such as `[excited]`, from Azure's fixed list for HD voices, and slow
 * and fast are its `[slow]` and `[fast]` styles. A voice speaks one style
 * at a time, so a delivery of several is spoken in the one added last, such as
 * the slow of a slow span in a calm sentence. A marker lasts until the next one
 * or the end of its sentence, and `[Neutral]` returns to the voice's default
 * style. Sounds are its paralinguistic markers, such as `[laughter]`. Styles
 * are performed on English text only. HD voices have no emphasis, and their
 * pauses are SSML, which isn't written into the text.
 */
export class AzureHDExpressionAdapter extends BaseExpressionAdapter {
  /** Azure's HD voice styles and paralinguistic sounds. */
  override capabilities(): ExpressionCapabilities {
    return new ExpressionCapabilities({
      sounds: [..._SOUNDS],
      delivery: [..._STYLES, ...SPEED_DELIVERY],
      serviceVocabulary: {
        [ExpressionDelivery.APOLOGETIC]: ["remorseful"],
        [ExpressionDelivery.REGRETFUL]: ["remorseful"],
        [ExpressionDelivery.WARM]: ["happy"],
        [ExpressionDelivery.GRATEFUL]: ["appreciative"],
        [ExpressionDelivery.WORRIED]: ["concerned"],
        [ExpressionDelivery.DEJECTED]: ["defeated"],
        [ExpressionDelivery.ELATED]: ["ecstatic"],
        [ExpressionDelivery.EUPHORIC]: ["ecstatic"],
        [ExpressionDelivery.PLAYFUL]: ["joking"],
        [ExpressionDelivery.DESPERATE]: ["pleading"],
        [ExpressionDelivery.SOFT]: ["quiet"],
        [ExpressionDelivery.THOUGHTFUL]: ["reflective"],
        [ExpressionDelivery.CONTEMPLATIVE]: ["reflective"],
        [ExpressionDelivery.ALARMED]: ["shocked"],
        [ExpressionDelivery.SHEEPISH]: ["shy"],
        [ExpressionDelivery.SCARED]: ["terrified"],
        [ExpressionSound.LAUGH]: ["laughter"],
        [ExpressionSound.CHUCKLE]: ["laughter"],
        [ExpressionSound.COUGH]: ["coughing"],
        [ExpressionSound.CLEAR_THROAT]: ["throat_clearing"],
        [ExpressionSound.BREATH]: ["breathing"],
        [ExpressionSound.LIGHT_BREATH]: ["breathing"],
        [ExpressionSound.SIGH]: ["sighing"],
        [ExpressionSound.YAWN]: ["yawning"],
      },
    });
  }

  /** Prefix a style marker where the style changes. */
  override formatText(text: string, delivery: string[], previousDelivery: string[] | null): string {
    const style = _style(delivery);
    const previous = _style(previousDelivery ?? []);
    if (style === previous) {
      return text;
    }
    return style ? `[${style}] ${text}` : `${_NEUTRAL_MARKER} ${text}`;
  }

  /** Format a paralinguistic marker, set apart from the words. */
  override formatSound(name: string): string {
    return ` [${name}] `;
  }
}

/** The style a voice speaks a delivery in: its name added last. */
function _style(delivery: string[]): string | null {
  const tags = deliveryTags(delivery, {});
  return tags.length > 0 ? (tags[tags.length - 1] as string) : null;
}
