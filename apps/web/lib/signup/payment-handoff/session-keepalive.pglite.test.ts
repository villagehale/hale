import { schema } from '@hale/db';
import { inArray } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { EMPTY_PAGE } from './page-read';
import { pollPaymentHandoffs } from './poll';

const harness = vi.hoisted(() => ({ db: undefined as unknown as TestDb }));
vi.mock('~/lib/db', () => ({ db: () => harness.db.database }));

const HOST = 'anc.ca.apm.activecommunities.com';

beforeAll(async () => {
  harness.db = await createTestDb();
});
afterAll(async () => {
  await harness.db.close();
});
beforeEach(async () => {
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('DATABASE_URL', 'postgres://pglite.invalid/test');
  vi.stubEnv('PAYMENT_HANDOFF_ENABLED', 'true');
  vi.stubEnv('PAYMENT_HANDOFF_FAMILIES', '');
  vi.stubEnv('PAYMENT_SESSION_KEEPALIVE_ENABLED', '');
  vi.stubEnv('PAYMENT_HOLD_EXPIRY_ASK_ENABLED', '');
  await harness.db.database
    .update(schema.paymentAttempts)
    .set({ status: 'expired', updatedAt: new Date() })
    .where(inArray(schema.paymentAttempts.status, ['ready', 'paying']));
});

function ports(
  keepAlive?: (input: { browserId: string | null; providerHost: string }) => Promise<string>,
) {
  return {
    readPage: async () => ({ ...EMPTY_PAGE, read: 'no_browser' as const }),
    readMail: async () => ({ status: 'not_connected' as const }),
    classify: async () => null,
    recordBooking: async () => {
      throw new Error('unexpected');
    },
    write: async () => ({ status: 'written' as const, text: 'unused' }),
    deliver: async () => 'sent' as const,
    stopBrowser: async () => undefined,
    page: async () => undefined,
    ...(keepAlive ? { keepAlive } : {}),
  };
}

async function openAttempt() {
  const seeded = await seedFamily(harness.db.database);
  const now = new Date();
  const [row] = await harness.db.database
    .insert(schema.paymentAttempts)
    .values({
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      lane: 'dry_run',
      providerHost: HOST,
      programLabel: 'Preschool Swim',
      status: 'paying',
      browserId: 'browser-keep',
      payUrl: 'https://app.villagehale.com/l/KeepAlive1',
      holdExpiresAt: new Date(now.getTime() + 12 * 60_000),
      mailDueAt: new Date(now.getTime() + 60 * 60_000),
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!row) throw new Error('no attempt');
  return row;
}

describe('payment poll session keep-alive', () => {
  it('does not touch the remote browser while the flag is off', async () => {
    await openAttempt();
    const seen: string[] = [];
    const report = await pollPaymentHandoffs(
      harness.db.database,
      new Date(),
      ports(async (input) => {
        seen.push(input.browserId ?? '');
        return 'refreshed';
      }),
    );
    expect(seen).toEqual([]);
    expect(report.keepAlive).toBe('flag_off');
  });

  it('keeps every open checkout alive when the flag is on', async () => {
    vi.stubEnv('PAYMENT_SESSION_KEEPALIVE_ENABLED', 'true');
    const row = await openAttempt();
    const seen: Array<{ browserId: string | null; providerHost: string }> = [];
    const report = await pollPaymentHandoffs(
      harness.db.database,
      new Date(),
      ports(async (input) => {
        seen.push(input);
        return 'extended';
      }),
    );
    expect(seen).toEqual([{ browserId: row.browserId, providerHost: HOST }]);
    expect(report.keepAlive).toBe('extended');
  });

  it('names a missing keep-alive port instead of reporting success', async () => {
    vi.stubEnv('PAYMENT_SESSION_KEEPALIVE_ENABLED', 'true');
    await openAttempt();
    const report = await pollPaymentHandoffs(harness.db.database, new Date(), ports());
    expect(report.keepAlive).toBe('not_configured');
  });

  it('logs the keep-alive result on success with the attempt and family ids', async () => {
    vi.stubEnv('PAYMENT_SESSION_KEEPALIVE_ENABLED', 'true');
    const row = await openAttempt();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const report = await pollPaymentHandoffs(
        harness.db.database,
        new Date(),
        ports(async () => 'refreshed'),
      );
      expect(report.keepAlive).toBe('refreshed');
      expect(info).toHaveBeenCalledWith(
        { result: 'refreshed', attemptId: row.id, familyId: row.familyId },
        'payment handoff: session keep-alive',
      );
      const logged = JSON.stringify(info.mock.calls);
      expect(logged).not.toMatch(/cookie|token|payUrl|browser-keep/i);
    } finally {
      info.mockRestore();
    }
  });

  it('logs the keep-alive result on failure with the attempt and family ids', async () => {
    vi.stubEnv('PAYMENT_SESSION_KEEPALIVE_ENABLED', 'true');
    const row = await openAttempt();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const report = await pollPaymentHandoffs(
        harness.db.database,
        new Date(),
        ports(async () => {
          throw new Error('attach');
        }),
      );
      expect(report.keepAlive).toBe('failed');
      expect(info).toHaveBeenCalledWith(
        { result: 'failed', attemptId: row.id, familyId: row.familyId, error: 'Error' },
        'payment handoff: session keep-alive',
      );
      const logged = JSON.stringify(info.mock.calls);
      expect(logged).not.toMatch(/cookie|token|payUrl|browser-keep/i);
    } finally {
      info.mockRestore();
      error.mockRestore();
    }
  });
});
