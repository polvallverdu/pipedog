// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/utils/text/transforms/currency.py

/** Expand currency amounts into spoken form for TTS. */

import { num2words } from "num2words-ts";
import type { TextType } from "../../../frames/frames.ts";
import { isAlpha } from "../alnum_utils.ts";
import { toAsciiDigits } from "../unicode_digits.ts";
import { GROUPED_DIGITS, minusBefore, pyIgnoreCase, sayMinus } from "./_amount.ts";

/** Maps currency symbol to (singular, plural, cents_singular, cents_plural). */
const CURRENCY_MAP: Readonly<
  Record<string, readonly [string, string, string | null, string | null]>
> = {
  $: ["dollar", "dollars", "cent", "cents"],
  "€": ["euro", "euros", "cent", "cents"],
  "£": ["pound", "pounds", "penny", "pence"],
  "¥": ["yen", "yen", null, null],
  "₹": ["rupee", "rupees", "paisa", "paise"],
};

// Spoken form of a scale written after an amount, as a word ("$2.5 billion") or as an
// abbreviation directly after it ("$2.5bn"). Indian scales are always singular in
// speech, so "₹5 lakhs" reads "five lakh rupees".
const SCALES: Readonly<Record<string, string>> = {
  thousand: "thousand",
  k: "thousand",
  million: "million",
  m: "million",
  mn: "million",
  billion: "billion",
  b: "billion",
  bn: "billion",
  trillion: "trillion",
  t: "trillion",
  tn: "trillion",
  lakh: "lakh",
  lakhs: "lakh",
  lac: "lakh",
  lacs: "lakh",
  crore: "crore",
  crores: "crore",
  cr: "crore",
};

// Upstream compiles these patterns with re.IGNORECASE, which only matters for the
// scale words and abbreviations (the currency codes are wrapped in `(?-i:...)`).
// pyIgnoreCase() spells that out, so the patterns need neither the `i` flag nor
// the `(?-i:...)` modifier (missing on Node 22).
// `\p{Nd}` is Python's Unicode `\d`, and `[\p{L}\p{N}_]` (W) its Unicode `\w`;
// toAsciiDigits() lets BigInt/Number parse what int()/float() accept.
const W = "[\\p{L}\\p{N}_]";

const SCALE_WORD = `(?:${pyIgnoreCase("thousand|million|billion|trillion|lakhs?|lacs?|crores?")})`;

const SCALE_ABBREVIATION = pyIgnoreCase("k|mn|m|bn|b|tn|t|cr");

// Codes read as the currency they stand for, so "Rs 500" is rupees. "INR" is left out:
// it is also the International Normalized Ratio ("Patient INR 3.1 on warfarin"), and an
// unexpanded "INR 500" still reads fine as letters.
const CURRENCY_CODES: Readonly<Record<string, string>> = {
  Rs: "₹",
};

// A currency is written as a symbol ("$5") or as a code ("Rs 5", "Rs. 5"). A code must
// start at a word boundary so it is not read inside a word ("cars 500"); a symbol needs
// no such guard because a code may sit right in front of it ("US$5"). The codes are
// matched case-sensitively so "RS232 port" or "Audi RS3" is not read as rupees, and
// the trailing dot of "Rs." is allowed by the `\.?` suffix.
const CURRENCY_START = `(?:[€£¥₹$]|(?<!${W})(?:${Object.keys(CURRENCY_CODES).join("|")})\\.?)`;

// An amount may be followed by scale words ("$2.5 billion", "₹1.5 lakh crore") or an
// abbreviation ("$2.5bn"), which multiply the whole amount, so the fraction is part
// of the number rather than a subunit. The amount must end at a word boundary, so an
// unrecognised suffix ("$1.5x") is left alone instead of being read as cents.
// The whole amount accepts Indian lakh/crore grouping ("₹1,00,000") as well as
// thousands grouping ("$1,000,000"), and may be left out before a fraction ("$.99");
// the lookbehind after the fraction keeps a bare symbol from matching.
// Python's `\b` after a scale is rebuilt with `(?!W)`.
const CURRENCY_SOURCE =
  `(${CURRENCY_START})\\s*(${GROUPED_DIGITS}|(?=\\.\\p{Nd}))(?!\\p{Nd})` +
  "(?:\\.(\\p{Nd}+))?(?<=\\p{Nd})(?!\\.\\p{Nd})" +
  `(?:\\s+(${SCALE_WORD}(?:\\s+${SCALE_WORD})*)(?!${W})|(${SCALE_ABBREVIATION})(?!${W}))?(?!${W})`;

const CURRENCY_RE = new RegExp(CURRENCY_SOURCE, "gu");

// An amount followed by a dash (unspaced, or with a space on both sides) and another
// amount is a range. A dash before the second amount's symbol with a space only on
// its left ("$10 -$5") is a minus sign instead.
const CURRENCY_RANGE_RE = new RegExp(
  `(${CURRENCY_SOURCE})(?:[-–]|\\s[-–]\\s)(?=${CURRENCY_START}\\s*\\p{Nd})`,
  "gu",
);

// A range may write the symbol only once, and a scale only on its last amount ("$10-20",
// "$20-30 million"). Only an unspaced dash counts here, since "$50 - 2 nights" is not a
// range, and the second number must not be part of a percentage, a word or a longer
// dashed number ("$10-20%", "$50-3-day pass"). The scale is possessive, so a word joined
// to it ("$3-4 million-a-year") rejects the range instead of leaving the scale out.
// JS has no possessive quantifier: `(X)?+` becomes `(?:(?=(X))\8|(?!X))`, which takes
// X's first match and never gives it back.
const SECOND_SCALE = `\\s+${SCALE_WORD}(?:\\s+${SCALE_WORD})*(?!${W})|(?:${SCALE_ABBREVIATION})(?!${W})`;
const SHARED_SYMBOL_RANGE_RE = new RegExp(
  `(${CURRENCY_SOURCE})[-–](\\p{Nd}[\\p{Nd},]*(?:\\.\\p{Nd}+)?)` +
    `(?:(?=(${SECOND_SCALE}))\\8|(?!${SECOND_SCALE}))` +
    `(?!${W}|%|[.,/:]\\p{Nd}|[-–]${W}|\\s*%)`,
  "gu",
);

const NEGATIVE_CURRENCY_RE = minusBefore(`${CURRENCY_START}\\s*\\.?\\p{Nd}`);

function amountToWords(n: bigint, singular: string, plural: string): string {
  const words = num2words(n, { lang: "en" });
  const unit = n === 1n ? singular : plural;
  return `${words} ${unit}`;
}

/**
 * Spell `whole` and the digits of `fracStr` (2, "50" is "two point five").
 *
 * Trailing zeros in `fracStr` are not read out.
 */
function spellDecimal(whole: bigint, fracStr: string): string {
  let number = num2words(whole, { lang: "en" });
  const fraction = fracStr.replace(/0+$/, "");
  if (fraction) {
    number += ` point ${Array.from(fraction)
      .map((d) => num2words(Number(toAsciiDigits(d)), { lang: "en" }))
      .join(" ")}`;
  }
  return number;
}

/** The groups of a `CURRENCY_RE` match: code, whole, fraction, scale words, abbreviation. */
type CurrencyGroups = readonly [
  string,
  string,
  string | undefined,
  string | undefined,
  string | undefined,
];

function currencyMatch(groups: CurrencyGroups): string {
  const [code, wholeMatch, fracStr, scaleWords, scaleAbbreviation] = groups;
  // A code stands for a symbol: "Rs 500" is read like "₹500".
  const symbol = CURRENCY_CODES[code.replace(/\.+$/, "")] ?? code;
  // An amount without a leading zero ("$.99") has no whole part.
  const wholeStr = wholeMatch.replaceAll(",", "") || "0";

  const currency = CURRENCY_MAP[symbol] ?? (["unit", "units", "cent", "cents"] as const);
  const [singular, plural, cSingular, cPlural] = currency;

  const whole = BigInt(toAsciiDigits(wholeStr));

  const scale = scaleWords || scaleAbbreviation;
  if (scale) {
    // "$2.5 billion" and "$2.5bn" read "two point five billion dollars": the fraction
    // belongs to the scaled number, and the unit is always plural. Case-insensitive
    // matching also accepts look-alike letters ("thouſand"), which are read as written.
    const spoken = scale
      .toLowerCase()
      .trim()
      .split(/\s+/)
      .map((word) => SCALES[word] ?? word)
      .join(" ");
    return `${spellDecimal(whole, fracStr ?? "")} ${spoken} ${plural}`;
  }

  let result = amountToWords(whole, singular, plural);

  if (fracStr && cSingular && cPlural) {
    const frac = BigInt(toAsciiDigits(Array.from(fracStr).slice(0, 2).join("").padEnd(2, "0")));
    if (frac > 0n) {
      result += ` and ${amountToWords(frac, cSingular, cPlural)}`;
    } else if (fracStr.replace(/^0+|0+$/g, "")) {
      // No whole cents but a non-zero fraction ("$0.0085"): "zero dollars" would
      // misstate the price, so read the amount as a decimal.
      return `${spellDecimal(whole, fracStr)} ${plural}`;
    }
  }

  return result;
}

/** Write a range with one symbol ("$10-20") in full ("$10 to $20"). */
function repeatSymbol(matchText: string, groups: readonly (string | undefined)[]): string {
  let first = groups[0] as string;
  const symbol = groups[1] as string;
  const whole = groups[2] as string;
  const fraction = groups[3];
  const second = groups[6] as string;
  const secondScale = groups[7] || "";
  if (!(groups[4] || groups[5])) {
    // A range goes up: in "$99-12 month plan" the second number is not a price.
    const low = Number(toAsciiDigits(`${whole.replaceAll(",", "") || "0"}.${fraction || "0"}`));
    if (Number(toAsciiDigits(second.replaceAll(",", ""))) <= low) {
      return matchText;
    }
    first += secondScale;
  } else if (!secondScale) {
    return matchText;
  }
  return `${first} to ${symbol}${second}${secondScale}`;
}

/**
 * Expand a match, keeping a currency code written directly before the symbol separate.
 *
 * `US$5` otherwise becomes `USfive dollars`: the substitution replaces the
 * symbol, so the code and the spoken amount end up glued together.
 */
function keepCodeApart(groups: CurrencyGroups, offset: number, text: string): string {
  const spoken = currencyMatch(groups);
  if (offset && isAlpha(text.slice(0, offset).match(/.$/su)?.[0])) {
    return ` ${spoken}`;
  }
  return spoken;
}

/** Split `String.replace` callback args into (match, groups, offset, input). */
function replaceArgs(args: unknown[]): {
  match: string;
  groups: (string | undefined)[];
  offset: number;
  input: string;
} {
  const end = typeof args[args.length - 1] === "object" ? args.length - 3 : args.length - 2;
  return {
    match: args[0] as string,
    groups: args.slice(1, end) as (string | undefined)[],
    offset: args[end] as number,
    input: args[end + 1] as string,
  };
}

/**
 * Expand currency amounts to their spoken form.
 *
 * @param text Input text possibly containing currency expressions.
 * @param _textType Text type of the text frame (unused).
 * @returns Text with currency amounts replaced by spoken equivalents.
 *
 * @example
 * ```ts
 * const result = await expandCurrency("Your balance is $42.50", "*");
 * // "Your balance is forty-two dollars and fifty cents"
 * ```
 */
export async function expandCurrency(text: string, _textType: string | TextType): Promise<string> {
  text = text.replace(SHARED_SYMBOL_RANGE_RE, (...args: unknown[]) => {
    const { match, groups } = replaceArgs(args);
    return repeatSymbol(match, groups);
  });
  text = text.replace(CURRENCY_RANGE_RE, (_m, first: string) => `${first} to `);
  text = sayMinus(NEGATIVE_CURRENCY_RE, text);
  return text.replace(CURRENCY_RE, (...args: unknown[]) => {
    const { groups, offset, input } = replaceArgs(args);
    return keepCodeApart(groups as unknown as CurrencyGroups, offset, input);
  });
}
