/**
 * pricing_v2 decision, with no network and no store. Checkout and the billing
 * webhook call {@link resolvePricingV2}. Turning on is exact. Killing is broad,
 * because a price that stays on is the failure this switch exists to undo. A
 * blank Family price id refuses an on decision, so checkout stays on the
 * holiday path. `PLAN_V2_ENABLED` does not read this.
 */

import { getFlag, reportInexactFlagValue } from './catalog.js';

/**
 * The four Family list ids this switch sells. Founding and Family+ are not
 * required and are not sold by this reader.
 */
export const PRICING_V2_PRICE_ENV_NAMES = [
  'STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD',
  'STRIPE_PRICE_V2_FAMILY_MONTHLY_USD',
  'STRIPE_PRICE_V2_FAMILY_ANNUAL_CAD',
  'STRIPE_PRICE_V2_FAMILY_ANNUAL_USD',
] as const;

export type PricingV2PriceEnvName = (typeof PRICING_V2_PRICE_ENV_NAMES)[number];

export type EnvBag = Record<string, string | undefined>;

export type PricingV2Source = 'env' | 'env-kill' | 'default' | 'refused';

export interface PricingV2Read {
  enabled: boolean;
  source: PricingV2Source;
  /**
   * Env names that are blank, when a would-be on was refused. Names only.
   * Never a price id.
   */
  missing?: readonly PricingV2PriceEnvName[];
}

/** Booleans only. `ready` is presence of the four ids, not the switch. */
export interface PricingV2Ready {
  ready: boolean;
  prices: Record<PricingV2PriceEnvName, boolean>;
}

/** Trimmed, any case. `false`, `FALSE`, and `false\n` all kill. `true\n` does not arm. */
function pricingV2EnvKills(raw: string | undefined): boolean {
  return raw?.trim().toLowerCase() === 'false';
}

/**
 * Family list ids that are blank. A blank or whitespace-only value is missing.
 * The values are not returned.
 */
export function pricingV2Missing(env: EnvBag = process.env): PricingV2PriceEnvName[] {
  return PRICING_V2_PRICE_ENV_NAMES.filter((name) => !env[name]?.trim());
}

/** Whether the four Family price ids are present. Booleans only. */
export function pricingV2Readiness(env: EnvBag = process.env): PricingV2Ready {
  const prices = {} as PricingV2Ready['prices'];
  for (const name of PRICING_V2_PRICE_ENV_NAMES) prices[name] = Boolean(env[name]?.trim());
  return { ready: pricingV2Missing(env).length === 0, prices };
}

/**
 * Exact `true` arms, and only when every Family list id is present. A trimmed
 * `false` is off and is not a refusal. Anything else, including `TRUE` and
 * `true\n`, is off. `PLAN_V2_ENABLED` and `FAMILY_PLUS_ENABLED` are not read.
 */
export function resolvePricingV2(env: EnvBag = process.env): PricingV2Read {
  const raw = env[getFlag('pricing-v2').env];
  if (pricingV2EnvKills(raw)) return { enabled: false, source: 'env-kill' };
  if (raw !== 'true') return { enabled: false, source: 'default' };
  const missing = pricingV2Missing(env);
  if (missing.length > 0) return { enabled: false, source: 'refused', missing };
  return { enabled: true, source: 'env' };
}

/** The env looks like `true` and is not `true`. Does not change the decision. */
export function pricingV2EnvInexact(env: EnvBag): boolean {
  const spec = getFlag('pricing-v2');
  return reportInexactFlagValue(spec, env[spec.env]) !== null;
}
