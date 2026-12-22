import { AsyncLocalStorage } from 'node:async_hooks';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema/index.js';

export type Database = ReturnType<typeof createDb>;

interface CreateDbOptions {
  connectionString: string;
  /** max pool size; default 10 */
  max?: number;
  /** idle timeout in seconds; default 20 */
  idleTimeout?: number;
  /**
   * TCP+TLS connect bound in seconds; default 5. Client-enforced by postgres.js,
   * so it holds through the transaction pooler too. The tightest consumer of the
   * shared web pool is the Linq inbound webhook (10s total budget — see
   * LINQ_WEBHOOK_TIMEOUT_MS, apps/web/lib/channel/linq/signature.ts): the driver's
   * 30s default could legally spend three times that budget on a connect that a
   * healthy same-region pooler does in milliseconds. A 5s-stuck connect is a
   * brown-out; failing fast is what lets the failure boundary 5xx while Linq still
   * retries (2026-09-03 audit P1-9; formerly Twilio).
   */
  connectTimeoutSeconds?: number;
  /**
   * Per-statement server-side bound in ms, sent as a startup parameter; default
   * 10_000. That equals the Linq webhook's whole 10s budget (LINQ_WEBHOOK_TIMEOUT_MS)
   * rather than fitting inside it; tightening it is a separate decision.
   *
   * HONESTY NOTE (probed live 2026-09-03): the Supabase TRANSACTION pooler
   * (:6543, prod DATABASE_URL) STRIPS startup parameters — through it the
   * operative statement bound is the server-side role default (`SHOW
   * statement_timeout` = 2min in prod), not this value. DIRECT connections
   * (:5432 — migrations, drift check, scripts, local dev) do honor it (probe:
   * SHOW returned 12s when set to 12000). So this is a real bound everywhere
   * except through the pooler; tightening the pooler path below 2min is a
   * server-side role setting, deliberately NOT smuggled into this client.
   */
  statementTimeoutMs?: number;
  /**
   * How long a statement may wait for a pooled connection, in ms. Default 8s.
   * The clock starts when the query is submitted and stops when postgres.js
   * writes it (`onexecute`). It does not send a server CancelRequest: a query
   * that has no backend yet is dequeued locally. Once a backend has it, the
   * query timeout below is a fresh clock.
   */
  acquireTimeoutMs?: number;
  /**
   * Client-side bound on execution, in ms. Starts when the driver writes the
   * statement, after a connection is acquired — time spent waiting for a pool
   * slot does not count. Default 8s. A timeout calls cancel(), and that is a
   * server CancelRequest only once a backend has the statement. A session
   * stuck in ClientRead after the statement was written still counts: the
   * client cannot see a Supavisor backend grant until the first result byte.
   */
  queryTimeoutMs?: number;
}

/** What a timed-out query was doing. `waiting` never reached a connection. */
export interface QueryTimeoutDiagnostics {
  phase: 'waiting' | 'running';
  poolMax: number;
  waiting: number;
  running: number;
  elapsedMs: number;
}

/**
 * Client gave up waiting. The statement may still be open until cancel lands.
 * `phase` says whether it was queued for a connection or already running.
 * A no-arg construction is the running timeout the older callers throw.
 */
export class QueryTimeoutError extends Error {
  readonly phase: 'waiting' | 'running';
  readonly poolMax: number;
  readonly waiting: number;
  readonly running: number;
  readonly elapsedMs: number;

  constructor(diagnostics?: Partial<QueryTimeoutDiagnostics>) {
    super('query_timeout');
    this.name = 'QueryTimeoutError';
    this.phase = diagnostics?.phase ?? 'running';
    this.poolMax = diagnostics?.poolMax ?? 0;
    this.waiting = diagnostics?.waiting ?? 0;
    this.running = diagnostics?.running ?? 0;
    this.elapsedMs = diagnostics?.elapsedMs ?? QUERY_TIMEOUT_MS;
  }
}

/**
 * The caller gave up before a backend had the statement. `phase` is always
 * `waiting`. This is not a server cancel: nothing was sent to Postgres, or
 * the statement was only dequeued from the driver's local queue.
 */
export class ConnectionAcquireTimeoutError extends Error {
  readonly phase = 'waiting' as const;
  readonly poolMax: number;
  readonly waiting: number;
  readonly running: number;
  readonly elapsedMs: number;

  constructor(diagnostics?: Partial<QueryTimeoutDiagnostics>) {
    super('connection_acquire_timeout');
    this.name = 'ConnectionAcquireTimeoutError';
    this.poolMax = diagnostics?.poolMax ?? 0;
    this.waiting = diagnostics?.waiting ?? 0;
    this.running = diagnostics?.running ?? 0;
    this.elapsedMs = diagnostics?.elapsedMs ?? CONNECTION_ACQUIRE_TIMEOUT_MS;
  }
}

/** Matches the inbound reader's per-call budget (channel/config.ts CALL_TIMEOUT_MS). */
export const QUERY_TIMEOUT_MS = 8_000;

/**
 * Separate from {@link QUERY_TIMEOUT_MS}. A slot that arrives at 7s still gets
 * the full execution budget. Same magnitude so a starved pool fails the caller
 * about as fast as before, without cancelling a statement that has not started.
 */
export const CONNECTION_ACQUIRE_TIMEOUT_MS = 8_000;

/** 30 minutes. Explicit, so a connection cannot outlive a stuck turn by the
 * driver's random 30–60 minute default. */
const MAX_LIFETIME_SECONDS = 30 * 60;

/** A transaction left idle — not the ClientRead stall, which is `active` —
 * is cut here. Startup parameter, so the transaction pooler may strip it;
 * the client query timer above is the bound that still holds. */
const IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS = 15_000;

interface CancellableQuery {
  cancel: () => void;
  // postgres.js Query.then is the Promise overload. A structural match is
  // wider than that overload, which is what a fake in the unit test needs.
  // biome-ignore lint/suspicious/noExplicitAny: matches Promise.then's overload set
  then: (...args: any[]) => Promise<unknown>;
}

export interface QueryPoolSnapshot {
  max: number;
  running: number;
  waiting: number;
}

export interface QueryHold {
  release(): void;
}

/** The queue in front of the driver pool. A timeout here is `phase: 'waiting'`. */
export interface QueryAdmission {
  readonly max: number;
  snapshot(): QueryPoolSnapshot;
  acquire(signal: AbortSignal | null, timeoutMs: number, startedAt: number): Promise<QueryHold>;
}

const queryAbortScope = new AsyncLocalStorage<AbortSignal>();

/** Queries started inside `fn` cancel when `signal` aborts. */
export function withQueryAbort<T>(signal: AbortSignal, fn: () => T): T {
  return queryAbortScope.run(signal, fn);
}

function abortError(): Error {
  const err = new Error('query_aborted');
  err.name = 'AbortError';
  return err;
}

function timeoutFields(timeout: QueryTimeoutError | ConnectionAcquireTimeoutError) {
  return {
    phase: timeout.phase,
    poolMax: timeout.poolMax,
    waiting: timeout.waiting,
    running: timeout.running,
    elapsedMs: timeout.elapsedMs,
  };
}

function logQueryTimeout(timeout: QueryTimeoutError): void {
  console.error(timeoutFields(timeout), 'db: query timed out');
}

function logAcquireTimeout(timeout: ConnectionAcquireTimeoutError): void {
  console.error(timeoutFields(timeout), 'db: connection acquire timed out');
}

/**
 * One process-wide gate the size of the pool. postgres.js would otherwise
 * queue the extra statements on a connection that is already checked out,
 * and the 8s timer — armed when the query is submitted — would fire while
 * the statement was still waiting. Waiting happens here instead, where the
 * timeout can say so.
 */
export function createQueryAdmission(max: number): QueryAdmission {
  const limit = Math.max(1, Math.floor(max));
  let running = 0;
  let waiting = 0;
  const queue: Array<() => void> = [];
  const snapshot = (): QueryPoolSnapshot => ({ max: limit, running, waiting });

  function hold(): QueryHold {
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        running -= 1;
        const next = queue.shift();
        if (next) next();
      },
    };
  }

  return {
    max: limit,
    snapshot,
    acquire(signal, timeoutMs, startedAt) {
      if (signal?.aborted) return Promise.reject(abortError());
      if (running < limit) {
        running += 1;
        return Promise.resolve(hold());
      }
      waiting += 1;
      return new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        };
        const grant = () => {
          if (settled) return;
          settled = true;
          waiting -= 1;
          running += 1;
          cleanup();
          resolve(hold());
        };
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          waiting -= 1;
          const index = queue.indexOf(grant);
          if (index >= 0) queue.splice(index, 1);
          cleanup();
          reject(err);
        };
        const onAbort = () => fail(abortError());
        const left = Math.max(0, timeoutMs - (Date.now() - startedAt));
        const timer = setTimeout(() => {
          const shot = snapshot();
          const timeout = new ConnectionAcquireTimeoutError({
            poolMax: shot.max,
            waiting: shot.waiting,
            running: shot.running,
            elapsedMs: Date.now() - startedAt,
          });
          logAcquireTimeout(timeout);
          fail(timeout);
        }, left);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        queue.push(grant);
      });
    },
  };
}

const guardedQueries = new WeakSet<CancellableQuery>();

/** postgres.js calls `options.onexecute` once the statement has been written. */
const QUERY_EXECUTION_START = Symbol('hale.queryExecutionStart');

interface StartableQuery extends CancellableQuery {
  state?: unknown;
  options?: { onexecute?: (connection: unknown) => unknown };
  [QUERY_EXECUTION_START]?: () => void;
}

/**
 * The driver hook, or a test, calls this when the statement has a connection
 * and has been written. Before that, the execution timer is not running.
 */
export function markQueryExecuting(query: CancellableQuery): void {
  (query as StartableQuery)[QUERY_EXECUTION_START]?.();
}

function queryHasBackend(query: CancellableQuery): boolean {
  return (query as StartableQuery).state != null;
}

function hasExecutionHook(query: CancellableQuery): boolean {
  return typeof (query as StartableQuery).options?.onexecute === 'function';
}

function attachExecutionStart(query: CancellableQuery): void {
  const startable = query as StartableQuery;
  if (!startable.options) startable.options = {};
  const options = startable.options;
  const user = options.onexecute;
  options.onexecute = (connection: unknown) => {
    startable[QUERY_EXECUTION_START]?.();
    return typeof user === 'function' ? user(connection) : true;
  };
}

interface QueryClock {
  queryMs: number;
  acquireMs: number;
}

/**
 * Race a postgres.js query against two clocks. `.values()` / `.raw()` return
 * the same query and do not start it; `then` does. The acquire clock covers
 * the admission slot and the driver's connection queue, and stops when the
 * statement is written. The query clock then starts at its full budget — time
 * already spent waiting is not subtracted. A query timeout calls `.cancel()`.
 * An acquire timeout dequeues a statement that has no backend and does not
 * send a server CancelRequest. The original promise is caught so a late
 * cancel rejection is not unhandled.
 */
export function guardQuery<Q extends CancellableQuery>(
  query: Q,
  timeoutMs: number,
  admission: QueryAdmission | null = null,
  acquireTimeoutMs: number = CONNECTION_ACQUIRE_TIMEOUT_MS,
): Q {
  if (guardedQueries.has(query)) return query;
  guardedQueries.add(query);
  const originalThen = query.then.bind(query);
  const clock: QueryClock = { queryMs: timeoutMs, acquireMs: acquireTimeoutMs };
  // postgres.js Query is a Promise. The timer has to wrap then, which is what
  // starts the query; .values() returns the same object and does not.
  // biome-ignore lint/suspicious/noThenProperty: wrapping the driver's own then
  query.then = ((onFulfilled, onRejected) => {
    const signal = queryAbortScope.getStore() ?? null;
    const started = Date.now();
    const run = (release: (() => void) | null) =>
      raceGuardedQuery(
        query,
        originalThen,
        clock,
        onFulfilled,
        onRejected,
        signal,
        admission,
        started,
        release,
      );
    // The slot stands for a connection the driver still holds. Releasing it when the
    // race settles (timeout, abort) lets the next query take a slot the pool does not
    // have yet (VIL-928 / VIL-906). The slot goes back when the driver promise settles,
    // including when that is later than the error the caller already received. A query
    // that never reached the driver (aborted before submit, acquire failed) releases
    // inside the race, because nothing is holding a connection.
    if (!admission) return run(null);
    return admission.acquire(signal, clock.acquireMs, started).then(
      (held) => run(() => held.release()),
      (err) => {
        if (onRejected) return onRejected(err);
        throw err;
      },
    );
  }) as Q['then'];
  return query;
}

function snapshotOf(admission: QueryAdmission | null): QueryPoolSnapshot | null {
  return admission ? admission.snapshot() : null;
}

function raceGuardedQuery(
  query: CancellableQuery,
  originalThen: CancellableQuery['then'],
  clock: QueryClock,
  onFulfilled: ((value: unknown) => unknown) | undefined,
  onRejected: ((err: unknown) => unknown) | undefined,
  signal: AbortSignal | null,
  admission: QueryAdmission | null,
  startedAt: number,
  release: (() => void) | null,
): Promise<unknown> {
  let settled = false;
  const raced = new Promise((resolve, reject) => {
    let executed = false;
    let queryTimer: ReturnType<typeof setTimeout> | undefined;
    let acquireTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (run: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(queryTimer);
      clearTimeout(acquireTimer);
      signal?.removeEventListener('abort', onAbort);
      run();
    };
    const fail = (err: unknown) => {
      finish(() => {
        if (onRejected) {
          try {
            resolve(onRejected(err));
          } catch (error) {
            reject(error);
          }
        } else {
          reject(err);
        }
      });
    };
    const onAbort = () => {
      try {
        query.cancel();
      } catch {
        // Cancel is best-effort. The caller stops waiting either way.
      }
      fail(abortError());
    };
    const armQueryTimer = () => {
      if (executed || settled) return;
      executed = true;
      clearTimeout(acquireTimer);
      const began = Date.now();
      queryTimer = setTimeout(() => {
        try {
          query.cancel();
        } catch {
          // Cancel is best-effort. The caller stops waiting either way.
        }
        const shot = snapshotOf(admission);
        const timeout = new QueryTimeoutError({
          phase: 'running',
          poolMax: shot?.max ?? 0,
          waiting: shot?.waiting ?? 0,
          running: shot?.running ?? 0,
          elapsedMs: Date.now() - began,
        });
        if (shot) logQueryTimeout(timeout);
        fail(timeout);
      }, clock.queryMs);
    };
    const startable = query as StartableQuery;
    const hooked = hasExecutionHook(query);
    if (hooked) {
      const prior = startable[QUERY_EXECUTION_START];
      startable[QUERY_EXECUTION_START] = () => {
        prior?.();
        armQueryTimer();
      };
      const acquireLeft = Math.max(0, clock.acquireMs - (Date.now() - startedAt));
      acquireTimer = setTimeout(() => {
        if (executed || settled) return;
        // Assigned to a backend but the write hook did not run (the connection
        // was already full). It is executing. Do not CancelRequest from here.
        if (queryHasBackend(query)) {
          armQueryTimer();
          return;
        }
        try {
          query.cancel();
        } catch {
          // A local dequeue. There is no backend to cancel.
        }
        const shot = snapshotOf(admission);
        const timeout = new ConnectionAcquireTimeoutError({
          poolMax: shot?.max ?? 0,
          waiting: shot?.waiting ?? 0,
          running: shot?.running ?? 0,
          elapsedMs: Date.now() - startedAt,
        });
        logAcquireTimeout(timeout);
        fail(timeout);
      }, acquireLeft);
    } else {
      // Unit-test fakes, and any path that has no driver hook. The statement
      // is treated as started when it is submitted.
      armQueryTimer();
    }
    const releaseSlot = () => {
      try {
        release?.();
      } catch {
        // The hold's own release is idempotent. A second call is a no-op.
      }
    };
    // Already aborted: do not submit. Cancelling a query that was never sent
    // is a no-op, and submitting it first would put it on a connection the
    // turn has already given up. Nothing holds a connection, so the slot goes
    // back now.
    if (signal?.aborted) {
      releaseSlot();
      fail(abortError());
      return;
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    let pending: Promise<unknown>;
    try {
      pending = originalThen(
        (value: unknown) => value,
        (err: unknown) => {
          throw err;
        },
      );
    } catch (err) {
      releaseSlot();
      fail(err);
      return;
    }
    // The caller may already have been failed by the timeout. The slot stays
    // until this promise settles, because cancel does not free the connection
    // until the driver finishes. finally is on the handled chain: a rejection
    // the timeout already reported must not surface again as unhandled.
    void pending
      .then(
        (value) => {
          finish(() => {
            try {
              resolve(onFulfilled ? onFulfilled(value) : value);
            } catch (err) {
              reject(err);
            }
          });
        },
        (err: unknown) => fail(err),
      )
      .finally(releaseSlot);
  });
  return raced;
}

interface GuardableSql {
  unsafe: (...args: never[]) => CancellableQuery;
  begin?: (...args: never[]) => Promise<unknown>;
}

function installQueryGuard(
  sql: GuardableSql,
  clock: QueryClock,
  admission: QueryAdmission | null,
): void {
  const originalUnsafe = sql.unsafe.bind(sql);
  sql.unsafe = ((...args: never[]) => {
    const query = originalUnsafe(...args);
    attachExecutionStart(query);
    return guardQuery(query, clock.queryMs, admission, clock.acquireMs);
  }) as GuardableSql['unsafe'];

  const begin = sql.begin;
  if (typeof begin !== 'function') return;
  if ((begin as { __guarded?: boolean }).__guarded) return;
  const originalBegin = begin.bind(sql);
  const wrapped = (async (...args: never[]) => {
    const list = args as unknown[];
    const last = list[list.length - 1];
    if (typeof last === 'function') {
      const fn = last as (tx: GuardableSql) => unknown;
      list[list.length - 1] = (tx: GuardableSql) => {
        // The transaction already holds its slot and its connection. Statements
        // inside it only need the timer, or they would take a second slot.
        installQueryGuard(tx, clock, null);
        return fn(tx);
      };
    }
    const signal = queryAbortScope.getStore() ?? null;
    const held = admission ? await admission.acquire(signal, clock.acquireMs, Date.now()) : null;
    try {
      return await originalBegin(...(list as never[]));
    } finally {
      held?.release();
    }
  }) as GuardableSql['begin'] & { __guarded?: boolean };
  wrapped.__guarded = true;
  sql.begin = wrapped;
}

/**
 * Connections one web instance may hold on the Supabase transaction pooler.
 *
 * That pooler's pool_size is 15, shared with the drain's session-mode clients
 * (apps/web/lib/cron/load-probe/run.ts). This process used to take the driver
 * default of 10. One coach turn opens about 8 reads at once, so two overlapping
 * turns want 16 and the leftover lane from a 180s deadline holds a slot into the
 * re-drive. The extras queued inside postgres.js while the 8s client timer,
 * armed at submit, was already running (VIL-893, VIL-906). That wait is now
 * the acquire clock. A session stuck in ClientRead after the statement was
 * written still counts as execution: the pooler strips statement_timeout, and
 * the client cannot see a backend grant until the first result byte.
 *
 * 4 leaves room for two instances (8) and the drain. A turn's reads then run
 * in two batches. They are indexed lookups, so the second batch is one round
 * trip, not seconds. Admission is the queue those batches wait in. The
 * execution timer starts when the statement is written, so a batch waiting
 * for one of these four connections is an acquire timeout and is not cancelled
 * on the server.
 *
 * Stays 4 while the Supavisor pool is still the small one (last probed at
 * pool_size 15, shared with the drain's session clients and the worker's
 * default of 10). Raising this cap first would take more of that pool. The
 * pooler change is pool_size about 24, transaction mode on :6543 and session
 * mode on :5432 — an ops setting, not this constant.
 */
export const WEB_POOL_MAX = 4;

/** date, time, timestamp, timestamptz — the oids drizzle/postgres-js makes transparent. */
const DATE_OIDS = [1082, 1083, 1114, 1184] as const;

export function createDb(options: CreateDbOptions) {
  // max_pipeline is honoured by postgres.js 3.4.5+ and missing from its
  // published Options type. It is read when each connection is constructed,
  // so it has to be on the object passed to postgres(), not set afterwards.
  //
  // 1 is the smallest limit at which sql.begin still reserves the
  // connection, and the limit that stops a pipeline from filling.
  // connection.js runs the reservation hook only when
  // `sent.length < max_pipeline`. The statement currently executing is not
  // in `sent`, so a limit of 0 skips the hook on every BEGIN.
  // CommandComplete then throws UNSAFE_TRANSACTION ("Only use sql.begin,
  // sql.reserved or max: 1") and every db.transaction fails — the reply is
  // already on the phone, and the ledger write never lands. With 1 the
  // active BEGIN reserves (`0 < 1`). Once one statement sits in `sent`,
  // `sent.length < 1` is false and the connection is marked full, so the
  // open-question readers cannot pile a hundred statements onto one
  // session the way the driver's default of 100 did. That pile-up is what
  // left Supavisor active/ClientRead with statement_timeout never started
  // (#732).
  const poolMax = options.max ?? 10;
  const admission = createQueryAdmission(poolMax);
  const driverOptions = {
    max: poolMax,
    idle_timeout: options.idleTimeout ?? 20,
    prepare: false,
    connect_timeout: options.connectTimeoutSeconds ?? 5,
    max_pipeline: 1,
    max_lifetime: MAX_LIFETIME_SECONDS,
    connection: {
      statement_timeout: options.statementTimeoutMs ?? 10_000,
      idle_in_transaction_session_timeout: IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS,
    },
  };
  const client = postgres(
    options.connectionString,
    driverOptions as unknown as postgres.Options<Record<string, postgres.PostgresType>>,
  );

  installQueryGuard(
    client as unknown as GuardableSql,
    {
      queryMs: options.queryTimeoutMs ?? QUERY_TIMEOUT_MS,
      acquireMs: options.acquireTimeoutMs ?? CONNECTION_ACQUIRE_TIMEOUT_MS,
    },
    admission,
  );

  const db = drizzle(client, { schema, casing: 'snake_case' });

  // drizzle's postgres-js driver replaces the driver's date serializers with identity so
  // its column mappings own the formatting. A Date with no column to map through (a raw
  // `sql` fragment, an operator over a fragment) then reaches the byte writer unconverted
  // and the statement throws ERR_INVALID_ARG_TYPE before it is sent — pglite, a different
  // driver, never sees it. Every one of those Dates now goes out the way a mapped column
  // would send it.
  for (const oid of DATE_OIDS) {
    client.options.serializers[oid] = (value: unknown): string =>
      value instanceof Date ? value.toISOString() : (value as string);
  }

  return db;
}
