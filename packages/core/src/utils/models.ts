// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/utils/models.py

/**
 * Local models, loaded once a process and shared by every pipeline that asks for them.
 *
 * Porting notes: upstream loads on a worker thread (`asyncio.to_thread`)
 * under a `threading.Lock`. There are no threads here, so `load` may return
 * the model or a promise of it, and an asyncio `Lock` serializes the loads.
 * The load runs in a task of its own that a cancelled caller leaves running,
 * as a thread would be, so the model it loads is still shared. Keys are
 * compared by value (Python compares hashable tuples by value, a JS `Map` by
 * identity): a key is an array or a primitive, compared through its JSON form.
 */

import { createTask, Lock, shield } from "@pipedog/asyncio";

/** What identifies a model and its settings: a primitive, or an array of keys (a Python tuple). */
export type ModelKey = string | number | boolean | null | undefined | readonly ModelKey[];

export const _models = new Map<string, unknown>();
const _loading = new Lock();

function keyOf(key: ModelKey): string {
  return JSON.stringify(key === undefined ? null : key) ?? "null";
}

/**
 * Load a model off the event loop, or share the one already loaded for `key`.
 *
 * Every caller asking for the same `key` gets the same model, loaded once a
 * process. A model that can't be loaded isn't kept, so the next call tries
 * again.
 *
 * @param key What identifies the model and its settings.
 * @param load Loads the model, downloading its files the first time.
 * @returns The model.
 * @throws Whatever `load` threw.
 */
export async function loadSharedModel<M>(key: ModelKey, load: () => M | Promise<M>): Promise<M> {
  return await shield(createTask(() => _sharedModel(key, load), "load_shared_model"));
}

/** The model loaded for `key`, loading it first if no one has. */
async function _sharedModel<M>(key: ModelKey, load: () => M | Promise<M>): Promise<M> {
  return await _loading.run(async () => {
    const k = keyOf(key);
    if (!_models.has(k)) {
      _models.set(k, await load());
    }
    return _models.get(k) as M;
  });
}
