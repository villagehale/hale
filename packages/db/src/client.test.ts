import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { describe, expect, it, vi } from 'vitest';
import {
  CONNECTION_ACQUIRE_TIMEOUT_MS,
  ConnectionAcquireTimeoutError,
  QUERY_TIMEOUT_MS,
  QueryTimeoutError,
  WEB_POOL_MAX,
  createDb,
  createQueryAdmission,
  guardQuery,
  markQueryExecuting,
  withQueryAbort,
} from './client.js';

/**
 * Timeout discipline at the ONE postgres() chokepoint (2026-09-03 SMS audit P1-9):
 * a slow-not-down DB must not be able to wall a serverless function silently —
 * the tightest consumer of the shared web pool is the Linq inbound webhook,
 * whose whole budget is 15s. VIL-331 made DB-down loud; these bounds are for
 * DB-slow. Constructing the client without them is the regression this test
 * exists to catch.
 *
 * postgres.js is lazy — no connection is opened here; the assertions read the
 * options the driver actually parsed (`$client.options`), so a bound that never
 * reaches the driver fails the test.
 */
describe('createDb timeout discipline (audit P1-9)', () => {
  const url = 'postgres://user:pass@db.invalid:5432/hale';

  it('bounds connect (client-enforced everywhere, pooler included)', () => {
    const db = createDb({ connectionString: url });
    // 5s default: a healthy same-region pooler connects in milliseconds, and the
    // driver default of 30s is twice the entire webhook budget.
    expect(db.$client.options.connect_timeout).toBe(5);
  });

  it('declares statement_timeout as a startup parameter', () => {
    const db = createDb({ connectionString: url });
    expect(db.$client.options.connection.statement_timeout).toBe(10_000);
  });

  it('keeps one statement in flight per connection, and bounds lifetime and idle transactions', () => {
    const db = createDb({ connectionString: url });
    // 1: the active BEGIN still reserves the connection (postgres.js runs
    // onexecute only when sent.length < max_pipeline, and the active
    // statement is not in `sent`). 0 skips that hook and every
    // db.transaction throws UNSAFE_TRANSACTION. The default of 100 is what
    // pipelined the open-question readers onto one session.
    expect((db.$client.options as { max_pipeline?: number }).max_pipeline).toBe(1);
    expect(db.$client.options.max).toBe(10);
    expect(db.$client.options.max_lifetime).toBe(30 * 60);
    expect(db.$client.options.connection.idle_in_transaction_session_timeout).toBe(15_000);
  });

  it('per-site overrides reach the driver', () => {
    const db = createDb({
      connectionString: url,
      connectTimeoutSeconds: 10,
      statementTimeoutMs: 60_000,
    });
    expect(db.$client.options.connect_timeout).toBe(10);
    expect(db.$client.options.connection.statement_timeout).toBe(60_000);
  });
});

describe('guardQuery', () => {
  it('cancels a query that does not settle and rejects by name', async () => {
    vi.useFakeTimers();
    const query = {
      cancel: vi.fn(),
      // biome-ignore lint/suspicious/noThenProperty: stand-in for a postgres.js Query
      then(onFulfilled?: (value: unknown) => unknown, onRejected?: (err: unknown) => unknown) {
        return new Promise((resolve, reject) => {
          query.settle = (err?: unknown) => {
            if (err === undefined) resolve(onFulfilled ? onFulfilled('row') : 'row');
            else if (onRejected) resolve(onRejected(err));
            else reject(err);
          };
        });
      },
      settle: (_err?: unknown) => {},
    };
    const guarded = guardQuery(query, QUERY_TIMEOUT_MS);
    const pending = Promise.resolve(guarded).then(
      () => 'resolved',
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(QUERY_TIMEOUT_MS);
    await expect(pending).resolves.toBeInstanceOf(QueryTimeoutError);
    expect(query.cancel).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it('returns a fast query without cancelling it', async () => {
    const query = {
      cancel: vi.fn(),
      // biome-ignore lint/suspicious/noThenProperty: stand-in for a postgres.js Query
      then(onFulfilled?: (value: unknown) => unknown) {
        return Promise.resolve('ok').then(onFulfilled);
      },
    };
    await expect(guardQuery(query, QUERY_TIMEOUT_MS)).resolves.toBe('ok');
    expect(query.cancel).not.toHaveBeenCalled();
  });

  it('keeps the admission slot until the timed-out driver promise settles', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const gate = createQueryAdmission(1);
    let settle: (err: unknown) => void = () => {};
    const query = {
      cancel: vi.fn(),
      // biome-ignore lint/suspicious/noThenProperty: stand-in for a postgres.js Query
      then() {
        return new Promise((_resolve, reject) => {
          settle = reject;
        });
      },
    };
    const pending = Promise.resolve(guardQuery(query, QUERY_TIMEOUT_MS, gate)).then(
      () => 'resolved',
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(QUERY_TIMEOUT_MS);
    const err = await pending;
    expect(err).toBeInstanceOf(QueryTimeoutError);
    expect(err).toMatchObject({ phase: 'running', poolMax: 1, running: 1 });
    expect(query.cancel).toHaveBeenCalledOnce();
    // The caller has the timeout. The connection is still the driver's until
    // its promise settles, so the next statement waits rather than taking a
    // slot the pool does not have.
    expect(gate.snapshot().running).toBe(1);
    const next = {
      cancel: vi.fn(),
      // biome-ignore lint/suspicious/noThenProperty: stand-in for a postgres.js Query
      then(onFulfilled?: (value: unknown) => unknown) {
        return Promise.resolve('next').then(onFulfilled);
      },
    };
    let nextSettled = false;
    const waiting = Promise.resolve(guardQuery(next, QUERY_TIMEOUT_MS, gate)).then((value) => {
      nextSettled = true;
      return value;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(nextSettled).toBe(false);
    expect(gate.snapshot().waiting).toBe(1);
    settle(new Error('cancel'));
    await vi.advanceTimersByTimeAsync(0);
    await expect(waiting).resolves.toBe('next');
    expect(gate.snapshot()).toMatchObject({ running: 0, waiting: 0 });
    vi.useRealTimers();
  });

  it('aborts a running query when the turn signal fires', async () => {
    const controller = new AbortController();
    let started: () => void = () => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    let settle: (err: unknown) => void = () => {};
    const query = {
      cancel: vi.fn(),
      // biome-ignore lint/suspicious/noThenProperty: stand-in for a postgres.js Query
      then() {
        started();
        return new Promise((_resolve, reject) => {
          settle = reject;
        });
      },
    };
    const gate = createQueryAdmission(1);
    const pending = withQueryAbort(controller.signal, async () => {
      try {
        await Promise.resolve(guardQuery(query, QUERY_TIMEOUT_MS, gate));
        return 'resolved';
      } catch (err) {
        return err;
      }
    });
    await running;
    controller.abort();
    await expect(pending).resolves.toMatchObject({ name: 'AbortError' });
    expect(query.cancel).toHaveBeenCalledOnce();
    expect(gate.snapshot().running).toBe(1);
    settle(new Error('cancel'));
    await Promise.resolve();
    await Promise.resolve();
    expect(gate.snapshot().running).toBe(0);
  });

  it('does not submit a query when the turn is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const query = {
      cancel: vi.fn(),
      submitted: false,
      // biome-ignore lint/suspicious/noThenProperty: stand-in for a postgres.js Query
      then() {
        query.submitted = true;
        return Promise.resolve('row');
      },
    };
    const gate = createQueryAdmission(1);
    const pending = withQueryAbort(controller.signal, async () => {
      try {
        await Promise.resolve(guardQuery(query, QUERY_TIMEOUT_MS, gate));
        return 'resolved';
      } catch (err) {
        return err;
      }
    });
    await expect(pending).resolves.toMatchObject({ name: 'AbortError' });
    expect(query.submitted).toBe(false);
    expect(query.cancel).not.toHaveBeenCalled();
    // Never submitted, so nothing holds a connection and the slot is free.
    expect(gate.snapshot().running).toBe(0);
  });

  function hookedQuery(options?: { state?: unknown; startInThen?: boolean }) {
    const query = {
      cancel: vi.fn(),
      state: options?.state ?? null,
      submitted: false,
      options: { onexecute: () => true },
      // biome-ignore lint/suspicious/noThenProperty: stand-in for a postgres.js Query
      then() {
        query.submitted = true;
        if (options?.startInThen) markQueryExecuting(query);
        return new Promise(() => {});
      },
    };
    return query;
  }

  it('a query that waits 9s for a slot does not cancel', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const gate = createQueryAdmission(1);
    const held = await gate.acquire(null, CONNECTION_ACQUIRE_TIMEOUT_MS, Date.now());
    const query = hookedQuery();
    const pending = Promise.resolve(
      guardQuery(query, QUERY_TIMEOUT_MS, gate, CONNECTION_ACQUIRE_TIMEOUT_MS),
    ).then(
      () => 'resolved',
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(9_000);
    const err = await pending;
    expect(query.cancel).not.toHaveBeenCalled();
    expect(query.submitted).toBe(false);
    expect(err).toBeInstanceOf(ConnectionAcquireTimeoutError);
    expect(err).toMatchObject({ message: 'connection_acquire_timeout' });
    held.release();
    vi.useRealTimers();
  });

  it('a query that runs 9s cancels', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const gate = createQueryAdmission(1);
    const query = hookedQuery({ startInThen: true });
    const pending = Promise.resolve(guardQuery(query, QUERY_TIMEOUT_MS, gate)).then(
      () => 'resolved',
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(9_000);
    const err = await pending;
    expect(err).toBeInstanceOf(QueryTimeoutError);
    expect(err).toMatchObject({ phase: 'running', elapsedMs: QUERY_TIMEOUT_MS });
    expect(query.cancel).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'running', elapsedMs: QUERY_TIMEOUT_MS }),
      'db: query timed out',
    );
    vi.useRealTimers();
  });

  it('time spent waiting for a slot does not shrink the execution budget', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const gate = createQueryAdmission(1);
    const held = await gate.acquire(null, CONNECTION_ACQUIRE_TIMEOUT_MS, Date.now());
    const query = hookedQuery({ startInThen: true });
    const pending = Promise.resolve(guardQuery(query, QUERY_TIMEOUT_MS, gate)).then(
      () => 'resolved',
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(7_000);
    expect(query.cancel).not.toHaveBeenCalled();
    held.release();
    await vi.advanceTimersByTimeAsync(7_000);
    expect(query.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    const err = await pending;
    expect(err).toBeInstanceOf(QueryTimeoutError);
    expect(err).toMatchObject({ phase: 'running' });
    expect(query.cancel).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it('a driver queue wait cancels locally and does not CancelRequest a backend', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const query = hookedQuery();
    const pending = Promise.resolve(guardQuery(query, QUERY_TIMEOUT_MS)).then(
      () => 'resolved',
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(CONNECTION_ACQUIRE_TIMEOUT_MS);
    const err = await pending;
    expect(err).toBeInstanceOf(ConnectionAcquireTimeoutError);
    expect(query.cancel).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it('does not cancel a statement that already has a backend when the write hook did not run', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const query = hookedQuery({ state: { pid: 1, secret: 2 } });
    const pending = Promise.resolve(
      guardQuery(query, QUERY_TIMEOUT_MS, createQueryAdmission(1)),
    ).then(
      () => 'resolved',
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(CONNECTION_ACQUIRE_TIMEOUT_MS);
    expect(query.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(QUERY_TIMEOUT_MS);
    const err = await pending;
    expect(err).toBeInstanceOf(QueryTimeoutError);
    expect(err).toMatchObject({ phase: 'running' });
    expect(query.cancel).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });
});

describe('query admission', () => {
  it('sizes the web pool under the transaction pooler', () => {
    const db = createDb({
      connectionString: 'postgres://user:pass@db.invalid:5432/hale',
      max: WEB_POOL_MAX,
    });
    expect(WEB_POOL_MAX).toBe(4);
    expect(db.$client.options.max).toBe(WEB_POOL_MAX);
  });

  it('a query that never gets a connection times out as waiting', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const gate = createQueryAdmission(1);
    const started = Date.now();
    const held = await gate.acquire(null, QUERY_TIMEOUT_MS, started);
    const pending = gate.acquire(null, QUERY_TIMEOUT_MS, Date.now()).then(
      () => 'acquired',
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(QUERY_TIMEOUT_MS);
    const err = await pending;
    expect(err).toBeInstanceOf(ConnectionAcquireTimeoutError);
    expect(err).toMatchObject({
      message: 'connection_acquire_timeout',
      phase: 'waiting',
      poolMax: 1,
      running: 1,
    });
    expect((err as ConnectionAcquireTimeoutError).waiting).toBeGreaterThanOrEqual(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'waiting', poolMax: 1 }),
      'db: connection acquire timed out',
    );
    held.release();
    vi.useRealTimers();
  });

  it('two turns plus a leftover lane never check out more than the pool', async () => {
    const gate = createQueryAdmission(WEB_POOL_MAX);
    let high = 0;
    let release = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hold = async () => {
      const slot = await gate.acquire(null, QUERY_TIMEOUT_MS, Date.now());
      high = Math.max(high, gate.snapshot().running);
      await blocked;
      slot.release();
    };
    const turn = () => Promise.all([hold(), hold(), hold()]);
    const pending = Promise.all([turn(), turn(), hold()]);
    await vi.waitFor(() => expect(gate.snapshot().waiting).toBeGreaterThan(0));
    expect(gate.snapshot().running).toBeLessThanOrEqual(WEB_POOL_MAX);
    expect(high).toBeLessThanOrEqual(WEB_POOL_MAX);
    release();
    await pending;
    expect(gate.snapshot()).toEqual({ max: WEB_POOL_MAX, running: 0, waiting: 0 });
  });
});

/**
 * A JS Date that reaches postgres.js WITHOUT a column to map through — a raw `sql`
 * fragment, or an operator whose left side is a fragment (`gte(sql`coalesce(...)`, now)`)
 * — must arrive as an ISO string. drizzle's postgres-js driver installs IDENTITY
 * serializers for the date/time oids so its column mappings own the formatting, and
 * the driver's byte writer then throws ERR_INVALID_ARG_TYPE on the Date. pglite never
 * sees this (a different driver), which is how the inbound SMS lane shipped down on
 * 2026-09-08 (#617's anchor comparison) and stayed down until 2026-09-09.
 */
describe('Date parameters reach postgres.js as ISO strings (2026-09-09 inbound outage)', () => {
  const url = 'postgres://user:pass@db.invalid:5432/hale';
  const iso = '2026-09-09T02:57:07.421Z';

  it.each([1082, 1083, 1114, 1184])(
    'oid %i: a raw Date is serialized, a column-mapped string passes through',
    (oid) => {
      const serialize = createDb({ connectionString: url }).$client.options.serializers[oid];
      if (!serialize) throw new Error(`no serializer registered for oid ${oid}`);
      expect(serialize(new Date(iso))).toBe(iso);
      expect(serialize(iso)).toBe(iso);
    },
  );

  it('leaves the json passthrough drizzle relies on untouched', () => {
    const { serializers } = createDb({ connectionString: url }).$client.options;
    for (const oid of [114, 3802]) {
      const passthrough = serializers[oid];
      if (!passthrough) throw new Error(`no serializer registered for oid ${oid}`);
      expect(passthrough('{"a":1}')).toBe('{"a":1}');
    }
  });
});

/**
 * UNSAFE_TRANSACTION is raised in CommandComplete, after BEGIN has reached a
 * server, so the reproduction needs a live Postgres. CI's unit job has none.
 * Set HALE_TEST_DATABASE_URL (a real server) to run these. The placeholder
 * DATABASE_URL values injected for module-load and the production build are
 * not a server.
 */
const PLACEHOLDER_DATABASE_URLS = new Set([
  'postgres://test:test@localhost:5432/test',
  'postgresql://stub:stub@localhost:5432/stub',
]);

function liveDatabaseUrl(): string | undefined {
  const url = process.env.HALE_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url || PLACEHOLDER_DATABASE_URLS.has(url)) return undefined;
  return url;
}

describe.skipIf(!liveDatabaseUrl())('createDb transactions reserve a connection', () => {
  const url = liveDatabaseUrl() ?? '';

  it('db.transaction commits through the production client (pool max > 1)', async () => {
    const db = createDb({ connectionString: url, max: 4 });
    try {
      const rows = await db.transaction(async (tx) => {
        return await tx.execute(sql`select 1 as ok`);
      });
      expect(rows[0]).toMatchObject({ ok: 1 });
    } finally {
      await db.$client.end({ timeout: 1 });
    }
  });

  it('max_pipeline 0 throws UNSAFE_TRANSACTION on BEGIN', async () => {
    const client = postgres(url, {
      max: 4,
      prepare: false,
      connect_timeout: 5,
      max_pipeline: 0,
    } as postgres.Options<Record<string, postgres.PostgresType>>);
    try {
      await expect(client.begin(async (tx) => tx`select 1`)).rejects.toMatchObject({
        code: 'UNSAFE_TRANSACTION',
      });
    } finally {
      await client.end({ timeout: 1 });
    }
  });
});
