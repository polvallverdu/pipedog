// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_voice_formatting.py

import { describe, expect, test } from "bun:test";

import { alnumOnly } from "../src/utils/text/alnum_utils.ts";
import { normalizeAcronyms } from "../src/utils/text/transforms/acronyms.ts";
import { expandCurrency } from "../src/utils/text/transforms/currency.ts";
import { normalizeDates } from "../src/utils/text/transforms/dates.ts";
import { emailToSpeech } from "../src/utils/text/transforms/email.ts";
import { expandNumbers } from "../src/utils/text/transforms/numbers.ts";
import { expandPercentages } from "../src/utils/text/transforms/percentages.ts";
import { expandPhoneNumbers } from "../src/utils/text/transforms/phone.ts";
import { replaceText } from "../src/utils/text/transforms/replacements.ts";
import { StripMarkdown, stripMarkdown } from "../src/utils/text/transforms/strip_markdown.ts";
import { expandUnits } from "../src/utils/text/transforms/units.ts";
import { VoiceFormatter } from "../src/utils/text/transforms/voice_formatter.ts";

describe("TestStripMarkdown", () => {
  test("test_bold", async () => {
    const result = await stripMarkdown("**Hello** world", "*");
    expect(result).toEqual("Hello world");
  });

  test("test_italic_asterisk", async () => {
    const result = await stripMarkdown("*italic*", "*");
    expect(result).toEqual("italic");
  });

  test("test_italic_underscore", async () => {
    const result = await stripMarkdown("_italic_", "*");
    expect(result).toEqual("italic");
  });

  test("test_headers", async () => {
    const result = await stripMarkdown("# Title\n\nBody", "*");
    expect(result).not.toContain("#");
    expect(result).toContain("Title");
  });

  test("test_atx_headers", async () => {
    for (let level = 1; level < 7; level++) {
      const marker = "#".repeat(level);
      expect({ level, result: await stripMarkdown(`${marker} Title ${marker}`, "*") }).toEqual({
        level,
        result: "Title",
      });
    }

    const cases: Record<string, string> = {
      "## Subtitle ###": "Subtitle",
      "## Title ##\n\nBody": "Title\n\nBody",
      "## Title ##  \r\nBody": "Title\r\nBody",
      "## ##": "",
      "#\nBody": "\nBody",
      "#\r\nBody": "\r\nBody",
      "## Title   ": "Title",
      "# Press `#`": "Press #",
      "# **Title ##**": "Title ##",
      "# [Press #](https://example.com)": "Press #",
      "# Press #```removed```": "Press",
      "# - item ##": "item",
      "## C#": "C#",
      "## Title#": "Title#",
      [String.raw`## Literal \#`]: "Literal #",
      "#hashtag": "#hashtag",
      "####### Literal ##": "####### Literal ##",
      "Text # Title ##": "Text # Title ##",
      "> ## Quoted ##": "Quoted",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect({ text, result: await stripMarkdown(text, "*") }).toEqual({ text, result: expected });
    }
  });

  test("test_inline_code", async () => {
    const result = await stripMarkdown("`code`", "*");
    expect(result).toEqual("code");
  });

  test("test_inline_code_delimiter_lengths", async () => {
    const cases: Record<string, string> = {
      "Use ``__init__`` here.": "Use __init__ here.",
      "Use ``a ` b`` here.": "Use a ` b here.",
      "Use `a `` b` here.": "Use a `` b here.",
      "``one ` two`` and `three`": "one ` two and three",
      "**bold ``a ` b``** end": "bold a ` b end",
      "``first\nsecond``": "first\nsecond",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect({ text, result: await stripMarkdown(text, "*") }).toEqual({ text, result: expected });
    }
  });

  test("test_double_backtick_code_keeps_link_markup", async () => {
    for (const stripUrls of [true, false]) {
      const transform = new StripMarkdown({ stripUrls });
      for (const [text, expected] of [
        ["``[label](url)``", "[label](url)"],
        ["``![alt](image.png)``", "![alt](image.png)"],
      ] as const) {
        expect({ stripUrls, text, result: await transform(text, "*") }).toEqual({
          stripUrls,
          text,
          result: expected,
        });
      }
    }
  });

  test("test_unmatched_code_delimiters", async () => {
    for (const text of ["Use ``unclosed` here.", "Use `unclosed`` here.", "Use ``unclosed here."]) {
      expect({ text, result: await stripMarkdown(text, "*") }).toEqual({ text, result: text });
    }
  });

  test("test_fenced_code_with_backticks_removed", async () => {
    for (const fence of ["```", "~~~"]) {
      const text = `Before ${fence}python\nvalue = \`code\`\n${fence} after \`\`shown\`\`.`;
      expect({ fence, result: await stripMarkdown(text, "*") }).toEqual({
        fence,
        result: "Before  after shown.",
      });
    }
  });

  test("test_inline_code_content_kept", async () => {
    const cases: Record<string, string> = {
      "call `__init__` please": "call __init__ please",
      "`*args`": "*args",
      "`# comment`": "# comment",
      "`> quoted`": "> quoted",
      "`- item`": "- item",
      "**bold `__x__`** end": "bold __x__ end",
      "- `*x*` item": "*x* item",
      "`a_b` and `c*d`": "a_b and c*d",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect({ text, result: await stripMarkdown(text, "*") }).toEqual({ text, result: expected });
    }
  });

  test("test_alnum_preserving", async () => {
    const text = "**Hello** and _world_";
    const result = await stripMarkdown(text, "*");
    expect(alnumOnly(result)).toEqual(alnumOnly(text));
  });

  test("test_link_markup_in_inline_code_kept", async () => {
    const cases: Record<string, string> = {
      "Use `[label](https://example.com)` here.": "Use [label](https://example.com) here.",
      "Use `![alt](image.png)` here.": "Use ![alt](image.png) here.",
      "`[Python](https://example.com/Python_(language))`":
        "[Python](https://example.com/Python_(language))",
    };
    for (const stripUrls of [true, false]) {
      const transform = new StripMarkdown({ stripUrls });
      for (const [text, expected] of Object.entries(cases)) {
        expect({ stripUrls, text, result: await transform(text, "*") }).toEqual({
          stripUrls,
          text,
          result: expected,
        });
      }
    }
  });

  test("test_inline_code_and_normal_links", async () => {
    const cases: Record<string, string> = {
      "[Guide](https://example.com) shows `[label](url)` and `![alt](image.png)`.":
        "Guide shows [label](url) and ![alt](image.png).",
      "Read [`__init__`](https://example.com).": "Read __init__.",
      "[Link](`url`) followed by `[label](target)`.": "Link followed by [label](target).",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect({ text, result: await stripMarkdown(text, "*") }).toEqual({ text, result: expected });
    }
  });

  test("test_no_change_to_plain_text", async () => {
    const text = "Hello world";
    const result = await stripMarkdown(text, "*");
    expect(result).toEqual(text);
  });

  test("test_content_asterisks_kept", async () => {
    const cases: Record<string, string> = {
      "Press * then #": "Press * then #",
      "5 * 3 = 15": "5 * 3 = 15",
      "2 * 3 * 4 = 24": "2 * 3 * 4 = 24",
      "Use the * key, then * again": "Use the * key, then * again",
      "2*3*4 is 24": "2*3*4 is 24",
      "2**3 is 8": "2**3 is 8",
      "Type \\*literal\\* asterisks": "Type *literal* asterisks",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect(await stripMarkdown(text, "*"), text).toEqual(expected);
    }
  });

  test("test_escaped_characters_kept_as_text", async () => {
    const cases: Record<string, string> = {
      "Set my\\_var\\_name first": "Set my_var_name first",
      "Use \\_init\\_ here": "Use _init_ here",
      "\\# Not a heading": "# Not a heading",
      "\\- Not a bullet": "- Not a bullet",
      "\\[Not a link\\](x)": "[Not a link](x)",
      "Keep \\~\\~this\\~\\~": "Keep ~~this~~",
      "A \\\\ backslash": "A \\ backslash",
      "Code `a\\_b` stays": "Code a\\_b stays",
      "C:\\Users\\me": "C:\\Users\\me",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect(await stripMarkdown(text, "*"), text).toEqual(expected);
    }
  });

  test("test_list_bullets", async () => {
    const cases: Record<string, string> = {
      "\n- Coffee for three dollars.": "\nCoffee for three dollars.",
      "- Step one.\n    - Sub step.": "Step one.\n    Sub step.",
      "* item one\n* item two": "item one\nitem two",
      "+ plus item": "plus item",
      "1. First\n2. Second": "1. First\n2. Second",
      "a - b": "a - b",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect(await stripMarkdown(text, "*"), text).toEqual(expected);
    }
  });

  test("test_strikethrough_dropped", async () => {
    const cases: Record<string, string> = {
      "The price was ~~ten~~ eight dollars.": "The price was eight dollars.",
      "It is ~~not ready~~ ready now.": "It is ready now.",
      "~~Old.~~ New.": " New.",
      "About ~~ 5 minutes": "About ~~ 5 minutes",
      "Roughly ~5 minutes": "Roughly ~5 minutes",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect(await stripMarkdown(text, "*"), text).toEqual(expected);
    }
  });

  test("test_links_reduced_to_label", async () => {
    const cases: Record<string, string> = {
      "See [the docs](https://example.com/docs) here.": "See the docs here.",
      "See ![a cat](cat.png) here.": "See a cat here.",
      "Go to [example.com](https://example.com).": "Go to example.com.",
      "Visit https://example.com today": "Visit https://example.com today",
      "[**bold** link](x)": "bold link",
      "See [Python (language)](https://en.wikipedia.org/wiki/Python_(language)) now.":
        "See Python (language) now.",
      '![chart](c.png "Q3 (draft)")': "chart",
      "Read [the [beta] guide](https://example.com/guide).": "Read the [beta] guide.",
      "Open [the page](https://example.com/a_(b) now.": "Open the page now.",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect(await stripMarkdown(text, "*"), text).toEqual(expected);
    }
  });

  test("test_links_kept", async () => {
    const keep = new StripMarkdown({ stripUrls: false });
    const text = "See [the docs](https://example.com/docs) here.";
    expect(await keep(text, "*")).toEqual(text);
  });

  test("test_horizontal_rules", async () => {
    const cases: Record<string, string> = {
      "First part.\n\n---\n\nSecond part.": "First part.\n\n\nSecond part.",
      "* * *\ntext": "text",
      "___\ntext": "text",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect(await stripMarkdown(text, "*"), text).toEqual(expected);
    }
  });

  test("test_blockquote_markers", async () => {
    const cases: Record<string, string> = {
      "> A quote.": "A quote.",
      "> **Note:** a quote.": "Note: a quote.",
      "> - item one\n> - item two": "item one\nitem two",
      "> # Heading": "Heading",
      "> > Nested quote.": "Nested quote.",
      ">> Nested quote.": "Nested quote.",
      "> 1. First": "1. First",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect(await stripMarkdown(text, "*"), text).toEqual(expected);
    }
  });

  test("test_blockquote_marker_edge_cases", async () => {
    const cases: Record<string, string> = {
      "> a\n>\n> b": "a\n\nb",
      "> a\r\n> b": "a\r\nb",
      "a > b": "a > b",
      "5 >= 3": "5 >= 3",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect(await stripMarkdown(text, "*"), text).toEqual(expected);
    }
  });
});

describe("TestExpandPhoneNumbers", () => {
  test("test_dashes", async () => {
    const result = await expandPhoneNumbers("Call 123-456-7890", "*");
    expect(result).toContain("1 2 3");
  });

  test("test_dots", async () => {
    const result = await expandPhoneNumbers("123.456.7890", "*");
    expect(result).toContain("1 2 3");
  });

  test("test_alnum_preserving", async () => {
    const text = "123-456-7890";
    const result = await expandPhoneNumbers(text, "*");
    expect(alnumOnly(result)).toEqual(alnumOnly(text));
  });

  test("test_no_change_to_non_phone", async () => {
    const text = "Hello world";
    const result = await expandPhoneNumbers(text, "*");
    expect(result).toEqual(text);
  });

  test("test_no_match_inside_longer_digit_sequence", async () => {
    // A 16-digit credit card number must not be treated as a phone number.
    const text = "Card 4111111111111111 is invalid";
    const result = await expandPhoneNumbers(text, "*");
    expect(result).toEqual(text);
  });

  test("test_no_match_in_decimal_fraction", async () => {
    // The digits after a decimal point are not a phone number.
    for (const text of ["Pi is approximately 3.1415926535.", "Latitude 40.7127753000"]) {
      expect(await expandPhoneNumbers(text, "*"), text).toEqual(text);
    }
  });

  test("test_no_match_in_currency_amount", async () => {
    for (const text of ["The budget is $2500000000.", "It cost ₹2500000000 to build"]) {
      expect(await expandPhoneNumbers(text, "*"), text).toEqual(text);
    }
  });

  test("test_dotted_number_with_country_code", async () => {
    const result = await expandPhoneNumbers("Call 1.800.555.1234 or 800.555.1234", "*");
    expect(result).toEqual("Call 1 8 0 0 5 5 5 1 2 3 4 or 8 0 0 5 5 5 1 2 3 4");
  });
});

describe("TestNormalizeAcronyms", () => {
  test("test_nasa", async () => {
    const result = await normalizeAcronyms("NASA launched", "*");
    expect(result).toContain("N A S A");
  });

  test("test_http", async () => {
    const result = await normalizeAcronyms("HTTP request", "*");
    expect(result).toContain("H T T P");
  });

  test("test_alnum_preserving", async () => {
    const text = "NASA and HTTP";
    const result = await normalizeAcronyms(text, "*");
    expect(alnumOnly(result)).toEqual(alnumOnly(text));
  });

  test("test_does_not_split_camelcase", async () => {
    const text = "iPhone";
    const result = await normalizeAcronyms(text, "*");
    expect(result).toEqual(text);
  });
});

describe("TestReplaceText", () => {
  test("test_exact_match", async () => {
    const transform = replaceText([[String.raw`\bDr\.`, "Doctor"]]);
    const result = await transform("Dr. Smith", "*");
    expect(result).toContain("Doctor");
  });

  test("test_multiple_replacements", async () => {
    const transform = replaceText([
      [String.raw`\bSt\.`, "Street"],
      [String.raw`\bvs\b`, "versus"],
    ]);
    const result = await transform("Main St. vs Oak St.", "*");
    expect(result).toContain("Street");
    expect(result).toContain("versus");
  });

  test("test_no_match_unchanged", async () => {
    const transform = replaceText([["xyz", "abc"]]);
    const result = await transform("Hello world", "*");
    expect(result).toEqual("Hello world");
  });

  /** A replacement is allowed to turn one word into several. */
  test("test_word_splitting_replacement", async () => {
    const transform = replaceText([[String.raw`\bBODYPUMP\b`, "body pump"]]);
    const result = await transform("Try BODYPUMP on Monday morning.", "*");
    expect(result).toEqual("Try body pump on Monday morning.");
  });

  /** A replacement is allowed to change only the case of a word. */
  test("test_case_only_replacement", async () => {
    const transform = replaceText([[String.raw`\bSQL\b`, "sql"]]);
    const result = await transform("Contact SQL support today.", "*");
    expect(result).toEqual("Contact sql support today.");
  });

  test("test_inline_ipa_tag_replacement", async () => {
    const transform = replaceText([[String.raw`\bleisure\b`, "<<l|ɛ|ʒ|ə|r>>"]]);
    const result = await transform("The leisure centre opens at six.", "*");
    expect(result).toContain("<<l|ɛ|ʒ|ə|r>>");
  });

  /**
   * A word can be wrapped in an SSML phoneme tag (e.g. ElevenLabs'
   * <phoneme alphabet="ipa" ph="...">word</phoneme>) instead of respelled.
   */
  test("test_ssml_phoneme_tag_replacement", async () => {
    // Python's inline `(?i)` flag is a RegExp `i` flag in JavaScript.
    const transform = replaceText([
      [/\bSiobhan\b/i, '<phoneme alphabet="ipa" ph="ʃəˈvɔːn">Siobhan</phoneme>'],
    ]);
    const result = await transform("My name is Siobhan.", "*");
    expect(result).toContain('<phoneme alphabet="ipa" ph="ʃəˈvɔːn">Siobhan</phoneme>');
  });
});

/**
 * Whether alnumOnly() treats a case-only or word-splitting replacement as
 * unchanged. alnumOnly() lowercases text and drops whitespace/punctuation, so a
 * replacement that only changes case, or that splits one word into several,
 * normalizes identically on both sides even though the original text cannot be
 * recovered by simple proportional advancement.
 */
describe("TestNormalizeCollapsesCaseAndSplitReplacements", () => {
  test("test_word_split_normalizes_the_same_as_original", async () => {
    const transform = replaceText([[String.raw`\bBODYPUMP\b`, "body pump"]]);
    const result = await transform("BODYPUMP", "*");
    expect(alnumOnly(result)).toEqual(alnumOnly("BODYPUMP"));
  });

  test("test_case_change_normalizes_the_same_as_original", async () => {
    const transform = replaceText([[String.raw`\bSQL\b`, "sql"]]);
    const result = await transform("SQL", "*");
    expect(alnumOnly(result)).toEqual(alnumOnly("SQL"));
  });

  /**
   * Contrast case: a genuine 1-to-1 respelling ("leisure" -> "lezher") does
   * change the normalized alnum content, so it is correctly flagged as transformed.
   */
  test("test_pronunciation_respelling_does_not_normalize_the_same", async () => {
    const transform = replaceText([[String.raw`\bleisure\b`, "lezher"]]);
    const result = await transform("leisure", "*");
    expect(alnumOnly(result)).not.toEqual(alnumOnly("leisure"));
  });

  /**
   * An SSML phoneme tag wraps the word without altering it, so tag-stripped
   * normalization matches the original — unlike a respelling. (The wrapping
   * markup itself is still picked up as a transformed segment by
   * TextSegmentMap, not by alnumOnly() here.)
   */
  test("test_ssml_phoneme_tag_normalizes_the_same_as_original", async () => {
    const transform = replaceText([
      [String.raw`\bSiobhan\b`, '<phoneme alphabet="ipa" ph="ʃəˈvɔːn">Siobhan</phoneme>'],
    ]);
    const result = await transform("Siobhan", "*");
    expect(alnumOnly(result)).toEqual(alnumOnly("Siobhan"));
  });
});

describe("TestExpandPercentages", () => {
  test("test_integer_percent", async () => {
    const result = await expandPercentages()("50% off", "*");
    expect(result).toContain("percent");
    expect(result).not.toContain("%");
  });

  test("test_decimal_percent", async () => {
    const result = await expandPercentages()("3.5% rate", "*");
    expect(result).toContain("percent");
  });

  test("test_alnum_changes", async () => {
    const text = "50%";
    const result = await expandPercentages()(text, "*");
    expect(alnumOnly(result)).not.toEqual(alnumOnly(text));
  });

  test("test_range", async () => {
    // The dash of a range is read as "to", not left between a digit and a word.
    expect(await expandPercentages()("a 5-10% rise", "*")).toEqual("a 5 to ten percent rise");
    expect(await expandPercentages()("a 5–10% rise", "*")).toEqual("a 5 to ten percent rise");
    expect(await expandPercentages()("2.5 - 3% fees", "*")).toEqual("2.5 to three percent fees");
    expect(await expandPercentages()("5%-10%", "*")).toEqual("five percent to ten percent");
  });

  test("test_range_lookalikes_unchanged", async () => {
    // A dash that is not a range between two standalone numbers is left alone.
    expect(await expandPercentages()("Q3-5%", "*")).toEqual("Q3-five percent");
    expect(await expandPercentages()("+/-5%", "*")).toEqual("+/-five percent");
    expect(await expandPercentages()("1-2-3%", "*")).toEqual("1-2-three percent");
    expect(await expandPercentages()("2025-2026", "*")).toEqual("2025-2026");
    expect(await expandPercentages()("5-10 km", "*")).toEqual("5-10 km");
    expect(await expandPercentages()("5% -2%", "*")).toEqual("five percent minus two percent");
  });

  test("test_negative", async () => {
    // A leading minus sign is spoken, not dropped in front of the words.
    expect(await expandPercentages()("down -5% today", "*")).toEqual(
      "down minus five percent today",
    );
    expect(await expandPercentages()("(−2.5%)", "*")).toEqual("(minus two point five percent)");
    expect(await expandPercentages()("-5%", "*")).toEqual("minus five percent");
  });

  test("test_range_and_negative_with_trailing_zeros", async () => {
    const transform = expandPercentages({ readTrailingZeros: true });
    expect(await transform("5.0-10.50%", "*")).toEqual("5.0 to ten point five zero percent");
    expect(await transform("-1.10%", "*")).toEqual("minus one point one zero percent");
  });

  test("test_thousands_separator", async () => {
    // The separator is part of the number, not a prefix left in front of it.
    expect(await expandPercentages()("1,500%", "*")).toEqual("one thousand, five hundred percent");
    expect(await expandPercentages()("12,500%", "*")).toEqual(
      "twelve thousand, five hundred percent",
    );
    expect(await expandPercentages()("1,000,000%", "*")).toEqual("one million percent");
    expect(await expandPercentages()("1,234.5%", "*")).toEqual(
      "one thousand, two hundred and thirty-four point five percent",
    );
    // A long number without a separator is still read whole.
    expect(await expandPercentages()("1000%", "*")).toEqual("one thousand percent");
  });

  test("test_fraction_read_as_quantity_by_default", async () => {
    // By default a decimal is a quantity, so trailing zeros are not spoken.
    expect(await expandPercentages()("1.10%", "*")).toEqual("one point one percent");
    expect(await expandPercentages()("1.0%", "*")).toEqual("one percent");
    expect(await expandPercentages()("0.25%", "*")).toEqual("zero point two five percent");
  });

  test.skip("test_deprecated_direct_call_keeps_default_output", () => {
    // Deprecated upstream API (expand_percentages(text, text_type) direct call,
    // deprecated since 1.18.0) is not ported.
  });

  test("test_fraction_read_digit_by_digit_with_trailing_zeros", async () => {
    // Opting in reads every written fraction digit, as expandNumbers does.
    const transform = expandPercentages({ readTrailingZeros: true });
    expect(await transform("1.10%", "*")).toEqual("one point one zero percent");
    expect(await transform("1.0%", "*")).toEqual("one point zero percent");
    expect(await transform("0.25%", "*")).toEqual("zero point two five percent");
    expect(await transform("50%", "*")).toEqual("fifty percent");
  });

  test("test_decimal_without_leading_zero", async () => {
    // ".5%" is "0.5%", not a stray dot in front of "five percent".
    expect(await expandPercentages()("a .5% fee", "*")).toEqual("a zero point five percent fee");
    expect(await expandPercentages()("up .25 %", "*")).toEqual("up zero point two five percent");
    expect(await expandPercentages()("-.5%", "*")).toEqual("minus zero point five percent");
    const transform = expandPercentages({ readTrailingZeros: true });
    expect(await transform(".50%", "*")).toEqual("zero point five zero percent");
  });
});

describe("TestExpandUnits", () => {
  test("test_degrees", async () => {
    // The degree sign was left for the TTS engine, which may skip it.
    expect(await expandUnits("It is 25°C today", "*")).toEqual("It is 25 degrees Celsius today");
    expect(await expandUnits("at 98.6°F", "*")).toEqual("at 98.6 degrees Fahrenheit");
    expect(await expandUnits("72 °F", "*")).toEqual("72 degrees Fahrenheit");
    expect(await expandUnits("1°C warmer", "*")).toEqual("1 degree Celsius warmer");
    expect(await expandUnits("a 90° turn", "*")).toEqual("a 90 degrees turn");
    expect(await expandUnits("1.0°C", "*")).toEqual("1.0 degrees Celsius");
    expect(await expandUnits("72 ° F", "*")).toEqual("72 degrees Fahrenheit");
    // Lowercase scale letters are the same units; informal text often uses them.
    expect(await expandUnits("It is 25°c today", "*")).toEqual("It is 25 degrees Celsius today");
    expect(await expandUnits("at 72°f", "*")).toEqual("at 72 degrees Fahrenheit");
    expect(await expandUnits("72 °f", "*")).toEqual("72 degrees Fahrenheit");
    expect(await expandUnits("1°c warmer", "*")).toEqual("1 degree Celsius warmer");
    expect(await expandUnits("72 ° f", "*")).toEqual("72 degrees Fahrenheit");
    // A degree sign directly followed by another word is left alone.
    expect(await expandUnits("40°N", "*")).toEqual("40°N");
    // A lowercase "c" that starts a longer word is not a Celsius scale letter.
    expect(await expandUnits("25°celsius", "*")).toEqual("25°celsius");
    // Degrees-minutes coordinates are left alone.
    expect(await expandUnits("40°30′N", "*")).toEqual("40°30′N");
  });

  test("test_range", async () => {
    // The dash of a range is read as "to", not left between a digit and the unit.
    expect(await expandUnits("a 5-10km run", "*")).toEqual("a 5 to 10 kilometers run");
    expect(await expandUnits("a 5–10km run", "*")).toEqual("a 5 to 10 kilometers run");
    expect(await expandUnits("20-25°C", "*")).toEqual("20 to 25 degrees Celsius");
    expect(await expandUnits("20–25°C", "*")).toEqual("20 to 25 degrees Celsius");
    expect(await expandUnits("2.5 - 3°C overnight", "*")).toEqual(
      "2.5 to 3 degrees Celsius overnight",
    );
    expect(await expandUnits("5 - 10 km", "*")).toEqual("5 to 10 kilometers");
    expect(await expandUnits("5km-10km", "*")).toEqual("5 kilometers to 10 kilometers");
    expect(await expandUnits("5°C-10°C", "*")).toEqual("5 degrees Celsius to 10 degrees Celsius");
    expect(await expandUnits("5-10 m/s", "*")).toEqual("5 to 10 meters per second");
  });

  test("test_range_lookalikes_unchanged", async () => {
    // A dash that is not a range between two standalone unit quantities is left alone.
    expect(await expandUnits("Q3-5km", "*")).toEqual("Q3-5 kilometers");
    expect(await expandUnits("1-2-3km", "*")).toEqual("1-2-3 kilometers");
    expect(await expandUnits("2025-2026", "*")).toEqual("2025-2026");
    expect(await expandUnits("5-10%", "*")).toEqual("5-10%");
    expect(await expandUnits("5-10 people", "*")).toEqual("5-10 people");
    // Uneven spacing is a minus sign, not a range, matching expandPercentages.
    expect(await expandUnits("5km -2km", "*")).toEqual("5 kilometers minus 2 kilometers");
    // A "+/-" tolerance is not a minus sign, matching expandPercentages.
    expect(await expandUnits("accurate to +/-0.5°C", "*")).toEqual(
      "accurate to +/-0.5 degrees Celsius",
    );
    expect(await expandUnits("+/-2km", "*")).toEqual("+/-2 kilometers");
    expect(await expandUnits("5km/-3km", "*")).toEqual("5 kilometers/-3 kilometers");
  });

  test("test_negative", async () => {
    // A leading minus sign is spoken, not left as a hyphen in front of the unit.
    expect(await expandUnits("-1°C", "*")).toEqual("minus 1 degree Celsius");
    expect(await expandUnits("-5°C", "*")).toEqual("minus 5 degrees Celsius");
    expect(await expandUnits("−5°C", "*")).toEqual("minus 5 degrees Celsius");
    expect(await expandUnits("down -5°C today", "*")).toEqual("down minus 5 degrees Celsius today");
    expect(await expandUnits("(-5°C)", "*")).toEqual("(minus 5 degrees Celsius)");
    expect(await expandUnits("-5km", "*")).toEqual("minus 5 kilometers");
    expect(await expandUnits("-5m", "*")).toEqual("minus 5 meters");
    expect(await expandUnits("-9.8 m/s", "*")).toEqual("minus 9.8 meters per second");
    expect(await expandUnits("-100 km/h", "*")).toEqual("minus 100 kilometers per hour");
    // A +/- tolerance is not a minus sign, matching expandPercentages.
    expect(await expandUnits("+/-0.5°C", "*")).toEqual("+/-0.5 degrees Celsius");
    // Negative ranges speak both signs and still read the dash as "to".
    expect(await expandUnits("-10–-5°C", "*")).toEqual("minus 10 to minus 5 degrees Celsius");
    expect(await expandUnits("−5–10°C", "*")).toEqual("minus 5 to 10 degrees Celsius");
    expect(await expandUnits("-5km–-2km", "*")).toEqual("minus 5 kilometers to minus 2 kilometers");
    // An evenly spaced dash between a number and a unit is a range, as with percentages.
    expect(await expandUnits("10 - 5km", "*")).toEqual("10 to 5 kilometers");
    // A spaced dash after a non-number is a separator, not a minus.
    expect(await expandUnits("Distance - 5km left", "*")).toEqual("Distance - 5 kilometers left");
    // A hyphen joined to a preceding word is not a minus.
    expect(await expandUnits("COVID-19", "*")).toEqual("COVID-19");
    // The default VoiceFormatter enables expandUnits but not expandNumbers.
    expect(await new VoiceFormatter()("down -5°C today", "*")).toEqual(
      "down minus 5 degrees Celsius today",
    );
  });

  test("test_rate_written_with_a_slash", async () => {
    // A unit over time expands as a whole, not just the part before the slash.
    expect(await expandUnits("Limit is 100 km/h", "*")).toEqual("Limit is 100 kilometers per hour");
    expect(await expandUnits("at 50km/h", "*")).toEqual("at 50 kilometers per hour");
    expect(await expandUnits("1 km/h", "*")).toEqual("1 kilometer per hour");
    expect(await expandUnits("wind at 9.8 m/s", "*")).toEqual("wind at 9.8 meters per second");
    expect(await expandUnits("5m/s", "*")).toEqual("5 meters per second");
    expect(await expandUnits("100 KM/H", "*")).toEqual("100 kilometers per hour");
    expect(await expandUnits("80 km/hr", "*")).toEqual("80 kilometers per hour");
    expect(await expandUnits("80 km/hour", "*")).toEqual("80 kilometers per hour");
    expect(await expandUnits("30 ft/s", "*")).toEqual("30 feet per second");
    expect(await expandUnits("5m/sec", "*")).toEqual("5 meters per second");
    expect(await expandUnits("2 L/min", "*")).toEqual("2 liters per minute");
    expect(await expandUnits("100 MB/s", "*")).toEqual("100 megabytes per second");
    // Spaces around the slash are the same rate, not a unit left next to "/ h".
    expect(await expandUnits("Limit is 100 km / h", "*")).toEqual(
      "Limit is 100 kilometers per hour",
    );
    expect(await expandUnits("at 50km / h", "*")).toEqual("at 50 kilometers per hour");
    expect(await expandUnits("80 km/ h", "*")).toEqual("80 kilometers per hour");
    expect(await expandUnits("80 km /h", "*")).toEqual("80 kilometers per hour");
    expect(await expandUnits("wind at 9.8 m / s", "*")).toEqual("wind at 9.8 meters per second");
    expect(await expandUnits("5 m / sec", "*")).toEqual("5 meters per second");
    expect(await expandUnits("2 L / min", "*")).toEqual("2 liters per minute");
    expect(await expandUnits("100 MB / s", "*")).toEqual("100 megabytes per second");
  });

  test("test_pounds_written_as_lbs", async () => {
    expect(await expandUnits("It weighs 10 lbs", "*")).toEqual("It weighs 10 pounds");
    expect(await expandUnits("a 25lbs bag", "*")).toEqual("a 25 pounds bag");
    expect(await expandUnits("2.5 LBS", "*")).toEqual("2.5 pounds");
    expect(await expandUnits("1 lbs", "*")).toEqual("1 pound");
    expect(await expandUnits("10 lb", "*")).toEqual("10 pounds");
  });

  test("test_km", async () => {
    const result = await expandUnits("5km away", "*");
    expect(result).toContain("kilometers");
  });

  test("test_mph", async () => {
    const result = await expandUnits("60mph speed", "*");
    expect(result).toContain("miles per hour");
  });

  test("test_gb", async () => {
    const result = await expandUnits("2GB file", "*");
    expect(result).toContain("gigabytes");
  });

  test("test_no_match_unchanged", async () => {
    const result = await expandUnits("Hello world", "*");
    expect(result).toEqual("Hello world");
  });

  /** 'in' as a preposition after a number must not be treated as inches. */
  test("test_ambiguous_in_preposition_not_expanded", async () => {
    const result = await expandUnits("1 in 5 people", "*");
    expect(result).not.toContain("inches");
    expect(result).toEqual("1 in 5 people");
  });

  /** '9 in 10 dentists' must not expand 'in' to 'inches'. */
  test("test_ambiguous_in_ratio_not_expanded", async () => {
    const result = await expandUnits("9 in 10 dentists recommend it", "*");
    expect(result).not.toContain("inches");
  });

  /** 'm' alone after a number is highly ambiguous and must not be auto-expanded. */
  test("test_ambiguous_m_not_expanded_as_meters", async () => {
    const result = await expandUnits("1 m people voted", "*");
    expect(result).not.toContain("meters");
  });

  /** 'g' standing alone in prose must not expand to 'grams'. */
  test("test_ambiguous_g_not_expanded_as_grams", async () => {
    const result = await expandUnits("1 g of something", "*");
    expect(result).not.toContain("grams");
  });

  /** Uppercase 'M' and 'G' after a number are not meters or grams. */
  test("test_ambiguous_uppercase_not_expanded", async () => {
    expect(await expandUnits("We raised $5M", "*")).toEqual("We raised $5M");
    expect(await expandUnits("10M downloads", "*")).toEqual("10M downloads");
    expect(await expandUnits("Works on 5G networks", "*")).toEqual("Works on 5G networks");
  });

  test("test_ambiguous_lowercase_and_liter_symbol_expanded", async () => {
    expect(await expandUnits("Run 5m", "*")).toEqual("Run 5 meters");
    expect(await expandUnits("Add 200g of flour", "*")).toEqual("Add 200 grams of flour");
    expect(await expandUnits("Buy 2L of milk", "*")).toEqual("Buy 2 liters of milk");
  });

  test("test_decimal_without_leading_zero", async () => {
    // ".1km" is "0.1km": a decimal, so the unit takes the plural.
    const cases: Record<string, string> = {
      "only .1km left": "only 0.1 kilometers left",
      ".5 kg of flour": "0.5 kilograms of flour",
      "-.5°C": "minus 0.5 degrees Celsius",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect({ text, result: await expandUnits(text, "*") }).toEqual({ text, result: expected });
    }
  });
});

/** A quantity of exactly one takes the singular form of the unit. */
describe("TestExpandUnitsSingular", () => {
  test("test_singular_forms", async () => {
    const cases: Record<string, string> = {
      "Only 1km left": "Only 1 kilometer left",
      "Only 1mi left": "Only 1 mile left",
      "Only 1ft left": "Only 1 foot left",
      "Only 1in left": "Only 1 inch left",
      "Only 1lb left": "Only 1 pound left",
      "Only 1gb left": "Only 1 gigabyte left",
      "Only 1mph left": "Only 1 mile per hour left",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect({ text, result: await expandUnits(text, "*") }).toEqual({ text, result: expected });
    }
  });

  test("test_singular_with_space", async () => {
    const result = await expandUnits("1 km away", "*");
    expect(result).toEqual("1 kilometer away");
  });

  test("test_plural_forms_kept", async () => {
    const cases: Record<string, string> = {
      "5km away": "5 kilometers away",
      "0.5 mi away": "0.5 miles away",
      "21 lb of flour": "21 pounds of flour",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect({ text, result: await expandUnits(text, "*") }).toEqual({ text, result: expected });
    }
  });

  /** A decimal such as "1.0" reads as plural in speech, unlike a bare "1". */
  test("test_decimal_one_is_plural", async () => {
    const result = await expandUnits("1.0km away", "*");
    expect(result).toEqual("1.0 kilometers away");
  });

  /** Units whose singular and plural forms match expand identically. */
  test("test_invariant_units_unchanged", async () => {
    expect(await expandUnits("1hz tone", "*")).toEqual("1 hertz tone");
    expect(await expandUnits("3 GHz processor", "*")).toEqual("3 gigahertz processor");
  });
});

/** Units that are unambiguous even with a space before them should still expand. */
describe("TestExpandUnitsUnambiguous", () => {
  test("test_km_with_space", async () => {
    const result = await expandUnits("5 km away", "*");
    expect(result).toContain("kilometers");
  });

  test("test_mph_with_space", async () => {
    const result = await expandUnits("60 mph speed limit", "*");
    expect(result).toContain("miles per hour");
  });

  test("test_ghz_with_space", async () => {
    const result = await expandUnits("3 GHz processor", "*");
    expect(result).toContain("gigahertz");
  });

  test("test_informal_plurals", async () => {
    // "lbs" is a plural abbreviation and reads as pounds, so the metric and
    // time ones should read the same way rather than being left for the TTS.
    expect(await expandUnits("The bag is 20 kgs", "*")).toEqual("The bag is 20 kilograms");
    expect(await expandUnits("It is 5kms away", "*")).toEqual("It is 5 kilometers away");
    expect(await expandUnits("Give me 5 mins", "*")).toEqual("Give me 5 minutes");
    expect(await expandUnits("Wait 30 secs", "*")).toEqual("Wait 30 seconds");
    expect(await expandUnits("5 hrs later", "*")).toEqual("5 hours later");
  });

  test("test_time_abbreviations", async () => {
    // These exist only as the thing after a slash ("5 km/h"), so a bare
    // "30 sec" was left unexpanded.
    expect(await expandUnits("in 30 sec", "*")).toEqual("in 30 seconds");
    expect(await expandUnits("in 5 min", "*")).toEqual("in 5 minutes");
    expect(await expandUnits("in 2 hr", "*")).toEqual("in 2 hours");
  });

  test("test_time_abbreviation_keeps_rate_reading", async () => {
    // Adding the bare forms must not change how a rate is read.
    expect(await expandUnits("at 5 km/h", "*")).toEqual("at 5 kilometers per hour");
    expect(await expandUnits("at 10 m/s", "*")).toEqual("at 10 meters per second");
  });

  test("test_plural_abbreviation_is_still_one_quantity", async () => {
    expect(await expandUnits("a 5-10kgs bag", "*")).toEqual("a 5 to 10 kilograms bag");
    expect(await expandUnits("1 kgs left", "*")).toEqual("1 kilogram left");
  });

  test("test_time_abbreviations_not_read_inside_words", async () => {
    for (const text of [
      "5 minor issues",
      "3 seconds",
      "2 hours",
      "1 in 5",
      "5 minimum",
      "7 section",
    ]) {
      expect({ text, result: await expandUnits(text, "*") }).toEqual({ text, result: text });
    }
  });

  test("test_time_abbreviations_in_rates", async () => {
    expect(await expandUnits("5 kms/h", "*")).toEqual("5 kilometers per hour");
    expect(await expandUnits("30 sec/min", "*")).toEqual("30 seconds per minute");
  });

  test("test_time_abbreviation_singular_and_case", async () => {
    expect(await expandUnits("1 min left", "*")).toEqual("1 minute left");
    expect(await expandUnits("1 hr", "*")).toEqual("1 hour");
    expect(await expandUnits("5 Mins", "*")).toEqual("5 minutes");
    expect(await expandUnits("2.5 hrs", "*")).toEqual("2.5 hours");
  });

  test("test_all_caps_time_abbreviations_left_as_acronyms", async () => {
    for (const text of [
      "Please see the Q3 HR report.",
      "Call our 24/7 HR helpline.",
      "Read the 2024 SEC filing.",
      "the 2025 MIN number",
      "Open 24 HRS",
      "Wait 10 MINS",
      "5 SECS",
      "30 SEC/MIN",
    ]) {
      expect({ text, result: await expandUnits(text, "*") }).toEqual({ text, result: text });
    }
  });
});

describe("TestEmailToSpeech", () => {
  test("test_simple_email", async () => {
    const result = await emailToSpeech("user@example.com", "*");
    expect(result).toContain("at");
    expect(result).not.toContain("@");
  });

  test("test_dot_expanded", async () => {
    const result = await emailToSpeech("user@example.com", "*");
    expect(result).toContain("dot");
  });

  test("test_embedded_in_sentence", async () => {
    const result = await emailToSpeech("Email user@example.com today", "*");
    expect(result).toContain("at");
    expect(result).toContain("Email");
  });
});

describe("TestVoiceFormatter", () => {
  test("test_default_strips_markdown", async () => {
    const formatter = new VoiceFormatter();
    const result = await formatter("**Hello** world", "*");
    expect(result).not.toContain("**");
    expect(result).toContain("Hello");
  });

  test("test_disabled_option_skipped", async () => {
    const formatter = new VoiceFormatter({ stripMarkdown: false });
    const result = await formatter("**Hello**", "*");
    expect(result).toContain("**");
  });

  test("test_strip_urls_passthrough", async () => {
    const text = "See [the docs](https://example.com/docs) here.";
    const stripped = await new VoiceFormatter()(text, "*");
    const kept = await new VoiceFormatter({ stripUrls: false })(text, "*");
    expect(stripped).toEqual("See the docs here.");
    expect(kept).toContain("https://example.com/docs");
  });

  test("test_custom_replacements_applied", async () => {
    const formatter = new VoiceFormatter({
      stripMarkdown: false,
      expandPhoneNumbers: false,
      normalizeAcronyms: false,
      expandCurrency: false,
      expandPercentages: false,
      expandUnits: false,
      emailToSpeech: false,
      normalizeDates: false,
      customReplacements: [[String.raw`\bDr\.`, "Doctor"]],
    });
    const result = await formatter("Dr. Smith", "*");
    expect(result).toContain("Doctor");
  });

  test("test_all_disabled_no_change", async () => {
    const formatter = new VoiceFormatter({
      stripMarkdown: false,
      expandPhoneNumbers: false,
      normalizeAcronyms: false,
      expandCurrency: false,
      expandPercentages: false,
      expandUnits: false,
      emailToSpeech: false,
      normalizeDates: false,
      expandNumbers: false,
    });
    const text = "Hello world";
    const result = await formatter(text, "*");
    expect(result).toEqual(text);
  });

  test("test_expand_numbers_enabled", async () => {
    const formatter = new VoiceFormatter({ expandNumbers: true, numberDigitCutoff: 2025 });
    expect(await formatter("Room 42", "*")).toContain("forty-two");
  });

  test("test_percentage_trailing_zeros", async () => {
    expect(await new VoiceFormatter()("Up 1.0%", "*")).toContain("one percent");
    const formatter = new VoiceFormatter({ percentageTrailingZeros: true });
    expect(await formatter("Up 1.0%", "*")).toContain("one point zero percent");
  });

  test("test_all_caps_email_not_mangled_by_acronym_expander", async () => {
    // emailToSpeech must run before normalizeAcronyms so all-caps addresses
    // like USER@EXAMPLE.COM are detected before letters are spaced out.
    const formatter = new VoiceFormatter();
    const result = await formatter("Contact USER@EXAMPLE.COM today", "*");
    expect(result).toContain("at");
    expect(result).not.toContain("@");
  });

  test("test_uppercase_unit_not_broken_by_acronym_expander", async () => {
    // expandUnits must run before normalizeAcronyms so "100 MB" is expanded
    // to "100 megabytes" before "MB" gets letter-spaced to "M B".
    const formatter = new VoiceFormatter();
    const result = await formatter("100 MB file", "*");
    expect(result).toContain("megabytes");
    expect(result).not.toContain("M B");
  });
});

describe("TestExpandCurrency", () => {
  test("test_dollars_and_cents", async () => {
    const result = await expandCurrency("Your balance is $42.50", "*");
    expect(result).toContain("forty-two dollars");
    expect(result).toContain("fifty cents");
    expect(result).not.toContain("$");
  });

  test("test_singular_unit", async () => {
    // "$1" -> "one dollar" (singular), not "one dollars".
    expect(await expandCurrency("$1", "*")).toEqual("one dollar");
  });

  test("test_singular_subunit", async () => {
    // "£1.01" -> singular pound + singular penny.
    const result = await expandCurrency("£1.01", "*");
    expect(result).toContain("one pound");
    expect(result).toContain("one penny");
  });

  test("test_zero_cents_omitted", async () => {
    // A ".00" fraction must not produce "and zero cents".
    const result = await expandCurrency("$5.00", "*");
    expect(result).toContain("five dollars");
    expect(result).not.toContain("cent");
  });

  test("test_subunit_less_currency_drops_fraction", async () => {
    // Yen has no subunit, so the fractional part is dropped.
    const result = await expandCurrency("¥500.50", "*");
    expect(result).toContain("five hundred yen");
    expect(result).not.toContain("cent");
  });

  test("test_thousands_separator", async () => {
    const result = await expandCurrency("$1,000", "*");
    expect(result).toContain("one thousand dollars");
    expect(result).not.toContain("1,000");
  });

  test("test_multi_digit_without_separator", async () => {
    // Regression: 4+ digit amounts without commas must capture the full integer.
    // The integer group needs a \b so the regex backtracks onto the \d+ branch
    // instead of matching only the first 3 digits and leaving a stray digit.
    expect(await expandCurrency("$1000", "*")).toEqual("one thousand dollars");
    const result = await expandCurrency("$1000.50", "*");
    expect(result).toContain("one thousand dollars");
    expect(result).toContain("fifty cents");
  });

  test("test_extra_fractional_digits_not_leaked", async () => {
    // Regression: a fraction with 3+ digits must be fully consumed by the match,
    // read to cent precision, with no stray digit glued onto the subunit word.
    const result = await expandCurrency("The item costs $5.500 today", "*");
    expect(result).toEqual("The item costs five dollars and fifty cents today");
    expect(result).not.toContain("cents0");
    // Sub-cent precision is dropped (read like a 2-digit amount), not spoken.
    expect(await expandCurrency("$3.567", "*")).toEqual("three dollars and fifty-six cents");
    expect(await expandCurrency("£1.999", "*")).toEqual("one pound and ninety-nine pence");
  });

  test("test_sub_cent_amount_not_read_as_zero", async () => {
    // A price under one cent has no whole cents, so it is read digit by digit
    // rather than as "zero dollars". Per-minute and per-token rates look like this.
    expect(await expandCurrency("Calls are $0.0085 per minute", "*")).toEqual(
      "Calls are zero point zero zero eight five dollars per minute",
    );
    expect(await expandCurrency("$0.005", "*")).toEqual("zero point zero zero five dollars");
    expect(await expandCurrency("€0.001", "*")).toEqual("zero point zero zero one euros");
    // An amount of a cent or more keeps the cent reading, and zero stays zero.
    expect(await expandCurrency("$0.015", "*")).toEqual("zero dollars and one cent");
    expect(await expandCurrency("$0.000", "*")).toEqual("zero dollars");
    // Longer fractions and trailing zeros follow the scaled-amount reading.
    expect(await expandCurrency("$0.00849", "*")).toEqual(
      "zero point zero zero eight four nine dollars",
    );
    expect(await expandCurrency("$0.0050", "*")).toEqual("zero point zero zero five dollars");
    // The same holds with a whole part: the sub-cent remainder is not dropped.
    expect(await expandCurrency("$1.005", "*")).toEqual("one point zero zero five dollars");
  });

  test("test_scaled_amount_drops_trailing_zeros", async () => {
    // "$2.50 million" is two and a half million, so the zero is not read out.
    expect(await expandCurrency("We raised $2.50 million", "*")).toEqual(
      "We raised two point five million dollars",
    );
    expect(await expandCurrency("$1.50 billion", "*")).toEqual("one point five billion dollars");
    expect(await expandCurrency("$1.0 million", "*")).toEqual("one million dollars");
    // A zero inside the fraction is content and stays read.
    expect(await expandCurrency("$2.05 million", "*")).toEqual(
      "two point zero five million dollars",
    );
  });

  test("test_abbreviated_scale_after_amount", async () => {
    // "$2.5m" used to read "two dollars and fifty centsm", and "$5m" was left
    // for expandUnits to turn into "$5 meters" in the full formatter.
    expect(await expandCurrency("They raised $2.5m", "*")).toEqual(
      "They raised two point five million dollars",
    );
    expect(await expandCurrency("a $1.5bn deal", "*")).toEqual(
      "a one point five billion dollars deal",
    );
    expect(await expandCurrency("$5m", "*")).toEqual("five million dollars");
    expect(await expandCurrency("$500k", "*")).toEqual("five hundred thousand dollars");
    expect(await expandCurrency("$3B", "*")).toEqual("three billion dollars");
    expect(await expandCurrency("£3.5mn", "*")).toEqual("three point five million pounds");
    expect(await expandCurrency("$1T", "*")).toEqual("one trillion dollars");
    expect(await new VoiceFormatter()("raised $5m last year", "*")).toEqual(
      "raised five million dollars last year",
    );
  });

  test("test_ten_digit_amount_is_not_read_as_a_phone_number", async () => {
    // The phone transform runs before the currency one, so it must leave the amount whole.
    expect(await new VoiceFormatter()("The budget is $2500000000.", "*")).toEqual(
      "The budget is two billion, five hundred million dollars.",
    );
  });

  test("test_amount_followed_by_other_letters_is_left_alone", async () => {
    // An unrecognised suffix is not a scale, and the amount is not read as cents.
    expect(await expandCurrency("$1.5x", "*")).toEqual("$1.5x");
    expect(await expandCurrency("$5mo", "*")).toEqual("$5mo");
  });

  test("test_currency_code_stays_apart_from_the_amount", async () => {
    // "US$5" used to expand to "USfive dollars".
    expect(await expandCurrency("US$5", "*")).toEqual("US five dollars");
    expect(await expandCurrency("CAD$10", "*")).toEqual("CAD ten dollars");
    // A symbol with no code before it is unchanged.
    expect(await expandCurrency(" pay $5", "*")).toEqual(" pay five dollars");
  });

  test("test_scale_word_after_amount", async () => {
    // "$2.5 billion" is two and a half billion dollars, not two dollars and
    // fifty cents followed by a stray "billion".
    expect(await expandCurrency("Revenue hit $2.5 billion last year", "*")).toEqual(
      "Revenue hit two point five billion dollars last year",
    );
    expect(await expandCurrency("We raised $5 million", "*")).toEqual(
      "We raised five million dollars",
    );
    expect(await expandCurrency("$1 million", "*")).toEqual("one million dollars");
    expect(await expandCurrency("€3.25 Trillion", "*")).toEqual(
      "three point two five trillion euros",
    );
    expect(await expandCurrency("¥40 thousand", "*")).toEqual("forty thousand yen");
  });

  test("test_leading_minus_is_read_as_minus", async () => {
    // "-$5" used to expand to "-five dollars", leaving a bare hyphen that
    // TTS often skips or reads as "dash". A Unicode minus is the same.
    expect(await expandCurrency("-$5", "*")).toEqual("minus five dollars");
    expect(await expandCurrency("Your balance is -$2.50", "*")).toEqual(
      "Your balance is minus two dollars and fifty cents",
    );
    expect(await expandCurrency("−€3", "*")).toEqual("minus three euros");
    expect(await expandCurrency("(-$5)", "*")).toEqual("(minus five dollars)");
    // A spaced hyphen is a dash separator, not a minus sign.
    expect(await expandCurrency("Latte - $4.50", "*")).toEqual(
      "Latte - four dollars and fifty cents",
    );
    expect(await new VoiceFormatter()("charged -$5 last month", "*")).toEqual(
      "charged minus five dollars last month",
    );
  });

  test("test_indian_digit_grouping", async () => {
    // Rupee amounts are usually written with lakh/crore grouping (two-digit
    // groups before the last three digits); the whole amount must be read.
    expect(await expandCurrency("The premium is ₹1,00,000 per year", "*")).toEqual(
      "The premium is one hundred thousand rupees per year",
    );
    expect(await expandCurrency("₹2,50,000.50", "*")).toEqual(
      "two hundred and fifty thousand rupees and fifty paise",
    );
    expect(await expandCurrency("₹1,23,45,678", "*")).toEqual(
      "twelve million, three hundred and forty-five thousand, six hundred and seventy-eight rupees",
    );
  });

  test("test_thousands_grouping_unchanged", async () => {
    expect(await expandCurrency("$1,234,567", "*")).toEqual(
      "one million, two hundred and thirty-four thousand, five hundred and sixty-seven dollars",
    );
  });

  test("test_indian_digit_grouping_with_scale_word", async () => {
    expect(await expandCurrency("₹12,34,567m", "*")).toEqual(
      "one million, two hundred and thirty-four thousand, five hundred and sixty-seven million rupees",
    );
  });

  test("test_indian_scale_words", async () => {
    // Lakh and crore scale the amount the way thousand/million/billion do;
    // left unread they are glued after the unit ("two rupees crore").
    expect(await expandCurrency("₹2 crore", "*")).toEqual("two crore rupees");
    expect(await expandCurrency("₹1.5 crore", "*")).toEqual("one point five crore rupees");
    expect(await expandCurrency("₹5 lakh", "*")).toEqual("five lakh rupees");
    expect(await expandCurrency("₹2.5 lakh", "*")).toEqual("two point five lakh rupees");
  });

  test("test_indian_scale_words_are_spoken_singular", async () => {
    // Indian English says "five lakh rupees", never "five lakhs rupees".
    expect(await expandCurrency("₹5 lakhs", "*")).toEqual("five lakh rupees");
    expect(await expandCurrency("₹2 crores", "*")).toEqual("two crore rupees");
    expect(await expandCurrency("₹2.5 lac", "*")).toEqual("two point five lakh rupees");
  });

  test("test_indian_scale_abbreviation", async () => {
    expect(await expandCurrency("₹1.5cr", "*")).toEqual("one point five crore rupees");
  });

  test("test_stacked_scale_words", async () => {
    // Large Indian amounts stack scales: a lakh crore is 10^12.
    expect(await expandCurrency("₹1.5 lakh crore", "*")).toEqual(
      "one point five lakh crore rupees",
    );
    expect(await expandCurrency("₹45 lakh crores", "*")).toEqual("forty-five lakh crore rupees");
    expect(await expandCurrency("₹5 lakh crorepati", "*")).toEqual("five lakh rupees crorepati");
  });

  test("test_scale_word_with_lookalike_letters", async () => {
    // IGNORECASE matches "ſ" as "s": the word is a scale the table doesn't name.
    expect(await expandCurrency("$5 thouſand", "*")).toEqual("five thouſand dollars");
  });

  test("test_indian_scale_word_in_a_sentence", async () => {
    expect(await expandCurrency("The flat costs ₹1.5 crore in Pune.", "*")).toEqual(
      "The flat costs one point five crore rupees in Pune.",
    );
  });

  test("test_scale_word_must_be_a_word", async () => {
    // A word that merely starts with a scale name is not a scale.
    expect(await expandCurrency("₹5 lakeside", "*")).toEqual("five rupees lakeside");
  });

  test("test_amount_without_leading_zero", async () => {
    // "$.99" is "$0.99": it is read like any other amount, not left as written.
    const cases: Record<string, string> = {
      "Only $.99 today": "Only zero dollars and ninety-nine cents today",
      "£.50": "zero pounds and fifty pence",
      "-$.25": "minus zero dollars and twenty-five cents",
      "$.0085 per minute": "zero point zero zero eight five dollars per minute",
      "$.5m": "zero point five million dollars",
      // A dotted sequence after the symbol is still not an amount.
      "$.1.2": "$.1.2",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect({ text, result: await expandCurrency(text, "*") }).toEqual({ text, result: expected });
    }
  });

  test("test_range", async () => {
    expect(await expandCurrency("$10-$20", "*")).toEqual("ten dollars to twenty dollars");
    expect(await expandCurrency("€5–€8", "*")).toEqual("five euros to eight euros");
    expect(await expandCurrency("$150 - $200 a night", "*")).toEqual(
      "one hundred and fifty dollars to two hundred dollars a night",
    );
    expect(await expandCurrency("$10 -$5", "*")).toEqual("ten dollars minus five dollars");
    expect(await expandCurrency("$10–$20", "*")).toEqual("ten dollars to twenty dollars");
    expect(await expandCurrency("$10k-$20k", "*")).toEqual(
      "ten thousand dollars to twenty thousand dollars",
    );
    expect(await expandCurrency("₹1,00,000-₹2,00,000", "*")).toEqual(
      "one hundred thousand rupees to two hundred thousand rupees",
    );
    expect(await new VoiceFormatter()("$10-$20 or 5-10%", "*")).toEqual(
      "ten dollars to twenty dollars or 5 to ten percent",
    );
  });

  test("test_range_with_one_symbol", async () => {
    const cases: Record<string, string> = {
      "$10-20": "ten dollars to twenty dollars",
      "€5–8 each": "five euros to eight euros each",
      "$1.50-2.50": "one dollar and fifty cents to two dollars and fifty cents",
      "$5M-10M": "five million dollars to ten million dollars",
      "$500k-1M": "five hundred thousand dollars to one million dollars",
      // A scale written once applies to both amounts.
      "$20-30 million": "twenty million dollars to thirty million dollars",
      "$2-3bn": "two billion dollars to three billion dollars",
      "₹2-3 lakh crore": "two lakh crore rupees to three lakh crore rupees",
      "Rs 10-20": "ten rupees to twenty rupees",
      // The second number is not a price.
      "$10-20%": "ten dollars-20%",
      "$50-3-day pass": "fifty dollars-3-day pass",
      "$5–30–day pass": "five dollars–30–day pass",
      "$3-4 million-a-year": "three dollars-4 million-a-year",
      "$99-12 month plan": "ninety-nine dollars-12 month plan",
      "$50 - 2 nights": "fifty dollars - 2 nights",
      "$100-2026-01-05": "one hundred dollars-2026-01-05",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect({ text, result: await expandCurrency(text, "*") }).toEqual({ text, result: expected });
    }
    expect(await new VoiceFormatter()("It costs $10-20 a month", "*")).toEqual(
      "It costs ten dollars to twenty dollars a month",
    );
  });

  test("test_currency_codes", async () => {
    // "Rs" is how Indian amounts are written when no symbol is available.
    expect(await expandCurrency("Rs 500", "*")).toEqual("five hundred rupees");
    expect(await expandCurrency("Rs. 500", "*")).toEqual("five hundred rupees");
    expect(await expandCurrency("Rs.500", "*")).toEqual("five hundred rupees");
  });

  test("test_currency_code_scales_and_subunits", async () => {
    expect(await expandCurrency("Rs 2 crore", "*")).toEqual("two crore rupees");
    expect(await expandCurrency("Rs 2.5 lakh", "*")).toEqual("two point five lakh rupees");
    expect(await expandCurrency("Rs 42.50", "*")).toEqual("forty-two rupees and fifty paise");
  });

  test("test_currency_code_must_start_a_word", async () => {
    // A code is case-sensitive and must not start inside a word: "RS232 port",
    // "Audi RS3" and "cars" all keep their letters, not rupees.
    for (const text of [
      "cars 500",
      "Mrs 500",
      "Audi RS3 costs more",
      "RS232 port",
      "RS 500",
      "rs 500",
    ]) {
      expect({ text, result: await expandCurrency(text, "*") }).toEqual({ text, result: text });
    }
  });

  test("test_currency_code_range_and_minus", async () => {
    expect(await expandCurrency("Rs 10-Rs 20", "*")).toEqual("ten rupees to twenty rupees");
    expect(await expandCurrency("-Rs 5", "*")).toEqual("minus five rupees");
    expect(await expandCurrency("-Rs 500", "*")).toEqual("minus five hundred rupees");
    // A code that only starts a word ("-Rsvp") or the wrong case ("-RS") is not a
    // negative amount.
    expect(await expandCurrency("-Rsvp now", "*")).toEqual("-Rsvp now");
    expect(await expandCurrency("-RS 500", "*")).toEqual("-RS 500");
  });
});

describe("TestNormalizeDates", () => {
  test("test_iso_date", async () => {
    const result = await normalizeDates("Meeting on 2023-05-10", "*");
    expect(result).toContain("May 10th");
    expect(result).toContain("twenty-three"); // year expanded to words
    expect(result).not.toContain("2023-05-10");
  });

  test("test_us_date_slash", async () => {
    const result = await normalizeDates("Meeting on 05/10/2023", "*");
    expect(result).toContain("May 10th");
    expect(result).not.toContain("05/10/2023");
  });

  test("test_us_date_dash", async () => {
    const result = await normalizeDates("Meeting on 05-10-2023", "*");
    expect(result).toContain("May 10th");
    expect(result).not.toContain("05-10-2023");
  });

  test("test_invalid_date_unchanged", async () => {
    // An out-of-range month/day makes date construction fail, so the text passes
    // through unchanged — checked for both the ISO and US replacement paths.
    const iso = "Order 2023-13-45 shipped";
    expect(await normalizeDates(iso, "*")).toEqual(iso);
    const us = "Due 13/45/2023 now";
    expect(await normalizeDates(us, "*")).toEqual(us);
  });

  test("test_ordinal_teens_use_th", async () => {
    // 11/12/13 take the "th" suffix, not st/nd/rd.
    expect(await normalizeDates("2023-05-11", "*")).toContain("11th");
    expect(await normalizeDates("2023-05-12", "*")).toContain("12th");
    expect(await normalizeDates("2023-05-13", "*")).toContain("13th");
  });

  test("test_ordinal_suffixes", async () => {
    expect(await normalizeDates("2023-05-01", "*")).toContain("1st");
    expect(await normalizeDates("2023-05-21", "*")).toContain("21st");
    expect(await normalizeDates("2023-05-02", "*")).toContain("2nd");
    expect(await normalizeDates("2023-05-03", "*")).toContain("3rd");
  });

  test("test_year_is_read_as_a_year", async () => {
    // A year is spoken the way a date is said aloud, not as a cardinal
    // quantity ("one thousand, nine hundred and ninety-nine").
    expect(await normalizeDates("Born on 1999-03-05", "*")).toEqual(
      "Born on March 5th, nineteen ninety-nine",
    );
    expect(await normalizeDates("Due 07/04/1905", "*")).toEqual("Due July 4th, nineteen oh-five");
    expect(await normalizeDates("Meeting on 2023-05-10", "*")).toEqual(
      "Meeting on May 10th, twenty twenty-three",
    );
    expect(await normalizeDates("Launch on 2005-01-02", "*")).toEqual(
      "Launch on January 2nd, two thousand and five",
    );
  });

  test("test_month_is_english_under_non_english_locale", async () => {
    // The month must stay English even when LC_TIME is a non-English locale,
    // to match the hardcoded-English year and ordinal suffix. JavaScript has no
    // process-wide setlocale(); the closest equivalent is the LC_TIME / LC_ALL
    // environment, which is set for the duration of the call.
    const saved = { LC_TIME: process.env.LC_TIME, LC_ALL: process.env.LC_ALL };
    process.env.LC_TIME = "de_DE.UTF-8";
    process.env.LC_ALL = "de_DE.UTF-8";
    let result: string;
    try {
      result = await normalizeDates("Meeting on 2023-05-10", "*");
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    expect(result).toContain("May 10th");
    expect(result).not.toContain("Mai");
  });
});

describe("TestExpandNumbers", () => {
  test("test_leading_minus_is_read_as_minus", async () => {
    const transform = expandNumbers(2025);
    expect(await transform("-5", "*")).toEqual("minus five");
    expect(await transform("(-5)", "*")).toEqual("(minus five)");
    expect(await transform("It is -5 outside and -2.5 inside", "*")).toEqual(
      "It is minus five outside and minus two point five inside",
    );
    expect(await transform("−3", "*")).toEqual("minus three");
    expect(await transform("-2026", "*")).toEqual("minus 2 0 2 6");
  });

  test("test_hyphen_between_numbers_is_kept", async () => {
    const transform = expandNumbers(null);
    for (const text of ["5-10", "555-1234", "2024-01-05", "COVID-19", "10 - 5"]) {
      expect(await transform(text, "*"), text).not.toContain("minus");
    }
    expect(await transform("5-10", "*")).toEqual("five-ten");
    expect(await transform("10 - 5", "*")).toEqual("ten - five");
    expect(await transform("COVID-19", "*")).toEqual("COVID-nineteen");
  });

  test("test_below_cutoff_expands_to_words", async () => {
    const result = await expandNumbers(2025)("Room 42", "*");
    expect(result).toContain("forty-two");
  });

  test("test_above_cutoff_read_digit_by_digit", async () => {
    const result = await expandNumbers(2025)("opens in 2026", "*");
    expect(result).toContain("2 0 2 6");
  });

  test("test_grouped_number_above_cutoff_expands_to_words", async () => {
    // Thousand separators mark a quantity, so the cutoff for IDs and years doesn't apply.
    const transform = expandNumbers(2025);
    const cases: Record<string, string> = {
      "5,000 people": "five thousand people",
      "10,000,000": "ten million",
      "12,345.5": "twelve thousand, three hundred and forty-five point five",
      "5000 people": "5 0 0 0 people",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect({ text, result: await transform(text, "*") }).toEqual({ text, result: expected });
    }
  });

  test("test_indian_digit_grouping", async () => {
    // Indian lakh/crore grouping (2-digit groups before the last 3 digits) must
    // be read as a single quantity, matching expandCurrency, rather than split
    // at the first comma ("1,00,000" -> "one,zero").
    const transform = expandNumbers(2025);
    const cases: Record<string, string> = {
      "1,00,000 people": "one hundred thousand people",
      "2,50,000": "two hundred and fifty thousand",
      "2,50,000.50": "two hundred and fifty thousand point five zero",
      "10,00,000": "one million",
      "1,23,45,678":
        "twelve million, three hundred and forty-five thousand, six hundred and seventy-eight",
      "-1,00,000": "minus one hundred thousand",
      "1, 20, 300": "one, twenty, three hundred",
      "1,2,3": "one,two,three",
      "10,20,30": "ten,twenty,thirty",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect({ text, result: await transform(text, "*") }).toEqual({ text, result: expected });
    }
    expect(
      await new VoiceFormatter({ expandNumbers: true })("Population is 1,00,000.", "*"),
    ).toEqual("Population is one hundred thousand.");
  });

  test("test_cutoff_is_inclusive", async () => {
    // The cutoff uses `>` not `>=`, so a number equal to it is still expanded.
    const result = await expandNumbers(2025)("2025", "*");
    expect(result).toContain("thousand");
    expect(result).not.toContain("2 0 2 5");
  });

  test("test_decimal_expands", async () => {
    const result = await expandNumbers(null)("3.5", "*");
    expect(result).toContain("three point five");
  });

  test("test_none_cutoff_expands_all", async () => {
    const result = await expandNumbers(null)("9999", "*");
    expect(result).not.toContain("9999");
    expect(result).toContain("thousand");
  });

  test("test_above_cutoff_decimal_preserves_fraction", async () => {
    // Integer part above cutoff → digit-by-digit; fraction must not be dropped.
    const result = await expandNumbers(2025)("3000.5 units", "*");
    expect(result).toContain("3 0 0 0");
    expect(result).toContain("point");
    expect(result).toContain("5");
    expect(result).not.toContain("3000");
  });

  test("test_above_cutoff_multi_digit_fraction", async () => {
    const result = await expandNumbers(2025)("2500.75", "*");
    expect(result).toContain("2 5 0 0");
    expect(result).toContain("point");
    expect(result).toContain("7 5");
  });

  test("test_trailing_fractional_zero_is_spoken", async () => {
    // Every written digit is spoken, trailing zeros included -- the above-cutoff
    // branch reads fractions the same way.
    const transform = expandNumbers(2025);
    const cases: Record<string, string> = {
      "1.0": "one point zero",
      "1.00": "one point zero zero",
      "2.0": "two point zero",
      "0.50": "zero point five zero",
      "1.10": "one point one zero",
      "10.0": "ten point zero",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect({ text, result: await transform(text, "*") }).toEqual({ text, result: expected });
    }
  });

  test("test_fractions_without_trailing_zeros_unchanged", async () => {
    // The digit-by-digit reading covers every decimal, not just the ones with a
    // trailing zero.
    const transform = expandNumbers(null);
    const cases: Record<string, string> = {
      "3.5": "three point five",
      "1.05": "one point zero five",
      "1.25": "one point two five",
      "12.345": "twelve point three four five",
      "5.0001": "five point zero zero zero one",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect({ text, result: await transform(text, "*") }).toEqual({ text, result: expected });
    }
  });

  test("test_dotted_number_sequence_left_alone", async () => {
    // A version or an IP address is not a decimal. Like expandCurrency ("$1.2.3"),
    // leave it whole rather than reading "1.2" as a decimal and keeping ".3".
    const transform = expandNumbers(null);
    const cases: Record<string, string> = {
      "Update to version 1.2.3 today.": "Update to version 1.2.3 today.",
      "Connect to 192.168.1.1 now": "Connect to 192.168.1.1 now",
      "It costs 3.5.": "It costs three point five.",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect({ text, result: await transform(text, "*") }).toEqual({ text, result: expected });
    }
  });

  test("test_clock_time_left_alone", async () => {
    // "9:05" read as two numbers becomes "nine:five", which loses the "oh"; TTS
    // engines read a clock time or a ratio correctly as written.
    const transform = expandNumbers(null);
    const cases: Record<string, string> = {
      "The meeting is at 9:05 today.": "The meeting is at 9:05 today.",
      "Doors open at 12:00.": "Doors open at 12:00.",
      "It ran for 1:30:45": "It ran for 1:30:45",
      "Mix it 3:1 with water": "Mix it 3:1 with water",
      "Step 1: open 2 files": "Step one: open two files",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect({ text, result: await transform(text, "*") }).toEqual({ text, result: expected });
    }
  });

  test("test_decimal_without_leading_zero", async () => {
    // ".5" is "0.5": the fraction is read as a decimal, not left behind a stray dot.
    const transform = expandNumbers(2025);
    const cases: Record<string, string> = {
      "a .5 chance": "a zero point five chance",
      "a rate of .25": "a rate of zero point two five",
      "(.75)": "(zero point seven five)",
      "-.5": "minus zero point five",
      // A dotted sequence is still left whole.
      "version 1.2.3": "version 1.2.3",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect({ text, result: await transform(text, "*") }).toEqual({ text, result: expected });
    }
  });
});

/**
 * `expandUnits` and `expandNumbers` have to agree on decimal quantities.
 *
 * `expandUnits` keeps the plural for a decimal such as "1.0" because it reads as
 * "one point zero" in speech, and `expandNumbers` runs after it in the default
 * `VoiceFormatter` order. Both have to spell the decimal out the same way, or the
 * composed output is ungrammatical: "one kilometers".
 */
describe("TestUnitsAndNumbersComposition", () => {
  test("test_decimal_one_agrees_with_plural_unit", async () => {
    const formatter = new VoiceFormatter({ expandNumbers: true });
    const cases: Record<string, string> = {
      "1.0km left": "one point zero kilometers left",
      "1.0kg of flour": "one point zero kilograms of flour",
      "1.0 mi away": "one point zero miles away",
      "1.00km left": "one point zero zero kilometers left",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect({ text, result: await formatter(text, "*") }).toEqual({ text, result: expected });
    }
  });

  test("test_singular_and_plural_quantities_still_agree", async () => {
    const formatter = new VoiceFormatter({ expandNumbers: true });
    const cases: Record<string, string> = {
      "1km left": "one kilometer left",
      "2.0km left": "two point zero kilometers left",
      "1.5km left": "one point five kilometers left",
      "1.0hz tone": "one point zero hertz tone",
      ".1km left": "zero point one kilometers left",
    };
    for (const [text, expected] of Object.entries(cases)) {
      expect({ text, result: await formatter(text, "*") }).toEqual({ text, result: expected });
    }
  });
});
