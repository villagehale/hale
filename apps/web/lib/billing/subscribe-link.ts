import { appBaseUrl } from '~/lib/cron/email-compliance';
import { familyMayUseFoundingCheckout, newVisitorFoundingAllowed } from './promo-access';
import { joinHref, settingsFoundingHref } from './founding-href';

/**
 * When a parent asks to subscribe, upgrade, or pay. The URL is the live
 * founding checkout or the join page, built from those path helpers and the
 * app origin. A closed promo has no URL: paid plans open on this date.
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
  const origin = (input.origin ?? appBaseUrl()).replace(/\/$/, '');
  const path = founding ? settingsFoundingHref({}) : joinHref();
  return { kind: 'link', url: `${origin}${path}` };
}

/** What the coach sees. The URL stays out of the prompt; the tool appends it. */
export function subscribeFact(
  input: Parameters<typeof subscribeOffer>[0],
): { checkout: 'live' } | { paidPlansOpen: typeof PAID_PLANS_OPEN_ON } {
  const offer = subscribeOffer(input);
  return offer.kind === 'link' ? { checkout: 'live' } : { paidPlansOpen: offer.on };
}
