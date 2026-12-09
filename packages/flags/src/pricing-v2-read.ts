/**
 * Request-time pricing_v2 read. There is no store. A refused on is logged
 * once per process, as env names only.
 */

import {
  type EnvBag,
  type PricingV2Read,
  type PricingV2Ready,
  pricingV2EnvInexact,
  pricingV2Missing,
  pricingV2Readiness,
  resolvePricingV2,
} from './pricing-v2.js';

export {
  PRICING_V2_PRICE_ENV_NAMES,
  pricingV2Missing,
  pricingV2Readiness,
  resolvePricingV2,
  type PricingV2PriceEnvName,
  type PricingV2Read,
  type PricingV2Ready,
  type PricingV2Source,
} from './pricing-v2.js';

const noted = new Set<string>();

export function resetPricingV2ForTests(): void {
  noted.clear();
}

function note(code: string): void {
  if (noted.has(code)) return;
  noted.add(code);
  console.warn(`pricing-v2 ${code}`);
}

/** One read. A refusal names the blank env vars and not their values. */
export async function readPricingV2(env: EnvBag = process.env): Promise<PricingV2Read> {
  if (pricingV2EnvInexact(env)) note('env inexact');
  const read = resolvePricingV2(env);
  if (read.source === 'refused' && read.missing && read.missing.length > 0) {
    note(`refused ${read.missing.join(' ')}`);
  }
  return read;
}

/**
 * Boot report. The same log line as a refused read, once per process, so boot
 * and the first refuse do not double-log. Names only. Logged when an id is
 * blank, whether or not the flag is on.
 */
export function reportPricingV2ReadinessAtBoot(env: EnvBag = process.env): PricingV2Ready {
  const ready = pricingV2Readiness(env);
  if (!ready.ready) note(`refused ${pricingV2Missing(env).join(' ')}`);
  return ready;
}

export async function pricingV2Enabled(env: EnvBag = process.env): Promise<boolean> {
  return (await readPricingV2(env)).enabled;
}
