import net from 'node:net';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConnectionAcquireTimeoutError, createDb } from './client.js';

/**
 * Before a new connection runs its first statement, postgres.js reads Postgres's list of
 * array types on it. When Postgres ended that statement, the driver told the waiting
 * statement and then rejected a promise nobody holds (VIL-783). The patched driver does not
 * (patches/postgres@3.4.9.patch).
 */
const message = (type: string, body: Buffer) => {
  const length = Buffer.alloc(4);
  length.writeInt32BE(body.length + 4);
  return Buffer.concat([Buffer.from(type), length, body]);
};
const field = (key: string, value: string) => Buffer.from(`${key}${value}\0`);
const READY = message('Z', Buffer.from('I'));
const SIGNED_IN = Buffer.concat([
  message('R', Buffer.alloc(4)),
  message('K', Buffer.alloc(8)),
  READY,
]);
const CANCELED = Buffer.concat([
  message(
    'E',
    Buffer.concat([
      field('S', 'ERROR'),
      field('V', 'ERROR'),
      field('C', '57014'),
      field('M', 'canceling statement due to statement timeout'),
      Buffer.alloc(1),
    ]),
  ),
  READY,
]);

describe('the type list the driver reads on a new connection', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  let server: net.Server;
  let url: string;

  beforeEach(async () => {
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
    server = net.createServer((socket) => {
      socket.once('data', () => {
        socket.write(SIGNED_IN);
        socket.on('data', (sent) => {
          if (sent.includes('pg_catalog.pg_type')) setTimeout(() => socket.write(CANCELED), 60);
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `postgres://u@127.0.0.1:${(server.address() as net.AddressInfo).port}/db`;
  });

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    server.close();
  });

  const settled = () => new Promise((resolve) => setTimeout(resolve, 150));

  it('ended by Postgres after the caller gave up, rejects nothing that nobody holds', async () => {
    // The statement is still queued behind the type list at 20ms, so this is
    // the acquire clock, not an execution cancel.
    const db = createDb({ connectionString: url, queryTimeoutMs: 20, acquireTimeoutMs: 20 });
    const failure = await db.execute(sql`select 1`).catch((err: unknown) => err);
    expect((failure as { cause?: unknown }).cause ?? failure).toBeInstanceOf(
      ConnectionAcquireTimeoutError,
    );
    await settled();
    expect(unhandled).toEqual([]);
    await db.$client.end({ timeout: 0 });
  });

  it('ended by Postgres while the caller waits, gives the caller the error, once', async () => {
    const db = createDb({ connectionString: url, queryTimeoutMs: 2_000 });
    const failure = await db.execute(sql`select 1`).catch((err: unknown) => err);
    expect((failure as { cause?: unknown }).cause ?? failure).toMatchObject({ code: '57014' });
    await settled();
    expect(unhandled).toEqual([]);
    await db.$client.end({ timeout: 0 });
  });
});
