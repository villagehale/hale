import { type BillingCurrency, FAMILY_PRICE_DISPLAY, PROMO_PRICE_DISPLAY, isFamilySaleOpen, parseFoundingPromoEndsAt } from '@hale/types';
import { languageTag } from '~/i18n/metadata';
import { type Locale, routing } from '~/i18n/routing';
import { getTranslator } from '~/i18n/server';
import { APP_URL, SITE_URL } from '~/lib/app-url';
import { resolveBlackFridayFromSearch } from '~/lib/promo/black-friday';
import { HALE_SAME_AS } from '~/lib/site/social';

/** Season sale offers stay valid through the Dec 31 join date. */
export const SALE_PRICE_VALID_UNTIL = '2026-12-31';

/**
 * Clock for the offers. Tests pass `now`. A page omits it and the server
 * clock is used. Production ignores `bf` and `bf_now`, the same rule as the page.
 */
export interface SaleOfferClock {
  now?: Date;
  env?: Record<string, string | undefined>;
  search?: Record<string, string | string[] | undefined>;
}

const SALE_ROWS = [
  ['Plus', 'plus', 'CAD'],
  ['Max', 'family', 'CAD'],
  ['Plus', 'plus', 'USD'],
  ['Max', 'family', 'USD'],
] as const;

/**
 * Canada and the US, Plus and Max.
 *
 * While the one-day gate is open, a tier uses the amount the page shows and
 * expires when that offer does. The gate is `resolveBlackFridayFromSearch`,
 * the same one the page consults before `promoSaleLabel`. A tier the gate
 * does not return, and every tier once the gate is closed, stays on the
 * season amount through Dec 31.
 */
export function saleOffers(clock: SaleOfferClock = {}): Array<Record<string, string>> {
  const env = clock.env ?? process.env;
  const now = clock.now ?? new Date();
  if (
    env.HOLIDAY_PROMO_ENABLED === 'true' &&
    isFamilySaleOpen(now, parseFoundingPromoEndsAt(env.PROMO_FOUNDING_ENDS_AT))
  ) {
    return (['CAD', 'USD'] as const).flatMap((currency) => [
      {
        '@type': 'Offer',
        name: 'Family',
        price: String(FAMILY_PRICE_DISPLAY[currency].annualCents / 100),
        priceCurrency: currency,
        url: `${SITE_URL}/pricing`,
      },
      {
        '@type': 'Offer',
        name: 'Family',
        price: String(FAMILY_PRICE_DISPLAY[currency].monthlyCents / 100),
        priceCurrency: currency,
        url: `${SITE_URL}/pricing`,
      },
    ]);
  }
  const live: Record<BillingCurrency, ReturnType<typeof resolveBlackFridayFromSearch>> = {
    CAD: resolveBlackFridayFromSearch({ now, country: 'CA', search: clock.search, env }),
    USD: resolveBlackFridayFromSearch({ now, country: 'US', search: clock.search, env }),
  };
  return SALE_ROWS.map(([name, plan, currency]) => {
    const offer = live[currency];
    const tier = plan === 'plus' ? offer?.plus : offer?.max;
    return {
      '@type': 'Offer',
      name,
      price: String(tier ? tier.sale : PROMO_PRICE_DISPLAY[plan][currency].amount),
      priceCurrency: currency,
      priceValidUntil:
        tier && offer ? new Date(offer.endsAt).toISOString() : SALE_PRICE_VALID_UNTIL,
      url: `${SITE_URL}/pricing`,
    };
  });
}

/**
 * The site-identity JSON-LD for the homepage: the three nodes an answer engine or
 * Google needs to treat Hale as a real, accountable entity rather than an anonymous
 * page — the Organization (who publishes), the WebSite (the canonical property), and
 * the SoftwareApplication (the product itself, with the Canada and US sale Offers).
 * Emitted as one `@graph` so a single script tag carries all three, cross-linked by
 * `@id`. Pure + exported so the shape is unit-tested against these constants rather
 * than eyeballed in the browser. No user input ever reaches it (hard rule #1). The
 * descriptions and `inLanguage` track the language the page is rendered in.
 */
export function siteJsonLd(
  locale: Locale = routing.defaultLocale,
  clock: SaleOfferClock = {},
): Record<string, unknown> {
  const t = getTranslator(locale, 'Jsonld');
  const inLanguage = languageTag(locale);

  // These descriptions are what an answer engine repeats back, so they have to say
  // what the homepage says — a graph that drifts from the page describes a product
  // no visitor sees.
  const organization = {
    '@type': 'Organization',
    '@id': `${SITE_URL}/#organization`,
    name: 'Hale',
    legalName: 'Village Hale Technologies Inc.',
    url: SITE_URL,
    logo: { '@type': 'ImageObject', url: `${SITE_URL}/icon.png` },
    description: t('orgDescription'),
    sameAs: HALE_SAME_AS,
  };

  const website = {
    '@type': 'WebSite',
    '@id': `${SITE_URL}/#website`,
    url: SITE_URL,
    name: 'Hale',
    inLanguage,
    publisher: { '@id': `${SITE_URL}/#organization` },
  };

  const application = {
    '@type': 'SoftwareApplication',
    '@id': `${SITE_URL}/#app`,
    name: 'Hale',
    applicationCategory: 'LifestyleApplication',
    operatingSystem: 'Web, iOS',
    url: APP_URL,
    inLanguage,
    publisher: { '@id': `${SITE_URL}/#organization` },
    description: t('appDescription'),
    offers: saleOffers(clock),
  };

  return {
    '@context': 'https://schema.org',
    '@graph': [organization, website, application],
  };
}

/**
 * AboutPage JSON-LD for /about: the page, about the Organization, with its
 * founders and the countries Hale serves. Pure, no user input.
 */
/** /pricing JSON-LD. Same sale Offers as the homepage, in the page's language. */
export function pricingJsonLd(
  locale: Locale = routing.defaultLocale,
  clock: SaleOfferClock = {},
): Record<string, unknown> {
  const t = getTranslator(locale, 'Jsonld');
  const prefix = locale === routing.defaultLocale ? '' : `/${locale}`;
  return {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'Hale',
    applicationCategory: 'LifestyleApplication',
    operatingSystem: 'Web, iOS',
    url: `${SITE_URL}${prefix}/pricing`,
    inLanguage: languageTag(locale),
    description: t('appDescription'),
    offers: saleOffers(clock),
  };
}

export function aboutJsonLd(locale: Locale = routing.defaultLocale): Record<string, unknown> {
  const t = getTranslator(locale, 'Jsonld');
  const prefix = locale === routing.defaultLocale ? '' : `/${locale}`;
  return {
    '@context': 'https://schema.org',
    '@type': 'AboutPage',
    url: `${SITE_URL}${prefix}/about`,
    inLanguage: languageTag(locale),
    about: {
      '@type': 'Organization',
      '@id': `${SITE_URL}/#organization`,
      name: 'Hale',
      legalName: 'Village Hale Technologies Inc.',
      url: SITE_URL,
      logo: { '@type': 'ImageObject', url: `${SITE_URL}/icon.png` },
      description: t('orgDescription'),
      email: 'aloha@villagehale.com',
      sameAs: HALE_SAME_AS,
      foundingDate: '2026-06-24',
      address: {
        '@type': 'PostalAddress',
        addressLocality: 'Georgetown',
        addressRegion: 'ON',
        addressCountry: 'CA',
      },
      areaServed: [
        { '@type': 'Country', name: 'United States' },
        { '@type': 'Country', name: 'Canada' },
      ],
      founder: [
        { '@type': 'Person', name: 'Barton Dong', jobTitle: 'CEO' },
        {
          '@type': 'Person',
          name: 'Eugene Song',
          jobTitle: 'CTO',
          sameAs: 'https://www.linkedin.com/in/yuhang-eugene-song-53b692172',
        },
      ],
    },
  };
}
