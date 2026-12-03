import { MAX_ENTITLEMENTS, TODAY_ENTITLEMENTS } from '@hale/types';
import { describe, expect, it } from 'vitest';
import { decidePlanTier } from '~/lib/webhooks/stripe-billing';
import {
  PERMANENT_COMP_FAMILY_ID,
  familyIsComped,
  grantedPlanTier,
  isPermanentCompFamily,
} from './comp-entitlement.js';
import { entitlementsForFamily } from './max-entitlements.js';

const OFF = { MAX_ENTITLEMENTS_ENABLED: 'false' };

describe('permanent comp entitlement', () => {
  it('is one family, and no other id', () => {
    expect(PERMANENT_COMP_FAMILY_ID.startsWith('2bdfc7d1')).toBe(true);
    expect(isPermanentCompFamily(PERMANENT_COMP_FAMILY_ID)).toBe(true);
    expect(isPermanentCompFamily('2bdfc7d1-a146-4ceb-8ec6-93cca0540318')).toBe(false);
    expect(isPermanentCompFamily(null)).toBe(false);
  });

  it('stores family no matter what a purchase or a refund would write', () => {
    expect(grantedPlanTier(PERMANENT_COMP_FAMILY_ID, 'free')).toBe('family');
    expect(grantedPlanTier(PERMANENT_COMP_FAMILY_ID, 'plus')).toBe('family');
    expect(grantedPlanTier(PERMANENT_COMP_FAMILY_ID, 'family')).toBe('family');
    expect(grantedPlanTier('fam-other', 'plus')).toBe('plus');
    expect(grantedPlanTier('fam-other', 'free')).toBe('free');
  });

  it('grants Max entitlements while the max-entitlements flag is off', () => {
    expect(entitlementsForFamily('free', OFF, PERMANENT_COMP_FAMILY_ID)).toEqual(MAX_ENTITLEMENTS);
    expect(entitlementsForFamily('plus', OFF, PERMANENT_COMP_FAMILY_ID)).toEqual(MAX_ENTITLEMENTS);
    expect(entitlementsForFamily('family', OFF, 'fam-other')).toEqual(TODAY_ENTITLEMENTS);
  });

  it('counts as comped without an audit row, and an audit row still counts for anyone', () => {
    expect(familyIsComped(PERMANENT_COMP_FAMILY_ID, false)).toBe(true);
    expect(familyIsComped('fam-other', false)).toBe(false);
    expect(familyIsComped('fam-other', true)).toBe(true);
  });

  it('decidePlanTier keeps a comped family on family with no subscriptions', () => {
    expect(
      decidePlanTier({
        subscriptions: [],
        refundReadyIds: new Set(),
        openHoldIds: new Set(),
        lapsedHoldIds: new Set(),
        currentTier: 'free',
        comped: familyIsComped(PERMANENT_COMP_FAMILY_ID, false),
        priceTierMap: {},
        eventSubscriptionId: null,
        eventGrant: null,
      }),
    ).toMatchObject({ action: 'set', tier: 'family' });
  });
});
