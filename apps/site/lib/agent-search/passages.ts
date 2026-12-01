import type { BillingCurrency } from '@hale/types';
import { tx } from '~/components/redesign/tx';
import { localeHref } from '~/i18n/navigation';
import type { Locale } from '~/i18n/routing';
import { getTranslator } from '~/i18n/server';
import { SITE_URL } from '~/lib/app-url';
import {
  PAID_PLANS_LINE,
  maxAnnualLabel,
  orAnnualLabel,
  paidPlansYearlyAnswer,
  plusAnnualLabel,
  plusMonthlyLabel,
  plusPriceSentence,
} from '~/lib/billing/plain-price';
import { sitePriceSurface } from '~/lib/billing/site-price-surface';
import { FAQ } from '~/lib/faq';
import {
  blackFridayRefundLine,
  blackFridayRenewalCopy,
  resolveBlackFridayOffer,
} from '~/lib/promo/black-friday';
import { resolveHolidayPromo } from '~/lib/promo/holiday';
import { holidayPricingLede, promoPriceLabel } from '~/lib/promo/promo-copy';

/**
 * VIL-827 · what this site's public pages say, for an agent that asks instead of scraping.
 * Every word is one a page already shows, and a price comes from the functions /pricing
 * renders with, on the same clock, so neither can go stale apart from the site. The
 * passages are a fixed list: no page that takes a session, a phone or a card is in it.
 */
export interface Passage {
  /** The page that shows these words. */
  url: string;
  title: string;
  text: string;
}

export interface SiteClock {
  now: Date;
  env: Record<string, string | undefined>;
}

const PLACES: readonly { country: 'CA' | 'US'; currency: BillingCurrency }[] = [
  { country: 'CA', currency: 'CAD' },
  { country: 'US', currency: 'USD' },
];

const COST_QUESTION_ID = 'what-do-paid-plans-cost';

/** The terms page's own title and description. It is the only page whose words are not data. */
const TERMS = {
  title: 'Terms of Service · Hale',
  text: 'The terms that govern your use of Hale — what Hale is, who can use it, the approval model, and the limits of the service.',
};

function pageUrl(locale: Locale, path: string): string {
  return `${SITE_URL}${localeHref(locale, path)}`;
}

/** /pricing's sentence and its two tier prices for one country, as that page picks them. */
function pricing(locale: Locale, { now, env }: SiteClock, place: (typeof PLACES)[number]): string {
  const { country, currency } = place;
  const promo = resolveHolidayPromo({ now, country, env });
  const oneDay = resolveBlackFridayOffer({ now, country, env });
  const list = sitePriceSurface(now, env) === 'list';
  const yearlyOnly = locale !== 'en';
  const plusSale = oneDay?.plus ?? promo?.plus ?? null;
  const maxSale = oneDay?.max ?? promo?.max ?? null;
  const sentence = oneDay
    ? `${blackFridayRenewalCopy(locale, oneDay.plus?.saleLabel ?? null, oneDay.max?.saleLabel ?? null)} ${blackFridayRefundLine(locale)}`
    : promo
      ? holidayPricingLede(locale, promo.plus.saleLabel, promo.max.saleLabel)
      : tx(
          locale,
          yearlyOnly
            ? paidPlansYearlyAnswer(currency)
            : list
              ? plusPriceSentence(currency)
              : PAID_PLANS_LINE,
        );
  const plus = plusSale
    ? promoPriceLabel(locale, plusSale.saleLabel)
    : yearlyOnly
      ? tx(locale, plusAnnualLabel(currency))
      : `${plusMonthlyLabel(currency)} ${orAnnualLabel(currency)}`;
  const max = maxSale
    ? promoPriceLabel(locale, maxSale.saleLabel)
    : tx(locale, maxAnnualLabel(currency));
  return `${sentence}\n\n- Plus: ${plus}\n- Max: ${max}`;
}

/** The FAQ page's own answer. Its cost answer is the sentence that page swaps in, per country. */
function faqAnswer(locale: Locale, { now, env }: SiteClock, id: string, answer: string): string {
  if (id !== COST_QUESTION_ID) return tx(locale, answer);
  const countryName = new Intl.DisplayNames([locale], { type: 'region' });
  return PLACES.map(({ country, currency }) => {
    const promo = locale === 'en' ? resolveHolidayPromo({ now, country, env }) : null;
    return `- ${countryName.of(country)}: ${tx(locale, paidPlansYearlyAnswer(currency, promo))}`;
  }).join('\n');
}

export function sitePassages(locale: Locale, clock: SiteClock): Passage[] {
  const title = getTranslator(locale, 'Pricing')('metaTitle');
  const countryName = new Intl.DisplayNames([locale], { type: 'region' });
  return [
    ...PLACES.map((place) => ({
      url: pageUrl(locale, '/pricing'),
      title: `${title} (${countryName.of(place.country)})`,
      text: pricing(locale, clock, place),
    })),
    ...FAQ.map(({ id, question, answer }) => ({
      url: `${pageUrl(locale, '/faq')}#${id}`,
      title: tx(locale, question),
      text: faqAnswer(locale, clock, id, answer),
    })),
    ...(['About', 'Contact'] as const).map((page) => {
      const t = getTranslator(locale, page);
      return {
        url: pageUrl(locale, `/${page.toLowerCase()}`),
        title: t('metaTitle'),
        text: t('metaDescription'),
      };
    }),
    { url: pageUrl(locale, '/terms'), ...TERMS },
  ];
}
