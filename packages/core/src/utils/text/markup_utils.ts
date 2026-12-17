// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/utils/text/markup_utils.py

/**
 * Shared XML/SSML markup utilities for text matching and cursor advancement.
 *
 * What counts as a tag is decided in one place, `markupEnd`, by the character
 * right after the `'<'`: a tag opens with a letter, `'/'`, `'!'` or `'?'`
 * (`<break/>`, `</spell>`, `<!-- -->`), or is a single digit- or `'#'`-led
 * word such as Rime's `<500.0>`, `<400ms>` or MiniMax's `<#0.5#>`. Any other
 * `'<'` is content, so comparisons like `"3 < 5 and 7 > 2"` or `"a <= b"` are
 * left alone.
 *
 * Two views of markup are built on that rule, and they differ on a single point
 * -- a `'<'` that could open a tag but has no `'>'` yet:
 *
 * - `stripMarkup` treats it as an open tag and swallows the rest of the
 *   string. Correct for a *fragment* that may have been cut mid-tag, such as a
 *   single token from a TTS word-timestamp stream.
 * - `stripCompleteMarkup` treats it as content. Correct for a *complete*
 *   text, where an unclosed `'<'` is real (`"<3"`).
 *
 * Every markup decision in the word-timestamp path routes through these, so the
 * callers can't disagree about which characters are a tag.
 *
 * Positions are UTF-16 code unit offsets, as everywhere in JavaScript.
 */

/**
 * Yield `[rawIndex, char]` for each character of `text` outside markup.
 *
 * The fragment-tolerant view of markup shared by `stripMarkup` and
 * `rawOffsetAfterCleanChars`, so the two can't disagree. A tag still open at
 * the end of `text` swallows the rest of it.
 */
function* iterCleanChars(text: string): Generator<[number, string]> {
  let pos = 0;
  while (pos < text.length) {
    const end = markupEnd(text, pos, { fragment: true });
    if (end !== null) {
      pos = end;
    } else {
      yield [pos, text[pos] as string];
      pos += 1;
    }
  }
}

/**
 * Remove XML/SSML-like markup from a possibly-truncated text fragment.
 *
 * Syntax-based, not tag-name based: removes every tag `markupEnd` recognizes
 * and preserves text outside them. A tag still open at the end swallows the
 * rest of `text`, matching how a raw word-timestamp token can arrive mid-tag
 * (see `iterCleanChars`).
 *
 * For a *complete* text, use `stripCompleteMarkup` instead.
 *
 * Used by `TextSegmentMap` to match a word against a segment, where the
 * incoming word may be a fragment of a still-open tag.
 */
export function stripMarkup(text: string): string {
  let out = "";
  for (const [, ch] of iterCleanChars(text)) out += ch;
  return out;
}

/**
 * What may follow a tag's `'<'`: a letter, `'/'`, `'!'` or `'?'` and then
 * anything up to the `'>'`, or a digit- or `'#'`-led word with no spaces.
 *
 * `\p{Nd}` is Python's Unicode `\d` (the patterns use the `u` flag).
 */
const TAG_BODY = "(?:[A-Za-z/!?][^>]*|[\\p{Nd}#][^>\\s]*)";

/** A complete tag, from its `'<'` to its `'>'`. */
const COMPLETE_MARKUP_RE = new RegExp(`<${TAG_BODY}>`, "gu");

/** `COMPLETE_MARKUP_RE` anchored where matching starts (Python's `pattern.match(text, pos)`). */
const COMPLETE_MARKUP_AT_RE = new RegExp(`<${TAG_BODY}>`, "uy");

/** A `'<'` at the end of a fragment that could still become a tag. */
const OPEN_MARKUP_AT_RE = new RegExp(`<${TAG_BODY}?$`, "uy");

/**
 * Fills a span the caller has marked as markup, for text no one reads.
 *
 * A run of it counts as a tag in `markupEnd`, and so is crossed for free by
 * `advanceByChars` and `advanceByAlnums` (in `alnum_utils`).
 */
export const LLM_MARKUP_MASK = "\x00";

/**
 * Return the position just past the tag that starts at `pos`, or null.
 *
 * The single definition of a tag in the word-timestamp path (see the module
 * docs). A run of `LLM_MARKUP_MASK` also counts as one.
 *
 * @param text The text to look in.
 * @param pos Where the tag would start.
 * @param options.fragment Whether `text` may end mid-tag. If so, a `'<'` that
 *   could still open a tag but has no `'>'` runs to the end of `text`.
 * @returns The position just past the tag, or null when no tag starts at `pos`.
 */
export function markupEnd(
  text: string,
  pos: number,
  options: { fragment?: boolean } = {},
): number | null {
  if (pos >= text.length) {
    return null;
  }
  if (text[pos] === LLM_MARKUP_MASK) {
    let end = pos;
    while (end < text.length && text[end] === LLM_MARKUP_MASK) {
      end += 1;
    }
    return end;
  }
  if (text[pos] !== "<") {
    return null;
  }
  COMPLETE_MARKUP_AT_RE.lastIndex = pos;
  const match = COMPLETE_MARKUP_AT_RE.exec(text);
  if (match) {
    return pos + match[0].length;
  }
  if (options.fragment ?? false) {
    OPEN_MARKUP_AT_RE.lastIndex = pos;
    if (OPEN_MARKUP_AT_RE.test(text)) {
      return text.length;
    }
  }
  return null;
}

/** Return true if `text` holds a tag, or a `'<'` that could still open one. */
export function hasMarkup(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (markupEnd(text, i, { fragment: true }) !== null) {
      return true;
    }
  }
  return false;
}

/**
 * Remove well-formed '<...>' markup from a complete, static text.
 *
 * Unlike `stripMarkup`, only strips complete tags -- a `'<'` with no later
 * `'>'` is left in place as real content rather than swallowing the rest of
 * `text`, since there is no streamed fragment here that could be mid-tag.
 *
 * Used by `TextSegment.isTransformed`, by `alnumOnly`, and by
 * `WordCompletionTracker` to default `userFacingText` to a tag-free string.
 */
export function stripCompleteMarkup(text: string): string {
  return text.replace(COMPLETE_MARKUP_RE, "");
}

/**
 * Return the raw offset into `text` just past its `n`-th markup-stripped char.
 *
 * Inverse of `stripMarkup` for a prefix: where `stripMarkup` collects every
 * non-markup char, this finds the raw index one past the `n`-th of them --
 * converting a match measured in markup-stripped space back to a raw offset.
 * Returns `text.length` when `text` has fewer than `n` non-markup chars.
 */
export function rawOffsetAfterCleanChars(text: string, n: number): number {
  if (n <= 0) {
    return 0;
  }
  let seen = 0;
  for (const [i] of iterCleanChars(text)) {
    seen += 1;
    if (seen === n) {
      return i + 1;
    }
  }
  return text.length;
}

/**
 * Split `text` into alternating runs of tagged and untagged words.
 *
 * A word is considered tagged if it overlaps a complete `'<...>'` pair. A lone
 * `'<'` is treated as content, not as the start of a tag (see
 * `stripCompleteMarkup`). Consecutive words with the same classification form
 * a single run, so whitespace inside a tag such as `<phoneme alphabet="ipa">`
 * never splits the words it spans across runs.
 *
 * Text with no markup yields a single run, unchanged.
 *
 * Used by `TextSegmentMap` when it builds its segments, to give a tag one of
 * its own.
 *
 * @example
 * splitMarkupRuns("I love to count <spell>1234</spell>.");
 * // -> ["I love to count ", "<spell>1234</spell>."]
 */
export function splitMarkupRuns(text: string): string[] {
  const tagSpans: [number, number][] = [];
  for (const m of text.matchAll(COMPLETE_MARKUP_RE)) {
    tagSpans.push([m.index, m.index + m[0].length]);
  }
  if (tagSpans.length === 0) {
    return text ? [text] : [];
  }

  const runs: string[] = [];
  let runIsTagged: boolean | null = null;
  let pos = 0;

  for (const token of text.split(/(\s+)/)) {
    if (!token) {
      continue;
    }
    const start = pos;
    const end = pos + token.length;
    pos = end;
    const isTagged = tagSpans.some(([tagStart, tagEnd]) => tagStart < end && start < tagEnd);
    if (isTagged === runIsTagged) {
      runs[runs.length - 1] += token;
    } else {
      runs.push(token);
      runIsTagged = isTagged;
    }
  }

  return runs;
}
