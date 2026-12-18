// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_universal_names.py

/** Tests for the universal expression names, and the names TTS services perform them by. */

import { describe, expect, test } from "bun:test";
import {
  CORE_DELIVERY,
  CORE_SOUNDS,
  ExpressionCapabilities,
  ExpressionDelivery,
  ExpressionSound,
  ExpressionTerm,
} from "@pipedog/core/expressive/expression";
import { ExpressionGuidance, ExpressionPolicy } from "@pipedog/core/expressive/policy";
import { LabelSpace } from "@pipedog/core/expressive/processors/tone_tagger/_labels";

import { CambExpressionAdapter } from "../../camb/src/camb_adapter.ts";
import { CartesiaExpressionAdapter } from "../../cartesia/src/cartesia_adapter.ts";
import { ElevenLabsAudioTagExpressionAdapter } from "../../elevenlabs/src/elevenlabs_adapter.ts";
import { FishAudioS2ExpressionAdapter } from "../../fish/src/fish_adapter.ts";
import { Gemini38ExpressionAdapter } from "../../google/src/gemini_tts_adapter.ts";
import {
  InworldExpressionAdapter,
  InworldFlashExpressionAdapter,
} from "../../inworld/src/inworld_adapter.ts";
import { MiniMaxExpressionAdapter } from "../../minimax/src/minimax_adapter.ts";
import { MistralExpressionAdapter } from "../../mistral/src/mistral_tts_adapter.ts";
import { SonioxExpressionAdapter } from "../../soniox/src/soniox_adapter.ts";
import { AzureHDExpressionAdapter } from "../src/azure_adapter.ts";

type AdapterClass = new () => { capabilities(): ExpressionCapabilities };

const ADAPTERS: [string, AdapterClass][] = [
  ["AzureHDExpressionAdapter", AzureHDExpressionAdapter],
  ["CambExpressionAdapter", CambExpressionAdapter],
  ["CartesiaExpressionAdapter", CartesiaExpressionAdapter],
  ["ElevenLabsAudioTagExpressionAdapter", ElevenLabsAudioTagExpressionAdapter],
  ["FishAudioS2ExpressionAdapter", FishAudioS2ExpressionAdapter],
  ["Gemini38ExpressionAdapter", Gemini38ExpressionAdapter],
  ["InworldExpressionAdapter", InworldExpressionAdapter],
  ["InworldFlashExpressionAdapter", InworldFlashExpressionAdapter],
  ["MiniMaxExpressionAdapter", MiniMaxExpressionAdapter],
  ["MistralExpressionAdapter", MistralExpressionAdapter],
  ["SonioxExpressionAdapter", SonioxExpressionAdapter],
];

const DELIVERIES: Set<string> = new Set(Object.values(ExpressionDelivery));
const SOUNDS: Set<string> = new Set(Object.values(ExpressionSound));

// Sounds services declare that aren't a voice, so they have no universal name.
const NOT_A_VOICE = new Set([
  "applause",
  "clapping",
  "gunshot",
  "explosion",
  "fart",
  "audience laughing",
  "background laughter",
  "crowd laughing",
]);

/** The name the tagger writes a label as, with a policy offering `offered`. */
function taggerName(
  capabilities: ExpressionCapabilities,
  label: string,
  offered: string[] | null = null,
): string | null {
  const policy = new ExpressionPolicy({
    guidance: [ExpressionGuidance.BREATHE],
    delivery: offered,
    sounds: offered,
  });
  const space = LabelSpace.resolve(capabilities, policy);
  const all: Record<string, string> = { ...space.deliveries, ...space.sounds, ...space.breaths };
  return Object.hasOwn(all, label) ? all[label] : null;
}

function isSubset(a: Iterable<string>, b: Set<string>): boolean {
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

test("test_a_name_is_either_a_delivery_or_a_sound", () => {
  expect([...DELIVERIES].filter((d) => SOUNDS.has(d))).toEqual([]);
});

test("test_the_core_names_are_universal", () => {
  expect(isSubset(CORE_DELIVERY, DELIVERIES)).toBe(true);
  expect(isSubset(CORE_SOUNDS, SOUNDS)).toBe(true);
});

describe("test_a_service_names_universal_names_by_names_it_performs", () => {
  test.each(ADAPTERS)("%s", (_n, adapter) => {
    const capabilities = new adapter().capabilities();

    expect(
      isSubset(Object.keys(capabilities.serviceVocabulary), new Set([...DELIVERIES, ...SOUNDS])),
    ).toBe(true);
    for (const [universal, names] of Object.entries(capabilities.serviceVocabulary) as [
      string,
      string[],
    ][]) {
      let freeText: boolean;
      let declared: ExpressionTerm[];
      let performed: string | null;
      if (DELIVERIES.has(universal)) {
        freeText = capabilities.allowsFreeTextDelivery;
        declared = capabilities.delivery;
        performed = capabilities.deliveryName(universal);
      } else {
        freeText = capabilities.allowsFreeTextSounds;
        declared = capabilities.sounds;
        performed = capabilities.soundName(universal);
      }
      expect(names).toContain(performed as string);
      if (!freeText) {
        const declaredNames = new Set(declared.map((t) => t.name));
        expect(names.some((n) => declaredNames.has(n))).toBe(true);
      }
    }
  });
});

describe("test_every_voice_a_service_declares_is_reached_by_a_universal_name", () => {
  test.each(ADAPTERS)("%s", (_n, adapter) => {
    const capabilities = new adapter().capabilities();
    const reached = new Set(Object.values(capabilities.serviceVocabulary).flat() as string[]);
    const universal = new Set([...DELIVERIES, ...SOUNDS]);

    for (const term of [...capabilities.delivery, ...capabilities.sounds]) {
      expect(
        universal.has(term.name) || reached.has(term.name) || NOT_A_VOICE.has(term.name),
        term.name,
      ).toBe(true);
    }
  });
});

describe("test_the_tagger_writes_each_core_name_the_service_performs_as_itself", () => {
  test.each(ADAPTERS)("%s", (_n, adapter) => {
    const capabilities = new adapter().capabilities();

    for (const name of CORE_DELIVERY) {
      expect(taggerName(capabilities, name)).toEqual(capabilities.deliveryName(name) ? name : null);
    }
    for (const name of CORE_SOUNDS) {
      expect(taggerName(capabilities, name)).toEqual(capabilities.soundName(name) ? name : null);
    }
  });
});

describe("test_each_kind_of_breath_the_service_performs_is_offered", () => {
  const cases: [string, AdapterClass, string[]][] = [
    ["AzureHDExpressionAdapter", AzureHDExpressionAdapter, ["light breath"]],
    ["CambExpressionAdapter", CambExpressionAdapter, []],
    ["CartesiaExpressionAdapter", CartesiaExpressionAdapter, []],
    [
      "ElevenLabsAudioTagExpressionAdapter",
      ElevenLabsAudioTagExpressionAdapter,
      ["light breath", "deep breath", "exhale"],
    ],
    [
      "FishAudioS2ExpressionAdapter",
      FishAudioS2ExpressionAdapter,
      ["light breath", "deep breath", "exhale"],
    ],
    [
      "Gemini38ExpressionAdapter",
      Gemini38ExpressionAdapter,
      ["light breath", "deep breath", "exhale"],
    ],
    ["InworldExpressionAdapter", InworldExpressionAdapter, ["light breath"]],
    ["InworldFlashExpressionAdapter", InworldFlashExpressionAdapter, ["light breath"]],
    [
      "MiniMaxExpressionAdapter",
      MiniMaxExpressionAdapter,
      ["light breath", "deep breath", "exhale"],
    ],
    ["MistralExpressionAdapter", MistralExpressionAdapter, ["light breath"]],
    ["SonioxExpressionAdapter", SonioxExpressionAdapter, ["exhale"]],
  ];
  test.each(cases)("%s", (_n, adapter, kinds) => {
    const policy = new ExpressionPolicy({ guidance: [ExpressionGuidance.BREATHE] });

    const space = LabelSpace.resolve(new adapter().capabilities(), policy);

    expect(space.breaths).toEqual(Object.fromEntries(kinds.map((k) => [k, k])));
  });
});

describe("test_a_policy_that_names_only_a_kind_still_breathes", () => {
  const cases: [string[], string[]][] = [
    [["deep breath"], ["deep breath"]],
    [["sigh", "deep breath"], ["deep breath"]],
    [
      ["light breath", "exhale"],
      ["light breath", "exhale"],
    ],
  ];
  test.each(cases)("%j", (offered, kinds) => {
    const policy = new ExpressionPolicy({
      guidance: [ExpressionGuidance.BREATHE],
      sounds: offered,
    });

    const space = LabelSpace.resolve(
      new ElevenLabsAudioTagExpressionAdapter().capabilities(),
      policy,
    );

    expect(space.breaths).toEqual(Object.fromEntries(kinds.map((k) => [k, k])));
    expect(space.sounds.breath).toEqual(kinds[0]);
  });
});

test("test_a_label_is_written_as_itself_where_the_service_performs_it", () => {
  const capabilities = new ExpressionCapabilities({
    sounds: [new ExpressionTerm({ name: "laughter" })],
    delivery: [new ExpressionTerm({ name: "happy" })],
    serviceVocabulary: {
      [ExpressionDelivery.WARM]: ["content", "happy"],
      [ExpressionSound.LAUGH]: ["laughter"],
    },
  });

  expect(taggerName(capabilities, "warm")).toEqual("warm");
  expect(taggerName(capabilities, "laugh")).toEqual("laugh");
  expect(taggerName(capabilities, "sad")).toBeNull();
  expect(taggerName(capabilities, "sigh")).toBeNull();
});

test("test_a_developers_name_for_a_label_is_written_where_the_policy_offers_it", () => {
  const capabilities = new ExpressionCapabilities({
    delivery: [new ExpressionTerm({ name: "calm" }), new ExpressionTerm({ name: "reassuring" })],
  });
  const vocabulary = { calm: ["reassuring"] } as never;

  const written = (offered: string[] | null) => {
    const policy = new ExpressionPolicy({ delivery: offered });
    const d = LabelSpace.resolve(capabilities, policy, "", vocabulary).deliveries;
    return Object.hasOwn(d, "calm") ? d.calm : null;
  };

  expect(written(null)).toEqual("reassuring");
  expect(written(["calm"])).toEqual("calm");
  expect(written(["happy"])).toBeNull();
});
