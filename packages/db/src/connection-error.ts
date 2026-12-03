import { ConnectionAcquireTimeoutError, QueryTimeoutError } from './client.js';

/**
 * Connection failures a single idempotent attempt may take twice.
 *
 * 57P01 admin shutdown, 08006 connection failure, 08003 connection does not
 * exist, and the node socket errors that are the same event from this side.
 * 53300 (too many connections) is not here: the drain's kicker already backs
 * off on that, and retrying it only piles on.
 *
 * 57014 is included only when this process cancelled a statement that had not
 * reached a backend (postgres.js synthesizes that code with no server fields).
 * A server cancel — `routine` ProcessInterrupts, `file` postgres.c — ran, and
 * is not retried unless the caller says the statement is idempotent.
 */
const TRANSIENT_CODES = new Set([
  '57P01',
  '08006',
  '08003',
  '08001',
  '08004',
  '08000',
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
]);

export interface ConnectionRetryOptions {
  /**
   * Also retry a server 57014. Safe only when the statement cannot have
   * committed work the caller must not repeat: a read, a claim whose UPDATE
   * rolls back on error, a queue declaration. Never a parent send.
   */
  includeStatementCancel?: boolean;
}

function readCode(err: object): string | undefined {
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function walk(err: unknown, visit: (err: object) => void, depth = 0): void {
  if (typeof err !== 'object' || err === null || depth > 5) return;
  visit(err);
  walk((err as { cause?: unknown }).cause, visit, depth + 1);
  const nested = (err as { errors?: unknown }).errors;
  if (Array.isArray(nested)) {
    for (const inner of nested) walk(inner, visit, depth + 1);
  }
}

function isServerStatementCancel(err: unknown): boolean {
  let server = false;
  walk(err, (obj) => {
    const routine = (obj as { routine?: unknown }).routine;
    const file = (obj as { file?: unknown }).file;
    if (routine === 'ProcessInterrupts') server = true;
    if (typeof file === 'string' && file.includes('postgres.c')) server = true;
  });
  return server;
}

function postgresCode(err: unknown): string | undefined {
  let code: string | undefined;
  walk(err, (obj) => {
    code ??= readCode(obj);
  });
  return code;
}

/** True when one more attempt of an idempotent statement is the right response. */
export function isRetryableConnectionError(
  err: unknown,
  options?: ConnectionRetryOptions,
): boolean {
  if (err instanceof ConnectionAcquireTimeoutError) return true;
  if (err instanceof QueryTimeoutError) return err.phase === 'waiting';
  const code = postgresCode(err);
  if (!code) return false;
  if (code === '57014') {
    if (isServerStatementCancel(err)) return options?.includeStatementCancel === true;
    return true;
  }
  return TRANSIENT_CODES.has(code);
}

function errorCode(err: unknown): string {
  return postgresCode(err) ?? (err instanceof Error ? err.name : 'unknown');
}

/**
 * Run `fn` once more after a transient connection error. The second failure
 * is the caller's. Does not retry a statement that ran and was cancelled
 * unless {@link ConnectionRetryOptions.includeStatementCancel} is set.
 */
export async function retryOnceOnConnectionError<T>(
  run: () => Promise<T>,
  options?: ConnectionRetryOptions,
): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (!isRetryableConnectionError(err, options)) throw err;
    console.warn({ code: errorCode(err) }, 'db: transient connection error, retrying once');
    return await run();
  }
}
