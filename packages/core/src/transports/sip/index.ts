// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/transports/sip/__init__.py

/**
 * SIP transport for Pipecat.
 *
 * A native SIP endpoint built on the baresip-python binding: the bot itself
 * registers to a SIP server (or operates registration-less against a trunk),
 * answers and places calls, and exchanges audio, video, and DTMF with the
 * pipeline. Upstream requires the `sip` extra (`uv add "pipecat-ai[sip]"`).
 */

// Upstream's __init__.py only holds the docstring above: it marks the package.
// The SIP modules themselves live in their own package, @pipedog/transport-sip
// (see porting/manifest.json).

export {};
