import {
  BLACK_FRIDAY_PRICE_DISPLAY,
  type BillingCurrency,
  PROMO_PRICE_DISPLAY,
  type PromoPhase,
  currencyFromIpCountry,
} from '@hale/types';
import { headers } from 'next/headers';
import { connection } from 'next/server';
import { tx } from '~/components/redesign/tx';
import { H1 } from '~/lib/site/narrative';
import type { Locale } from '~/i18n/routing';
import { getTranslator } from '~/i18n/server';
import { SITE_URL } from '~/lib/app-url';
import {
  blackFridayCheckoutQuery,
  homeShareOneDay,
  homeShareOneDayCopy,
} from '~/lib/promo/black-friday';
import {
  type HolidayPromo,
  type PromoOverrides,
  buildHolidayPromo,
  promoOverrides,
  promoPhase,
  resolveHolidayPromo,
} from '~/lib/promo/holiday';
import { promoPriceLabel, promoSaleLabel } from '~/lib/promo/promo-copy';
import { SHARE_SEARCH_HEADER } from '~/lib/site/share-search-header';

/**
 * Style D share cards. The image URL is the cache key: version, locale, sale
 * phase, currency, and whether the offer is on. Twitter refetches when any of
 * those change, including the Dec 1 phase switch, without a new deploy.
 *
 * The phase, the offer, and the prices come from the same helpers the holiday
 * banner uses. A page passes the request clock and the review query
 * (`?promo_phase=holiday` on Preview). The image route paints whatever the URL
 * says, so a crawler that saved the URL gets that card.
 */
/**
 * Cache key for the painted PNG. /og caches for a day. v=d8 was hero B
 * with C$ on the season home prices. v=d9 is that card in a plain "$".
 * v=d10 follows the live gate: Cyber Monday through Dec 1 03:00 ET, then
 * Holiday, with a plain "$" and no C$ / CAD / USD prefix.
 */
export const SHARE_CARD_VERSION = 'd10';
export const SHARE_CARD_SIZE = { width: 1200, height: 630 } as const;

export const SHARE_CARD_IDS = [
  'home',
  'pricing',
  'faq',
  'about',
  'activities',
  'answers',
  'contact',
  'privacy',
  'terms',
  'not-found',
  'text',
  'checkout',
] as const;

export type ShareCardId = (typeof SHARE_CARD_IDS)[number];

export function isShareCardId(value: string): value is ShareCardId {
  return (SHARE_CARD_IDS as readonly string[]).includes(value);
}

export interface ShareCardQuery {
  locale: Locale;
  phase: PromoPhase;
  currency: BillingCurrency;
  /** The holiday offer is on, so the card paints the sale name and both yearly prices. */
  offer: boolean;
  /** Checkout only. The paid confirmation heading, otherwise the unpaid one. */
  paid: boolean;
  /**
   * True while the one-day gate is open and both price ids for this currency
   * exist. The home and pricing image URLs add `bf24=1` for that request
   * and omit it again when the gate closes. The gate, not `phase`, decides:
   * `phase` flips to holiday at midnight Toronto, three hours before the gate.
   */
  bf24?: boolean;
  /** Non-production `bf` / `bf_now`, forwarded on the home and pricing image URLs. */
  bfForward?: string;
}

export type ShareSearch = { [key: string]: string | string[] | undefined } | undefined;

type Env = Record<string, string | undefined>;

export function shareCardQueryFrom(input: {
  locale: Locale;
  now?: Date;
  search?: ShareSearch;
  country?: string | null;
  env?: Env;
  paid?: boolean;
}): ShareCardQuery {
  const now = input.now ?? new Date();
  const env = input.env ?? process.env;
  const overrides: PromoOverrides = promoOverrides(input.search, env);
  const country = overrides.country ?? input.country;
  const promo = resolveHolidayPromo({ now, country, overrides, env });
  const currency = promo?.currency ?? currencyFromIpCountry(country);
  const phase = promo?.phase ?? overrides.phase ?? promoPhase(now);
  const bf = searchValue(input.search?.bf);
  const bfNow = searchValue(input.search?.bf_now);
  const oneDay =
    promo !== null ? homeShareOneDay({ now, currency, env, bf, bfNow }) : null;
  return {
    locale: input.locale,
    phase,
    currency,
    offer: promo !== null,
    paid: input.paid === true,
    bf24: oneDay !== null,
    bfForward: blackFridayCheckoutQuery({ env, bf, bfNow }),
  };
}

function searchValue(value: string | string[] | undefined): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? null;
}

/** Clock, flag, and country, with no review query. Tests and the bare image URL use this. */
export function defaultShareQuery(
  locale: Locale,
  now = new Date(),
  env: Env = process.env,
): ShareCardQuery {
  return shareCardQueryFrom({ locale, now, env });
}

/** The middleware stamps the raw query. The 404 layout metadata reads it back. */
export function searchFromShareHeader(raw: string | null): ShareSearch {
  if (!raw) return undefined;
  const params = new URLSearchParams(raw.startsWith('?') ? raw.slice(1) : raw);
  const search: Record<string, string | string[] | undefined> = {};
  for (const key of new Set(params.keys())) {
    const values = params.getAll(key);
    search[key] = values.length > 1 ? values : values[0];
  }
  return search;
}

/**
 * Request-time query. `connection()` keeps the phase off the build clock, so
 * the Dec 1 switch happens on the next request. Outside a request (unit tests,
 * the local render script) the clock and the process env still decide.
 *
 * A page passes `searchParams` when Next gives them to it. The 404 does not
 * (it is metadata on the layout), so the query comes from the header the
 * middleware stamps onto the same request.
 */
export async function shareQueryForRequest(
  locale: Locale,
  search?: ShareSearch,
  paid = false,
): Promise<ShareCardQuery> {
  try {
    await connection();
  } catch {
    // No request store.
  }
  let country: string | null = null;
  let resolved = search;
  try {
    const headerStore = await headers();
    country = headerStore.get('x-vercel-ip-country');
    if (!resolved) resolved = searchFromShareHeader(headerStore.get(SHARE_SEARCH_HEADER));
  } catch {
    country = null;
  }
  return shareCardQueryFrom({ locale, search: resolved, country, paid });
}

export function shareCardQueryFromUrl(
  url: URL,
  now = new Date(),
  env: Env = process.env,
): ShareCardQuery {
  const localeRaw = url.searchParams.get('locale');
  const locale: Locale = localeRaw === 'fr' || localeRaw === 'zh' ? localeRaw : 'en';
  const fallback = defaultShareQuery(locale, now, env);
  const phaseRaw = url.searchParams.get('phase');
  const ccRaw = url.searchParams.get('cc');
  const offerRaw = url.searchParams.get('offer');
  const paidRaw = url.searchParams.get('paid');
  const phase = phaseRaw === 'holiday' || phaseRaw === 'black_friday' ? phaseRaw : fallback.phase;
  const currency = ccRaw === 'USD' || ccRaw === 'CAD' ? ccRaw : fallback.currency;
  const offer = offerRaw === '1' ? true : offerRaw === '0' ? false : fallback.offer;
  const bf = url.searchParams.get('bf');
  const bfNow = url.searchParams.get('bf_now');
  const oneDay = offer ? homeShareOneDay({ now, currency, env, bf, bfNow }) : null;
  return {
    locale,
    phase,
    currency,
    offer,
    paid: paidRaw === '1' ? true : paidRaw === '0' ? false : fallback.paid,
    bf24: oneDay !== null,
    bfForward: blackFridayCheckoutQuery({ env, bf, bfNow }),
  };
}

/**
 * Site price cards print a bare "$" for both currencies. A share card has no
 * other currency cue, so CAD is C$ and USD stays that same bare "$".
 */
export function sharePriceLabel(currency: BillingCurrency, label: string): string {
  if (currency === 'CAD' && label.startsWith('$')) return `C${label}`;
  return label;
}

export function shareCardQueryString(query: ShareCardQuery): string {
  return [
    `v=${SHARE_CARD_VERSION}`,
    `locale=${query.locale}`,
    `phase=${query.phase}`,
    `cc=${query.currency}`,
    `offer=${query.offer ? '1' : '0'}`,
    `paid=${query.paid ? '1' : '0'}`,
  ].join('&');
}

export function shareCardUrl(id: string, query: ShareCardQuery = defaultShareQuery('en')): string {
  const base = `${SITE_URL}/og/${id}?${shareCardQueryString(query)}`;
  // Home and pricing change while the one-day gate is open. `bf24` is the
  // cache bump. Every other card, and these two outside the gate, stay on
  // the query string above.
  if (id !== 'home' && id !== 'pricing') return base;
  const extra = [query.bf24 ? 'bf24=1' : null, query.bfForward ? query.bfForward : null].filter(
    (part): part is string => part !== null,
  );
  return extra.length > 0 ? `${base}&${extra.join('&')}` : base;
}

export function answerShareUrl(
  slug: string,
  query: ShareCardQuery = defaultShareQuery('en'),
): string {
  return `${SITE_URL}/og/answers/${slug}?${shareCardQueryString(query)}`;
}

type SloganLines = {
  lead: string;
  quote: string;
  bridge: string;
  marked: string;
  plain: string;
};

/**
 * Homepage share headline, split the way Style D draws it. The last line is
 * the marked one, so the highlighter sits on "Now it's Hale." French and
 * Chinese use the same two sentences.
 */
export const HOME_CARD: Record<Locale, SloganLines> = {
  en: {
    lead: 'Every family has',
    quote: 'a default parent.',
    bridge: '',
    marked: 'Now it’s Hale.',
    plain: H1,
  },
  fr: {
    lead: 'Chaque famille a',
    quote: 'un parent par défaut.',
    bridge: '',
    marked: 'Maintenant, c’est Hale.',
    plain: 'Chaque famille a un parent par défaut. Maintenant, c’est Hale.',
  },
  zh: {
    lead: '每个家庭都有',
    quote: '一位默认家长。',
    bridge: '',
    marked: '现在是 Hale。',
    plain: '每个家庭都有一位默认家长。现在是 Hale。',
  },
};

/**
 * The older group-chat line, split the way the about card still draws it.
 * The homepage moved on. French is two lines, with non-breaking spaces inside
 * the guillemets so a word cannot drop onto its own line.
 */
export const HOME_SLOGAN: Record<Locale, SloganLines> = {
  en: {
    lead: 'From',
    quote: '“we should”',
    bridge: 'to',
    marked: '“we’re in.”',
    plain: 'From “we should” to “we’re in.”',
  },
  fr: {
    lead: 'De «\u00A0on\u00A0devrait\u00A0»',
    quote: '',
    bridge: 'à',
    marked: '«\u00A0on\u00A0y\u00A0va\u00A0».',
    plain: 'De « on devrait » à « on y va ».',
  },
  zh: {
    lead: '从“改天吧”',
    quote: '',
    bridge: '',
    marked: '到“就这么定了”。',
    plain: '从“改天吧”到“就这么定了”。',
  },
};

export interface ShareThreadLine {
  from: 'hale' | 'priya' | 'me';
  /** Shown above the first bubble in a run. The outgoing reply has none. */
  name: string;
  text: string;
}

export interface PaintedShareCard {
  id: ShareCardId | 'answer';
  alt: string;
  locale: Locale;
  /** Handwriting face for the headline. Chinese uses the handwriting CJK face. */
  headlineFont: 'Caveat Brush' | 'Ma Shan Zheng';
  slogan: SloganLines | null;
  headline: string;
  flag: string | null;
  prices: string | null;
  footer: Array<{ text: string; font: 'DM Mono' | 'Ma Shan Zheng' }>;
  chat: {
    group: string;
    delivered: string;
    lines: ShareThreadLine[];
  };
}

function hasHan(text: string): boolean {
  return /[\u3400-\u9fff]/.test(text);
}

function footerLine(locale: Locale): PaintedShareCard['footer'] {
  const t = getTranslator(locale, 'Footer');
  const prefix = `${t('pronunciationPrefix')} ${t('pronunciation')} `;
  const suffix = t('pronunciationSuffix');
  // The Chinese suffix is the only run that needs the handwriting CJK face.
  // The name and the pronunciation stay in the mono face every other card uses.
  if (locale === 'zh') {
    return [
      { text: prefix, font: 'DM Mono' },
      { text: suffix, font: 'Ma Shan Zheng' },
    ];
  }
  return [{ text: `${prefix}${suffix}`, font: 'DM Mono' }];
}

function yearlyLabel(
  cyber: boolean,
  plan: 'plus' | 'family',
  currency: BillingCurrency,
): string {
  if (cyber) return BLACK_FRIDAY_PRICE_DISPLAY[plan][currency].perYear;
  return `$${PROMO_PRICE_DISPLAY[plan][currency].amount}/yr`;
}

/** Pricing-card headline. Plain "$" in every locale. Cyber Monday while the gate is open. */
function shareSaleHeadline(locale: Locale, cyber: boolean, currency: BillingCurrency): string {
  const name = promoSaleLabel(locale, cyber);
  const price = promoPriceLabel(locale, yearlyLabel(cyber, 'family', currency));
  if (locale === 'fr') return `${name} : Max à ${price}.`;
  if (locale === 'zh') return `${name}：Max ${price}。`;
  return `${name}: Max for ${price}.`;
}

function shareSalePrices(locale: Locale, cyber: boolean, currency: BillingCurrency): string {
  const max = promoPriceLabel(locale, yearlyLabel(cyber, 'family', currency));
  const plus = promoPriceLabel(locale, yearlyLabel(cyber, 'plus', currency));
  return `Max ${max} · Plus ${plus}`;
}

function pageHeadline(id: ShareCardId, query: ShareCardQuery): string {
  const { locale } = query;
  switch (id) {
    case 'home':
      return HOME_CARD[locale].plain;
    case 'pricing':
      if (query.offer) return shareSaleHeadline(locale, query.bf24 === true, query.currency);
      return tx(locale, 'More done for you, all year.');
    case 'faq':
      return tx(locale, 'Is Hale right for your family?');
    case 'about':
      return HOME_SLOGAN[locale].plain;
    case 'activities':
      return tx(locale, 'Things to do with your kids, near you.');
    case 'answers':
      return tx(locale, 'Calm, cited guidance for every stage.');
    case 'contact':
      return tx(locale, 'Say hello.');
    case 'text':
      return tx(locale, 'Text Hale like you’d text a friend.');
    case 'privacy':
      return 'Privacy Policy';
    case 'terms':
      return 'Terms of Service';
    case 'not-found': {
      const title = getTranslator(locale, 'Common')('notFoundTitle');
      const suffix = ' · Hale';
      return title.endsWith(suffix) ? title.slice(0, -suffix.length) : title;
    }
    case 'checkout':
      return getTranslator(locale, 'CheckoutSuccess')(query.paid ? 'heading' : 'unpaidHeading');
    default: {
      const exhaustive: never = id;
      return exhaustive;
    }
  }
}

/** Priya, then the class, then the yes already on the card. */
function thread(locale: Locale): ShareThreadLine[] {
  return [
    { from: 'priya', name: 'Priya', text: tx(locale, 'we should do something saturday') },
    { from: 'hale', name: 'Hale', text: tx(locale, 'toddler swim') },
    { from: 'hale', name: 'Hale', text: tx(locale, 'saturday, 10am') },
    { from: 'hale', name: 'Hale', text: tx(locale, 'at the community centre') },
    { from: 'me', name: '', text: tx(locale, 'we’re in') },
  ];
}

/**
 * The sale chip on cards other than pricing. Pricing names the sale in every
 * locale. These stay English, on the same strings the home card already paints.
 */
function paintedPromo(query: ShareCardQuery): HolidayPromo | null {
  if (query.locale !== 'en' || !query.offer) return null;
  return buildHolidayPromo(query.phase, query.currency);
}

function paint(
  id: ShareCardId | 'answer',
  headline: string,
  query: ShareCardQuery,
  slogan: PaintedShareCard['slogan'],
): PaintedShareCard {
  const promo = paintedPromo(query);
  const max = promo ? sharePriceLabel(promo.currency, promo.max.saleLabel) : null;
  const plus = promo ? sharePriceLabel(promo.currency, promo.plus.saleLabel) : null;
  // Promo prices on the home card are a plain "$" in both countries. Other
  // cards still mark CAD with C$, because that line is the only currency cue.
  const seasonPrices =
    promo && id === 'home'
      ? `Max ${promo.max.saleLabel} · Plus ${promo.plus.saleLabel}`
      : max && plus
        ? `Max ${max} · Plus ${plus}`
        : null;
  const cyber = query.bf24 === true;
  const oneDay = id === 'home' && cyber ? homeShareOneDayCopy(query.currency) : null;
  const pricingSale = id === 'pricing' && query.offer;
  // While the gate is open every sale chip names Cyber Monday and today's
  // price. A season chip keeps its C$ cue, which is the only currency mark.
  const gateChip = pricingSale || (cyber && promo !== null);
  return {
    id,
    alt: `Hale. ${headline}`,
    locale: query.locale,
    headlineFont: hasHan(headline) ? 'Ma Shan Zheng' : 'Caveat Brush',
    slogan,
    headline,
    flag:
      oneDay?.flag ??
      (gateChip ? promoSaleLabel(query.locale, cyber) : (promo?.saleName ?? null)),
    prices:
      oneDay?.prices ??
      (gateChip ? shareSalePrices(query.locale, cyber, query.currency) : seasonPrices),
    footer: footerLine(query.locale),
    chat: {
      group: tx(query.locale, 'Saturday crew'),
      delivered: tx(query.locale, 'Delivered'),
      lines: thread(query.locale),
    },
  };
}

export function paintShareCard(id: ShareCardId, query: ShareCardQuery): PaintedShareCard {
  const headline = pageHeadline(id, query);
  const slogan =
    id === 'home' ? HOME_CARD[query.locale] : id === 'about' ? HOME_SLOGAN[query.locale] : null;
  return paint(id, headline, query, slogan);
}

/** Article cards use the guide's H1, which is the question, in every locale. */
export function paintAnswerCard(question: string, query: ShareCardQuery): PaintedShareCard {
  return paint('answer', question, query, null);
}

export function shareCardVisibleText(card: PaintedShareCard): string {
  return [
    card.alt,
    card.headline,
    card.flag ?? '',
    card.prices ?? '',
    card.footer.map((part) => part.text).join(''),
    card.chat.group,
    ...card.chat.lines.flatMap((line) => [line.name, line.text]),
    card.chat.delivered,
  ].join('\n');
}

export function shareCardImage(id: ShareCardId, query: ShareCardQuery = defaultShareQuery('en')) {
  const card = paintShareCard(id, query);
  return {
    url: shareCardUrl(id, query),
    ...SHARE_CARD_SIZE,
    alt: card.alt,
  };
}

export function answerShareImage(
  slug: string,
  question: string,
  query: ShareCardQuery = defaultShareQuery('en'),
) {
  return {
    url: answerShareUrl(slug, query),
    ...SHARE_CARD_SIZE,
    alt: paintAnswerCard(question, query).alt,
  };
}
