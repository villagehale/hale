import { isRetryableConnectionError } from '@hale/db';
import type PgBoss from 'pg-boss';

function connectionCode(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    const cause = (err as { cause?: unknown }).cause;
    if (cause) return connectionCode(cause);
  }
  return err instanceof Error ? err.name : 'unknown';
}

/**
 * A started pg-boss. When the connection it is starting on dies — admin shutdown
 * (57P01), a pooler connection failure (08006, 08003), a reset socket — it is
 * started once more from scratch. The next connection is a new one, and the tick
 * keeps its minute (VIL-783, VIL-906). A second failure, and anything that is
 * not a dropped connection, is the caller's. Pool exhaustion (53300) is not
 * retried here; the drain kicker already backs off on that.
 *
 * `create` is asked for a second boss because a start that failed is final for that one.
 * Starting is idempotent: a cancelled install check did not commit, so a server
 * 57014 on this attempt is retried once too.
 */
export async function startBoss(create: () => PgBoss): Promise<PgBoss> {
  const start = async () => {
    const boss = create();
    await boss.start();
    return boss;
  };
  try {
    return await start();
  } catch (err) {
    if (!isRetryableConnectionError(err, { includeStatementCancel: true })) throw err;
    console.warn(
      { code: connectionCode(err) },
      'pg-boss: connection failed while starting, started once more',
    );
    return await start();
  }
}
