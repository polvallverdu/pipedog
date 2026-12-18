// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/utils/text/transforms/units.py

/** Expand unit abbreviations into their spoken form for TTS. */

import type { TextType } from "../../../frames/frames.ts";
import { missingZero, pyIgnoreCase, sayMinus } from "./_amount.ts";

/** Maps unit abbreviation to (singular, plural) spoken forms. */
const UNIT_MAP: Readonly<Record<string, readonly [string, string]>> = {
  km: ["kilometer", "kilometers"],
  kms: ["kilometer", "kilometers"],
  m: ["meter", "meters"],
  cm: ["centimeter", "centimeters"],
  mm: ["millimeter", "millimeters"],
  mi: ["mile", "miles"],
  ft: ["foot", "feet"],
  in: ["inch", "inches"],
  yd: ["yard", "yards"],
  kg: ["kilogram", "kilograms"],
  kgs: ["kilogram", "kilograms"],
  g: ["gram", "grams"],
  mg: ["milligram", "milligrams"],
  lb: ["pound", "pounds"],
  lbs: ["pound", "pounds"],
  oz: ["ounce", "ounces"],
  l: ["liter", "liters"],
  ml: ["milliliter", "milliliters"],
  mph: ["mile per hour", "miles per hour"],
  kph: ["kilometer per hour", "kilometers per hour"],
  kmh: ["kilometer per hour", "kilometers per hour"],
  gb: ["gigabyte", "gigabytes"],
  mb: ["megabyte", "megabytes"],
  kb: ["kilobyte", "kilobytes"],
  tb: ["terabyte", "terabytes"],
  hz: ["hertz", "hertz"],
  khz: ["kilohertz", "kilohertz"],
  mhz: ["megahertz", "megahertz"],
  ghz: ["gigahertz", "gigahertz"],
  hr: ["hour", "hours"],
  hrs: ["hour", "hours"],
  min: ["minute", "minutes"],
  mins: ["minute", "minutes"],
  sec: ["second", "seconds"],
  secs: ["second", "seconds"],
};

// Maps a time unit written after a slash to its spoken form, making the unit
// before the slash a rate: "km/h", "m/s", "MB/s".
const PER_UNIT_MAP: Readonly<Record<string, string>> = {
  h: "hour",
  hr: "hour",
  hour: "hour",
  s: "second",
  sec: "second",
  second: "second",
  min: "minute",
  minute: "minute",
};

// Single-letter units that are also common English words: only expand when
// they appear immediately after a digit with no intervening space, e.g. "5m"
// but not "1 m people" (where "m" is a word) or "1 in 5" (preposition).
const AMBIGUOUS_UNITS = new Set(["in", "m", "g", "l"]);

/**
 * Join units into a regex alternation, longest first so prefixes don't win.
 *
 * A stable sort, like Python's `sorted`, so equal lengths keep insertion order.
 * The unit names are plain letters, so they need no escaping.
 */
function alternation(units: Iterable<string>): string {
  return [...units].sort((a, b) => b.length - a.length).join("|");
}

// Translation notes: upstream compiles some of these patterns with
// re.IGNORECASE and exempts the acronyms with `(?-i:...)`. pyIgnoreCase()
// spells the case-insensitive alternations out instead, so no pattern needs
// the `i` flag or the modifier (missing on Node 22). `\p{Nd}` is Python's
// Unicode `\d`, and Python's `\b` after a unit is `(?!W)` with Unicode `\w`.
const W = "[\\p{L}\\p{N}_]";

/** Build the regex for a degree sign and its optional scale letter. */
function degreeTail(scale: string): string {
  return `°(?:\\s*${scale}(?![a-zA-Z])|(?![a-zA-Z\\p{Nd}]))`;
}

const ALL_UNITS = alternation(Object.keys(UNIT_MAP));
const PER_UNITS = alternation(Object.keys(PER_UNIT_MAP));
const UNAMBIGUOUS_UNITS = alternation(Object.keys(UNIT_MAP).filter((u) => !AMBIGUOUS_UNITS.has(u)));
// Liters are also written with a capital "L".
const AMBIGUOUS_UNIT_ALT = alternation([...AMBIGUOUS_UNITS, "L"]);
// Time units skipped in capitals, where they collide with acronyms ("the Q3 HR report").
const NOT_ACRONYM_UNIT = `(?!(?:HRS?|MINS?|SECS?)(?!${W}))`;

// A rate expands whole, so it is matched before single units. The slash marks
// any unit as one, so even an ambiguous unit may follow a space ("9.8 m/s").
// Optional spaces around the slash cover the common written form "km / h".
const RATE_RE = new RegExp(
  `(\\p{Nd}+(?:\\.\\p{Nd}+)?)\\s*${NOT_ACRONYM_UNIT}(${pyIgnoreCase(ALL_UNITS)})\\s*/\\s*(${pyIgnoreCase(PER_UNITS)})(?!${W})`,
  "gu",
);

// Unambiguous units allow optional whitespace between the number and the unit.
const UNIT_RE = new RegExp(
  `(\\p{Nd}+(?:\\.\\p{Nd}+)?)\\s*${NOT_ACRONYM_UNIT}(${pyIgnoreCase(UNAMBIGUOUS_UNITS)})(?!${W})`,
  "gu",
);

// Ambiguous units require the unit to follow the digit with no space, and match
// case-sensitively: "5M" (million) and "5G" (the network) are not meters or grams.
const AMBIGUOUS_UNIT_RE = new RegExp(
  `(\\p{Nd}+(?:\\.\\p{Nd}+)?)(${AMBIGUOUS_UNIT_ALT})(?!${W})`,
  "gu",
);

// Degrees: "25°C", "25°c", "72 °F", "a 90° turn". The degree sign is not a word, so a TTS
// engine may skip it or read the scale letter on its own ("twenty-five C").
const DEGREE_RE = new RegExp(`(\\p{Nd}+(?:\\.\\p{Nd}+)?)\\s*${degreeTail("([CFcf])")}`, "gu");
const DEGREE_SCALES: Readonly<Record<string, string>> = { C: " Celsius", F: " Fahrenheit" };

// What follows the number of a quantity that expandUnits will rewrite: a degree,
// a rate, an unambiguous unit, or an ambiguous unit written tight against the number.
const ATTACHED_UNIT =
  `(?:\\s*${degreeTail("[CFcf]")}` +
  `|\\s*(?:${ALL_UNITS})\\s*/\\s*(?:${PER_UNITS})(?!${W})` +
  `|\\s*(?:${UNAMBIGUOUS_UNITS})(?!${W})` +
  `|(?:${AMBIGUOUS_UNIT_ALT})(?!${W}))`;
const UNIT_QUANTITY = `\\p{Nd}[\\p{Nd},]*(?:\\.\\p{Nd}+)?${ATTACHED_UNIT}`;

const MISSING_ZERO_RE = missingZero(ATTACHED_UNIT);

// A range such as "5-10km" or "20 – 25°C": the dash becomes "to". The first
// number must not be glued to a word or another dash ("Q3-5km", "1-2-3km"), and
// the dash is spaced on both sides or neither, so "5km -2km" keeps its minus sign.
// An optional leading minus on either end is spoken as "minus", including a
// Unicode minus, which is also excluded from the lookbehind so "−5–10°C" is
// not treated as a positive range that leaves the sign behind.
const UNIT_RANGE_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_.,\\-–−])(?:([-−])\\s*)?(\\p{Nd}[\\p{Nd},]*(?:\\.\\p{Nd}+)?${ATTACHED_UNIT}?)` +
    `(?:[-–]|\\s[-–]\\s)(?:([-−])\\s*)?(?=${UNIT_QUANTITY})`,
  "gu",
);

// A minus sign in front of a unit quantity, not a hyphen joined to a preceding
// word or number. Like NEGATIVE_PERCENT_RE, also exclude + and / so a
// tolerance such as "+/-0.5°C" is left alone.
const NEGATIVE_UNIT_RE = new RegExp(`(?<![\\p{L}\\p{N}_.,/+])[-−](?=${UNIT_QUANTITY})`, "gu");

/** Python's `dict[key]`: a missing key raises instead of reading `undefined`. */
function lookup<T>(map: Readonly<Record<string, T>>, key: string): T {
  const value = map[key];
  if (value === undefined) {
    throw new Error(`KeyError: '${key}'`);
  }
  return value;
}

/**
 * Expand unit abbreviations to their full spoken form.
 *
 * A quantity of exactly one takes the singular form of the unit.
 *
 * @param text Input text possibly containing unit expressions.
 * @param _textType Text type of the text frame (unused).
 * @returns Text with unit abbreviations replaced by spoken equivalents.
 *
 * @example
 * ```ts
 * const result = await expandUnits("Run 5km at 100kph", "*");
 * // "Run 5 kilometers at 100 kilometers per hour"
 *
 * const result2 = await expandUnits("Only 1km left", "*");
 * // "Only 1 kilometer left"
 * ```
 */
export async function expandUnits(text: string, _textType: string | TextType): Promise<string> {
  const replace = (_match: string, number: string, unit: string): string => {
    const [singular, plural] = lookup(UNIT_MAP, unit.toLowerCase());
    // Only a bare "1" takes the singular; a decimal such as "1.0" reads as
    // plural in speech.
    return `${number} ${number === "1" ? singular : plural}`;
  };

  const replaceDegrees = (_match: string, number: string, scale: string | undefined): string => {
    const degrees = number === "1" ? "degree" : "degrees";
    return `${number} ${degrees}${DEGREE_SCALES[(scale ?? "").toUpperCase()] ?? ""}`;
  };

  const replaceRate = (match: string, number: string, unit: string, per: string): string =>
    `${replace(match, number, unit)} per ${lookup(PER_UNIT_MAP, per.toLowerCase())}`;

  const replaceRange = (
    _match: string,
    firstMinus: string | undefined,
    first: string,
    secondMinus: string | undefined,
  ): string => `${firstMinus ? "minus " : ""}${first.trimEnd()} to ${secondMinus ? "minus " : ""}`;

  text = text.replace(MISSING_ZERO_RE, "0");
  text = text.replace(UNIT_RANGE_RE, replaceRange);
  text = sayMinus(NEGATIVE_UNIT_RE, text);
  text = text.replace(DEGREE_RE, replaceDegrees);
  text = text.replace(RATE_RE, replaceRate);
  text = text.replace(UNIT_RE, replace);
  return text.replace(AMBIGUOUS_UNIT_RE, replace);
}
