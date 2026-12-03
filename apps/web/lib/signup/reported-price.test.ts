import { describe, expect, it } from 'vitest';
import { reportedSignupPriceCents } from './reported-price';

const NO_FEES = {
  session_cents: null,
  admin_cents: null,
  membership_cents: null,
  total_cents: null,
  billing_note: null,
};

describe('reported signup price', () => {
  it('uses the cart total when the run read one', () => {
    expect(
      reportedSignupPriceCents({
        cartTotalCents: 5500,
        fees: { ...NO_FEES, total_cents: 4000 },
      }),
    ).toBe(5500);
  });

  it('uses the fee total when the cart was not read', () => {
    expect(
      reportedSignupPriceCents({
        cartTotalCents: null,
        fees: { ...NO_FEES, session_cents: 5500, total_cents: 5500 },
      }),
    ).toBe(5500);
  });

  it('uses a single fee field when that is all the run reported', () => {
    expect(
      reportedSignupPriceCents({
        cartTotalCents: null,
        fees: { ...NO_FEES, session_cents: 5500 },
      }),
    ).toBe(5500);
    expect(
      reportedSignupPriceCents({
        cartTotalCents: 0,
        fees: { ...NO_FEES, admin_cents: 2500 },
      }),
    ).toBe(2500);
  });

  it('does not add fee parts together when the run gave no total', () => {
    expect(
      reportedSignupPriceCents({
        cartTotalCents: null,
        fees: { ...NO_FEES, session_cents: 4000, admin_cents: 1500 },
      }),
    ).toBeNull();
  });

  it('uses one site-choice price when the cart and the fees were blank', () => {
    expect(
      reportedSignupPriceCents({
        cartTotalCents: null,
        fees: NO_FEES,
        siteChoices: [{ price_cents: 5500 }, { price_cents: 5500 }],
      }),
    ).toBe(5500);
    expect(
      reportedSignupPriceCents({
        cartTotalCents: null,
        siteChoices: [{ price_cents: 4000 }, { price_cents: 5500 }],
      }),
    ).toBeNull();
  });

  it('returns nothing when no price was read', () => {
    expect(reportedSignupPriceCents({ cartTotalCents: null, fees: NO_FEES })).toBeNull();
    expect(reportedSignupPriceCents({ cartTotalCents: null })).toBeNull();
  });
});
