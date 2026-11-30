import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PromoOfferPlan } from '~/components/portal/plan-cards';
import { FoundingCheckout } from './founding-checkout';
import { FoundingJoinForm } from './founding-join-form';

/** Barton's banned price copy (2026-11-29), as a parent would read it. */
const BANNED = [
  /\block(?:ed|s|ing)?[ -]in\b/i,
  /\bfounding\b/i,
  /\bfirst 100\b/i,
  /\bfree\b/i,
  /as long as you(?:’|'|&#x27;)?(?:re| are)? (?:a member|keep it)/i,
  /price stays/i,
  /\/mo\b|\bper month\b|\ba month\b/i,
  /\bCAD\b|\bUSD\b|C\$|US\$/,
  /\b(?:best|cheapest|lowest|biggest|greatest)\b/i,
];

function visible(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const regions = [
  { currency: 'CAD', plus: '$59/yr', max: '$99/yr' },
  { currency: 'USD', plus: '$39/yr', max: '$79/yr' },
] as const;

function checkout(
  currency: 'CAD' | 'USD',
  tier: 'plus' | 'family',
  phase: 'black_friday' | 'holiday',
) {
  return visible(
    renderToStaticMarkup(
      createElement(FoundingCheckout, { currency, tier, phase, ready: true, attribution: {} }),
    ),
  );
}

describe.each(regions)('$currency price copy', ({ currency, plus, max }) => {
  const join = visible(
    renderToStaticMarkup(createElement(FoundingJoinForm, { plusLabel: plus, maxLabel: max })),
  );
  const cards = (['plus', 'family'] as const).map((tier) =>
    visible(renderToStaticMarkup(createElement(PromoOfferPlan, { currency, tier }))),
  );
  const pages = [
    join,
    ...cards,
    ...(['plus', 'family'] as const).flatMap((tier) =>
      (['black_friday', 'holiday'] as const).map((phase) => checkout(currency, tier, phase)),
    ),
  ];

  it('says nothing on the banned list on the join form, the plan cards or the checkout page', () => {
    for (const page of pages) for (const banned of BANNED) expect(page).not.toMatch(banned);
  });

  it('still says the prices, what happens next and the refund', () => {
    expect(join).toContain(
      `Plus ${plus} or Max ${max}. We’ll text you a code, then Stripe takes the payment. Full refund anytime.`,
    );
    expect(cards[0]).toContain(`${plus}. Yearly. Full refund anytime.`);
    expect(cards[1]).toContain(`${max}. Yearly. Full refund anytime.`);
    expect(checkout(currency, 'plus', 'holiday')).toContain('Refund anytime.');
    expect(checkout(currency, 'plus', 'holiday')).toContain(`Billed ${plus}, starting today.`);
  });
});

describe('the banned list', () => {
  it('catches each kind of line', () => {
    for (const line of [
      'Plus $59/yr, locked in.',
      'Lock in this price',
      'for as long as you’re a member',
      'for as long as you keep it',
      'Founding price',
      'the first 100 families',
      'Start free',
      '$9/mo',
      'US$39/yr',
      'our lowest price',
    ]) {
      expect(BANNED.some((banned) => banned.test(line)), line).toBe(true);
    }
  });
});
