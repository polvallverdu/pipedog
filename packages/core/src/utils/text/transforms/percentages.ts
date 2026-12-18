// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/utils/text/transforms/percentages.py

/** Expand percentage expressions into spoken form for TTS. */

import { asFloat, num2words } from "num2words-ts";
import type { TextType } from "../../../frames/frames.ts";
import { toAsciiDigits } from "../unicode_digits.ts";
import { missingZero } from "./_amount.ts";
import type { TextTransform } from "./text_transform.ts";

// `\p{Nd}` is Python's Unicode `\d`, and `[\p{L}\p{N}_]` its Unicode `\w`;
// toAsciiDigits() lets BigInt/Number parse what int()/float() accept.

// Matches integers and decimals, with optional thousand separators.
const PERCENT_RE = /(\p{Nd}{1,3}(?:,\p{Nd}{3})*|\p{Nd}+)(?:\.(\p{Nd}+))?\s*%/gu;

const MISSING_ZERO_RE = missingZero("\\s*%");

// A range such as "5-10%" or "5 – 10%": the dash becomes "to". The first number must not be
// glued to a word or another dash ("Q3-5%", "1-2-3%"), and the dash is spaced on both sides or
// neither, so "5% -2%" keeps its minus sign.
const PERCENT_RANGE_RE =
  /(?<![\p{L}\p{N}_.,\-–])(\p{Nd}[\p{Nd},]*(?:\.\p{Nd}+)?\s*%?)(?:[-–]|\s[-–]\s)(?=\p{Nd}[\p{Nd},]*(?:\.\p{Nd}+)?\s*%)/gu;

// A minus sign in front of a percentage, not a hyphen joined to a preceding word or number.
const NEGATIVE_PERCENT_RE = /(?<![\p{L}\p{N}_.,%/+])[-−](?=\p{Nd}[\p{Nd},]*(?:\.\p{Nd}+)?\s*%)/gu;

export interface ExpandPercentagesOptions {
  /** Read every written fraction digit, including trailing zeros. Defaults to `false`. */
  readTrailingZeros?: boolean;
}

/**
 * Return a transform that expands percentage expressions to their spoken form.
 *
 * By default a decimal is read as a quantity, so trailing zeros are dropped
 * (`"1.0%"` becomes `"one percent"`). With `readTrailingZeros` set, the
 * fraction is read one digit at a time, like `expandNumbers`, so every
 * written digit is spoken (`"1.10%"` becomes `"one point one zero percent"`).
 *
 * Upstream also accepts `expandPercentages(text, textType)`, applying the
 * transform directly; that form is deprecated (since 1.18.0) and not ported.
 *
 * @param options.readTrailingZeros Read every written fraction digit,
 *   including trailing zeros. Defaults to `false`.
 * @returns An async transform callable compatible with `textTransforms`.
 *
 * @example
 * ```ts
 * const transform = expandPercentages();
 * const result = await transform("50% off today", "*");
 * // "fifty percent off today"
 * ```
 */
export function expandPercentages(options: ExpandPercentagesOptions = {}): TextTransform {
  return _percentTransform(options.readTrailingZeros ?? false);
}

function _percentTransform(readTrailingZeros: boolean): TextTransform {
  const percentToWords = (wholeMatch: string, fracStr: string | undefined): string => {
    const wholeStr = wholeMatch.replaceAll(",", "");
    let numberStr: string;
    if (fracStr && readTrailingZeros) {
      numberStr = `${num2words(BigInt(toAsciiDigits(wholeStr)), { lang: "en" })} point ${[
        ...fracStr,
      ]
        .map((digit) => num2words(Number(toAsciiDigits(digit)), { lang: "en" }))
        .join(" ")}`;
    } else {
      const value = fracStr ? `${wholeStr}.${fracStr}` : wholeStr;
      // Upstream converts with `float(value)`, so "50" reads as the float 50.0.
      numberStr = num2words(asFloat(Number.parseFloat(toAsciiDigits(value))), { lang: "en" });
    }
    return `${numberStr} percent`;
  };

  return async (text: string, _textType: string | TextType): Promise<string> => {
    text = text.replace(MISSING_ZERO_RE, "0");
    text = text.replace(PERCENT_RANGE_RE, (_m, first: string) => `${first.trimEnd()} to `);
    text = text.replace(NEGATIVE_PERCENT_RE, "minus ");
    return text.replace(PERCENT_RE, (_m, whole: string, frac: string | undefined) =>
      percentToWords(whole, frac),
    );
  };
}
