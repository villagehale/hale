import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Database, schema } from '@hale/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { smsExternalAuthId, verifyPromoJoinCode } from '~/lib/billing/new-visitor-join';
import { hashOtpCode } from '~/lib/channels/otp';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { provisionAndWriteChildren } from '~/lib/onboarding/persist';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { ensureAccount, lockAccount } from './account-lock';

vi.mock('~/auth', () => ({ auth: vi.fn() }));

/**
 * The race itself needs two connections, which pglite does not have: it was run on
 * Postgres 16 in both orders. What holds it here is that the read locks, that a closed
 * account is never the answer, and that no seat is written by a module that reads its
 * account any other way.
 */

const IDENTITY = 'sms:blind-index-of-a-number';
const CLOSED = { email: null, name: null, googleGivenName: null, externalAuthId: null };

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await db.exec('truncate table users, families cascade');
});

async function seedUser(externalAuthId: string | null): Promise<string> {
  const [user] = await db.database
    .insert(schema.users)
    .values({ externalAuthId })
    .returning({ id: schema.users.id });
  return user?.id as string;
}

const inTx = <T>(run: (tx: Database) => Promise<T>) =>
  db.database.transaction((tx) => run(tx as unknown as Database));

/** Postgres stamps a locked row's `xmax`; a row nobody locked or changed has none. */
async function isLocked(tx: Database, userId: string): Promise<boolean> {
  const [row] = await tx
    .select({ xmax: sql<string>`${schema.users}.xmax::text` })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  return row?.xmax !== '0';
}

describe('an account read to be seated', () => {
  it('is locked until the transaction that seats it ends', async () => {
    const userId = await seedUser(IDENTITY);
    const other = await seedUser('sms:another');
    await inTx(async (tx) => {
      expect(await lockAccount(tx, IDENTITY)).toBe(userId);
      expect(await isLocked(tx, userId)).toBe(true);
      expect(await isLocked(tx, other)).toBe(false);
    });
  });

  it('is the one that stands, locked, and nothing new is written', async () => {
    const userId = await seedUser(IDENTITY);
    await inTx(async (tx) => {
      expect(await ensureAccount(tx, { externalAuthId: IDENTITY })).toBe(userId);
      expect(await isLocked(tx, userId)).toBe(true);
    });
    expect(await db.database.select({ id: schema.users.id }).from(schema.users)).toEqual([
      { id: userId },
    ]);
  });

  it('is nobody’s when the account was closed', async () => {
    const userId = await seedUser(IDENTITY);
    await db.database.update(schema.users).set(CLOSED).where(eq(schema.users.id, userId));
    expect(await inTx((tx) => lockAccount(tx, IDENTITY))).toBeNull();
  });

  it('is a new one when it was closed between the insert and the read', async () => {
    const userId = await seedUser(IDENTITY);
    const seated = await inTx(async (tx) => {
      const insert = tx.insert.bind(tx);
      let closed = false;
      const closing = new Proxy(tx, {
        get(target, key) {
          if (key === 'select' && !closed) {
            closed = true;
            return () => ({
              from: () => ({
                where: () => ({
                  for: async () => {
                    await target
                      .update(schema.users)
                      .set(CLOSED)
                      .where(eq(schema.users.id, userId));
                    return [];
                  },
                }),
              }),
            });
          }
          if (key === 'insert') return insert;
          return Reflect.get(target, key);
        },
      });
      return ensureAccount(closing, { externalAuthId: IDENTITY });
    });
    expect(seated).not.toBe(userId);
    const [made] = await db.database
      .select({ externalAuthId: schema.users.externalAuthId })
      .from(schema.users)
      .where(eq(schema.users.id, seated));
    expect(made).toEqual({ externalAuthId: IDENTITY });
  });
});

describe('a code verified on the site', () => {
  const PHONE = '+14165550133';
  const CODE = '428913';
  const NOW = new Date('2026-12-02T15:32:00.000Z');

  beforeEach(() => {
    vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  });

  async function seedCode(): Promise<string> {
    const userId = await seedUser(smsExternalAuthId(phoneBlindIndex(PHONE)));
    await db.database.insert(schema.phoneVerifications).values({
      userId,
      phoneE164Encrypted: encryptString(PHONE),
      codeHash: hashOtpCode(CODE),
      expiresAt: new Date(NOW.getTime() + 600_000),
    });
    return userId;
  }
  const verify = () => verifyPromoJoinCode(db.database, { phoneRaw: PHONE, code: CODE, now: NOW });

  it('seats nobody when the account was closed after the code was read', async () => {
    const userId = await seedCode();
    const real = db.database.transaction.bind(db.database);
    vi.spyOn(db.database, 'transaction').mockImplementationOnce(async (run, config) => {
      await db.database.update(schema.users).set(CLOSED).where(eq(schema.users.id, userId));
      return real(run, config);
    });
    expect(await verify()).toEqual({ status: 'refused', reason: 'no_identity' });
    expect(await db.database.select({ id: schema.families.id }).from(schema.families)).toEqual([]);
  });

  it('positive control: the same code on the same account is a seat', async () => {
    const userId = await seedCode();
    expect(await verify()).toMatchObject({ status: 'ok', userId });
    expect(
      await db.database.select({ userId: schema.familyMembers.userId }).from(schema.familyMembers),
    ).toEqual([{ userId }]);
  });
});

describe('a parent onboarding on the web', () => {
  const PARENT = { externalAuthId: IDENTITY, email: 'parent@example.test', name: 'Sam' };
  const CHILD = {
    name: 'Pip',
    lastName: null,
    dateOfBirth: '2023-01-10',
    gender: 'unspecified' as const,
  };
  const CLOSE = 'update users set external_auth_id = null;';
  const onboard = () => inTx((tx) => provisionAndWriteChildren(tx, PARENT, [CHILD]));
  const seats = () =>
    db.database.select({ userId: schema.familyMembers.userId }).from(schema.familyMembers);

  it.each([
    ['closed', CLOSE],
    [
      'closed and made anew',
      `${CLOSE} insert into users (external_auth_id) values ('${IDENTITY}');`,
    ],
  ])('seats nobody when the account was %s after it was read', async (_what, happens) => {
    await seedUser(IDENTITY);
    const real = db.client.transaction.bind(db.client);
    vi.spyOn(db.client, 'transaction').mockImplementationOnce((run) =>
      real((tx) => {
        const query = tx.query.bind(tx);
        tx.query = (async (text: string, ...rest: unknown[]) => {
          if (text.endsWith('for key share')) await tx.exec(happens);
          return (query as (...args: unknown[]) => unknown)(text, ...rest);
        }) as typeof tx.query;
        return run(tx);
      }),
    );
    await expect(onboard()).rejects.toThrow('the account was closed before it was seated');
    expect(await seats()).toEqual([]);
  });

  it('positive control: the same account, left as it is, is seated', async () => {
    const userId = await seedUser(IDENTITY);
    await onboard();
    expect(await seats()).toEqual([{ userId }]);
  });
});

describe('every module that writes a seat', () => {
  const WEB = fileURLToPath(new URL('..', import.meta.url));
  const SEAT_WRITE = /insert\(\s*(?:schema\.)?familyMembers\s*\)/;
  /** Write seats of people they made up: no sweep can be closing them. */
  const SEEDS = [
    'lib/channel/canary/seed.ts',
    'lib/memory/timeline/replay.ts',
    'lib/testing/pglite.ts',
    'scripts/seed-e2e-smoke.ts',
  ];
  const writers = ['app', 'lib', 'scripts']
    .flatMap((dir) =>
      readdirSync(join(WEB, dir), { recursive: true, encoding: 'utf8' }).map((f) => `${dir}/${f}`),
    )
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .filter((file) => SEAT_WRITE.test(readFileSync(join(WEB, file), 'utf8')))
    .sort();

  it('reads the account it seats through the lock', () => {
    expect(writers.filter((file) => !SEEDS.includes(file))).toEqual([
      'lib/billing/new-visitor-join.ts',
      'lib/billing/pricing-checkout.ts',
      'lib/channel/caregiver/invites.ts',
      'lib/channel/coparent/accept.ts',
      'lib/channel/intake/provision.ts',
      'lib/channel/join/invites.ts',
      'lib/channel/linq/group-coparent.ts',
      'lib/channel/linq/roster-seat.ts',
      'lib/onboarding/persist.ts',
    ]);
    const unlocked = writers
      .filter((file) => !SEEDS.includes(file))
      .filter(
        (file) =>
          !/await (?:ensure|lock)Account\(tx|return ensureAccount\(tx/.test(
            readFileSync(join(WEB, file), 'utf8'),
          ),
      );
    expect(unlocked).toEqual([]);
  });
});
