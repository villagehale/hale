import { BLACK_FRIDAY_WINDOW_END_ISO } from '@hale/types';
import { describe, expect, it } from 'vitest';
import { decidePaidSessionGrant, paidSessionPriceIds } from './session-price-guard';

const BEFORE = new Date('2026-11-16T12:00:00-05:00');
const AFTER = new Date('2027-01-01T00:00:00-05:00');
const ENV = {
  STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD: 'price_founding_cad',
  STRIPE_PRICE_PROMO_PLUS_ANNUAL_USD: 'price_founding_usd',
  STRIPE_PRICE_PROMO_MAX_ANNUAL_CAD: 'price_max_cad',
  STRIPE_PRICE_PROMO_MAX_ANNUAL_USD: 'price_max_usd',
  STRIPE_PRICE_PLUS_MONTHLY: 'price_cad_mo',
  STRIPE_PRICE_PLUS_ANNUAL: 'price_cad_yr',
  STRIPE_PRICE_PLUS_MONTHLY_USD: 'price_usd_mo',
  STRIPE_PRICE_PLUS_ANNUAL_USD: 'price_usd_yr',
  STRIPE_PAYMENT_LINK_ID: 'plink_year',
  STRIPE_PAYMENT_LINK_TIER: 'plus',
};

function checkout(object: Record<string, unknown>) {
  return { id: 'evt_cs', type: 'checkout.session.completed', data: { object } };
}

describe('paidSessionPriceIds', () => {
  it('reads line_items and metadata.priceId', () => {
    expect(
      paidSessionPriceIds({
        metadata: { priceId: 'price_founding_cad' },
        line_items: { data: [{ price: { id: 'price_cad_mo' } }, { price: 'price_usd_mo' }] },
      }),
    ).toEqual(['price_founding_cad', 'price_cad_mo', 'price_usd_mo']);
  });
});

describe('decidePaidSessionGrant', () => {
  it('allows a Black Friday Checkout Session during the holiday window', () => {
    const env = {
      ...ENV,
      STRIPE_PRICE_BF_PLUS_ANNUAL_CAD: 'price_bf_plus_cad',
      STRIPE_PRICE_BF_MAX_ANNUAL_USD: 'price_bf_max_usd',
    };
    expect(
      decidePaidSessionGrant(
        checkout({ id: 'cs_bf', metadata: { tier: 'plus', priceId: 'price_bf_plus_cad' } }),
        new Date('2026-11-27T12:00:00.000Z'),
        env,
      ),
    ).toEqual({ status: 'allow' });
    expect(
      decidePaidSessionGrant(
        checkout({ id: 'cs_bf_max', metadata: { tier: 'family', priceId: 'price_bf_max_usd' } }),
        new Date('2026-11-27T12:00:00.000Z'),
        env,
      ),
    ).toEqual({ status: 'allow' });
    expect(
      decidePaidSessionGrant(
        checkout({ id: 'cs_bf_late', metadata: { tier: 'plus', priceId: 'price_bf_plus_cad' } }),
        new Date(BLACK_FRIDAY_WINDOW_END_ISO),
        env,
      ),
    ).toEqual({ status: 'allow' });
  });

  it('allows a Plus or Max promo Checkout Session during the window', () => {
    expect(
      decidePaidSessionGrant(
        checkout({
          id: 'cs_founding',
          metadata: { tier: 'plus', priceId: 'price_founding_cad' },
        }),
        BEFORE,
        ENV,
      ),
    ).toEqual({ status: 'allow' });
    expect(
      decidePaidSessionGrant(
        checkout({
          id: 'cs_max',
          metadata: { tier: 'family', priceId: 'price_max_cad' },
        }),
        BEFORE,
        ENV,
      ),
    ).toEqual({ status: 'allow' });
  });

  it('allows monthly v2 prices during the window, and after the cutoff allows Family and refuses Family+', () => {
    const env = {
      ...ENV,
      STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD: 'price_v2_plus_cad',
      STRIPE_PRICE_V2_FAMILY_PLUS_MONTHLY_USD: 'price_v2_max_usd',
      STRIPE_PRICE_V2_FAMILY_ANNUAL_CAD: 'price_v2_year_cad',
    };
    expect(
      decidePaidSessionGrant(
        checkout({
          id: 'cs_mo',
          metadata: { priceId: 'price_v2_plus_cad' },
          line_items: { data: [{ price: { id: 'price_v2_plus_cad' } }] },
        }),
        BEFORE,
        env,
      ),
    ).toEqual({ status: 'allow' });
    expect(
      decidePaidSessionGrant(
        checkout({
          id: 'cs_mo_late',
          line_items: { data: [{ price: { id: 'price_v2_plus_cad' } }] },
        }),
        AFTER,
        env,
      ),
    ).toEqual({ status: 'allow' });
    expect(
      decidePaidSessionGrant(
        checkout({
          id: 'cs_plus_late',
          line_items: { data: [{ price: { id: 'price_v2_max_usd' } }] },
        }),
        AFTER,
        env,
      ),
    ).toMatchObject({ status: 'disallowed', reason: 'not_v2' });
    expect(
      decidePaidSessionGrant(
        checkout({
          id: 'cs_list',
          line_items: { data: [{ price: { id: 'price_cad_mo' } }] },
        }),
        BEFORE,
        env,
      ),
    ).toMatchObject({ status: 'disallowed', reason: 'list_price' });
    expect(
      decidePaidSessionGrant(
        checkout({
          id: 'cs_year',
          line_items: { data: [{ price: { id: 'price_v2_year_cad' } }] },
        }),
        AFTER,
        env,
      ),
    ).toEqual({ status: 'allow' });
  });

  it('refuses a list monthly or annual price on a paid session during the window', () => {
    expect(
      decidePaidSessionGrant(
        checkout({
          id: 'cs_mo',
          metadata: { tier: 'plus', priceId: 'price_cad_mo' },
          line_items: { data: [{ price: { id: 'price_cad_mo' } }] },
        }),
        BEFORE,
        ENV,
      ),
    ).toEqual({
      status: 'disallowed',
      priceIds: ['price_cad_mo'],
      reason: 'list_price',
      sessionId: 'cs_mo',
    });
    expect(
      decidePaidSessionGrant(
        checkout({
          id: 'cs_yr',
          metadata: { priceId: 'price_usd_yr' },
        }),
        BEFORE,
        ENV,
      ),
    ).toMatchObject({ status: 'disallowed', reason: 'list_price', priceIds: ['price_usd_yr'] });
  });

  it('refuses a Payment Link completion during the window when no founding price is visible', () => {
    expect(
      decidePaidSessionGrant(
        checkout({
          id: 'cs_plink',
          payment_link: 'plink_year',
          metadata: { tier: 'plus' },
        }),
        BEFORE,
        ENV,
      ),
    ).toEqual({
      status: 'disallowed',
      priceIds: [],
      reason: 'payment_link',
      sessionId: 'cs_plink',
    });
  });

  it('refuses subscription.created on a list price during the window', () => {
    expect(
      decidePaidSessionGrant(
        {
          id: 'evt_sub',
          type: 'customer.subscription.created',
          data: { object: { items: { data: [{ price: { id: 'price_usd_mo' } }] } } },
        },
        BEFORE,
        ENV,
      ),
    ).toEqual({
      status: 'disallowed',
      priceIds: ['price_usd_mo'],
      reason: 'list_price',
      sessionId: null,
    });
  });

  it('refuses leftover founding $79/$59 ids during the window', () => {
    expect(
      decidePaidSessionGrant(
        checkout({
          id: 'cs_old',
          metadata: { tier: 'plus', priceId: 'price_old_founding' },
        }),
        BEFORE,
        { ...ENV, STRIPE_PRICE_FOUNDING_ANNUAL_CAD: 'price_old_founding' },
      ),
    ).toEqual({
      status: 'disallowed',
      priceIds: ['price_old_founding'],
      reason: 'unknown_price',
      sessionId: 'cs_old',
    });
  });

  it('allows Family prices and refuses list prices on a paid session after the cutoff', () => {
    const env = {
      ...ENV,
      STRIPE_PRICE_V2_FAMILY_ANNUAL_CAD: 'price_family_yr_cad',
      STRIPE_PRICE_V2_FAMILY_MONTHLY_USD: 'price_family_mo_usd',
    };
    expect(
      decidePaidSessionGrant(
        checkout({
          id: 'cs_list',
          metadata: { tier: 'plus', priceId: 'price_cad_mo' },
          payment_link: 'plink_year',
        }),
        AFTER,
        env,
      ),
    ).toMatchObject({ status: 'disallowed', reason: 'not_v2' });
    expect(
      decidePaidSessionGrant(
        checkout({
          id: 'cs_family',
          metadata: { tier: 'family', priceId: 'price_family_yr_cad' },
        }),
        AFTER,
        env,
      ),
    ).toEqual({ status: 'allow' });
    expect(
      decidePaidSessionGrant(
        checkout({
          id: 'cs_family_killed',
          metadata: { tier: 'family', priceId: 'price_family_yr_cad' },
        }),
        AFTER,
        { ...env, PRICING_V2_ENABLED: 'false' },
      ),
    ).toEqual({ status: 'allow' });
    expect(
      decidePaidSessionGrant(
        checkout({
          id: 'cs_list_killed',
          metadata: { tier: 'plus', priceId: 'price_cad_mo' },
        }),
        AFTER,
        { ...env, PRICING_V2_ENABLED: 'false' },
      ),
    ).toMatchObject({ status: 'disallowed', reason: 'not_v2' });
  });

  it('refuses invoice.paid on a new list-price subscription during the window, not a renewal', () => {
    expect(
      decidePaidSessionGrant(
        {
          id: 'evt_inv_new',
          type: 'invoice.paid',
          data: {
            object: {
              id: 'in_new',
              billing_reason: 'subscription_create',
              lines: { data: [{ price: { id: 'price_cad_mo' } }] },
            },
          },
        },
        BEFORE,
        ENV,
      ),
    ).toEqual({
      status: 'disallowed',
      priceIds: ['price_cad_mo'],
      reason: 'list_price',
      sessionId: 'in_new',
    });
    expect(
      decidePaidSessionGrant(
        {
          id: 'evt_inv_cycle',
          type: 'invoice.paid',
          data: {
            object: {
              billing_reason: 'subscription_cycle',
              lines: { data: [{ price: { id: 'price_cad_mo' } }] },
            },
          },
        },
        BEFORE,
        ENV,
      ),
    ).toEqual({ status: 'allow' });
  });
});

describe('decidePaidSessionGrant with plan_v2 on', () => {
  const env = {
    STRIPE_PRICE_V2_FAMILY_ANNUAL_CAD: 'price_v2_family',
    STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD: 'price_old_promo',
    STRIPE_PRICE_PLUS_MONTHLY: 'price_old_list',
  };

  it('allows a v2 price and refuses an old SKU on a new checkout', () => {
    expect(
      decidePaidSessionGrant(
        checkout({
          id: 'cs_v2',
          metadata: { priceId: 'price_v2_family' },
          line_items: { data: [{ price: { id: 'price_v2_family' } }] },
        }),
        BEFORE,
        env,
        { planV2: true },
      ),
    ).toEqual({ status: 'allow' });
    expect(
      decidePaidSessionGrant(
        checkout({
          id: 'cs_old',
          metadata: { priceId: 'price_old_promo' },
          line_items: { data: [{ price: { id: 'price_old_promo' } }] },
        }),
        BEFORE,
        env,
        { planV2: true },
      ),
    ).toEqual({
      status: 'disallowed',
      priceIds: ['price_old_promo'],
      reason: 'not_v2',
      sessionId: 'cs_old',
    });
  });

  it('refuses a new subscription on an old price and allows a renewal of one', () => {
    expect(
      decidePaidSessionGrant(
        {
          id: 'evt_created',
          type: 'customer.subscription.created',
          data: { object: { items: { data: [{ price: { id: 'price_old_list' } }] } } },
        },
        BEFORE,
        env,
        { planV2: true },
      ),
    ).toMatchObject({ status: 'disallowed', reason: 'not_v2' });
    expect(
      decidePaidSessionGrant(
        {
          id: 'evt_cycle',
          type: 'invoice.paid',
          data: {
            object: {
              billing_reason: 'subscription_cycle',
              lines: { data: [{ price: { id: 'price_old_list' } }] },
            },
          },
        },
        BEFORE,
        env,
        { planV2: true },
      ),
    ).toEqual({ status: 'allow' });
    expect(
      decidePaidSessionGrant(
        {
          id: 'evt_create_inv',
          type: 'invoice.paid',
          data: {
            object: {
              billing_reason: 'subscription_create',
              lines: { data: [{ price: { id: 'price_old_list' } }] },
            },
          },
        },
        BEFORE,
        env,
        { planV2: true },
      ),
    ).toMatchObject({ status: 'disallowed', reason: 'not_v2' });
  });
});
