/**
 * Client stub. A price is decided on the server.
 */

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

export function resetPricingV2ForTests(): void {}

export async function readPricingV2(): Promise<never> {
  throw new Error('@hale/flags: pricing-v2 is read on the server');
}

export async function pricingV2Enabled(): Promise<never> {
  throw new Error('@hale/flags: pricing-v2 is read on the server');
}

export function reportPricingV2ReadinessAtBoot(): never {
  throw new Error('@hale/flags: pricing-v2 readiness is reported on the server');
}
