import type { Metadata } from 'next';
import { Jan1Pricing } from '~/components/jan1/pages';
import { RedesignPricing } from '~/components/redesign/pricing';
import { assertLocale } from '~/i18n/known-locale';
import { absolutePageUrl, buildAlternates, ogLocale } from '~/i18n/metadata';
import type { Locale } from '~/i18n/routing';
import { getTranslator } from '~/i18n/server';
import { checkoutWasCancelled } from '~/lib/billing/checkout-success';
import { PAID_PLANS_LINE } from '~/lib/billing/plain-price';
import { sitePriceSurface } from '~/lib/billing/site-price-surface';
import { visitorCheckoutCurrency } from '~/lib/billing/visitor-currency';
import { siteJan1RedesignEnabled } from '~/lib/flags/jan1-redesign';
import { openSitePlanV2 } from '~/lib/flags/plan-v2';
import { intakePrefill } from '~/lib/intake-prefill';
import { pageSource } from '~/lib/page-source';
import {
  requestBlackFridayOffer,
  requestHolidayPromo,
  requestPricingHeadline,
} from '~/lib/promo/server';
import { shareCardImage, shareQueryForRequest } from '~/lib/site/share-cards';
import { pricingJsonLd } from '~/lib/site/structured-data';
import { readSmsNumber } from '~/lib/text-entry';

interface PageProps {
  params: Promise<{ locale: Locale }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

/** Request-time promo flag + cutoff; see the homepage note. */
export const dynamic = 'force-dynamic';

export async function generateMetadata({ params, searchParams }: PageProps): Promise<Metadata> {
  const { locale } = await params;
  assertLocale(locale);
  const t = getTranslator(locale, 'Pricing');
  const plan = await openSitePlanV2();
  const title = plan.hold('site-meta', t('metaTitle'));
  const description = plan.hold('site-copy', t('metaDescription'));
  const share = plan.hold('site-og', t('metaDescription'));
  const image = shareCardImage('pricing', await shareQueryForRequest(locale, await searchParams));
  return {
    title,
    description,
    alternates: buildAlternates(locale, '/pricing'),
    openGraph: {
      type: 'website',
      title,
      description: share,
      url: absolutePageUrl(locale, '/pricing'),
      siteName: 'Hale',
      locale: ogLocale(locale),
      images: [image],
    },
    twitter: { card: 'summary_large_image', title, description: share, images: [image] },
  };
}

export default async function PricingPage({ params, searchParams }: PageProps) {
  const { locale } = await params;
  assertLocale(locale);
  const plan = await openSitePlanV2();
  const priceSurface = plan.hold('pricing', sitePriceSurface());
  const paidPlansLine = plan.hold('checkout-skus', PAID_PLANS_LINE);
  const checkoutCurrency = await visitorCheckoutCurrency();
  const currency = checkoutCurrency ?? 'CAD';
  const search = (await searchParams) ?? {};
  const jsonLd = plan.hold('site-json-ld', pricingJsonLd(locale, { search }));
  return (
    <>
      <script
        type="application/ld+json"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: JSON-LD is a serialized in-repo data object (no user input).
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      {siteJan1RedesignEnabled() ? (
        <Jan1Pricing
          locale={locale}
          smsNumber={readSmsNumber(process.env.NEXT_PUBLIC_HALE_SMS_NUMBER)}
          prefill={intakePrefill(locale)}
          source={await pageSource(searchParams)}
          currency={currency}
        />
      ) : (
        <RedesignPricing
          regionBlocked={checkoutCurrency === null}
          noChargeLine={
            checkoutWasCancelled(search) ? getTranslator(locale, 'Pricing')('noCharge') : null
          }
          locale={locale}
          smsNumber={readSmsNumber(process.env.NEXT_PUBLIC_HALE_SMS_NUMBER)}
          prefill={intakePrefill(locale)}
          source={await pageSource(searchParams)}
          promo={await requestHolidayPromo(locale, searchParams)}
          blackFriday={await requestBlackFridayOffer(locale, searchParams)}
          priceSurface={priceSurface}
          paidPlansLine={paidPlansLine}
          currency={currency}
          headlineTest={await requestPricingHeadline()}
        />
      )}
    </>
  );
}
