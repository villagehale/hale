import { describe, expect, it } from 'vitest';
import { foreignLinks, hasLinkBeyond } from '~/lib/format/link-shape';
import { joinHref } from './founding-href';
import { PAID_PLANS_OPEN_ON, subscribeFact, subscribeOffer } from './subscribe-link';

const FAMILY = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
const NOW = new Date('2026-12-15T18:00:00.000Z');
const ORIGIN = 'https://app.villagehale.com';

const LIVE = {
  HOLIDAY_PROMO_ENABLED: 'true',
  PROMO_NEW_VISITOR_CHECKOUT_ENABLED: 'true',
};

describe('subscribeOffer', () => {
  it('hands the join page on the app host when the promo flags are on', () => {
    const offer = subscribeOffer({
      familyId: FAMILY,
      now: NOW,
      env: LIVE,
      origin: ORIGIN,
    });
    expect(offer).toEqual({
      kind: 'link',
      url: `${ORIGIN}${joinHref()}`,
    });
    if (offer.kind !== 'link') return;
    const line = `Here is the link to start a paid plan. ${offer.url}`;
    expect(foreignLinks(line, { handed: [offer.url], words: [], email: null })).toEqual([]);
    expect(hasLinkBeyond(line, [offer.url])).toBe(false);
    expect(new URL(offer.url).host).toBe('app.villagehale.com');
    expect(new URL(offer.url).pathname).toBe('/join');
  });

  it('uses the join page only when founding checkout is closed and new-visitor checkout is open', () => {
    const offer = subscribeOffer({
      familyId: FAMILY,
      now: new Date('2027-02-01T18:00:00.000Z'),
      env: LIVE,
      origin: ORIGIN,
    });
    expect(offer.kind).toBe('opens');
    expect(joinHref()).toBe('/join');
  });

  it('names the date paid plans open and gives no URL when the promo flags are off', () => {
    const offer = subscribeOffer({
      familyId: FAMILY,
      now: NOW,
      env: {},
      origin: ORIGIN,
    });
    expect(offer).toEqual({ kind: 'opens', on: PAID_PLANS_OPEN_ON });
    expect(subscribeFact({ familyId: FAMILY, now: NOW, env: {}, origin: ORIGIN })).toEqual({
      paidPlansOpen: PAID_PLANS_OPEN_ON,
    });
    expect(JSON.stringify(offer)).not.toMatch(/https?:/);
  });
});
