import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { reconcileBillingTiers } from './billing-live';
import { PERMANENT_COMP_FAMILY_ID } from './comp-entitlement';

/**
 * Hourly billing reconcile. Counts only — no family id on the #ops page.
 * A founder-comped household stays on a paid tier after Stripe revokes; that
 * is the entitlement, not a mismatch.
 */

const REVOKE = { STRIPE_BILLING_REVOKE_ENABLED: 'true' };

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});

afterEach(async () => {
  await db.exec('truncate table audit_log, families, users cascade');
});

afterAll(async () => {
  await db.close();
});

async function paidAfterRevoke(familyId: string, customer: string) {
  await db.database
    .update(schema.families)
    .set({ planTier: 'family', stripeCustomerId: customer })
    .where(eq(schema.families.id, familyId));
  await db.database.insert(schema.auditLog).values({
    familyId,
    actor: 'system',
    actionTaken: 'family_plan_updated',
    targetTable: 'families',
    targetId: familyId,
    after: { planTier: 'free', source: 'stripe', stripeEventId: `evt_${customer}` },
  });
}

describe('reconcileBillingTiers paid_despite_revoke', () => {
  it('does not flag the permanent founder comp after a Stripe revoke', async () => {
    await seedFamily(db.database, 'Founder household', PERMANENT_COMP_FAMILY_ID);
    await paidAfterRevoke(PERMANENT_COMP_FAMILY_ID, 'cus_founder_comp');

    const result = await reconcileBillingTiers(db.database, REVOKE);

    expect(result).toMatchObject({
      status: 'checked',
      mismatches: { paidDespiteRevoke: 0 },
      opsAlert: 'not_needed',
    });
  });

  it('does not flag a family whose latest comp source is founder', async () => {
    const { familyId } = await seedFamily(db.database, 'Founder source');
    await paidAfterRevoke(familyId, 'cus_founder_source');
    await db.database.insert(schema.auditLog).values({
      familyId,
      actor: 'system',
      actionTaken: 'family_plan_comped',
      targetTable: 'families',
      targetId: familyId,
      after: { planTier: 'family', source: 'founder', lifetime: true },
    });

    const result = await reconcileBillingTiers(db.database, REVOKE);

    expect(result).toMatchObject({
      status: 'checked',
      mismatches: { paidDespiteRevoke: 0 },
      opsAlert: 'not_needed',
    });
  });

  it('still flags a non-founder family that stayed paid after a Stripe revoke', async () => {
    const { familyId } = await seedFamily(db.database, 'Paid after revoke');
    await paidAfterRevoke(familyId, 'cus_revoke');

    const result = await reconcileBillingTiers(db.database, REVOKE);

    expect(result).toMatchObject({
      status: 'checked',
      mismatches: { paidDespiteRevoke: 1 },
    });
  });
});
