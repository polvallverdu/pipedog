// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_utils_string.py

import { describe, expect, test } from "bun:test";

import {
  longestTrailingPartialMatch,
  matchEndofsentence,
  parseStartEndTags,
} from "../src/utils/string.ts";

function expectSentences(sentences: string[], label: string): void {
  for (const sentence of sentences) {
    expect(matchEndofsentence(sentence), `Failed for ${label}: ${sentence}`).toBeTruthy();
  }
}

describe("TestUtilsString", () => {
  test("test_endofsentence", async () => {
    expect(matchEndofsentence("This is a sentence.")).toEqual(19);
    expect(matchEndofsentence("This is a sentence!")).toEqual(19);
    expect(matchEndofsentence("This is a sentence?")).toEqual(19);
    expect(matchEndofsentence("This is a sentence;")).toEqual(19);
    expect(matchEndofsentence("This is a sentence...")).toEqual(21);
    expect(matchEndofsentence("This is a sentence. This is another one")).toEqual(19);
    expect(matchEndofsentence("This is for Mr. and Mrs. Jones.")).toEqual(31);
    expect(matchEndofsentence("Meet the new Mr. and Mrs.")).toEqual(25);
    expect(matchEndofsentence("U.S.A. and N.A.S.A.")).toEqual(19);
    expect(matchEndofsentence("USA and NASA.")).toEqual(13);
    expect(matchEndofsentence("My number is 123-456-7890.")).toEqual(26);
    expect(matchEndofsentence("For information, call 411.")).toEqual(26);
    expect(matchEndofsentence("My emails are foo@pipecat.ai and bar@pipecat.ai.")).toEqual(48);
    expect(matchEndofsentence("My email is foo.bar@pipecat.ai.")).toEqual(31);
    expect(matchEndofsentence("My email is spell(foo.bar@pipecat.ai).")).toEqual(38);
    expect(matchEndofsentence("My email is <spell>foo.bar@pipecat.ai</spell>.")).toEqual(46);
    expect(matchEndofsentence("The number pi is 3.14159.")).toEqual(25);
    expect(matchEndofsentence("Valid scientific notation 1.23e4.")).toEqual(33);
    expect(matchEndofsentence("Valid scientific notation 0.e4.")).toEqual(31);
    expect(matchEndofsentence("It still early, it's 3:00 a.m.")).toEqual(30);
    expect(matchEndofsentence("This is not a sentence")).toBeFalsy();
    expect(matchEndofsentence("This is not a sentence,")).toBeFalsy();
    expect(matchEndofsentence("This is not a sentence, ")).toBeFalsy();
    expect(matchEndofsentence("Ok, Mr. Smith let's ")).toBeFalsy();
    expect(matchEndofsentence("Dr. Walker, I presume ")).toBeFalsy();
    expect(matchEndofsentence("Prof. Walker, I presume ")).toBeFalsy();
    expect(matchEndofsentence("zweitens, und 3")).toBeFalsy();
    expect(matchEndofsentence("Heute ist Dienstag, der 3")).toBeFalsy(); // 3. Juli 2024
    expect(matchEndofsentence("America, or the U.S")).toBeFalsy(); // U.S.A.
    expect(matchEndofsentence("My emails are foo@pipecat.ai and bar@pipecat.ai")).toBeFalsy();
    expect(matchEndofsentence("The number pi is 3.14159")).toBeFalsy();
  });

  test("test_endofsentence_multilingual", async () => {
    // Test sentence detection across various language families and scripts.

    // Arabic script (Arabic, Urdu, Persian)
    expectSentences(
      [
        "مرحبا؟", // Arabic question mark
        "السلام عليكم؛", // Arabic semicolon
        "یہ اردو ہے۔", // Urdu full stop
      ],
      "Arabic/Urdu",
    );

    // Should not match incomplete Arabic
    expect(matchEndofsentence("مرحبا،"), "Arabic comma should not end sentence").toBeFalsy();

    expectSentences(["你好。", "你好！", "吃了吗？", "安全第一；"], "Chinese");
    expect(matchEndofsentence("你好，")).toBeFalsy();

    expectSentences(["हैलो।", "हैलो！", "आप खाये हैं？", "सुरक्षा पहले।"], "Hindi");
    expect(matchEndofsentence("हैलो，")).toBeFalsy();

    // East Asian (Japanese, Korean)
    expectSentences(
      [
        "こんにちは。", // Japanese
        "元気ですか？", // Japanese question
        "ありがとう！", // Japanese exclamation
      ],
      "Japanese",
    );

    expectSentences(
      [
        "안녕하세요。", // Korean with ideographic period
        "어떻게 지내세요？", // Korean question
      ],
      "Korean",
    );

    // Southeast Asian scripts
    expectSentences(
      [
        "สวัสดี।", // Thai with Devanagari-style punctuation
      ],
      "Thai",
    );

    expectSentences(
      [
        "မင်္ဂလာပါ၊", // Myanmar little section
        "ကျေးဇူးတင်ပါတယ်။", // Myanmar section
      ],
      "Myanmar",
    );

    // Other Indic scripts (same punctuation as Hindi but different scripts)
    expectSentences(
      [
        "নমস্কার।", // Bengali
        "আপনি কেমন আছেন？", // Bengali question (uses Latin ?)
      ],
      "Bengali",
    );

    expectSentences(
      [
        "வணக்கம்।", // Tamil
        "நீங்கள் எப்படி இருக்கிறீர்கள்？", // Tamil question
      ],
      "Tamil",
    );

    // Armenian: the full stop ends the sentence, and the question and
    // exclamation marks sit over a vowel inside a word.
    expectSentences(
      [
        "Բարև։", // Armenian full stop
        "Ինչպե՞ս եք։", // Armenian question mark
        "Ի՜նչ գեղեցիկ է։", // Armenian exclamation mark
      ],
      "Armenian",
    );

    // Ethiopic (Amharic)
    expectSentences(
      [
        "ሰላም።", // Ethiopic full stop
        "እንዴት ነዎት፧", // Ethiopic question mark
      ],
      "Amharic",
    );

    // Languages using Latin punctuation (should still work)
    expectSentences(
      [
        "Hola.", // Spanish
        "Bonjour!", // French
        "Guten Tag?", // German
        "Привет.", // Russian (Cyrillic but uses Latin punctuation)
        "Γεια σας.", // Greek
        "שלום.", // Hebrew
        "გამარჯობა.", // Georgian
      ],
      "Latin script",
    );
  });

  // Upstream pins sentencex==1.0.38; @pipedog/sentencex-wasm still builds the 1.0.32 Rust core,
  // whose Armenian ("hy") rules split after "՜" inside a word ("Ի՜նչ" -> "Ի՜", "նչ").
  test.todo("test_endofsentence_ignores_marks_inside_words — unported module: @pipedog/sentencex-wasm on sentencex 1.0.38", async () => {
    // A mark written inside a word doesn't end a sentence there.
    // Armenian question and exclamation marks sit over the stressed vowel.
    for (const language of [null, "hy"]) {
      expect(matchEndofsentence("Ո՞վ", { language }), `language=${language}`).toEqual(0);
      expect(matchEndofsentence("Ինչո՞", { language }), `language=${language}`).toEqual(0);
      expect(matchEndofsentence("Ի՜նչ", { language }), `language=${language}`).toEqual(0);
      expect(matchEndofsentence("Ո՞վ է նա։ Նա", { language }), `language=${language}`).toEqual(9);
      expect(
        matchEndofsentence("Ի՜նչ գեղեցիկ է։ Նա", { language }),
        `language=${language}`,
      ).toEqual(15);
    }

    // The Lao cancellation mark silences the consonant it sits on.
    for (const language of [null, "lo"]) {
      expect(matchEndofsentence("ໃຊ້ໄຟລ໌ນີ້", { language }), `language=${language}`).toEqual(0);
    }
  });

  test("test_endofsentence_cjk_with_lookahead", async () => {
    // Test sentence detection for CJK text with lookahead characters.
    //
    // This tests the tokenizer fallback path: the tokenizer returns entire
    // text as one sentence because it doesn't support CJK languages, but
    // unambiguous punctuation is detected via the fallback scan.

    // Japanese: sentence + lookahead character
    expect(matchEndofsentence("こんにちは。元")).toEqual(6);
    expect(matchEndofsentence("元気ですか？は")).toEqual(6);
    expect(matchEndofsentence("ありがとう！次")).toEqual(6);

    // Chinese: sentence + lookahead character
    expect(matchEndofsentence("你好世界。下")).toEqual(5);
    expect(matchEndofsentence("你好吗？我")).toEqual(4);

    // Korean: sentence + lookahead character
    expect(matchEndofsentence("안녕하세요。다")).toEqual(6);

    // Multiple CJK sentences with lookahead - should return first sentence
    expect(matchEndofsentence("こんにちは。元気ですか？は")).toEqual(6);

    // Indic script with lookahead
    expect(matchEndofsentence("हैलो।अ")).toEqual(5);

    // Arabic with lookahead
    expect(matchEndofsentence("مرحبا؟ك")).toEqual(6);
  });

  test("test_endofsentence_latin_not_affected_by_fallback", async () => {
    // Verify that the CJK fallback does not change behavior for Latin text.
    // These should still return 0 - Latin "." is NOT in the unambiguous set
    expect(matchEndofsentence("Mr. S")).toBeFalsy();
    expect(matchEndofsentence("Ok, Mr. Smith let's ")).toBeFalsy();
    expect(matchEndofsentence("The number pi is 3.14159")).toBeFalsy();
    expect(matchEndofsentence("America, or the U.S")).toBeFalsy();

    // These should still return correct values via the tokenizer path
    expect(matchEndofsentence("This is a sentence. This is another one")).toEqual(19);
    expect(matchEndofsentence("For information, call 411.")).toEqual(26);
  });

  test("test_endofsentence_numbered_list_marker", async () => {
    // A line-start list marker is not a sentence on its own.
    expect(matchEndofsentence("1. T")).toBeFalsy();
    expect(matchEndofsentence("  12. The")).toBeFalsy();
    expect(matchEndofsentence("Options:\n1. Take")).toBeFalsy();
    expect(matchEndofsentence("1. Take a walk.\n2. Read")).toEqual(15);
    expect(matchEndofsentence("Pick one.\n1. Walk")).toEqual(9);
    // Numbers that end a sentence still split.
    expect(matchEndofsentence("The answer is 1. Next")).toEqual(16);
    expect(matchEndofsentence("1990.\nThat was the year")).toEqual(5);
    // The marker stays masked when an unfinished quote triggers a recheck.
    expect(matchEndofsentence('1. She said, "Dr. Smith')).toBeFalsy();
    // Languages whose rules never start a sentence at a digit still split
    // between items.
    for (const language of ["de", "da", "fi", "cs", "sk", "ca"]) {
      expect(
        matchEndofsentence("1. Zug nehmen.\n2. Auto", { language }),
        `language=${language}`,
      ).toEqual(14);
    }
  });

  test("test_endofsentence_numbered_list_multilingual", async () => {
    // (language, first item, start of the next item)
    const cases: [string, string, string][] = [
      ["en", "Options:\n1. Take the train.", "\n2. Drive"],
      ["fr", "Voici les options :\n1. Prendre le train.", "\n2. Prendre"],
      ["de", "Optionen:\n1. Den Zug nehmen.", "\n2. Mit"],
      ["es", "Opciones:\n1. Tomar el tren.", "\n2. Ir"],
      ["it", "Opzioni:\n1. Prendi il treno.", "\n2. Vai"],
      ["pt", "Opções:\n1. Pegar o trem.", "\n2. Ir"],
      ["ru", "Варианты:\n1. Поехать на поезде.", "\n2. Поехать"],
      ["hi", "विकल्प:\n1. ट्रेन लें।", "\n2. कार"],
      ["hi", "विकल्प:\n१. ट्रेन लें।", "\n२. कार"],
      ["ar", "الخيارات:\n1. ركوب القطار.", "\n2. قيادة"],
      ["ar", "الخيارات:\n١. ركوب القطار.", "\n٢. قيادة"],
      ["ja", "選択肢：\n1. 電車に乗る。", "\n2. 車で"],
      ["zh", "选项：\n1. 坐火车。", "\n2. 开车"],
    ];
    for (const [language, first, rest] of cases) {
      expect(
        matchEndofsentence(first + rest, { language }),
        `language=${language} text=${first + rest}`,
      ).toEqual(first.length);
    }
  });

  test("test_endofsentence_emphasis_closer", async () => {
    expect(matchEndofsentence("**Great question!** Let")).toEqual(19);
    expect(matchEndofsentence("**_Wow!_** That")).toEqual(10);
    expect(matchEndofsentence("*Wow **really**!* Next")).toEqual(17);
    expect(matchEndofsentence("**Note: _this matters!_** Next")).toEqual(25);
    expect(matchEndofsentence("**Bold *and italic!*** Next")).toEqual(22);
    expect(matchEndofsentence("_Set my_var to 2*3!_ Next")).toEqual(20);
    expect(matchEndofsentence("I loved *Oklahoma!*. It")).toEqual(20);
    expect(matchEndofsentence("**नमस्ते!**। आप", { language: "hi" })).toEqual(12);
    // Markers that close no span opened in the sentence stay.
    expect(matchEndofsentence("*Prices\nvary* by store.* Terms")).toEqual(23);
    expect(matchEndofsentence("Our **best** plan is free.* Terms")).toEqual(26);
    expect(matchEndofsentence("* Free shipping on orders.* Some")).toEqual(26);
  });

  test("test_endofsentence_streaming_tokens", async () => {
    // Test the specific use case of streaming LLM tokens.

    // These are the scenarios that were problematic with the original regex
    // Single tokens should not be considered complete sentences
    expect(matchEndofsentence("Hello"), "Single token should not be sentence").toBeFalsy();
    expect(matchEndofsentence("world"), "Single token should not be sentence").toBeFalsy();
    expect(matchEndofsentence("The"), "Single token should not be sentence").toBeFalsy();
    expect(matchEndofsentence("quick"), "Single token should not be sentence").toBeFalsy();

    // But accumulating tokens should eventually form sentences
    expect(matchEndofsentence("Hello world"), "No punctuation = incomplete").toBeFalsy();
    expect(matchEndofsentence("Hello world."), "With punctuation = complete").toEqual(12);

    // Test progressive building (simulating token streaming)
    const tokens = ["The", " quick", " brown", " fox", " jumps", "."];
    let accumulated = "";
    tokens.forEach((token, i) => {
      accumulated += token;
      if (i < tokens.length - 1) {
        // All but the last token
        expect(
          matchEndofsentence(accumulated),
          `Should be incomplete at token ${i}: '${accumulated}'`,
        ).toBeFalsy();
      } else {
        // Last token adds the period
        expect(matchEndofsentence(accumulated), `Should be complete: '${accumulated}'`).toEqual(
          accumulated.length,
        );
      }
    });

    // Test with multiple sentences
    expect(
      matchEndofsentence("First sentence. Second incomplete"),
      "Should return end of first sentence",
    ).toEqual(15);
  });
});

describe("TestStartEndTags", () => {
  test("test_empty", async () => {
    expect(parseStartEndTags("", [], null, 0)).toEqual([null, 0]);
    expect(parseStartEndTags("Hello from Pipecat!", [], null, 0)).toEqual([null, 0]);
  });

  test("test_simple", async () => {
    // (<a>, </a>)
    expect(parseStartEndTags("Hello from <a>Pipecat</a>!", [["<a>", "</a>"]], null, 0)).toEqual([
      null,
      25,
    ]);
    expect(parseStartEndTags("Hello from <a>Pipecat", [["<a>", "</a>"]], null, 0)).toEqual([
      ["<a>", "</a>"],
      14,
    ]);
    expect(parseStartEndTags("Hello from <a>Pipecat", [["<a>", "</a>"]], null, 6)).toEqual([
      ["<a>", "</a>"],
      14,
    ]);

    // (spell(, ))
    expect(parseStartEndTags("Hello from spell(Pipecat)!", [["spell(", ")"]], null, 0)).toEqual([
      null,
      25,
    ]);
    expect(parseStartEndTags("Hello from spell(Pipecat", [["spell(", ")"]], null, 0)).toEqual([
      ["spell(", ")"],
      17,
    ]);
  });

  test("test_multiple", async () => {
    // (<a>, </a>)
    expect(
      parseStartEndTags(
        "Hello from <a>Pipecat</a>! Hello <a>World</a>!",
        [["<a>", "</a>"]],
        null,
        0,
      ),
    ).toEqual([null, 45]);

    expect(
      parseStartEndTags("Hello from <a>Pipecat</a>! Hello <a>World", [["<a>", "</a>"]], null, 0),
    ).toEqual([["<a>", "</a>"], 36]);
  });

  test("test_several_pairs", async () => {
    const tags: [string, string][] = [
      ["<a>", "</a>"],
      ["spell(", ")"],
    ];
    // A tag of any pair opens, not only the first pair's.
    expect(parseStartEndTags("Hello spell(Pip", tags, null, 0)).toEqual([["spell(", ")"], 12]);
    expect(parseStartEndTags("<a>Hi</a> and spell(Pipecat) now", tags, null, 0)).toEqual([
      null,
      28,
    ]);
  });

  test("test_a_pair_with_one_delimiter", async () => {
    const tags: [string, string][] = [["**", "**"]];
    expect(parseStartEndTags("It's **back", tags, null, 0)).toEqual([["**", "**"], 7]);
    expect(parseStartEndTags("It's **back up** now", tags, null, 0)).toEqual([null, 16]);
  });
});

describe("TestLongestTrailingPartialMatch", () => {
  test("test_empty_and_no_match", async () => {
    expect(longestTrailingPartialMatch("", ["<a>"])).toEqual(0);
    expect(longestTrailingPartialMatch("Hello", [])).toEqual(0);
    expect(longestTrailingPartialMatch("Hello", ["<a>"])).toEqual(0);
  });

  test("test_single_candidate", async () => {
    expect(longestTrailingPartialMatch("Hello <", ["<think>"])).toEqual(1);
    expect(longestTrailingPartialMatch("Hello <thin", ["<think>"])).toEqual(5);
    // A complete candidate is not a partial match (proper prefixes only).
    expect(longestTrailingPartialMatch("Hello <think>", ["<think>"])).toEqual(0);
  });

  test("test_text_shorter_than_candidate", async () => {
    expect(longestTrailingPartialMatch("<th", ["<think>"])).toEqual(3);
  });

  test("test_multiple_candidates_longest_wins", async () => {
    // "<te" matches "<test>" (3) over the shared "<t" prefix of "<think>" (2).
    expect(longestTrailingPartialMatch("Hi <te", ["<think>", "<test>"])).toEqual(3);
    expect(longestTrailingPartialMatch("Hi <th", ["<think>", "<test>"])).toEqual(3);
    // Shared prefix alone matches both; length is the same either way.
    expect(longestTrailingPartialMatch("Hi <t", ["<think>", "<test>"])).toEqual(2);
    // Candidate order doesn't change the result.
    expect(longestTrailingPartialMatch("Hi <te", ["<test>", "<think>"])).toEqual(3);
  });

  test("test_single_char_candidate_has_no_proper_prefix", async () => {
    expect(longestTrailingPartialMatch("Hello <", ["<"])).toEqual(0);
  });
});
