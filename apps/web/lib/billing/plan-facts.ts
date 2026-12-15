import { PROMO_PRICE_DISPLAY, currencyFromIpCountry, familyCountryOf } from '@hale/types';
import { holidayPromoEnabled } from './flags';
import { entitlementsForFamily } from './max-entitlements';
import { PAID_PLANS_OPEN_ON, subscribeOffer } from './subscribe-link';

/**
 * What the pricing page says each tier is. Each string is a substring of
 * apps/site/components/redesign/pricing.tsx. The site file is not edited here.
 */
export const PRICING_PAGE_CLAIMS = {
  free: [
    'In the thread you already have',
    "Chat on your own or in a group, with a fair-use hourly limit. Hale finds what's on near you.",
    'Chat anytime',
    'Live find',
    'Finds what fits',
    'Group chats and your co-parent',
  ],
  plus: [
    'Hale gets to know your family and keeps track, season to season.',
    'Knows your family',
    'Keeps them, season to season',
    'Signs them up with your ok.',
  ],
  max: [
    'It watches more at once.',
    'Everything in Plus',
    'Searches deeper and watches more spots and signups at once.',
    'Help with sign-ups',
  ],
} as const;

/** The holiday refund line. A substring of apps/site/lib/promo/holiday.ts. */
export const PLAN_REFUND_LINE = 'Full refund anytime if it’s not for you.';

/** The tier table the model may quote. The flag stays off in the process. */
const TIER_TABLE_ENV = { MAX_ENTITLEMENTS_ENABLED: 'true' } as const;

export interface PlanTierFacts {
  name: 'Free' | 'Plus' | 'Max';
  searchesPerFind: number;
  findsPerTurn: number;
  liveWatches: number | null;
  signupAttemptsPerSeason: number | 'unlimited';
  prioritySupport: boolean;
  claims: readonly string[];
}

export interface PlanFacts {
  symbol: '$';
  free: PlanTierFacts;
  plus: PlanTierFacts;
  max: PlanTierFacts;
  /** First-year promo prices, plain `$`. Absent unless the holiday checkout is a link. */
  promo?: { plus: string; max: string; firstYear: true; refund: string };
  /** Set when the promo is not a live link. No price is invented beside it. */
  paidPlansOpen?: typeof PAID_PLANS_OPEN_ON;
}

function tierFacts(
  tier: 'free' | 'plus' | 'family',
  name: PlanTierFacts['name'],
  claims: readonly string[],
): PlanTierFacts {
  const row = entitlementsForFamily(tier, TIER_TABLE_ENV);
  return {
    name,
    searchesPerFind: row.activitySearchesPerCall,
    findsPerTurn: row.activityCallsPerTurn,
    liveWatches: row.liveWatches,
    signupAttemptsPerSeason:
      row.signupHelpPerSeason === null ? 'unlimited' : row.signupHelpPerSeason,
    prioritySupport: row.prioritySupport,
    claims,
  };
}

/**
 * Plan facts for a coach or onboarding turn. Numbers come from
 * entitlementsForFamily with the max-entitlements table on, and no family id,
 * so a comp family is not given Max. The process flag is not changed.
 * Promo prices are included only when the holiday flag is on and subscribeOffer
 * is a link. The URL is not in this object.
 */
export function planFacts(input: {
  now: Date;
  country?: string | null;
  familyId?: string | null;
  env?: Record<string, string | undefined>;
}): PlanFacts {
  const env = input.env ?? process.env;
  const currency = currencyFromIpCountry(
    input.country == null ? null : (familyCountryOf(input.country) ?? input.country),
  );
  const prices = {
    plus: PROMO_PRICE_DISPLAY.plus[currency],
    max: PROMO_PRICE_DISPLAY.family[currency],
  };
  const facts: PlanFacts = {
    symbol: '$',
    free: tierFacts('free', 'Free', PRICING_PAGE_CLAIMS.free),
    plus: tierFacts('plus', 'Plus', PRICING_PAGE_CLAIMS.plus),
    max: tierFacts('family', 'Max', PRICING_PAGE_CLAIMS.max),
  };
  const offer = subscribeOffer({
    familyId: input.familyId ?? 'plan-facts',
    now: input.now,
    env,
  });
  if (holidayPromoEnabled(env) && offer.kind === 'link') {
    facts.promo = {
      plus: prices.plus.perYear,
      max: prices.max.perYear,
      firstYear: true,
      refund: PLAN_REFUND_LINE,
    };
  } else {
    facts.paidPlansOpen = PAID_PLANS_OPEN_ON;
  }
  return facts;
}

/** Phrases a reply may say because they are in the plan facts. No URL. */
export function planFactPhrases(facts: PlanFacts): string[] {
  const phrases = ['$0', 'free', facts.symbol];
  for (const tier of [facts.free, facts.plus, facts.max]) {
    phrases.push(
      tier.name,
      String(tier.searchesPerFind),
      String(tier.findsPerTurn),
      tier.liveWatches == null ? 'unlimited' : String(tier.liveWatches),
      String(tier.signupAttemptsPerSeason),
      ...tier.claims,
    );
  }
  if (facts.promo) {
    phrases.push(facts.promo.plus, facts.promo.max, facts.promo.refund);
  }
  if (facts.paidPlansOpen) phrases.push(facts.paidPlansOpen);
  return phrases.filter((phrase) => phrase.length > 0);
}
