import { describe, expect, it } from 'vitest';
import { type AxNode, cartFromAx } from './cart-witness';

function row(label: string, value: string): AxNode {
  return {
    role: 'row',
    children: [
      { role: 'rowheader', name: label },
      { role: 'cell', name: value },
    ],
  };
}

function cart(children: AxNode[]): AxNode {
  return { role: 'WebArea', name: 'Checkout', children };
}

describe('cartFromAx', () => {
  it('reads a cart table, including a non-resident fee in the fees', () => {
    const seen = cartFromAx(
      cart([
        row('Activity', 'Parent and Tot Swim'),
        row('Activity number', '88421'),
        row('Participant', 'Ada'),
        row('Date', 'Jul 11, 2026'),
        row('Time', '9:00 AM'),
        row('Quantity', '1'),
        row('Total', 'CAD 84.88'),
        row('Tax', '$0.00'),
        row('Fees', '$0.00'),
        row('Non-resident fee', 'CAD 12.00'),
      ]),
    );
    expect(seen.cart).toEqual({
      provider_course_id: '88421',
      session_label: 'Parent and Tot Swim',
      session_date: '2026-07-11',
      session_time: '09:00',
      participant_first_name: 'Ada',
      line_count: 1,
      quantity: 1,
    });
    expect(seen.totalCents).toBe(8488);
    expect(seen.taxCents).toBe(0);
    expect(seen.feesCents).toBe(1200);
    expect(seen.currency).toBe('cad');
  });

  it('reads a US amount and a 24-hour time', () => {
    const seen = cartFromAx(
      cart([
        row('Activity name', 'Tiny Tots Swim'),
        row('Barcode', '44110'),
        row('Participant name', 'Ada'),
        row('Start date', '2026-07-11'),
        row('Start time', '15:30'),
        row('Quantity', '1'),
        row('Total', '$36.00 USD'),
        row('Additional fees', 'USD 0.00'),
      ]),
    );
    expect(seen.cart?.session_label).toBe('Tiny Tots Swim');
    expect(seen.cart?.provider_course_id).toBe('44110');
    expect(seen.cart?.session_date).toBe('2026-07-11');
    expect(seen.cart?.session_time).toBe('15:30');
    expect(seen.totalCents).toBe(3600);
    expect(seen.feesCents).toBe(0);
    expect(seen.currency).toBe('usd');
  });

  it('counts two activities as two lines', () => {
    const seen = cartFromAx(
      cart([row('Activity', 'One'), row('Activity', 'Two'), row('Total', '$10.00')]),
    );
    expect(seen.cart?.line_count).toBe(2);
    expect(seen.cart?.session_label).toBe('One');
  });

  it('a blank tree is an empty cart', () => {
    expect(cartFromAx(null)).toEqual({
      cart: null,
      totalCents: null,
      taxCents: null,
      feesCents: null,
      currency: null,
    });
    expect(cartFromAx(cart([]))).toEqual({
      cart: null,
      totalCents: null,
      taxCents: null,
      feesCents: null,
      currency: null,
    });
  });

  it('a missing fees row stays unstated', () => {
    const seen = cartFromAx(cart([row('Activity', 'Swim'), row('Total', '$10.00')]));
    expect(seen.feesCents).toBeNull();
    expect(seen.totalCents).toBe(1000);
    expect(seen.currency).toBeNull();
  });
});
