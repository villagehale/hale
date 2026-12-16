import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROMO_PRICE_DISPLAY } from '@hale/types';
import { describe, expect, it } from 'vitest';
import { PLAN_REFUND_LINE, PRICING_PAGE_CLAIMS, planFacts } from './plan-facts';
import { PAID_PLANS_OPEN_ON, subscribeOffer } from './subscribe-link';

const here = dirname(fileURLToPath(import.meta.url));
const NOW = new Date('2026-12-15T18:00:00.000Z');
const LIVE = {
  HOLIDAY_PROMO_ENABLED: 'true',
  PROMO_NEW_VISITOR_CHECKOUT_ENABLED: 'true',
};

describe('plan facts', () => {
  it('quotes the tier table and the pricing page, and does not turn the flag on', () => {
    const before = process.env.MAX_ENTITLEMENTS_ENABLED;
    const facts = planFacts({ now: NOW, country: 'Canada', env: {} });
    expect(process.env.MAX_ENTITLEMENTS_ENABLED).toBe(before);
    expect(facts.free.searchesPerFind).toBe(3);
    expect(facts.free.findsPerTurn).toBe(2);
    expect(facts.free.liveWatches).toBe(8);
    expect(facts.free.signupAttemptsPerSeason).toBe(2);
    expect(facts.plus).toMatchObject({
      searchesPerFind: 3,
      findsPerTurn: 2,
      liveWatches: 8,
      signupAttemptsPerSeason: 2,
      prioritySupport: false,
    });
    expect(facts.max).toMatchObject({
      searchesPerFind: 8,
      findsPerTurn: 4,
      liveWatches: 20,
      signupAttemptsPerSeason: 'unlimited',
      prioritySupport: true,
    });
    expect(facts.paidPlansOpen).toBe(PAID_PLANS_OPEN_ON);
    expect(facts.promo).toBeUndefined();
    expect(JSON.stringify(facts)).not.toMatch(/https?:/);
    expect(JSON.stringify(facts)).not.toMatch(/\b(?:CAD|USD)\b/);

    const pricing = readFileSync(
      join(here, '../../../site/components/redesign/pricing.tsx'),
      'utf8',
    );
    for (const claim of [
      ...PRICING_PAGE_CLAIMS.free,
      ...PRICING_PAGE_CLAIMS.plus,
      ...PRICING_PAGE_CLAIMS.max,
    ]) {
      expect(pricing).toContain(claim);
    }
    const holiday = readFileSync(join(here, '../../../site/lib/promo/holiday.ts'), 'utf8');
    expect(holiday).toContain(PLAN_REFUND_LINE);
  });

  it('recommends the holiday price for the family currency, with no URL', () => {
    const canada = planFacts({ now: NOW, country: 'Canada', env: LIVE });
    expect(canada.promo).toEqual({
      plus: PROMO_PRICE_DISPLAY.plus.CAD.perYear,
      max: PROMO_PRICE_DISPLAY.family.CAD.perYear,
      firstYear: true,
      refund: PLAN_REFUND_LINE,
    });
    expect(canada.paidPlansOpen).toBeUndefined();
    const us = planFacts({ now: NOW, country: 'United States', env: LIVE });
    expect(us.promo?.plus).toBe(PROMO_PRICE_DISPLAY.plus.USD.perYear);
    expect(us.promo?.max).toBe(PROMO_PRICE_DISPLAY.family.USD.perYear);
    expect(JSON.stringify(us)).not.toMatch(/https?:/);
    expect(JSON.stringify(us)).not.toMatch(/\b(?:CAD|USD)\b/);
  });
});

describe('subscribeOffer host', () => {
  it('emits the app host /join, including when the origin is the marketing host', () => {
    const offer = subscribeOffer({
      familyId: '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
      now: NOW,
      env: LIVE,
      origin: 'https://villagehale.com',
    });
    expect(offer.kind).toBe('link');
    if (offer.kind !== 'link') return;
    const url = new URL(offer.url);
    expect(url.host).toBe('app.villagehale.com');
    expect(url.pathname).toBe('/join');
    const app = subscribeOffer({
      familyId: '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
      now: NOW,
      env: LIVE,
      origin: 'https://app.villagehale.com',
    });
    expect(app).toEqual({ kind: 'link', url: 'https://app.villagehale.com/join' });
  });
});
