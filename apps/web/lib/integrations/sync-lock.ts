import type { Database } from '@hale/db';

/**
 * One sync of a connection at a time.
 *
 * A Gmail push and the cron poll both call syncConnection. Each loads the
 * history cursor before either saves it, so both alert the same mail. The
 * in-process queue serializes them in this process. Across processes, a
 * session advisory lock on a reserved connection does, because a pooled
 * advisory lock unlocks on a different connection than it locked. A database
 * that cannot reserve a connection (the test fake, pglite) keeps the
 * in-process queue.
 */

const LOCK_WAIT_MS = 90_000;
const LOCK_POLL_MS = 200;

interface ReservedSql {
  unsafe(query: string, parameters?: unknown[]): Promise<Array<{ locked?: boolean | null }>>;
  release(): void;
}

const tails = new Map<string, Promise<unknown>>();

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

/** Runs `task` with no other sync of this connection overlapping it in this process. */
export function withInProcessSyncLock<T>(id: string, task: () => Promise<T>): Promise<T> {
  const prev = tails.get(id) ?? Promise.resolve();
  const next = prev.then(task, task);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  tails.set(id, settled);
  void settled.finally(() => {
    if (tails.get(id) === settled) tails.delete(id);
  });
  return next;
}

/**
 * Holds a session advisory lock for the whole sync when the driver can reserve
 * a connection. A driver with no `reserve` (the test fake) still runs `task`:
 * the caller holds the in-process queue, and names that the cross-process lock
 * is unavailable (rule #11). When `reserve` exists and the lock is not taken,
 * this returns null and does not run the sync.
 */
export async function withConnectorDbLock<T>(
  database: Database,
  integrationId: string,
  task: () => Promise<T>,
): Promise<T | null> {
  const client = reservable(database);
  if (!client) {
    console.info({ integrationId }, 'connector sync: cross-process lock unavailable');
    return task();
  }
  const key = `connector-sync:${integrationId}`;
  let held: ReservedSql;
  try {
    held = await client.reserve();
  } catch (err) {
    console.error(
      { integrationId, err: err instanceof Error ? err.name : 'unknown' },
      'connector sync: cross-process lock was not reserved',
    );
    return null;
  }
  let locked = false;
  try {
    const started = Date.now();
    while (Date.now() - started < LOCK_WAIT_MS) {
      try {
        const rows = await held.unsafe(
          'select pg_try_advisory_lock(hashtext($1)::bigint) as locked',
          [key],
        );
        if (rows[0]?.locked === true) {
          locked = true;
          break;
        }
      } catch (err) {
        console.error(
          { integrationId, err: err instanceof Error ? err.name : 'unknown' },
          'connector sync: cross-process lock was not reserved',
        );
        return null;
      }
      await sleep(LOCK_POLL_MS);
    }
    if (!locked) {
      console.error({ integrationId }, 'connector sync: cross-process lock was not reserved');
      return null;
    }
    return await task();
  } finally {
    if (locked) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await held.unsafe('select pg_advisory_unlock(hashtext($1)::bigint)', [key]);
          break;
        } catch (err) {
          console.error(
            { integrationId, err: err instanceof Error ? err.name : 'unknown' },
            'connector sync: cross-process lock release failed',
          );
        }
      }
    }
    try {
      held.release();
    } catch (err) {
      console.error(
        { integrationId, err: err instanceof Error ? err.name : 'unknown' },
        'connector sync: reserved connection release failed',
      );
    }
  }
}
