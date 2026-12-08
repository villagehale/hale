/**
 * One intake turn per phone at a time.
 *
 * A burst is several webhook jobs. The singleton key is per event, and a
 * skipped kick can drain up to three of them at once. Two of those both saw
 * no session and both tried to greet. This lock is the wait: the second turn
 * claims only after the first has folded the burst. It does not cover the
 * send. The phone lease (turn-claim.ts) is what keeps the second text waiting
 * for the whole turn. A send that never returns must not hold this lock.
 *
 * In-process, a queue per phone hash. Across processes, a session advisory
 * lock on a reserved connection, because a pooled `pg_advisory_lock` unlocks
 * on a different connection than it locked. A database that cannot reserve a
 * connection (the test fake, pglite) keeps the in-process queue and says so.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Database } from '@hale/db';

const LOCK_WAIT_MS = 90_000;
const LOCK_POLL_MS = 200;

export class IntakePhoneLockTimeout extends Error {
  constructor() {
    super('intake phone lock timed out');
    this.name = 'IntakePhoneLockTimeout';
  }
}

interface ReservedSql {
  unsafe(query: string, parameters?: unknown[]): Promise<Array<{ locked?: boolean | null }>>;
  release(): void;
}

const queues = new Map<string, Promise<void>>();
const holding = new AsyncLocalStorage<ReadonlySet<string>>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function reservable(database: Database): { reserve: () => Promise<ReservedSql> } | null {
  const client = (database as { $client?: unknown }).$client;
  if (!client || typeof client !== 'object' || !('reserve' in client)) return null;
  const reserve = (client as { reserve?: unknown }).reserve;
  if (typeof reserve !== 'function') return null;
  return client as { reserve: () => Promise<ReservedSql> };
}

async function withDatabaseLock(
  database: Database,
  phoneHash: string,
  run: () => Promise<void>,
): Promise<void> {
  const client = reservable(database);
  if (!client) {
    await run();
    return;
  }
  let held: ReservedSql | null = null;
  try {
    held = await client.reserve();
  } catch (err) {
    console.error(
      { err: err instanceof Error ? err.name : 'unknown' },
      'intake: phone lock unavailable',
    );
    await run();
    return;
  }
  let locked = false;
  try {
    const started = Date.now();
    while (Date.now() - started < LOCK_WAIT_MS) {
      try {
        const rows = await held.unsafe(
          'select pg_try_advisory_lock(hashtext($1)::bigint) as locked',
          [phoneHash],
        );
        if (rows[0]?.locked === true) {
          locked = true;
          break;
        }
      } catch (err) {
        console.error(
          { err: err instanceof Error ? err.name : 'unknown' },
          'intake: phone lock unavailable',
        );
        await run();
        return;
      }
      await sleep(LOCK_POLL_MS);
    }
    if (!locked) throw new IntakePhoneLockTimeout();
    const waitedMs = Date.now() - started;
    if (waitedMs >= LOCK_POLL_MS) {
      console.info({ waitedMs }, 'intake: phone lock');
    }
    await run();
  } finally {
    if (locked) {
      try {
        await held.unsafe('select pg_advisory_unlock(hashtext($1)::bigint)', [phoneHash]);
      } catch (err) {
        console.error(
          { err: err instanceof Error ? err.name : 'unknown' },
          'intake: phone lock release failed',
        );
      }
    }
    held.release();
  }
}

/** Runs `task` with no other intake turn for this phone hash overlapping it. */
export async function withIntakePhoneLock<T>(
  database: Database,
  phoneHash: string,
  task: () => Promise<T>,
): Promise<T> {
  // A send can run the same number's turn again (a resend while the line is
  // still being written). That call is inside this turn, so it already holds
  // the lock. A second job for the same phone does not, and waits below.
  if (holding.getStore()?.has(phoneHash)) return task();
  const previous = queues.get(phoneHash) ?? Promise.resolve();
  let release = () => {};
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  queues.set(phoneHash, tail);
  await previous.catch(() => {});
  const phones = new Set(holding.getStore());
  phones.add(phoneHash);
  try {
    return await holding.run(phones, async () => {
      let result!: T;
      await withDatabaseLock(database, phoneHash, async () => {
        result = await task();
      });
      return result;
    });
  } finally {
    release();
    if (queues.get(phoneHash) === tail) queues.delete(phoneHash);
  }
}
