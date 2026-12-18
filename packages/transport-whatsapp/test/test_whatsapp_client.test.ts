// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_whatsapp_client.py

/** Tests for WhatsApp webhook verification. */

import { describe, expect, test } from "bun:test";
import { WhatsAppClient } from "../src/client.ts";

function client(): WhatsAppClient {
  // The session is only used for API calls, which these tests don't make.
  return new WhatsAppClient({ whatsappToken: "token", phoneNumberId: "123" });
}

function params(verifyToken: string): Record<string, string> {
  return {
    "hub.mode": "subscribe",
    "hub.challenge": "1158201444",
    "hub.verify_token": verifyToken,
  };
}

describe("test_verify_webhook_returns_challenge_for_matching_token", () => {
  for (const token of ["s3cret", "clé"]) {
    test(`token=${token}`, async () => {
      const result = await client().handleVerifyWebhookRequest(params(token), token);
      expect(result).toBe(1158201444);
    });
  }
});

describe("test_verify_webhook_rejects_other_tokens", () => {
  for (const verifyToken of ["wrong", "s3cre", "s3crett", "s3crét"]) {
    test(`verify_token=${verifyToken}`, async () => {
      await expect(
        client().handleVerifyWebhookRequest(params(verifyToken), "s3cret"),
      ).rejects.toThrow(/token mismatch/);
    });
  }
});

describe("test_verify_webhook_rejects_missing_or_empty_params", () => {
  for (const key of ["hub.mode", "hub.challenge", "hub.verify_token"]) {
    for (const missing of [true, false]) {
      test(`key=${key} missing=${missing}`, async () => {
        const p: Record<string, string> = params("s3cret");
        if (missing) {
          delete p[key];
        } else {
          p[key] = "";
        }
        await expect(client().handleVerifyWebhookRequest(p, "s3cret")).rejects.toThrow(
          /Missing required/,
        );
      });
    }
  }
});
