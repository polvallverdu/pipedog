// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/bus/network/pgmq_backends.py

/**
 * Backends for `PgmqBus`.
 *
 * A backend owns the wire-side of bus operations: allocating a queue when a
 * bus instance joins a channel, fanning a published message out to channel
 * peers, long-polling for incoming messages, archiving them, and dropping
 * the queue when the bus stops. `PgmqBus` is the orchestrator on top
 * of this surface.
 *
 * Two backends ship in this module:
 *
 * - `DirectPgmqBackend` calls a `PGMQueue` client directly. Peer discovery is
 *   via `listQueues()` filtered by a channel prefix. The channel name is
 *   encoded in the queue name and is therefore enumerable by any role that
 *   can read `pg_class`. Choose this backend when bus peers trust each other
 *   (single-tenant deployments, internal services).
 * - `IsolatedPgmqBackend` calls a small set of SECURITY DEFINER Postgres
 *   wrappers (`public.bus_join`, `bus_publish`, `bus_subscribe`,
 *   `bus_archive`, `bus_leave`) over a connection pool. Queue names are
 *   server-allocated opaque UUIDs and a server-side peer registry replaces
 *   `listQueues` discovery. Choose this backend when bus peers should be
 *   isolated from each other and the channel name itself is the bus
 *   capability.
 *
 * PORTING NOTE: upstream imports `pgmq.async_queue.PGMQueue` (Python) and
 * `asyncpg`. There is no PGMQ client for JavaScript, so `PGMQueue` is the
 * small interface below, which a thin adapter over any Postgres driver
 * (`pg`, `postgres`, ...) satisfies. The pool of `IsolatedPgmqBackend` is
 * likewise the asyncpg-shaped `PgPool` interface. Both are injected, so this
 * module has no dependencies.
 */

import { monotonic, rethrowIfCancelled } from "@pipedog/asyncio";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";

// `u`: Python substitutes per code point, so a non-BMP character becomes one `_`, not two.
const _INVALID_CHANNEL_CHARS = /[^A-Za-z0-9_]/gu;
const _MAX_CHANNEL_LEN = 30;
const _PEER_LIST_TTL_S = 1.0;

/** A message read from a PGMQ queue (the `pgmq.async_queue` message shape). */
export interface PgmqMessage {
  msgId: number;
  message: Record<string, unknown>;
}

/** Options of `PGMQueue.readWithPoll`. */
export interface PgmqReadWithPollOptions {
  queue: string;
  vt: number;
  qty: number;
  maxPollSeconds: number;
  pollIntervalMs: number;
}

/**
 * The subset of the PGMQ async client (`pgmq.async_queue.PGMQueue`) used by
 * `DirectPgmqBackend`. The client must already be initialized.
 */
export interface PGMQueue {
  createQueue(queue: string): Promise<void>;
  dropQueue(queue: string): Promise<unknown>;
  listQueues(): Promise<string[]>;
  send(queue: string, message: Record<string, unknown>): Promise<unknown>;
  readWithPoll(options: PgmqReadWithPollOptions): Promise<PgmqMessage[] | null | undefined>;
  delete(queue: string, msgId: number): Promise<boolean>;
}

/** One row returned by `PgConnection.fetch`. */
export type PgRow = Record<string, unknown>;

/** The subset of an asyncpg connection used by `IsolatedPgmqBackend`. */
export interface PgConnection {
  fetchval(query: string, ...args: unknown[]): Promise<unknown>;
  execute(query: string, ...args: unknown[]): Promise<unknown>;
  fetch(query: string, ...args: unknown[]): Promise<PgRow[]>;
}

/** The subset of an asyncpg pool used by `IsolatedPgmqBackend`. */
export interface PgPool {
  /**
   * Run `fn` with a connection acquired from the pool (the equivalent of
   * `async with pool.acquire() as conn`), releasing it afterwards.
   */
  withConnection<T>(fn: (conn: PgConnection) => Promise<T>): Promise<T>;
}

/**
 * Coerce an arbitrary channel string into a Postgres-safe identifier prefix.
 *
 * Only used by `DirectPgmqBackend`, which builds queue names as
 * `{channel}_{uuid}`. `IsolatedPgmqBackend` does not embed the channel in the
 * queue name, so this helper does not apply there.
 *
 * @param channel User-supplied channel name (may contain colons, slashes, etc).
 * @returns A sanitized prefix safe for use as a PGMQ queue-name prefix.
 */
function _sanitizeChannel(channel: string): string {
  let safe = channel.replace(_INVALID_CHANNEL_CHARS, "_");
  if (safe && /[0-9]/.test(safe[0] as string)) {
    safe = `q_${safe}`;
  }
  return safe.slice(0, _MAX_CHANNEL_LEN) || "pipecat_bus";
}

/**
 * A message returned by a backend's `read` call.
 *
 * Backends normalize whatever shape they get off the wire into this
 * minimal record so the bus orchestrator can stay backend-agnostic.
 */
export class BackendMessage {
  msgId: number;
  message: Record<string, unknown>;

  constructor(options: { msgId: number; message: Record<string, unknown> }) {
    this.msgId = options.msgId;
    this.message = options.message;
  }
}

/**
 * Wire-side interface `PgmqBus` delegates to.
 *
 * A backend instance is shared across the lifetime of a bus and may be
 * shared across multiple buses (e.g. one process running both an upstream
 * and downstream bus on different channels against the same database).
 */
export interface PgmqBackend {
  /**
   * Allocate a queue for this bus and register it on `channel`.
   *
   * @returns The opaque queue name the bus should read from.
   */
  join(channel: string): Promise<string>;

  /** Fan `payload` out to every peer queue on `channel` except `myQueue`. */
  publish(channel: string, myQueue: string, payload: Record<string, unknown>): Promise<void>;

  /** Long-poll for messages on `queue`. Returns an empty list on timeout. */
  read(
    queue: string,
    options: {
      channel: string;
      vt: number;
      qty: number;
      maxPollSeconds: number;
      pollIntervalMs: number;
    },
  ): Promise<BackendMessage[]>;

  /** Acknowledge / archive a processed message. */
  archive(queue: string, options: { channel: string; msgId: number }): Promise<boolean>;

  /** Drop the queue and unregister it from `channel`. */
  leave(queue: string, options: { channel: string }): Promise<void>;
}

function _uuid12(): string {
  return crypto.randomUUID().replaceAll("-", "").slice(0, 12);
}

/**
 * Backend that calls a `PGMQueue` client directly.
 *
 * - Queue names are constructed client-side as `{safe_channel}_{uuid12}`.
 * - Peer discovery uses `listQueues()` filtered by channel prefix, cached for
 *   a short TTL (1 second).
 * - Per-peer `send` failures are caught; the cache is invalidated and the
 *   fanout continues. The publish does not raise.
 *
 * The provided `PGMQueue` must already be initialized. The backend does not
 * own the client's lifetime.
 *
 * Use this when bus peers trust each other. The channel name appears in
 * queue names visible to any role that can read `pg_class`, so channels
 * are not secret.
 */
export class DirectPgmqBackend implements PgmqBackend {
  #pgmq: PGMQueue;
  // channel -> [cachedAt, peerQueueNames]
  #peerCache = new Map<string, [number, string[]]>();

  /** Initialize the backend with an already-initialized PGMQueue client. */
  constructor(pgmq: PGMQueue) {
    this.#pgmq = pgmq;
  }

  /** Create a queue named `{safe_channel}_{uuid12}` for this bus. */
  async join(channel: string): Promise<string> {
    const queueName = `${_sanitizeChannel(channel)}_${_uuid12()}`;
    await this.#pgmq.createQueue(queueName);
    logger.debug(`DirectPgmqBackend: created pgmq queue '${queueName}'`);
    return queueName;
  }

  /** Send `payload` to every cached peer queue for `channel`. */
  async publish(
    channel: string,
    _myQueue: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const peers = await this.#peers(channel);
    logger.trace(`DirectPgmqBackend: publishing to ${peers.length} peer queue(s)`);
    for (const queueName of peers) {
      try {
        await this.#pgmq.send(queueName, payload);
      } catch (e) {
        rethrowIfCancelled(e);
        logger.warning(
          `DirectPgmqBackend: send to peer queue '${queueName}' failed; invalidating cache`,
        );
        this.#peerCache.delete(channel);
      }
    }
  }

  /** Long-poll `queue` via `pgmq.readWithPoll`. */
  async read(
    queue: string,
    options: {
      channel: string;
      vt: number;
      qty: number;
      maxPollSeconds: number;
      pollIntervalMs: number;
    },
  ): Promise<BackendMessage[]> {
    const messages = await this.#pgmq.readWithPoll({
      queue,
      vt: options.vt,
      qty: options.qty,
      maxPollSeconds: options.maxPollSeconds,
      pollIntervalMs: options.pollIntervalMs,
    });
    return (messages ?? []).map((m) => new BackendMessage({ msgId: m.msgId, message: m.message }));
  }

  /** Archive a processed message via `pgmq.delete`. */
  async archive(queue: string, options: { channel: string; msgId: number }): Promise<boolean> {
    return await this.#pgmq.delete(queue, options.msgId);
  }

  /** Drop the queue and invalidate the cached peer list for `channel`. */
  async leave(queue: string, options: { channel: string }): Promise<void> {
    await this.#pgmq.dropQueue(queue);
    this.#peerCache.delete(options.channel);
  }

  async #peers(channel: string): Promise<string[]> {
    const now = monotonic();
    const cached = this.#peerCache.get(channel);
    if (cached && now - cached[0] < _PEER_LIST_TTL_S) {
      return cached[1];
    }
    const names = await this.#pgmq.listQueues();
    const prefix = `${_sanitizeChannel(channel)}_`;
    const peers = names.filter((n) => n.startsWith(prefix));
    this.#peerCache.set(channel, [now, peers]);
    return peers;
  }
}

/**
 * Backend that calls SECURITY DEFINER Postgres wrappers over a connection pool.
 *
 * Use this when bus peers should be isolated from each other and the
 * channel name is the bus capability. The backend never issues raw
 * `pgmq.*` calls; every operation goes through `public.bus_*`
 * wrappers, which enforce `(queue_name, channel)` membership against
 * a server-side peer registry table.
 *
 * Wire format (server-side SQL, defined out-of-band in the deployer's
 * migrations):
 *
 * ```sql
 * bus_join(p_channel text) RETURNS text
 * bus_publish(p_channel text, p_my_queue text, p_message jsonb) RETURNS bigint[]
 * bus_subscribe(p_my_queue text, p_channel text, p_vt int,
 *               p_qty int, p_max_seconds int)
 *     RETURNS TABLE(msg_id bigint, message jsonb)
 * bus_archive(p_my_queue text, p_channel text, p_msg_id bigint) RETURNS boolean
 * bus_leave(p_my_queue text, p_channel text) RETURNS void
 * ```
 *
 * The pool must allow at least two concurrent connections (one held by the
 * reader loop's long-poll, one for publishes). Pool lifetime is owned by the
 * caller; this backend does not close it.
 *
 * Notes:
 * - `bus_subscribe` long-polls inside a SECURITY DEFINER function. Use a
 *   session-mode pooler; transaction-mode poolers may drop the connection
 *   mid-poll.
 * - Payload serialization: the caller hands `PgmqBus` a JSON-encodable
 *   object; the backend forwards it as `jsonb` via a JSON string, because
 *   drivers do not auto-coerce objects to `jsonb`.
 */
export class IsolatedPgmqBackend implements PgmqBackend {
  #pool: PgPool;

  /**
   * Initialize the backend.
   *
   * @param pool A pool (see `PgPool`) that the bus will use for all wrapper calls.
   */
  constructor(pool: PgPool) {
    this.#pool = pool;
  }

  /** Call `public.bus_join(channel)` and return the server-allocated queue name. */
  async join(channel: string): Promise<string> {
    const queueName = await this.#pool.withConnection((conn) =>
      conn.fetchval("SELECT public.bus_join($1)", channel),
    );
    if (!queueName) {
      throw new Error("IsolatedPgmqBackend: bus_join returned no queue name");
    }
    logger.debug(`IsolatedPgmqBackend: joined channel; queue='${queueName}'`);
    return String(queueName);
  }

  /** Call `public.bus_publish` to fan `payload` out to channel peers. */
  async publish(channel: string, myQueue: string, payload: Record<string, unknown>): Promise<void> {
    await this.#pool.withConnection(async (conn) => {
      await conn.execute(
        "SELECT public.bus_publish($1, $2, $3::jsonb)",
        channel,
        myQueue,
        pyJsonDumps(payload),
      );
    });
  }

  /**
   * Long-poll `queue` via `public.bus_subscribe`.
   *
   * `pollIntervalMs` is honored server-side by `pgmq.read_with_poll`'s
   * default; the wrapper does not expose it.
   */
  async read(
    queue: string,
    options: {
      channel: string;
      vt: number;
      qty: number;
      maxPollSeconds: number;
      pollIntervalMs: number;
    },
  ): Promise<BackendMessage[]> {
    const rows = await this.#pool.withConnection((conn) =>
      conn.fetch(
        "SELECT msg_id, message FROM public.bus_subscribe($1, $2, $3, $4, $5)",
        queue,
        options.channel,
        options.vt,
        options.qty,
        options.maxPollSeconds,
      ),
    );
    const out: BackendMessage[] = [];
    for (const row of rows) {
      const raw = row.message;
      let message: Record<string, unknown>;
      if (raw instanceof Uint8Array) {
        message = pyJsonLoads(new TextDecoder().decode(raw)) as Record<string, unknown>;
      } else if (typeof raw === "string") {
        message = pyJsonLoads(raw) as Record<string, unknown>;
      } else {
        message = raw as Record<string, unknown>;
      }
      out.push(new BackendMessage({ msgId: Math.trunc(Number(row.msg_id)), message }));
    }
    return out;
  }

  /** Call `public.bus_archive` to acknowledge a processed message. */
  async archive(queue: string, options: { channel: string; msgId: number }): Promise<boolean> {
    const result = await this.#pool.withConnection((conn) =>
      conn.fetchval("SELECT public.bus_archive($1, $2, $3)", queue, options.channel, options.msgId),
    );
    return Boolean(result);
  }

  /** Call `public.bus_leave` to drop the queue and unregister it. */
  async leave(queue: string, options: { channel: string }): Promise<void> {
    await this.#pool.withConnection(async (conn) => {
      await conn.execute("SELECT public.bus_leave($1, $2)", queue, options.channel);
    });
  }
}
