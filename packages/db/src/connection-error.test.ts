import { describe, expect, it, vi } from 'vitest';
import { ConnectionAcquireTimeoutError, QueryTimeoutError } from './client.js';
import { isRetryableConnectionError, retryOnceOnConnectionError } from './connection-error.js';

const serverCancel = () =>
  Object.assign(new Error('canceling statement due to user request'), {
    code: '57014',
    routine: 'ProcessInterrupts',
    file: 'postgres.c',
  });

describe('isRetryableConnectionError', () => {
  it.each(['57P01', '08006', '08003', '08001', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT'])(
    'retries %s',
    (code) => {
      expect(isRetryableConnectionError(Object.assign(new Error('down'), { code }))).toBe(true);
    },
  );

  it('retries a code nested on the cause', () => {
    const cause = Object.assign(new Error('reset'), { code: 'ECONNRESET' });
    expect(isRetryableConnectionError(new Error('wrapped', { cause }))).toBe(true);
  });

  it('retries an acquire timeout and a waiting query timeout', () => {
    expect(isRetryableConnectionError(new ConnectionAcquireTimeoutError())).toBe(true);
    expect(
      isRetryableConnectionError(new QueryTimeoutError({ phase: 'waiting', elapsedMs: 8000 })),
    ).toBe(true);
  });

  it('does not retry a query that was executing', () => {
    expect(
      isRetryableConnectionError(new QueryTimeoutError({ phase: 'running', elapsedMs: 8000 })),
    ).toBe(false);
  });

  it('retries a client 57014 from the acquire wait, not a server cancel', () => {
    const synthetic = Object.assign(new Error('canceling statement due to user request'), {
      code: '57014',
    });
    expect(isRetryableConnectionError(synthetic)).toBe(true);
    expect(isRetryableConnectionError(serverCancel())).toBe(false);
    expect(isRetryableConnectionError(serverCancel(), { includeStatementCancel: true })).toBe(true);
  });

  it('does not retry pool exhaustion or an ordinary query error', () => {
    expect(
      isRetryableConnectionError(Object.assign(new Error('too many'), { code: '53300' })),
    ).toBe(false);
    expect(isRetryableConnectionError(Object.assign(new Error('unique'), { code: '23505' }))).toBe(
      false,
    );
    expect(isRetryableConnectionError(new Error('pool exhausted'))).toBe(false);
    expect(isRetryableConnectionError(null)).toBe(false);
  });
});

describe('retryOnceOnConnectionError', () => {
  it('runs a second time after 57P01 and returns that result', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const run = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('shutdown'), { code: '57P01' }))
      .mockResolvedValueOnce('ok');

    await expect(retryOnceOnConnectionError(run)).resolves.toBe('ok');
    expect(run).toHaveBeenCalledTimes(2);
    expect(console.warn).toHaveBeenCalledWith(
      { code: '57P01' },
      'db: transient connection error, retrying once',
    );
  });

  it('gives the caller the second failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const run = vi.fn().mockRejectedValue(Object.assign(new Error('closed'), { code: '08006' }));

    await expect(retryOnceOnConnectionError(run)).rejects.toMatchObject({ code: '08006' });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('does not run a second time for a server 57014 unless the statement is idempotent', async () => {
    const run = vi.fn().mockRejectedValue(serverCancel());

    await expect(retryOnceOnConnectionError(run)).rejects.toMatchObject({ code: '57014' });
    expect(run).toHaveBeenCalledTimes(1);

    const again = vi.fn().mockRejectedValueOnce(serverCancel()).mockResolvedValueOnce('row');
    await expect(retryOnceOnConnectionError(again, { includeStatementCancel: true })).resolves.toBe(
      'row',
    );
    expect(again).toHaveBeenCalledTimes(2);
  });
});
