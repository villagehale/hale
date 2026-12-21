import { appBaseUrl } from '~/lib/cron/email-compliance';
import { joinHref } from './founding-href';
import { familyMayUseFoundingCheckout, newVisitorFoundingAllowed } from './promo-access';

const APP_HOST = 'app.villagehale.com';

/**
 * The host a parent can open. villagehale.com/join is a 404; the app host
 * serves /join. A host that is already the app is left as it is.
 */
export function subscribeAppOrigin(origin: string): string {
  const trimmed = origin.replace(/\/$/, '');
  try {
    const url = new URL(trimmed);
    if (url.hostname === 'villagehale.com' || url.hostname === 'www.villagehale.com') {
      url.hostname = APP_HOST;
      url.protocol = 'https:';
      return url.origin;
    }
    return url.origin;
  } catch {
    return trimmed;
  }
}

/**
 * When a parent asks to subscribe, upgrade, or pay. The URL is the live
 * join page on the app host. The page redirects a signed-in family to
 * checkout. A closed promo has no URL: paid plans open on this date.
 */
export const PAID_PLANS_OPEN_ON = '2027-01-01';

export type SubscribeOffer =
  | { kind: 'link'; url: string }
  | { kind: 'opens'; on: typeof PAID_PLANS_OPEN_ON };

export function subscribeOffer(input: {
  familyId: string;
  now: Date;
  env?: Record<string, string | undefined>;
  /** Absolute app origin. Defaults to appBaseUrl(). */
  origin?: string;
}): SubscribeOffer {
  const env = input.env ?? process.env;
  const founding = familyMayUseFoundingCheckout(input.familyId, input.now, env);
  const visitor = newVisitorFoundingAllowed(input.now, null, env);
  if (!founding && !visitor) return { kind: 'opens', on: PAID_PLANS_OPEN_ON };
  const origin = subscribeAppOrigin(input.origin ?? appBaseUrl());
  return { kind: 'link', url: `${origin}${joinHref()}` };
}

/** What the coach sees. The URL stays out of the prompt; the tool appends it. */
export function subscribeFact(
  input: Parameters<typeof subscribeOffer>[0],
): { checkout: 'live' } | { paidPlansOpen: typeof PAID_PLANS_OPEN_ON } {
  const offer = subscribeOffer(input);
  return offer.kind === 'link' ? { checkout: 'live' } : { paidPlansOpen: offer.on };
}
