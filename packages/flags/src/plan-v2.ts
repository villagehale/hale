/**
 * plan_v2 decision, with no network. The server reader in `plan-v2-read.ts`
 * fetches the Global Config item and then calls {@link resolvePlanV2}.
 * Turning on is exact. Killing is broad: `false`, `FALSE`, and `false\n` are
 * off and beat the store. This switch does not read a price id. Checkout and
 * grants read `readPricingV2`.
 */

import { getFlag, paymentEnvEnabled, reportInexactFlagValue } from './catalog.js';

export const PLAN_V2_EDGE_KEY = 'plan-v2';

/** Connection strings, first hit wins. Global Config, then the Edge Config name. */
export const PLAN_V2_CONNECTION_ENVS = ['GLOBAL_CONFIG', 'EDGE_CONFIG'] as const;

/**
 * Next's fetch cache must not keep the item. The store's own SDK also has a
 * development cache and a week-long stale-if-error, and its Next.js build
 * imports `cacheLife`, which Next 15.5 does not export. The reader fetches
 * the item itself with this cache mode instead.
 */
export const PLAN_V2_FETCH_CACHE = 'no-store' as const;

export const PLAN_V2_SURFACES = [
  'site-copy',
  'site-meta',
  'site-og',
  'site-json-ld',
  'site-llms',
  'site-share-cards',
  'pricing',
  'checkout-skus',
  'sms-plan',
  'success',
  'member',
] as const;

export type PlanV2Surface = (typeof PLAN_V2_SURFACES)[number];

export type EnvBag = Record<string, string | undefined>;

export type PlanV2Edge = 'read' | 'absent' | 'missing-key' | 'not-boolean' | 'unreadable';

export type PlanV2Source = 'edge' | 'env' | 'env-kill' | 'default';

export type PlanV2EdgeState =
  | { status: 'absent' }
  | { status: 'missing-key' }
  | { status: 'unreadable' }
  | { status: 'not-boolean'; valueType: string }
  | { status: 'read'; value: boolean };

export interface PlanV2Read {
  enabled: boolean;
  source: PlanV2Source;
  /** Named even when the store was not used, so a miss is not a silent off. */
  edge: PlanV2Edge;
}

/**
 * Every v2 Stripe Price env name. The same list as `planV2PriceEnvNames` in
 * `apps/web/lib/billing/plan-v2-prices.ts`. A web test locks the two copies
 * together. The flags package cannot import the web app.
 */
export const PLAN_V2_PRICE_ENV_NAMES = [
  'STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD',
  'STRIPE_PRICE_V2_FAMILY_MONTHLY_USD',
  'STRIPE_PRICE_V2_FAMILY_ANNUAL_CAD',
  'STRIPE_PRICE_V2_FAMILY_ANNUAL_USD',
  'STRIPE_PRICE_V2_FAMILY_PLUS_MONTHLY_CAD',
  'STRIPE_PRICE_V2_FAMILY_PLUS_MONTHLY_USD',
  'STRIPE_PRICE_V2_FAMILY_PLUS_ANNUAL_CAD',
  'STRIPE_PRICE_V2_FAMILY_PLUS_ANNUAL_USD',
  'STRIPE_PRICE_V2_FOUNDING_FAMILY_ANNUAL_CAD',
  'STRIPE_PRICE_V2_FOUNDING_FAMILY_ANNUAL_USD',
] as const;

export type PlanV2PriceEnvName = (typeof PLAN_V2_PRICE_ENV_NAMES)[number];

/**
 * Family+ Prices. The health report treats these as required only while
 * `FAMILY_PLUS_ENABLED` is the exact bytes `true`. The other six are the rest
 * of that report. `readPlanV2` does not consult this list. Checkout uses
 * `readPricingV2`, which requires the four Family list ids and not these.
 */
const PLAN_V2_FAMILY_PLUS_PRICE_ENV_NAMES: ReadonlySet<PlanV2PriceEnvName> = new Set([
  'STRIPE_PRICE_V2_FAMILY_PLUS_MONTHLY_CAD',
  'STRIPE_PRICE_V2_FAMILY_PLUS_MONTHLY_USD',
  'STRIPE_PRICE_V2_FAMILY_PLUS_ANNUAL_CAD',
  'STRIPE_PRICE_V2_FAMILY_PLUS_ANNUAL_USD',
]);

export interface PlanV2Ready {
  /**
   * True when every required v2 price id is non-blank. The four Family+ ids
   * count only while `FAMILY_PLUS_ENABLED` is exact `true`. The connection
   * string does not decide this.
   */
  ready: boolean;
  /** True when `GLOBAL_CONFIG` or `EDGE_CONFIG` is non-blank. */
  globalConfig: boolean;
  /** Env name → whether that value is non-blank. Never the value itself. */
  prices: Record<PlanV2PriceEnvName, boolean>;
}

export interface PlanV2Marker {
  readonly plan: 'v2';
  readonly surface: PlanV2Surface;
}

const SURFACES: ReadonlySet<string> = new Set(PLAN_V2_SURFACES);

export function planV2ConnectionString(env: EnvBag): string | undefined {
  for (const name of PLAN_V2_CONNECTION_ENVS) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

function familyPlusPricesRequired(env: EnvBag): boolean {
  return paymentEnvEnabled('FAMILY_PLUS_ENABLED', undefined, env);
}

/**
 * Required price env names that are blank. The four Family+ names are
 * required only while `FAMILY_PLUS_ENABLED` is the exact bytes `true`.
 * Presence is a trimmed non-empty value. The values are not returned. A
 * missing connection string is not part of this list; {@link planV2Readiness}
 * reports it as `globalConfig`. `readPlanV2` does not consult this list.
 */
export function planV2Missing(env: EnvBag = process.env): string[] {
  const plus = familyPlusPricesRequired(env);
  const missing: string[] = [];
  for (const name of PLAN_V2_PRICE_ENV_NAMES) {
    if (!plus && PLAN_V2_FAMILY_PLUS_PRICE_ENV_NAMES.has(name)) continue;
    if (!env[name]?.trim()) missing.push(name);
  }
  return missing;
}

/**
 * Whether every price id in the health report is present. Booleans only.
 * `readPlanV2` does not consult this. Checkout consults `pricingV2Readiness`.
 */
export function planV2Readiness(env: EnvBag = process.env): PlanV2Ready {
  const missing = new Set(planV2Missing(env));
  const prices = {} as PlanV2Ready['prices'];
  for (const name of PLAN_V2_PRICE_ENV_NAMES) prices[name] = Boolean(env[name]?.trim());
  return {
    ready: missing.size === 0,
    globalConfig: planV2ConnectionString(env) !== undefined,
    prices,
  };
}

/** JSON `true` or `false` counts. A string `"true"` does not. Null is a missing key. */
export function classifyPlanV2Edge(value: unknown): PlanV2EdgeState {
  if (value === undefined || value === null) return { status: 'missing-key' };
  if (typeof value === 'boolean') return { status: 'read', value };
  return { status: 'not-boolean', valueType: typeof value };
}

export function edgeLabel(edge: PlanV2EdgeState): PlanV2Edge {
  if (edge.status === 'read') return 'read';
  if (edge.status === 'not-boolean') return 'not-boolean';
  return edge.status;
}

/** Trimmed, any case. `false`, `FALSE`, and `false\n` all kill. `true\n` does not arm. */
export function planV2EnvKills(raw: string | undefined): boolean {
  return raw?.trim().toLowerCase() === 'false';
}

export function planV2EnvArms(raw: string | undefined): boolean {
  return raw === 'true';
}

/**
 * Decide the switch. An explicit env kill beats the store. A boolean from the
 * store beats the env fallback. The env fallback arms only while the store is
 * not connected, and only for the exact bytes `true`. Anything else is off.
 * Price ids are not read. Checkout and grants use `readPricingV2`.
 */
export function resolvePlanV2(env: EnvBag, edge: PlanV2EdgeState): PlanV2Read {
  const spec = getFlag(PLAN_V2_EDGE_KEY);
  const raw = env[spec.env];
  const edgeName = edgeLabel(edge);
  if (planV2EnvKills(raw)) return { enabled: false, source: 'env-kill', edge: edgeName };
  if (edge.status === 'read') return { enabled: edge.value, source: 'edge', edge: 'read' };
  if (edge.status === 'absent' && planV2EnvArms(raw)) {
    return { enabled: true, source: 'env', edge: 'absent' };
  }
  return { enabled: false, source: 'default', edge: edgeName };
}

/** The env fallback looks like `true` and is not `true`. Does not change the decision. */
export function planV2EnvInexact(env: EnvBag): boolean {
  const spec = getFlag(PLAN_V2_EDGE_KEY);
  return reportInexactFlagValue(spec, env[spec.env]) !== null;
}

export function isPlanV2Marker(value: unknown): value is PlanV2Marker {
  if (typeof value !== 'object' || value === null) return false;
  const marker = value as { plan?: unknown; surface?: unknown };
  return marker.plan === 'v2' && typeof marker.surface === 'string' && SURFACES.has(marker.surface);
}

/**
 * Off returns `today` unchanged. On returns a marker and no parent-facing copy.
 * The copy, pricing, checkout, and SMS tickets branch on {@link isPlanV2Marker}.
 */
export function planV2Surface<T>(
  surface: PlanV2Surface,
  today: T,
  enabled: boolean,
): T | PlanV2Marker {
  if (!enabled) return today;
  return { plan: 'v2', surface };
}
