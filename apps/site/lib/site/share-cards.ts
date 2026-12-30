import {
  BLACK_FRIDAY_PRICE_DISPLAY,
  BLACK_FRIDAY_WINDOW_END_MS,
  BLACK_FRIDAY_WINDOW_START_MS,
  type BillingCurrency,
  FAMILY_PRICE_DISPLAY,
  PROMO_PRICE_DISPLAY,
  type PromoPhase,
  currencyFromIpCountry,
  isBlackFridayWindowOpen,
  resolveBlackFridayNow,
} from '@hale/types';
import { headers } from 'next/headers';
import { connection } from 'next/server';
import { tx } from '~/components/redesign/tx';
import type { Locale } from '~/i18n/routing';
import { getTranslator } from '~/i18n/server';
import { SITE_URL } from '~/lib/app-url';
import {
  HOME_SHARE_ONE_DAY_ENDS,
  blackFridayCheckoutQuery,
  blackFridayEndsLine,
} from '~/lib/promo/black-friday';
import {
  type HolidayPromo,
  type PromoOverrides,
  buildHolidayPromo,
  promoOverrides,
  promoPhase,
  resolveHolidayPromo,
} from '~/lib/promo/holiday';
import { familySaleCopyOpen } from '~/lib/billing/plain-price';
import { promoPriceLabel, promoSaleLabel } from '~/lib/promo/promo-copy';
import { H1_BRUSH, H1_LEAD } from '~/lib/site/narrative';
import { SHARE_SEARCH_HEADER } from '~/lib/site/share-search-header';

/**
 * Style D share cards. The image URL is the cache key: version, locale, sale
 * phase, currency, and whether the one-day gate is open. Twitter refetches
 * when the gate closes because `bf24` leaves the URL, and the image response
 * itself expires at that same instant.
 *
 * Amounts are the existing promo display for the viewer's currency.
 * `currencyFromIpCountry` is the same helper the page uses: US → USD, and
 * Canada, any other country, or a missing header → CAD. A non-production
 * `promo_cc` is that same country, so a review link matches the sale card.
 * The page writes the result as `cc`. The image route paints `cc` and does
 * not read geo again. The gate is `isBlackFridayWindowOpen` (through
 * BLACK_FRIDAY_WINDOW_END). A preview `bf` / `bf_now` can move that clock.
 * The image route recomputes the gate from the clock, so a saved `bf24=1`
 * URL cannot keep the one-day amount after the gate.
 */
/**
 * Cache key for the painted PNG. v=d8 was hero B with C$. v=d9 dropped the
 * C$. v=d10 followed the live gate but still took USD from request geo.
 * v=d11 locked the card to the Canadian amounts. v=d12 localized the home
 * chip for French and Chinese. v=d13 paints the live hero and the viewer's
 * currency.
 */
export const SHARE_CARD_VERSION = 'd14';
/** Freshness cap once the Cyber Monday gate is shut. Never longer than the gate. */
const SHARE_IMAGE_MAX_AGE = 86_400;

/**
 * CDN freshness for one painted PNG. A response born inside the gate cannot
 * outlive BLACK_FRIDAY_WINDOW_END. A preview clock pin is not stored.
 */
export function shareImageCacheControl(now: Date, options?: { bypass?: boolean }): string {
  if (options?.bypass) return 'private, no-store';
  const t = now.getTime();
  const boundary =
    t < BLACK_FRIDAY_WINDOW_START_MS
      ? BLACK_FRIDAY_WINDOW_START_MS
      : t < BLACK_FRIDAY_WINDOW_END_MS
        ? BLACK_FRIDAY_WINDOW_END_MS
        : null;
  const maxAge =
    boundary === null
      ? SHARE_IMAGE_MAX_AGE
      : Math.min(SHARE_IMAGE_MAX_AGE, Math.floor((boundary - t) / 1000));
  if (maxAge <= 0) return 'public, max-age=0, s-maxage=0, must-revalidate';
  return `public, max-age=${maxAge}, s-maxage=${maxAge}, must-revalidate`;
}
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
  /** USD for a US viewer. CAD for Canada, any other country, and a missing header. */
  currency: BillingCurrency;
  /** The holiday offer is on, so the card paints the sale name and both yearly prices. */
  offer: boolean;
  /** From the cutoff, the card paints Family instead of Plus and Max. */
  family?: boolean;
  /** Checkout only. The paid confirmation heading, otherwise the unpaid one. */
  paid: boolean;
  /**
   * True while the one-day gate is open and the offer is on. The home and
   * pricing image URLs add `bf24=1` for that request and omit it again when
   * the gate closes. The gate, not `phase`, decides: `phase` flips to holiday
   * at midnight Toronto, three hours before the gate.
   */
  bf24?: boolean;
  /** Non-production `bf` / `bf_now`, forwarded on the home and pricing image URLs. */
  bfForward?: string;
}

/** One run of the price line. `strike` is the regular price the pricing card already strikes. */
export interface SharePriceRun {
  text: string;
  strike: boolean;
}

export type ShareSearch = { [key: string]: string | string[] | undefined } | undefined;

type Env = Record<string, string | undefined>;

/**
 * The viewer's currency. Offer on/off stays the Canadian clock, so a
 * non-US/CA header does not hide the sale. Prices follow
 * `currencyFromIpCountry`: a preview `promo_cc` wins over the IP country,
 * the same way the sale card already resolves its country.
 */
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
  const promo = resolveHolidayPromo({
    now,
    country: 'CA',
    overrides: { show: overrides.show, phase: overrides.phase },
    env,
  });
  const phase = promo?.phase ?? overrides.phase ?? promoPhase(now);
  const bf = searchValue(input.search?.bf);
  const bfNow = searchValue(input.search?.bf_now);
  return {
    locale: input.locale,
    phase,
    currency: currencyFromIpCountry(overrides.country ?? input.country),
    offer: promo !== null,
    family: familySaleCopyOpen(now, env),
    paid: input.paid === true,
    bf24: promo !== null && shareGateOpen(now, env, bf, bfNow),
    bfForward: blackFridayCheckoutQuery({ env, bf, bfNow }),
  };
}

/** Cyber Monday display window, including a non-production bf / bf_now pin. */
function shareGateOpen(now: Date, env: Env, bf: string | null, bfNow: string | null): boolean {
  return isBlackFridayWindowOpen(resolveBlackFridayNow({ now, env, bf, bfNow }));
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
  let resolved = search;
  let country: string | null = null;
  try {
    const headerStore = await headers();
    if (!resolved) resolved = searchFromShareHeader(headerStore.get(SHARE_SEARCH_HEADER));
    country = headerStore.get('x-vercel-ip-country');
  } catch {
    // No request store.
  }
  return shareCardQueryFrom({ locale, search: resolved, paid, country });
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
  const offerRaw = url.searchParams.get('offer');
  const paidRaw = url.searchParams.get('paid');
  const phase = phaseRaw === 'holiday' || phaseRaw === 'black_friday' ? phaseRaw : fallback.phase;
  const offer = offerRaw === '1' ? true : offerRaw === '0' ? false : fallback.offer;
  const familyRaw = url.searchParams.get('family');
  const family = familyRaw === '1' ? true : familyRaw === '0' ? false : fallback.family === true;
  const bf = url.searchParams.get('bf');
  const bfNow = url.searchParams.get('bf_now');
  // `cc` is the currency the page already resolved from the viewer's region.
  const cc = url.searchParams.get('cc');
  const currency: BillingCurrency = cc === 'USD' || cc === 'CAD' ? cc : fallback.currency;
  return {
    locale,
    phase,
    currency,
    offer,
    family,
    paid: paidRaw === '1' ? true : paidRaw === '0' ? false : fallback.paid,
    bf24: offer && shareGateOpen(now, env, bf, bfNow),
    bfForward: blackFridayCheckoutQuery({ env, bf, bfNow }),
  };
}

export function shareCardQueryString(query: ShareCardQuery): string {
  return [
    `v=${SHARE_CARD_VERSION}`,
    `locale=${query.locale}`,
    `phase=${query.phase}`,
    `cc=${query.currency}`,
    `offer=${query.offer ? '1' : '0'}`,
    `paid=${query.paid ? '1' : '0'}`,
    ...(query.family ? ['family=1'] : []),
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
 * Homepage share headline, split the way the live hero draws it. The last
 * line is the marked one, the same brush line as the page. French and
 * Chinese use the same two sentences.
 */
function homeCard(locale: Locale): SloganLines {
  const lead = tx(locale, H1_LEAD);
  const marked = tx(locale, H1_BRUSH);
  return { lead, quote: '', bridge: '', marked, plain: `${lead} ${marked}` };
}

export const HOME_CARD: Record<Locale, SloganLines> = {
  en: homeCard('en'),
  fr: homeCard('fr'),
  zh: homeCard('zh'),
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
  /** Joined price line, including the struck regulars. Null when the offer is off. */
  prices: string | null;
  /** Same line, with `strike` on the regular price the pricing card already strikes. */
  priceRuns: SharePriceRun[] | null;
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

/**
 * Sale and the regular price struck beside it on the pricing card, in the
 * viewer's currency. Cyber Monday strikes the holiday price. After the gate,
 * the holiday price strikes the list price. Both come from the existing
 * display config. No second price table.
 */
function tierAmounts(
  cyber: boolean,
  plan: 'plus' | 'family',
  currency: BillingCurrency,
): { regular: string; sale: string } {
  if (cyber) {
    return {
      regular: PROMO_PRICE_DISPLAY[plan][currency].perYear,
      sale: BLACK_FRIDAY_PRICE_DISPLAY[plan][currency].perYear,
    };
  }
  const promo = buildHolidayPromo('holiday', currency);
  const tier = plan === 'family' ? promo.max : promo.plus;
  return { regular: tier.regularLabel, sale: tier.saleLabel };
}

function priceText(locale: Locale, label: string): string {
  return promoPriceLabel(locale, label);
}

/** Pricing-card headline. Plain "$" in every locale. The Max sale price for this window. */
function shareSaleHeadline(locale: Locale, cyber: boolean, currency: BillingCurrency): string {
  const name = promoSaleLabel(locale, cyber);
  const price = priceText(locale, tierAmounts(cyber, 'family', currency).sale);
  if (locale === 'fr') return `${name} : Max à ${price}.`;
  if (locale === 'zh') return `${name}：Max ${price}。`;
  return `${name}: Max for ${price}.`;
}

/**
 * Max then Plus, except the home one-day line, which already leads with Plus.
 * Each tier is the struck regular, then today's price. No C$, CAD, or USD.
 */
function sharePriceRuns(
  locale: Locale,
  cyber: boolean,
  order: 'max-first' | 'plus-first',
  currency: BillingCurrency,
): SharePriceRun[] {
  const max = tierAmounts(cyber, 'family', currency);
  const plus = tierAmounts(cyber, 'plus', currency);
  // Non-breaking spaces: Satori drops ordinary spaces at the edge of a run.
  const tier = (name: string, regular: string, sale: string): SharePriceRun[] => [
    { text: `${name}\u00A0`, strike: false },
    { text: priceText(locale, regular), strike: true },
    { text: `\u00A0${priceText(locale, sale)}`, strike: false },
  ];
  const maxRuns = tier('Max', max.regular, max.sale);
  const plusRuns = tier('Plus', plus.regular, plus.sale);
  const [first, second] = order === 'plus-first' ? [plusRuns, maxRuns] : [maxRuns, plusRuns];
  return [...first, { text: '\u00A0·\u00A0', strike: false }, ...second];
}

function joinRuns(runs: SharePriceRun[]): string {
  // The runs use non-breaking spaces so Satori keeps the gaps. The readable
  // line, and the tests, use ordinary spaces.
  return runs
    .map((run) => run.text)
    .join('')
    .replaceAll('\u00A0', ' ');
}

function pageHeadline(id: ShareCardId, query: ShareCardQuery): string {
  const { locale } = query;
  switch (id) {
    case 'home':
      return HOME_CARD[locale].plain;
    case 'pricing':
      if (query.family) return tx(locale, 'Family, by the year.');
      if (query.offer) return shareSaleHeadline(locale, query.bf24 === true, query.currency);
      return tx(locale, 'Hale gets to know your family and keeps track, season to season.');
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
 * Home chip while the Cyber Monday gate is open.
 * English keeps "Ends Monday at midnight". French and Chinese reuse the
 * promo bar's midnight line. There is no existing translation of the Monday sentence.
 */
function homeOneDayChip(locale: Locale): string {
  return locale === 'en' ? HOME_SHARE_ONE_DAY_ENDS : blackFridayEndsLine(locale);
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
  const cyber = query.bf24 === true;
  const oneDay = id === 'home' && cyber;
  const pricingSale = id === 'pricing' && query.offer;
  // Home keeps a price line in every locale. One-day stays Plus-first.
  // Amounts use promoPriceLabel, the same formatter as the pricing card.
  const homeSeason = id === 'home' && query.offer && !cyber;
  // While the gate is open every sale chip names Cyber Monday and today's price.
  const gateChip = pricingSale || (cyber && promo !== null);
  const familyPrices =
    query.family === true
      ? [
          {
            text: `Family ${FAMILY_PRICE_DISPLAY[query.currency].annualLabel}`,
            strike: false,
          },
        ]
      : null;
  const priceRuns = familyPrices
    ? familyPrices
    : oneDay
      ? sharePriceRuns(query.locale, true, 'plus-first', query.currency)
      : gateChip
        ? sharePriceRuns(query.locale, cyber, 'max-first', query.currency)
        : homeSeason
          ? sharePriceRuns(query.locale, false, 'max-first', query.currency)
          : promo
            ? sharePriceRuns('en', false, 'max-first', query.currency)
            : null;
  return {
    id,
    alt: `Hale. ${headline}`,
    locale: query.locale,
    headlineFont: hasHan(headline) ? 'Ma Shan Zheng' : 'Caveat Brush',
    slogan,
    headline,
    flag: oneDay
      ? homeOneDayChip(query.locale)
      : gateChip || homeSeason
        ? promoSaleLabel(query.locale, cyber)
        : (promo?.saleName ?? null),
    prices: priceRuns ? joinRuns(priceRuns) : null,
    priceRuns,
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
