import { type Database, WEB_POOL_MAX, createDb } from '@hale/db';

let cached: Database | undefined;

export function db(): Database {
  if (!cached) {
    const url = process.env.DATABASE_URL;
    if (!url) {
      throw new Error('DATABASE_URL is not set');
    }
    // Chokepoint timeout defaults apply (5s connect, 10s statement — audit P1-9):
    // this ONE pool serves every web path, and its tightest consumer is the Linq
    // inbound webhook's 10s budget (LINQ_WEBHOOK_TIMEOUT_MS, channel/linq/signature.ts;
    // the 10s statement bound equals it), so the shared bounds are sized to the webhook
    // rather than to the roomiest cron. A cron path that ever legitimately needs a
    // longer statement passes statementTimeoutMs on its own pool — it does not
    // loosen this one.
    // WEB_POOL_MAX, not the driver default of 10: two coach turns plus a leftover
    // lane were exhausting the transaction pooler (pool_size 15) and the 8s
    // client timer fired while the query was still waiting for a connection.
    // The execution clock now starts after the statement is written. This cap
    // stays 4 until the Supavisor pool is raised to about 24.
    cached = createDb({ connectionString: url, max: WEB_POOL_MAX });
  }
  return cached;
}
