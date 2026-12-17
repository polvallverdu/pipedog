// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_markup_utils.py

import { describe, expect, test } from "bun:test";

import {
  advanceByAlnums,
  advanceByChars,
  alnumOnly,
  hasAlnum,
} from "../src/utils/text/alnum_utils.ts";
import {
  LLM_MARKUP_MASK,
  markupEnd,
  rawOffsetAfterCleanChars,
  splitMarkupRuns,
  stripCompleteMarkup,
  stripMarkup,
} from "../src/utils/text/markup_utils.ts";

describe("TestStripMarkupHelpers", () => {
  // The markup-stripping primitives behind TextSegmentMap._markup_hop.

  test("test_strip_markup_removes_tags", () => {
    expect(stripMarkup("<b>hi</b> there")).toEqual("hi there");
  });

  test("test_strip_markup_preserves_non_markup", () => {
    expect(stripMarkup("1234-5678")).toEqual("1234-5678");
  });

  test("test_strip_markup_unclosed_tag_swallows_rest", () => {
    // A '<' with no closing '>' consumes to the end (how a mid-tag fragment reads).
    expect(stripMarkup("keep <phoneme attr")).toEqual("keep ");
  });

  test("test_strip_markup_stray_gt_is_kept", () => {
    expect(stripMarkup("a > b")).toEqual("a > b");
  });

  test("test_raw_len_maps_clean_prefix_to_raw_offset", () => {
    // "hello" (5 clean chars) ends just before "</speak>" at raw index 12.
    expect(rawOffsetAfterCleanChars("<speak>hello</speak>", 5)).toEqual(12);
  });

  test("test_raw_len_identity_without_markup", () => {
    expect(rawOffsetAfterCleanChars("1234-5678", 9)).toEqual(9);
  });

  test("test_raw_len_zero_or_negative_is_zero", () => {
    expect(rawOffsetAfterCleanChars("<b>x</b>", 0)).toEqual(0);
  });

  test("test_raw_len_beyond_available_returns_full_length", () => {
    expect(rawOffsetAfterCleanChars("<b>x</b>", 99)).toEqual("<b>x</b>".length);
  });

  test("test_raw_len_agrees_with_strip_markup", () => {
    // Consuming len(strip_markup(t)) clean chars must land exactly at the raw
    // offset just past the last clean char: t[:pos] must strip down to the
    // same clean text (nothing missing), and t[pos] must be either past the
    // end of t or the start of trailing markup (nothing extra).
    for (const t of ["<speak>hello</speak>", "1234-5678", "<a>x</a><b>y</b>", "plain"]) {
      const clean = stripMarkup(t);
      const pos = rawOffsetAfterCleanChars(t, clean.length);
      expect(stripMarkup(t.slice(0, pos))).toEqual(clean);
      expect(pos === t.length || t[pos] === "<").toBe(true);
    }
  });
});

describe("TestStripCompleteMarkupHelper", () => {
  // strip_complete_markup() is used on complete texts where, unlike
  // strip_markup(), a lone unmatched '<' is real content rather than a truncated tag.

  test("test_strip_complete_markup_removes_well_formed_tags", () => {
    expect(stripCompleteMarkup("<b>hi</b> there")).toEqual("hi there");
  });

  test("test_strip_complete_markup_keeps_unmatched_angle_bracket", () => {
    expect(stripCompleteMarkup("5 < 10")).toEqual("5 < 10");
  });

  test("test_strip_complete_markup_keeps_emoticon", () => {
    expect(stripCompleteMarkup("I love you <3 always")).toEqual("I love you <3 always");
  });

  test("test_strip_complete_markup_keeps_comparisons", () => {
    expect(stripCompleteMarkup("Is 3 < 5 and 7 > 2?")).toEqual("Is 3 < 5 and 7 > 2?");
  });

  test("test_strip_complete_markup_keeps_unspaced_comparisons", () => {
    for (const text of ["Is 3<5 and 7>2?", "Is a <= b and c >= d?", "I love you <3 and you > me"]) {
      expect(stripCompleteMarkup(text)).toEqual(text);
    }
  });

  test("test_strip_complete_markup_strips_numeric_pause_tag", () => {
    expect(stripCompleteMarkup("Hello <500.0> world")).toEqual("Hello  world");
    expect(stripCompleteMarkup("Hello <500> world")).toEqual("Hello  world");
    expect(stripCompleteMarkup("<400ms> <cheerful> Bye!")).toEqual("  Bye!");
  });

  test("test_strip_complete_markup_strips_minimax_pause_tag", () => {
    expect(stripCompleteMarkup("Sure <#0.5#> one moment")).toEqual("Sure  one moment");
  });

  test("test_strip_complete_markup_strips_closing_tag_and_comment", () => {
    expect(stripCompleteMarkup("a <!-- note --> b </spell>")).toEqual("a  b ");
  });
});

describe("TestSplitMarkupRuns", () => {
  // split_markup_runs() gives a tag its own run so TextSegmentMap._build can
  // give it its own segment, keeping the atomic span down to the tagged words.

  test("test_no_markup_yields_single_run", () => {
    expect(splitMarkupRuns("just plain text")).toEqual(["just plain text"]);
  });

  test("test_empty_text_yields_no_runs", () => {
    expect(splitMarkupRuns("")).toEqual([]);
  });

  test("test_tag_is_split_from_surrounding_text", () => {
    expect(splitMarkupRuns("I love to count <spell>1234</spell>.")).toEqual([
      "I love to count ",
      "<spell>1234</spell>.",
    ]);
  });

  test("test_whitespace_inside_a_tag_does_not_split_it", () => {
    expect(splitMarkupRuns('say <phoneme alphabet="ipa">Siobhan</phoneme> now')).toEqual([
      "say ",
      '<phoneme alphabet="ipa">Siobhan</phoneme>',
      " now",
    ]);
  });

  test("test_lone_angle_bracket_is_content", () => {
    expect(splitMarkupRuns("5 < 10 always")).toEqual(["5 < 10 always"]);
  });

  test("test_comparisons_are_content", () => {
    expect(splitMarkupRuns("Is 3 < 5 and 7 > 2?")).toEqual(["Is 3 < 5 and 7 > 2?"]);
    expect(splitMarkupRuns("Is 3<5 and 7>2?")).toEqual(["Is 3<5 and 7>2?"]);
  });

  test("test_numeric_pause_tag_gets_its_own_run", () => {
    expect(splitMarkupRuns("Hello <500.0> world")).toEqual(["Hello ", "<500.0>", " world"]);
  });

  test("test_runs_concatenate_back_to_the_input", () => {
    for (const text of [
      "I love to count <spell>1234</spell>.",
      'say <phoneme alphabet="ipa">Siobhan</phoneme> now',
      "<break/>hello",
      "plain",
    ]) {
      expect(splitMarkupRuns(text).join("")).toEqual(text);
    }
  });
});

describe("TestHasAlnum", () => {
  // has_alnum() is the predicate form of alnum_only(), markup included.

  test("test_agrees_with_alnum_only", () => {
    for (const text of [
      "hello",
      "",
      "   ",
      "<break/>",
      "<b>hi</b>",
      "!!!",
      "😊",
      "5 < 10",
      "1234",
    ]) {
      expect(hasAlnum(text), text).toEqual(Boolean(alnumOnly(text)));
    }
  });

  test("test_tag_name_is_not_content", () => {
    expect(hasAlnum("<break/>")).toBe(false);
  });
});

describe("TestOneTagRule", () => {
  // Every helper that decides what a tag is agrees on the same text.

  const COMPARISONS = "Is 3 < 5 and 7 > 2?";

  test("test_markup_end", () => {
    expect(markupEnd("a <break/> b", 2)).toEqual(10);
    expect(markupEnd("a <#0.5#> b", 2)).toEqual(9);
    expect(markupEnd(COMPARISONS, 5)).toBeNull();
    expect(markupEnd("3<5 and 7>2", 1)).toBeNull();
    expect(markupEnd("I love you <3", 11)).toBeNull();
    expect(markupEnd("a", 0)).toBeNull();
  });

  test("test_markup_end_fragment_runs_an_open_tag_to_the_end", () => {
    expect(markupEnd("Hi <brea", 3, { fragment: true })).toEqual(8);
    expect(markupEnd("Hi <", 3, { fragment: true })).toEqual(4);
    expect(markupEnd("Hi < 5", 3, { fragment: true })).toBeNull();
  });

  test("test_markup_end_crosses_a_masked_run", () => {
    const text = `a${LLM_MARKUP_MASK.repeat(3)}b`;
    expect(markupEnd(text, 1)).toEqual(4);
  });

  test("test_comparisons_are_content_everywhere", () => {
    const text = COMPARISONS;
    expect(stripMarkup(text)).toEqual(text);
    expect(stripCompleteMarkup(text)).toEqual(text);
    expect(alnumOnly(text)).toEqual("is35and72");
    // "Is 3" is four characters / three letters and digits: no cursor
    // reaches into the comparison.
    expect(advanceByChars(text, 0, 4)).toEqual(4);
    expect(advanceByAlnums(text, 0, 3)).toEqual(4);
    expect(advanceByAlnums(text, 4, 1)).toEqual(8);
  });

  test("test_unclosed_tag_is_not_taken_as_punctuation", () => {
    expect(advanceByAlnums("Hi<break", 0, 2)).toEqual(2);
    expect(advanceByAlnums("3<5 and", 0, 1)).toEqual(2);
  });

  test("test_minimax_pause_tag_is_markup_everywhere", () => {
    const text = "Sure <#0.5#> one";
    expect(stripMarkup(text)).toEqual("Sure  one");
    expect(stripCompleteMarkup(text)).toEqual("Sure  one");
    expect(alnumOnly(text)).toEqual("sureone");
    expect(advanceByChars(text, 5, 1)).toEqual(13);
    expect(advanceByAlnums(text, 0, 5)).toEqual(text.length - 2);
  });
});
