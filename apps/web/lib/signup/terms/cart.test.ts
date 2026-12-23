import { describe, expect, it } from 'vitest';
import { type CartForCompare, chargesNothing, compareCart, mostAllowedCents } from './cart';
import type { SignupTermsApprovedSession } from './types';

const who = { childFirstName: 'Ada', siblingFirstNames: [], timeZone: 'America/Toronto' };

const bound = (over: Partial<SignupTermsApprovedSession> = {}): SignupTermsApprovedSession => ({
  sessionId: 's-1',
  program: { courseIds: ['283993', 'ev-1'], name: 'Get Ready Public Speaking' },
  startsAt: '2026-03-28T09:30:00',
  sharesDate: false,
  amount: { kind: 'exact', cents: [8488], currency: 'cad', plusTax: null },
  ...over,
});

const cart = (over: Partial<CartForCompare> = {}): CartForCompare => ({
  provider_course_id: '283993',
  session_label: 'Get Ready Public Speaking',
  session_date: '2026-03-28',
  session_time: '09:30',
  participant_first_name: 'Ada',
  line_count: 1,
  quantity: 1,
  totalCents: 8488,
  taxCents: 0,
  feesCents: 0,
  currency: 'cad',
  ...over,
});

const plusTax = (basisPoints: number, kind: 'rate' | 'ceiling' = 'rate') =>
  bound({
    amount: {
      kind: 'exact',
      cents: [33627],
      currency: 'cad',
      plusTax: { kind, basisPoints },
    },
  });

describe('compareCart', () => {
  it('passes the exact cart at both stages (positive control)', () => {
    expect(compareCart(bound(), cart(), who, 'cart')).toEqual([]);
    expect(compareCart(bound(), cart(), who, 'final')).toEqual([]);
  });

  describe('the kid', () => {
    const named = (childFirstName: string, siblingFirstNames: string[], cartName: string) =>
      compareCart(
        bound(),
        cart({ participant_first_name: cartName }),
        { childFirstName, siblingFirstNames, timeZone: who.timeZone },
        'cart',
      ).includes('kid');

    it.each([
      ['the full stored name', 'Anne Marie', [], 'Anne Marie'],
      ['case and spacing aside', 'Anne Marie', [], '  anne   MARIE '],
      ['the stored name plus a surname', 'Anne Marie', [], 'Anne Marie Lovelace'],
      ['a shorter name no sibling shares', 'Anne Marie', ['Sophie'], 'Anne'],
      ['a stored short name plus a surname', 'Anne', ['Anne Marie'], 'Anne Lovelace'],
      ['the exact name beside a longer sibling', 'Anne', ['Anne Marie'], 'Anne'],
    ])('passes %s', (_case, child, siblings, cartName) => {
      expect(named(child, siblings, cartName)).toBe(false);
    });

    it.each([
      ['a sibling sharing the first word', 'Anne Marie', [], 'Anne Sophie'],
      ['a shorter name a sibling also starts with', 'Anne Marie', ['Anne Sophie'], 'Anne'],
      ['the exact name of a sibling', 'Anne', ['Anne Marie'], 'Anne Marie'],
      ['a name both children start', 'Anne', ['Anne Marie'], 'Anne Marie Lovelace'],
      ['another name', 'Ada', [], 'Sophie'],
    ])('stops on %s', (_case, child, siblings, cartName) => {
      expect(named(child, siblings, cartName)).toBe(true);
    });
  });

  it('one cent over stops', () => {
    expect(compareCart(bound(), cart({ totalCents: 8489 }), who, 'final')).toEqual(['price']);
    expect(compareCart(bound(), cart({ totalCents: 8489 }), who, 'cart')).toEqual(['price']);
  });

  it('one cent under stops at the final stage', () => {
    expect(compareCart(bound(), cart({ totalCents: 8487 }), who, 'final')).toEqual(['price']);
  });

  it('an extra fee stops as fees', () => {
    expect(compareCart(bound(), cart({ totalCents: 9488, feesCents: 1000 }), who, 'final')).toEqual(
      ['fees'],
    );
  });

  it('a non-resident rate on a resident binding stops', () => {
    expect(compareCart(bound(), cart({ totalCents: 9760 }), who, 'final')).toEqual(['price']);
  });

  it('another date with the same label stops', () => {
    expect(compareCart(bound(), cart({ session_date: '2026-04-04' }), who, 'cart')).toEqual([
      'session',
    ]);
  });

  it('the same date, time and price with a different label stops', () => {
    expect(
      compareCart(
        bound(),
        cart({ provider_course_id: null, session_label: 'Chess: Preschool' }),
        who,
        'cart',
      ),
    ).toEqual(['session']);
  });

  it('a different course id with a different class name stops', () => {
    expect(
      compareCart(
        bound(),
        cart({ provider_course_id: '344301', session_label: 'Chess: Preschool' }),
        who,
        'cart',
      ),
    ).toEqual(['session']);
  });

  it('a different course id with the same class name still stops on another date', () => {
    expect(
      compareCart(
        bound(),
        cart({ provider_course_id: '344301', session_date: '2026-04-04' }),
        who,
        'cart',
      ),
    ).toEqual(['session']);
  });

  describe('the approved detail id and the cart activity number', () => {
    const gymnastics = bound({
      sessionId: '205038-tue-1845',
      program: { courseIds: ['205038'], name: 'Gymnastics - Beginner' },
      startsAt: '2027-01-05T18:45:00',
      amount: { kind: 'exact', cents: [6210], currency: null, plusTax: null },
    });
    const line = cart({
      provider_course_id: '210034',
      session_label: 'Gymnastics - Beginner',
      session_date: '2027-01-05',
      session_time: '18:45',
      participant_first_name: 'Ada',
      quantity: 1,
      totalCents: 6210,
    });

    it('passes when the class, session, participant and price match', () => {
      expect(compareCart(gymnastics, line, who, 'cart')).toEqual([]);
      expect(compareCart(gymnastics, line, who, 'final')).toEqual([]);
    });

    it('passes when the approval stored no currency and the cart states cad at the same cents', () => {
      expect(gymnastics.amount).toMatchObject({ currency: null, cents: [6210] });
      expect(line.currency).toBe('cad');
      expect(line.totalCents).toBe(6210);
      expect(compareCart(gymnastics, line, who, 'cart')).toEqual([]);
      expect(compareCart(gymnastics, line, who, 'final')).toEqual([]);
    });

    it('passes when the cart prints the class name beside the activity number', () => {
      expect(
        compareCart(
          gymnastics,
          cart({
            ...line,
            provider_course_id: 'Gymnastics - Beginner - 210034',
            session_label: 'Gymnastics - Beginner - 210034',
          }),
          who,
          'cart',
        ),
      ).toEqual([]);
    });

    it('passes when both ids were stored and the cart shows the activity number', () => {
      expect(
        compareCart(
          bound({
            ...gymnastics,
            program: { courseIds: ['205038', '210034'], name: 'Gymnastics - Beginner' },
          }),
          line,
          who,
          'cart',
        ),
      ).toEqual([]);
    });

    it.each([
      ['another date', { session_date: '2027-01-12' }, ['session']],
      ['another time', { session_time: '19:45' }, ['session']],
      ['another class', { session_label: 'Gymnastics - Intermediate' }, ['session']],
      ['another child', { participant_first_name: 'Ben' }, ['kid']],
      ['another price', { totalCents: 6211 }, ['price']],
    ] as const)('still stops on %s', (_case, over, differences) => {
      expect(compareCart(gymnastics, cart({ ...line, ...over }), who, 'cart')).toEqual([
        ...differences,
      ]);
      expect(compareCart(gymnastics, cart({ ...line, ...over }), who, 'final')).toEqual([
        ...differences,
      ]);
    });

    it('still unread when the approval and the cart both leave currency unstated', () => {
      expect(compareCart(gymnastics, cart({ ...line, currency: null }), who, 'cart')).toEqual([
        'unread',
      ]);
    });
  });

  it('a null time passes when no other session shares the date', () => {
    expect(compareCart(bound(), cart({ session_time: null }), who, 'cart')).toEqual([]);
  });

  it('a null time stops when another session shares the date', () => {
    expect(
      compareCart(bound({ sharesDate: true }), cart({ session_time: null }), who, 'cart'),
    ).toEqual(['session']);
  });

  it('a cart time with no leading zero is the same time, and another time is not', () => {
    expect(compareCart(bound(), cart({ session_time: '9:30' }), who, 'cart')).toEqual([]);
    expect(compareCart(bound(), cart({ session_time: '9:45' }), who, 'cart')).toEqual(['session']);
  });

  it('an offset start compares in the portal zone', () => {
    expect(compareCart(bound({ startsAt: '2026-03-28T13:30:00Z' }), cart(), who, 'cart')).toEqual(
      [],
    );
  });

  it.each(['Addie', 'Ava'])('a different first name stops (%s)', (name) => {
    expect(compareCart(bound(), cart({ participant_first_name: name }), who, 'cart')).toEqual([
      'kid',
    ]);
  });

  it('quantity 2 stops', () => {
    expect(compareCart(bound(), cart({ quantity: 2 }), who, 'cart')).toEqual(['quantity']);
  });

  it('two lines stop', () => {
    expect(compareCart(bound(), cart({ line_count: 2 }), who, 'cart')).toEqual(['quantity']);
  });

  it('another currency stops', () => {
    expect(compareCart(bound(), cart({ currency: 'usd' }), who, 'final')).toEqual(['price']);
  });

  it('a null cart currency is unread', () => {
    expect(compareCart(bound(), cart({ currency: null }), who, 'final')).toEqual(['unread']);
  });

  it('an approval with no currency still stops on a different price', () => {
    const unstated = bound({
      amount: { kind: 'exact', cents: [6210], currency: null, plusTax: null },
    });
    expect(compareCart(unstated, cart({ totalCents: 6211, currency: 'cad' }), who, 'final')).toEqual([
      'price',
    ]);
  });

  it.each([
    ['provider_course_id and session_label', { provider_course_id: null, session_label: null }],
    ['session_date', { session_date: null }],
    ['participant_first_name', { participant_first_name: null }],
    ['line_count', { line_count: null }],
    ['quantity', { quantity: null }],
    ['totalCents', { totalCents: null }],
  ])('a null %s is unread', (_name, patch) => {
    expect(compareCart(bound(), cart(patch), who, 'final')).toContain('unread');
  });

  it('13% tax on a registry portal passes, two cents off fails', () => {
    const tax = 4372;
    expect(
      compareCart(plusTax(1300), cart({ totalCents: 33627 + tax, taxCents: tax }), who, 'final'),
    ).toEqual([]);
    expect(
      compareCart(
        plusTax(1300),
        cart({ totalCents: 33627 + tax + 2, taxCents: tax + 2 }),
        who,
        'final',
      ),
    ).toEqual(['price']);
  });

  it('on another portal 15% passes and over it fails', () => {
    const tax = 5044;
    expect(
      compareCart(
        plusTax(1500, 'ceiling'),
        cart({ totalCents: 33627 + tax, taxCents: tax }),
        who,
        'final',
      ),
    ).toEqual([]);
    expect(
      compareCart(
        plusTax(1500, 'ceiling'),
        cart({ totalCents: 33627 + tax + 1, taxCents: tax + 1 }),
        who,
        'final',
      ),
    ).toEqual(['price']);
  });

  it('a plus-tax cart with a null tax line is unread', () => {
    expect(
      compareCart(plusTax(1300), cart({ totalCents: 37999, taxCents: null }), who, 'final'),
    ).toEqual(['unread']);
  });

  it('a zero cart on a paid binding stops at the cart', () => {
    expect(compareCart(bound(), cart({ totalCents: 0 }), who, 'cart')).toEqual(['price']);
  });

  describe('a session with no stated price', () => {
    const unstated = bound({ amount: { kind: 'unstated' } });

    it.each([
      ['any total', { totalCents: 12345 }],
      ['no total', { totalCents: null }],
      ['no currency', { currency: null }],
    ])('passes the amount on %s: the hold stops the run', (_, over) => {
      expect(compareCart(unstated, cart(over), who, 'cart')).toEqual([]);
    });

    it.each([
      ['session', { session_date: '2027-01-01' }],
      ['kid', { participant_first_name: 'Grace' }],
      ['quantity', { quantity: 2 }],
    ])('still compares the %s', (difference, over) => {
      expect(compareCart(unstated, cart(over), who, 'cart')).toEqual([difference]);
    });

    it('allows nothing, and is never a $0 order', () => {
      expect(mostAllowedCents({ kind: 'unstated' })).toBe(0);
      expect(chargesNothing({ kind: 'unstated' }, 0)).toBe(false);
      expect(chargesNothing({ kind: 'free' }, 0)).toBe(true);
    });
  });

  it('a cart code is compared only when the page gave ids to compare it with', () => {
    const noIds = bound({ program: { courseIds: [], name: 'Parent & Tot Swim' } });
    const line = { provider_course_id: 'SW-881', session_label: 'Parent & Tot Swim' };
    expect(compareCart(noIds, cart(line), who, 'cart')).toEqual([]);
    expect(
      compareCart(noIds, cart({ ...line, session_label: 'Chess: Preschool' }), who, 'cart'),
    ).toEqual(['session']);
  });

  it('a binding with neither ids nor a name cannot pass a cart', () => {
    const blind = bound({ program: { courseIds: [], name: null } });
    expect(compareCart(blind, cart({ session_label: 'Anything' }), who, 'cart')).toEqual([
      'unread',
    ]);
  });

  describe('a class free at one rate and paid at the other', () => {
    const pair = bound({
      amount: { kind: 'exact', cents: [0, 4000], currency: 'cad', plusTax: null },
    });

    it('passes a $0 cart, with no currency to read, at both stages', () => {
      const zero = cart({ totalCents: 0, currency: null, taxCents: null, feesCents: null });
      expect(compareCart(pair, zero, who, 'cart')).toEqual([]);
      expect(compareCart(pair, zero, who, 'final')).toEqual([]);
    });

    it('passes the paid rate and nothing else', () => {
      expect(compareCart(pair, cart({ totalCents: 4000 }), who, 'cart')).toEqual([]);
      expect(compareCart(pair, cart({ totalCents: 4000 }), who, 'final')).toEqual([]);
      expect(compareCart(pair, cart({ totalCents: 2000 }), who, 'final')).toEqual(['price']);
      expect(compareCart(pair, cart({ totalCents: 4001 }), who, 'cart')).toEqual(['price']);
    });
  });

  it('a free binding passes on exactly zero, with no currency, and stops on one cent', () => {
    const free = bound({ amount: { kind: 'free' } });
    expect(
      compareCart(free, cart({ totalCents: 0, currency: null, feesCents: null }), who, 'final'),
    ).toEqual([]);
    expect(compareCart(free, cart({ totalCents: 100, currency: null }), who, 'final')).toEqual([
      'price',
    ]);
    expect(compareCart(free, cart({ totalCents: 100, currency: null }), who, 'cart')).toEqual([
      'price',
    ]);
  });
});
