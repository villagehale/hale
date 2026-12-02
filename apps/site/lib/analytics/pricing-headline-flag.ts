import { PRICING_HEADLINE_FLAG, type PricingHeadline, pricingHeadline } from '@hale/types';
import { posthogWebEnabled } from './flags';
import { posthogIngestHost } from './posthog-proxy';

/** The request header the middleware hands the page its headline in. */
export const PRICING_HEADLINE_HEADER = 'x-hale-pricing-headline';

/** The visitor waits for this answer, so a slow one is no answer. */
const FLAG_TIMEOUT_MS = 300;

/** Preview and local review: `?pricing_headline=control` or `mental_load`. */
export const PRICING_HEADLINE_PARAM = 'pricing_headline';

/** Preview and local development only. Production never honors the query. */
export function pricingHeadlineOverrideActive(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.VERCEL_ENV !== 'production';
}

/** `control` or `mental_load`. Anything else is ignored. */
export function parsePricingHeadlineOverride(
  raw: string | null | undefined,
): PricingHeadline | null {
  return pricingHeadline(raw);
}

/**
 * The headline for one visit of /pricing. PostHog picks it, so the split, the start and the
 * kill switch are the flag's. Asked on the server: most visitors land on /pricing, and a
 * headline asked for in the browser would change after they had read the other one. Asked in
 * the middleware: a page that waits on the network while it is drawn fails to hydrate on one
 * load in seven.
 *
 * It is a coin toss. The id is made here for this request and goes nowhere else, and nothing
 * of the visitor is sent. Null is the page as it is without the test: the flag is off or
 * missing, the variant is not one of ours, or there was no answer in time.
 */
export async function drawPricingHeadline(
  fetchImpl: typeof fetch = fetch,
): Promise<PricingHeadline | null> {
  const key = process.env.NEXT_PUBLIC_POSTHOG_KEY;
  if (!key || !posthogWebEnabled()) return null;
  try {
    const res = await fetchImpl(`${posthogIngestHost()}/flags/?v=2`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        api_key: key,
        distinct_id: crypto.randomUUID(),
        flag_keys_to_evaluate: [PRICING_HEADLINE_FLAG],
        geoip_disable: true,
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(FLAG_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`status ${res.status}`);
    const body = (await res.json()) as { flags?: Record<string, { variant?: unknown }> };
    return pricingHeadline(body.flags?.[PRICING_HEADLINE_FLAG]?.variant);
  } catch (err) {
    console.warn(
      {
        event: 'pricing_headline_no_answer',
        reason: err instanceof Error ? err.message : 'unknown',
      },
      'pricing headline',
    );
    return null;
  }
}
