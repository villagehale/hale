import {
  ANALYTICS_DISTINCT_ID_KEY,
  ANALYTICS_SESSION_ID_KEY,
  PRICING_HEADLINE_KEY,
  type PricingHeadline,
  analyticsDistinctId,
  analyticsSessionId,
  pricingHeadline,
} from '@hale/types';

/** The PostHog ids of one sale tap, from a visitor who allows measurement. */
export interface CheckoutIds {
  distinctId: string | null;
  sessionId: string | null;
  /** The pricing headline they were shown, while it is being tested. */
  headline: PricingHeadline | null;
}

/** The fields, for a request body or header and never for an address. */
export function writeCheckoutIds(ids: CheckoutIds): URLSearchParams {
  const fields = new URLSearchParams();
  const distinct = analyticsDistinctId(ids.distinctId);
  if (!distinct) return fields;
  fields.set(ANALYTICS_DISTINCT_ID_KEY, distinct);
  const session = analyticsSessionId(ids.sessionId);
  if (session) fields.set(ANALYTICS_SESSION_ID_KEY, session);
  if (ids.headline) fields.set(PRICING_HEADLINE_KEY, ids.headline);
  return fields;
}

/** What a tap sent, checked again: the request is the visitor's. Null without a distinct id. */
export function readCheckoutIds(fields: URLSearchParams): CheckoutIds | null {
  const distinctId = analyticsDistinctId(fields.get(ANALYTICS_DISTINCT_ID_KEY));
  if (!distinctId) return null;
  return {
    distinctId,
    sessionId: analyticsSessionId(fields.get(ANALYTICS_SESSION_ID_KEY)),
    headline: pricingHeadline(fields.get(PRICING_HEADLINE_KEY)),
  };
}
