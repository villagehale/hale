/**
 * The /pricing headline test: the PostHog flag that runs it. Off or missing, the page keeps
 * its own headline and nothing here is written anywhere.
 */
export const PRICING_HEADLINE_FLAG = 'exp-pricing-headline-holiday-2026';

export const PRICING_HEADLINES = ['control', 'mental_load'] as const;

/** `control` is the sale headline the page has without the test. */
export type PricingHeadline = (typeof PRICING_HEADLINES)[number];

/**
 * Stripe session metadata key and checkout request field for the headline this visitor was
 * shown. Written beside the distinct id, never without it.
 */
export const PRICING_HEADLINE_KEY = 'pricing_headline';

/** The event property PostHog reads a flag's variant from. */
export const PRICING_HEADLINE_PROPERTY = `$feature/${PRICING_HEADLINE_FLAG}`;

export function pricingHeadline(value: unknown): PricingHeadline | null {
  return PRICING_HEADLINES.find((headline) => headline === value) ?? null;
}
