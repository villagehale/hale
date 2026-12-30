import type { Metadata } from 'next';
import { HomepagePricingClick } from '~/components/homepage-pricing-click';
import { Jan1Home } from '~/components/jan1/pages';
import { RedesignHome } from '~/components/redesign/home';
import { assertLocale } from '~/i18n/known-locale';
import type { Locale } from '~/i18n/routing';
import { homepagePricingClick } from '~/lib/analytics/homepage-pricing-click-env';
import { PAID_PLANS_LINE } from '~/lib/billing/plain-price';
import { sitePriceSurface } from '~/lib/billing/site-price-surface';
import { visitorCurrency } from '~/lib/billing/visitor-currency';
import { siteJan1RedesignEnabled } from '~/lib/flags/jan1-redesign';
import { holdSiteMetadata, openSitePlanV2 } from '~/lib/flags/plan-v2';
import { intakePrefill } from '~/lib/intake-prefill';
import { pageSource } from '~/lib/page-source';
import { requestBlackFridayOffer, requestHolidayPromo } from '~/lib/promo/server';
import { homeMetadata } from '~/lib/site/home-meta';
import { HERO_SUB } from '~/lib/site/narrative';
import { shareQueryForRequest } from '~/lib/site/share-cards';
import { siteJsonLd } from '~/lib/site/structured-data';
import { readSmsNumber } from '~/lib/text-entry';

/**
 * villagehale.com. One landing, in every language — the redesigned shore.
 * With no number provisioned the page degrades to email rather than rendering a
 * dead `sms:` link, so the read has to happen here and be handed down. The
 * page re-emits the layout's metadata so a review query can change the share image.
 *
 * Dynamic so HOLIDAY_PROMO_ENABLED and the exclusive founding cutoff are read
 * at request time (the locale layout is otherwise statically generated).
 */
export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
  searchParams,
}: {
  params: Promise<{ locale: Locale }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}): Promise<Metadata> {
  const { locale } = await params;
  assertLocale(locale);
  // The layout cannot see the review query. This replaces its preview image
  // so ?promo_phase=holiday on the homepage is the card the HTML advertises.
  const plan = await openSitePlanV2();
  return holdSiteMetadata(
    plan,
    homeMetadata(locale, await shareQueryForRequest(locale, await searchParams)),
  );
}

export default async function LandingPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: Locale }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { locale } = await params;
  assertLocale(locale);
  const search = await searchParams;
  const smsNumber = readSmsNumber(process.env.NEXT_PUBLIC_HALE_SMS_NUMBER);
  const source = await pageSource(searchParams);
  const promo = await requestHolidayPromo(locale, searchParams);
  const blackFriday = await requestBlackFridayOffer(locale, searchParams);
  const plan = await openSitePlanV2();
  const priceSurface = plan.hold('pricing', sitePriceSurface());
  const paidPlansLine = plan.hold('checkout-skus', PAID_PLANS_LINE);
  const heroSub = plan.hold('site-og', HERO_SUB);
  const jsonLd = plan.hold('site-json-ld', siteJsonLd(locale, { search }));
  const currency = await visitorCurrency();
  const pricingClick = homepagePricingClick();
  return (
    <>
      <script
        type="application/ld+json"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: JSON-LD is a serialized in-repo data object (no user input).
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      {siteJan1RedesignEnabled() ? (
        <Jan1Home
          locale={locale}
          smsNumber={smsNumber}
          prefill={intakePrefill(locale)}
          source={source}
          currency={currency}
        />
      ) : (
        <RedesignHome
          locale={locale}
          smsNumber={smsNumber}
          prefill={intakePrefill(locale)}
          source={source}
          promo={promo}
          blackFriday={blackFriday}
          priceSurface={priceSurface}
          paidPlansLine={paidPlansLine}
          heroSub={heroSub}
          currency={currency}
        />
      )}
      {pricingClick ? <HomepagePricingClick sendTo={pricingClick.sendTo} /> : null}
    </>
  );
}
