import {
  BLACK_FRIDAY_PRICE_DISPLAY,
  CHECKOUT_REGION_UNSUPPORTED_MESSAGE,
  FOUNDING_PROMO_STARTS_AT,
  currencyFromIpCountry,
  promoPhaseAt,
  resolveBlackFridayNow,
  serverCheckoutCurrency,
} from '@hale/types';
import type { Metadata } from 'next';
import { cookies, headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { FoundingCheckout } from '~/components/billing/founding-checkout';
import { PortalHeading } from '~/components/portal/heading';
import styles from '~/components/portal/portal.module.css';
import { attributionFromRequest } from '~/lib/billing/attribution';
import { checkoutServerCurrencyEnabled, holidayPromoEnabled } from '~/lib/billing/flags';
import { familySaleCheckoutOpen } from '~/lib/billing/family-sale';
import { foundingWindowOpen, isPromoAnnualSku, resolveCheckoutPrice } from '~/lib/billing/prices';
import { familyMayUseFoundingCheckout } from '~/lib/billing/promo-access';
import { loadFamilyBasics } from '~/lib/dashboard/queries';
import { currentFamilyId } from '~/lib/family';
import { MARKETING_SITE_URL } from '~/lib/legal-links';

export const metadata: Metadata = { title: 'Checkout' };

/**
 * The price confirmation before Stripe, for a family that already texts Hale.
 * The authed layout + Edge middleware keep it behind the phone sign-in door.
 * This is only a review surface: opening it never creates a Checkout Session.
 */
export default async function FoundingCheckoutPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const h = await headers();
  const params = await searchParams;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (typeof value === 'string') query.set(key, value);
  }
  const attribution = attributionFromRequest({
    cookieHeader: (await cookies()).toString(),
    search: query,
  });
  const now = resolveBlackFridayNow({
    now: new Date(),
    env: process.env,
    bf: typeof params.bf === 'string' ? params.bf : null,
    bfNow: typeof params.bf_now === 'string' ? params.bf_now : null,
  });
  const checkoutSearch = new URLSearchParams();
  if (process.env.VERCEL_ENV !== 'production') {
    if (typeof params.bf === 'string' && params.bf.trim() === '1') checkoutSearch.set('bf', '1');
    if (typeof params.bf_now === 'string' && params.bf_now.trim()) {
      checkoutSearch.set('bf_now', params.bf_now.trim());
    }
  }
  const currency = checkoutServerCurrencyEnabled()
    ? serverCheckoutCurrency(h.get('x-vercel-ip-country'))
    : currencyFromIpCountry(h.get('x-vercel-ip-country'));
  const familyId = await currentFamilyId();
  const basics = await loadFamilyBasics();
  if (basics.planTier !== 'free') {
    return (
      <>
        <PortalHeading
          back
          title="Your family has a paid plan"
          lede="There’s no need to subscribe twice."
        />
        <div className={styles.one}>
          <section className={styles.card}>
            <h2>You’re already covered.</h2>
            <p className={styles.text}>
              For a billing question, email{' '}
              <a href="mailto:aloha@villagehale.com">aloha@villagehale.com</a>.
            </p>
          </section>
        </div>
      </>
    );
  }
  const open =
    now.getTime() >= new Date(FOUNDING_PROMO_STARTS_AT).getTime() && foundingWindowOpen(now);
  if (!open) {
    if (holidayPromoEnabled() && familySaleCheckoutOpen(now)) redirect('/settings/plan');
    return (
      <>
        <PortalHeading back title="The holiday sale has ended" lede="You haven’t been charged." />
        <div className={styles.one}>
          <section className={styles.card}>
            <h2>You can still use Hale.</h2>
            <p className={styles.text}>
              See the current plans at <a href={`${MARKETING_SITE_URL}/pricing`}>Hale pricing</a>.
            </p>
          </section>
        </div>
      </>
    );
  }
  if (!familyMayUseFoundingCheckout(familyId, now)) {
    notFound();
  }
  if (!currency) {
    return (
      <div className={styles.one}>
        <section className={styles.card}>
          <p className={styles.text}>{CHECKOUT_REGION_UNSUPPORTED_MESSAGE}</p>
        </section>
      </div>
    );
  }
  const stripeReady = Boolean(process.env.STRIPE_SECRET_KEY && process.env.APP_URL);
  const plus = resolveCheckoutPrice({
    currency,
    period: 'annual',
    now,
    preview: !holidayPromoEnabled(),
    tier: 'plus',
  });
  const max = resolveCheckoutPrice({
    currency,
    period: 'annual',
    now,
    preview: !holidayPromoEnabled(),
    tier: 'family',
  });
  const plusReady =
    stripeReady &&
    plus.status === 'selected' &&
    isPromoAnnualSku(plus.price.sku) &&
    plus.price.currency === currency;
  const maxReady =
    stripeReady &&
    max.status === 'selected' &&
    isPromoAnnualSku(max.price.sku) &&
    max.price.currency === currency;
  return (
    <div className={styles.one}>
      <FoundingCheckout
        currency={currency}
        phase={promoPhaseAt(now)}
        ready={plusReady}
        attribution={attribution}
        cancelled={params.checkout === 'cancelled'}
        tier="plus"
        annualAmount={
          plus.status === 'selected' && plus.price.sku === 'bf_plus_annual'
            ? BLACK_FRIDAY_PRICE_DISPLAY.plus[currency].amount
            : undefined
        }
        todayOnly={plus.status === 'selected' && plus.price.sku === 'bf_plus_annual'}
        checkoutSearch={checkoutSearch.toString()}
      />
      <FoundingCheckout
        currency={currency}
        phase={promoPhaseAt(now)}
        ready={maxReady}
        attribution={attribution}
        cancelled={params.checkout === 'cancelled'}
        tier="family"
        annualAmount={
          max.status === 'selected' && max.price.sku === 'bf_max_annual'
            ? BLACK_FRIDAY_PRICE_DISPLAY.family[currency].amount
            : undefined
        }
        todayOnly={max.status === 'selected' && max.price.sku === 'bf_max_annual'}
        checkoutSearch={checkoutSearch.toString()}
      />
    </div>
  );
}
