import type { PlanTier } from '@hale/types';

/**
 * Permanent top-tier comp for one family (VIL-920). It is not a Stripe Price
 * and not an audit row: a purchase, a refund, and a subscription deletion
 * cannot store a lower plan_tier, and the entitlement reader grants Max even
 * while MAX_ENTITLEMENTS_ENABLED is off.
 *
 * The id is the one families row whose id starts 2bdfc7d1. It is the
 * entitlement, so it lives in code rather than in a row a webhook can rewrite.
 */
export const PERMANENT_COMP_FAMILY_ID = '2bdfc7d1-a146-4ceb-8ec6-93cca0540317';

export function isPermanentCompFamily(familyId: string | null | undefined): boolean {
  return familyId === PERMANENT_COMP_FAMILY_ID;
}

/** The tier a billing write may store. A comp family is always `family`. */
export function grantedPlanTier(familyId: string | null | undefined, tier: PlanTier): PlanTier {
  return isPermanentCompFamily(familyId) ? 'family' : tier;
}

/** Audit `family_plan_comped` or the permanent id. Either one is comped. */
export function familyIsComped(familyId: string, auditComped: boolean): boolean {
  return auditComped || isPermanentCompFamily(familyId);
}
