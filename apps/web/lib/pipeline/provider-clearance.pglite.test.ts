import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveConnection } from '~/lib/integrations/store';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import {
  GOOGLE_CONTENT_PROVIDERS,
  type GoogleContentProvider,
  clearForProvider,
} from './provider-clearance';

/**
 * The family_state witness against the real DDL. A provider on the VIL-556 allowlist
 * may read a family that has or had Google. A provider that is not on the list may
 * reach that family only if it has never had a Google integrations row, in any status.
 * The revoked case is the one that matters most: disconnect keeps the row
 * (integrations/store.ts), and that is what lets the witness remember a family whose
 * mail Hale once read.
 */

const ALLOWED = Object.values(GOOGLE_CONTENT_PROVIDERS);
const REFUSED = ['deepseek', 'gateway:unknown-vendor/model'] as const;

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function addIntegration(
  familyId: string,
  provider: 'gmail' | 'gcal' | 'stripe',
  status: 'active' | 'revoked',
): Promise<void> {
  await db.database.insert(schema.integrations).values({
    familyId,
    userId: null,
    provider,
    status,
    oauthTokensEncrypted: null,
  });
}

function stateOf(familyId: string) {
  return { kind: 'family_state' as const, database: db.database, familyId };
}

async function expectCleared(
  familyId: string,
  provider: string,
  basis: 'family_without_google' | 'allowlisted_provider',
): Promise<void> {
  const decision = await clearForProvider(stateOf(familyId), provider, 'witness');
  if (!('cleared' in decision)) throw new Error(`expected cleared, got ${decision.refused}`);
  expect(decision.cleared.basis).toBe(basis);
  expect(decision.cleared.provider).toBe(provider);
}

describe('clearForProvider · family_state', () => {
  it('clears a family with no integrations at all, for a provider that is not on the list', async () => {
    const { familyId } = await seedFamily(db.database, 'Witness None');
    await expectCleared(familyId, 'deepseek', 'family_without_google');
  });

  it('positive control: a non-Google row does not refuse', async () => {
    const { familyId } = await seedFamily(db.database, 'Witness Stripe');
    await addIntegration(familyId, 'stripe', 'active');
    await expectCleared(familyId, 'deepseek', 'family_without_google');
  });

  it.each(ALLOWED)(
    'clears %s for a family with an active Gmail connection',
    async (provider: GoogleContentProvider) => {
      const { familyId } = await seedFamily(db.database, `Witness Gmail ${provider}`);
      await addIntegration(familyId, 'gmail', 'active');
      await expectCleared(familyId, provider, 'allowlisted_provider');
    },
  );

  it.each(REFUSED)('refuses %s for a family with an active Gmail connection', async (provider) => {
    const { familyId } = await seedFamily(db.database, `Witness Gmail ${provider}`);
    await addIntegration(familyId, 'gmail', 'active');
    expect(await clearForProvider(stateOf(familyId), provider, 'witness')).toEqual({
      refused: 'family_has_google_connection',
    });
  });

  it.each(ALLOWED)(
    'clears %s after the Calendar connection was revoked and its tokens cleared',
    async (provider: GoogleContentProvider) => {
      const { familyId } = await seedFamily(db.database, `Witness Revoked ${provider}`);
      await addIntegration(familyId, 'gcal', 'revoked');
      await expectCleared(familyId, provider, 'allowlisted_provider');
    },
  );

  it.each(REFUSED)(
    'still refuses %s after the Calendar connection was revoked and its tokens cleared',
    async (provider) => {
      const { familyId } = await seedFamily(db.database, `Witness Revoked refuse ${provider}`);
      await addIntegration(familyId, 'gcal', 'revoked');
      expect(await clearForProvider(stateOf(familyId), provider, 'witness')).toEqual({
        refused: 'family_has_google_connection',
      });
    },
  );

  it('is scoped to the family asked about', async () => {
    const a = await seedFamily(db.database, 'Witness A');
    const b = await seedFamily(db.database, 'Witness B');
    await addIntegration(a.familyId, 'gmail', 'active');
    expect(await clearForProvider(stateOf(a.familyId), 'deepseek', 'witness')).toEqual({
      refused: 'family_has_google_connection',
    });
    await expectCleared(a.familyId, GOOGLE_CONTENT_PROVIDERS.jev, 'allowlisted_provider');
    await expectCleared(b.familyId, 'deepseek', 'family_without_google');
  });

  it('still refuses a provider that is not on the list after the parent who connected Gmail is deleted', async () => {
    vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
    const { familyId } = await seedFamily(db.database, 'Witness Departed');
    const [coParent] = await db.database
      .insert(schema.users)
      .values({ email: `departed-${familyId}@example.test`, name: 'Departed Parent' })
      .returning({ id: schema.users.id });
    if (!coParent) throw new Error('co-parent insert returned no row');
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId, userId: coParent.id, role: 'co_parent' });
    await saveConnection(db.database, {
      familyId,
      userId: coParent.id,
      provider: 'gmail',
      scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
      tokens: { accessToken: 'test-access', refreshToken: 'test-refresh' },
    });

    await db.database.delete(schema.users).where(eq(schema.users.id, coParent.id));

    // The scenario is real: integrations.user_id cascades, so the row itself is gone.
    const left = await db.database
      .select({ id: schema.integrations.id })
      .from(schema.integrations)
      .where(eq(schema.integrations.familyId, familyId));
    expect(left).toEqual([]);
    expect(await clearForProvider(stateOf(familyId), 'deepseek', 'witness')).toEqual({
      refused: 'family_has_google_connection',
    });
    await expectCleared(familyId, GOOGLE_CONTENT_PROVIDERS.bedrock, 'allowlisted_provider');
    // Positive control: a family that never connected Google is still cleared.
    const other = await seedFamily(db.database, 'Witness Departed Neighbour');
    await expectCleared(other.familyId, 'deepseek', 'family_without_google');
  });
});
