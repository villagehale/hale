import { GOOGLE_ADS_ID } from './google-ads';

const SEND_TO = new RegExp(`^${GOOGLE_ADS_ID}/[\\w-]+$`);

let saidNotConfigured = false;

/**
 * The homepage's server read, per request. Null is off. A null `sendTo` is on for PostHog
 * and Meta only: no label, one of another account, or the Purchase label, which would
 * count a tap as a sale. One log line names it.
 */
export function homepagePricingClick(
  env: Record<string, string | undefined> = process.env,
): { sendTo: string | null } | null {
  if (env.HOMEPAGE_PRICING_CLICK_EVENT_ENABLED !== 'true') return null;
  const label = env.NEXT_PUBLIC_GOOGLE_ADS_PRICING_CLICK_SEND_TO?.trim() ?? '';
  const purchase = env.NEXT_PUBLIC_GOOGLE_ADS_CONVERSION_SEND_TO?.trim();
  if (SEND_TO.test(label) && label !== purchase) return { sendTo: label };
  if (!saidNotConfigured) {
    saidNotConfigured = true;
    console.warn(
      '[homepage-pricing-click] google not_configured: NEXT_PUBLIC_GOOGLE_ADS_PRICING_CLICK_SEND_TO holds no label of its own',
    );
  }
  return { sendTo: null };
}
