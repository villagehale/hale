import type PgBoss from 'pg-boss';

/** Postgres ended the connection for its own reasons: a restart, a failover, an operator. */
const ADMIN_SHUTDOWN = '57P01';

/**
 * A started pg-boss. When Postgres shuts the connection it was starting on, it is started
 * once more from scratch: the next connection is a new one, and the tick that was starting
 * it keeps its minute (VIL-783). Anything else, and a second shutdown, is the caller's.
 *
 * `create` is asked for a second boss because a start that failed is final for that one.
 */
export async function startBoss(create: () => PgBoss): Promise<PgBoss> {
  try {
    const boss = create();
    await boss.start();
    return boss;
  } catch (err) {
    if ((err as { code?: unknown }).code !== ADMIN_SHUTDOWN) throw err;
    console.warn({ code: ADMIN_SHUTDOWN }, 'pg-boss: shut down while starting, started once more');
    const boss = create();
    await boss.start();
    return boss;
  }
}
