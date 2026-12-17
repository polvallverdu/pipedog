// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause

/**
 * Python's `weakref.WeakValueDictionary` for object values: an entry goes away
 * with its value. Built on `WeakRef` plus a `FinalizationRegistry` that drops
 * the dead entries, so the map tracks the live values, not every value ever
 * stored.
 */
export class WeakValueMap<K, V extends object> {
  readonly #refs = new Map<K, WeakRef<V>>();
  readonly #registry = new FinalizationRegistry<K>((key) => {
    const ref = this.#refs.get(key);
    if (ref && ref.deref() === undefined) this.#refs.delete(key);
  });

  /** Whether `key` maps to a value still alive (`key in d`). */
  has(key: K): boolean {
    return this.#refs.get(key)?.deref() !== undefined;
  }

  /** The value for `key`, if it is still alive (`d.get(key)`). */
  get(key: K): V | undefined {
    return this.#refs.get(key)?.deref();
  }

  /** Map `key` to `value`, held weakly (`d[key] = value`). */
  set(key: K, value: V): void {
    this.#refs.set(key, new WeakRef(value));
    this.#registry.register(value, key);
  }

  /** Remove `key` (`d.pop(key, None)`). */
  delete(key: K): boolean {
    const alive = this.has(key);
    this.#refs.delete(key);
    return alive;
  }

  /** Number of values still alive, like `len()` of a `WeakValueDictionary`. */
  get size(): number {
    let n = 0;
    for (const ref of this.#refs.values()) {
      if (ref.deref() !== undefined) n++;
    }
    return n;
  }

  /** The values still alive, like `WeakValueDictionary.values()`. */
  *values(): IterableIterator<V> {
    for (const ref of this.#refs.values()) {
      const value = ref.deref();
      if (value !== undefined) yield value;
    }
  }
}
