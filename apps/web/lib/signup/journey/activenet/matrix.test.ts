import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from '../../flag';
import { REGISTRATION_PLAN_RUN_ENABLED_ENV } from '../../plan/flag';
import { formatMatrix, matrixCases, runMatrixCase } from './matrix.fixture';

/**
 * VIL-877a · one command, every ActiveNet ending.
 * The browser and the writers are stubs. Eval spend is $0.00.
 * A parent is told the real ending, or #ops is paged. Nobody is told they are registered.
 */
const NOW = new Date('2026-12-02T15:00:00.000Z');
const OPS_WEBHOOK = 'https://hooks.slack.test/ops-fixture';

let db: TestDb;
const posted: string[] = [];

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  posted.length = 0;
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('LINQ_FROM_E164', '+14375550100');
  vi.stubEnv(AUTHORIZED_SIGNUP_ENABLED_ENV, 'on');
  vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, 'true');
  vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', 'true');
  vi.stubEnv('TAKEOVER_LINK_ENABLED', 'true');
  vi.stubEnv('BROWSER_USE_SIGNUP_PAYMENT_ENABLED', '');
  vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', '');
  vi.stubEnv('PROVIDER_CREDENTIALS_ENABLED', '');
  vi.stubEnv('REGISTRATION_MONTHLY_SPEND_CAP_ENABLED', '');
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.stubEnv('OPS_SLACK_WEBHOOK_URL', OPS_WEBHOOK);
  const real = globalThis.fetch.bind(globalThis);
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (raw === OPS_WEBHOOK) {
      const body = typeof init?.body === 'string' ? init.body : '';
      posted.push(JSON.parse(body || '{}').text ?? '');
      return Promise.resolve(new Response('ok', { status: 200 }));
    }
    const host = hostOf(raw);
    if (host.startsWith('127.0.0.1') || host === 'localhost') return real(input, init);
    return Promise.resolve(new Response('blocked', { status: 599 }));
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await releaseRuns();
});

describe('ActiveNet journey matrix', () => {
  it('reaches every ending without registering', async () => {
    const rows = [];
    for (const item of matrixCases()) {
      rows.push(await runMatrixCase(db.database, item, { now: NOW, opsTexts: () => posted }));
      await releaseRuns();
    }
    const table = formatMatrix(rows);
    console.info(
      `\n${table}\nEval spend $${rows.reduce((sum, row) => sum + row.spendUsd, 0).toFixed(2)}`,
    );
    expect(
      rows.filter((row) => !row.pass).map((row) => `${row.town}/${row.variant}: ${row.note}`),
    ).toEqual([]);
  }, 300_000);
});

async function releaseRuns(): Promise<void> {
  await db.database
    .update(schema.authorizedSignupOffers)
    .set({ status: 'handed_back', planResume: null, planLeaseUntil: null })
    .where(eq(schema.authorizedSignupOffers.status, 'submitting'));
  await db.database.update(schema.authorizedSignupOffers).set({ browserUseCostUsd: null });
  await db.database.delete(schema.browserUseSpend);
}

function hostOf(raw: string): string {
  try {
    return new URL(raw).hostname;
  } catch {
    return 'unparsed';
  }
}
