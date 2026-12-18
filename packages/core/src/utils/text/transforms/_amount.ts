// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/utils/text/transforms/_amount.py

/** Shared handling of how an amount is written, for the number-like transforms. */

// Regex fragments here are sources for `u`-flag regular expressions: `\p{Nd}` is
// Python's Unicode `\d`, and `[\p{L}\p{N}_]` its Unicode `\w`.

/**
 * A whole number written with thousands grouping ("1,000,000"), Indian lakh/crore
 * grouping ("1,00,000") or no grouping. Meant to sit inside a capture group.
 */
export const GROUPED_DIGITS =
  "\\p{Nd}{1,2}(?:,\\p{Nd}{2})+,\\p{Nd}{3}|\\p{Nd}{1,3}(?:,\\p{Nd}{3})*|\\p{Nd}+";

/**
 * Build a pattern for a minus sign touching an amount.
 *
 * The sign must not follow a word character, `.` or `,`, so a hyphen inside
 * "5-10", "555-1234" or "COVID-19" is not a minus. A spaced dash such as
 * "10 - 5" does not touch the amount, so it is not matched either.
 *
 * @param amountStart Regex fragment (`u`-flag source) for the first character
 *   of the amount.
 * @returns A global pattern matching only the sign (hyphen or Unicode minus).
 */
export function minusBefore(amountStart: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}_.,])[-−](?=${amountStart})`, "gu");
}

/** Replace each sign matched by `pattern` with the word "minus ". */
export function sayMinus(pattern: RegExp, text: string): string {
  return text.replace(pattern, "minus ");
}

/**
 * Build a pattern for the missing leading zero of a decimal such as ".5".
 *
 * Substituting `"0"` at each match writes the decimal in full (`"0.5"`), so a
 * transform reads it like any other. The dot must not follow a word character
 * or another dot, so the end of a dotted sequence ("1.2.3", "v1.5") or an
 * ellipsis ("...5") is not a decimal.
 *
 * @param amountEnd Regex fragment (`u`-flag source) for what must follow the
 *   decimal's digits.
 * @returns A global pattern matching the empty position in front of the dot.
 */
export function missingZero(amountEnd: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}_.])(?=\\.\\p{Nd}+${amountEnd})`, "gu");
}

// Python's re.IGNORECASE also matches "ı"/"İ" for "i", "ſ" for "s" and the
// Kelvin sign for "k"; JS's `i` flag differs, and the `(?-i:...)` modifier
// upstream uses is missing on Node 22.
const _PY_CASE_EXTRAS: Readonly<Record<string, string>> = { i: "İı", k: "K", s: "ſ" };

/**
 * Pipedog-only: rewrite the ASCII letters of a plain regex source (words and
 * `|`, no escapes) as classes of what Python's `re.IGNORECASE` matches, so the
 * pattern matches case-insensitively without the `i` flag.
 *
 * @param source A regex source made of literal words joined by `|`.
 * @returns The same source with each ASCII letter as a case class.
 */
export function pyIgnoreCase(source: string): string {
  return source.replace(/[A-Za-z]/g, (c) => {
    const lower = c.toLowerCase();
    return `[${lower}${lower.toUpperCase()}${_PY_CASE_EXTRAS[lower] ?? ""}]`;
  });
}
