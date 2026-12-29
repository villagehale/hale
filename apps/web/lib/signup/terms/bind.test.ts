import { describe, expect, it } from 'vitest';
import { type BindInput, bindApproval, holdAfterAgeFit } from './bind';
import { signupTermsApprovedSchema } from './store';
import type { SignupTermsShown } from './types';

const shown = (over: Partial<SignupTermsShown> = {}): SignupTermsShown => ({
  v: 1,
  read: 'course_model',
  program: { courseIds: ['283993'], name: 'Get Ready Public Speaking' },
  residency: 'resident',
  age: { fit: 'in_band', band: '4 to 6', rule: null },
  prerequisite: { required: 'no', quote: null },
  refund: null,
  currency: 'cad',
  countsAgainstSeason: false,
  priorChargeUnknown: false,
  sessions: [
    {
      sessionId: 's-1',
      rates: [
        { rate: 'resident', cents: 8488 },
        { rate: 'non_resident', cents: 9760 },
      ],
      tax: 'included',
      source: 'course_model',
    },
  ],
  ...over,
});

const input = (over: Partial<BindInput> = {}): BindInput => ({
  shown: shown(),
  askedMessageId: 'm-1',
  sessions: [{ id: 's-1', label: 'Sat 9:30', startsAt: '2026-03-28T09:30:00' }],
  activityLabel: null,
  choiceIds: ['s-1'],
  ageFit: 'in_band',
  taxBound: { kind: 'rate', basisPoints: 1300 },
  timeZone: 'America/Toronto',
  ...over,
});

describe('bindApproval', () => {
  it('a known resident binds the resident rate only', () => {
    const got = bindApproval(input());
    expect(got.kind).toBe('bound');
    if (got.kind !== 'bound') return;
    expect(got.approved.sessions[0]?.amount).toEqual({
      kind: 'exact',
      cents: [8488],
      currency: 'cad',
      plusTax: null,
    });
    expect(got.approved.maxCents).toBe(8488);
    expect(got.approved.hold).toBeNull();
    expect(got.approved.quantity).toBe(1);
  });

  it('a session that was never shown binds nothing, whatever money they wrote', () => {
    const got = bindApproval(
      input({
        sessions: [
          { id: 's-1', label: 'Sat 9:30', startsAt: '2026-03-28T09:30:00' },
          { id: 's-2', label: 'Sun 9:30', startsAt: '2026-03-29T09:30:00' },
        ],
        choiceIds: ['s-2'],
      }),
    );
    expect(got).toEqual({ kind: 'terms_unsent' });
  });

  it('a known non-resident binds the non-resident rate only', () => {
    const got = bindApproval(input({ shown: shown({ residency: 'non_resident' }) }));
    expect(got.kind === 'bound' && got.approved.sessions[0]?.amount).toMatchObject({
      cents: [9760],
    });
  });

  it('unknown residency binds both rates', () => {
    const got = bindApproval(input({ shown: shown({ residency: 'unknown' }) }));
    expect(got.kind === 'bound' && got.approved.sessions[0]?.amount).toMatchObject({
      cents: [8488, 9760],
    });
    expect(got.kind === 'bound' && got.approved.maxCents).toBe(9760);
  });

  it('no rate binds the checkout hold, with no amount and a $0 maximum', () => {
    const noRate = shown({
      sessions: [{ sessionId: 's-1', rates: [], tax: 'unknown', source: 'offer' }],
    });
    const got = bindApproval(input({ shown: noRate }));
    expect(got.kind === 'bound' && got.approved.sessions[0]?.amount).toEqual({ kind: 'unstated' });
    expect(got.kind === 'bound' && got.approved.maxCents).toBe(0);
    expect(got.kind === 'bound' && got.approved.hold).toBe('price_unstated');
  });

  it.each([
    ['an earlier possible charge', { priorChargeUnknown: true }, 'in_band', 'prior_charge_unknown'],
    ['an unconfirmed age', {}, 'unknown', 'age_unconfirmed'],
  ] as const)('%s outranks the price hold', (_, over, ageFit, hold) => {
    const noRate = shown({
      ...over,
      sessions: [{ sessionId: 's-1', rates: [], tax: 'unknown', source: 'offer' }],
    });
    const got = bindApproval(input({ shown: noRate, ageFit }));
    expect(got.kind === 'bound' && got.approved.hold).toBe(hold);
    expect(got.kind === 'bound' && got.approved.maxCents).toBe(0);
  });

  it('a choice that is not among the sessions binds nothing', () => {
    expect(bindApproval(input({ choiceIds: ['s-9'] }))).toEqual({ kind: 'terms_unsent' });
  });

  it('a free class binds free, at zero', () => {
    const free = shown({
      sessions: [
        {
          sessionId: 's-1',
          rates: [{ rate: 'flat', cents: 0 }],
          tax: 'included',
          source: 'course_model',
        },
      ],
    });
    const got = bindApproval(input({ shown: free }));
    expect(got.kind === 'bound' && got.approved.sessions[0]?.amount).toEqual({ kind: 'free' });
    expect(got.kind === 'bound' && got.approved.maxCents).toBe(0);
  });

  it('plus-tax binds the tax bound, and the maximum carries it', () => {
    const taxed = shown({
      sessions: [
        {
          sessionId: 's-1',
          rates: [{ rate: 'resident', cents: 33627 }],
          tax: 'plus_tax',
          source: 'course_model',
        },
      ],
    });
    const got = bindApproval(input({ shown: taxed }));
    expect(got.kind === 'bound' && got.approved.sessions[0]?.amount).toMatchObject({
      cents: [33627],
      plusTax: { kind: 'rate', basisPoints: 1300 },
    });
    // 13% of $336.27 is $43.72, plus the one cent the rate check allows.
    expect(got.kind === 'bound' && got.approved.maxCents).toBe(33627 + 4372 + 1);
  });

  it('tax-unknown acceptance is recorded and does not raise the maximum', () => {
    const unknown = shown({
      sessions: [
        {
          sessionId: 's-1',
          rates: [{ rate: 'flat', cents: 6210 }],
          tax: 'unknown',
          source: 'page_quote',
        },
      ],
    });
    const got = bindApproval(input({ shown: unknown, taxUnknownAccepted: true }));
    expect(got.kind === 'bound' && got.approved.sessions[0]?.amount).toMatchObject({
      cents: [6210],
      plusTax: null,
    });
    expect(got.kind === 'bound' && got.approved.maxCents).toBe(6210);
    expect(got.kind === 'bound' && got.approved.taxUnknownAccepted).toBe(true);
  });

  describe('a class that needs something first', () => {
    const needs = { prerequisite: { required: 'yes' as const, quote: 'Level 2 required' } };
    const holdOf = (result: ReturnType<typeof bindApproval>) =>
      result.kind === 'bound' ? result.approved.hold : result.kind;

    it('binds, and holds at checkout', () => {
      expect(holdOf(bindApproval(input({ shown: shown(needs) })))).toBe('prerequisite_unconfirmed');
    });

    it('a page that says there is none holds nothing', () => {
      const page = shown({ prerequisite: { required: 'no', quote: null } });
      expect(holdOf(bindApproval(input({ shown: page })))).toBeNull();
    });

    it('a page Hale could not read on this holds, after the age and price holds', () => {
      const prerequisite = { required: 'unknown' as const, quote: null };
      const unread = shown({ prerequisite });
      const unpriced = shown({
        prerequisite,
        sessions: [{ sessionId: 's-1', rates: [], tax: 'unknown', source: 'offer' }],
      });
      expect(holdOf(bindApproval(input({ shown: unread })))).toBe('prerequisite_unconfirmed');
      expect(holdOf(bindApproval(input({ shown: unread, ageFit: 'unknown' })))).toBe(
        'age_unconfirmed',
      );
      expect(holdOf(bindApproval(input({ shown: unpriced })))).toBe('price_unstated');
    });

    it('comes after an earlier charge and a site option, and before the other holds', () => {
      const site = shown({
        ...needs,
        sessions: [{ sessionId: 's-1', rates: [], tax: 'unknown', source: 'site_option' }],
      });
      const unpriced = shown({
        ...needs,
        sessions: [{ sessionId: 's-1', rates: [], tax: 'unknown', source: 'offer' }],
      });
      expect(holdOf(bindApproval(input({ shown: { ...site, priorChargeUnknown: true } })))).toBe(
        'prior_charge_unknown',
      );
      expect(holdOf(bindApproval(input({ shown: site })))).toBe('site_option');
      expect(holdOf(bindApproval(input({ shown: shown(needs), ageFit: 'unknown' })))).toBe(
        'prerequisite_unconfirmed',
      );
      expect(holdOf(bindApproval(input({ shown: unpriced })))).toBe('prerequisite_unconfirmed');
    });

    it('survives the stored approval schema', () => {
      const bound = bindApproval(input({ shown: shown(needs) }));
      if (bound.kind !== 'bound') throw new Error(bound.kind);
      expect(signupTermsApprovedSchema.parse(bound.approved).hold).toBe('prerequisite_unconfirmed');
    });
  });

  it('a child now outside the band does not bind', () => {
    expect(bindApproval(input({ ageFit: 'outside_band' }))).toEqual({ kind: 'outside_band' });
  });

  it('an unknown age binds and holds at checkout', () => {
    const got = bindApproval(input({ ageFit: 'unknown' }));
    expect(got.kind === 'bound' && got.approved.hold).toBe('age_unconfirmed');
  });

  it('terms that never reached the parent bind nothing', () => {
    expect(bindApproval(input({ askedMessageId: null }))).toEqual({ kind: 'terms_unsent' });
  });

  it('an earlier unknown charge holds, ahead of an unknown age', () => {
    const got = bindApproval(
      input({ shown: shown({ priorChargeUnknown: true }), ageFit: 'unknown' }),
    );
    expect(got.kind === 'bound' && got.approved.hold).toBe('prior_charge_unknown');
  });

  it('a site option holds', () => {
    const option = shown({
      sessions: [
        {
          sessionId: 's-1',
          rates: [{ rate: 'flat', cents: 8488 }],
          tax: 'unknown',
          source: 'site_option',
        },
      ],
    });
    const got = bindApproval(input({ shown: option }));
    expect(got.kind === 'bound' && got.approved.hold).toBe('site_option');
  });

  it('marks a session that shares its start date with another offered one', () => {
    const two = input({
      sessions: [
        { id: 's-1', label: 'Sat 9:30', startsAt: '2026-03-28T09:30:00' },
        { id: 's-2', label: 'Sat 11:00', startsAt: '2026-03-28T11:00:00' },
      ],
      shown: shown({
        sessions: ['s-1', 's-2'].map((sessionId) => ({
          sessionId,
          rates: [{ rate: 'resident' as const, cents: 8488 }],
          tax: 'included' as const,
          source: 'course_model' as const,
        })),
      }),
    });
    const got = bindApproval(two);
    expect(got.kind === 'bound' && got.approved.sessions[0]?.sharesDate).toBe(true);
  });

  it('keeps the ranked order of the choices', () => {
    const two = input({
      sessions: [
        { id: 's-1', label: 'Sat 9:30', startsAt: '2026-03-28T09:30:00' },
        { id: 's-2', label: 'Sun 11:00', startsAt: '2026-03-29T11:00:00' },
      ],
      choiceIds: ['s-2', 's-1'],
      shown: shown({
        sessions: ['s-1', 's-2'].map((sessionId) => ({
          sessionId,
          rates: [{ rate: 'resident' as const, cents: 8488 }],
          tax: 'included' as const,
          source: 'course_model' as const,
        })),
      }),
    });
    const got = bindApproval(two);
    expect(got.kind === 'bound' && got.approved.sessions.map((s) => s.sessionId)).toEqual([
      's-2',
      's-1',
    ]);
  });

  it('with no program name on the page, the name bound is the offer activity', () => {
    const got = bindApproval(
      input({
        shown: shown({ program: { courseIds: [], name: null } }),
        activityLabel: 'Parent & Tot Swim',
      }),
    );
    expect(got.kind === 'bound' && got.approved.sessions[0]?.program).toEqual({
      courseIds: [],
      name: 'Parent & Tot Swim',
    });
  });

  it('a name the page gave wins over the activity', () => {
    const got = bindApproval(input({ activityLabel: 'Speaking class' }));
    expect(got.kind === 'bound' && got.approved.sessions[0]?.program.name).toBe(
      'Get Ready Public Speaking',
    );
  });

  it('with neither, no name is bound: a session label is not a class name', () => {
    const got = bindApproval(input({ shown: shown({ program: { courseIds: [], name: null } }) }));
    expect(got.kind === 'bound' && got.approved.sessions[0]?.program.name).toBeNull();
  });

  describe('a class free for residents and paid for others', () => {
    const pair = shown({
      residency: 'unknown',
      sessions: [
        {
          sessionId: 's-1',
          rates: [
            { rate: 'resident', cents: 0 },
            { rate: 'non_resident', cents: 4000 },
          ],
          tax: 'included',
          source: 'course_model',
        },
      ],
    });

    it('binds both rates while residency is unknown, in a row the store can read back', () => {
      const got = bindApproval(input({ shown: pair }));
      expect(got.kind === 'bound' && got.approved.sessions[0]?.amount).toEqual({
        kind: 'exact',
        cents: [0, 4000],
        currency: 'cad',
        plusTax: null,
      });
      expect(got.kind === 'bound' && got.approved.maxCents).toBe(4000);
      expect(
        got.kind === 'bound' && signupTermsApprovedSchema.safeParse(got.approved).success,
      ).toBe(true);
    });

    it('binds the free rate alone for a known resident', () => {
      const got = bindApproval(input({ shown: { ...pair, residency: 'resident' } }));
      expect(got.kind === 'bound' && got.approved.sessions[0]?.amount).toEqual({ kind: 'free' });
    });

    it('a stored amount of only zero cents is not an exact price', () => {
      const got = bindApproval(input({ shown: pair }));
      if (got.kind !== 'bound') throw new Error('not bound');
      const zeroes = {
        ...got.approved,
        sessions: got.approved.sessions.map((session) => ({
          ...session,
          amount: { ...session.amount, cents: [0] },
        })),
      };
      expect(signupTermsApprovedSchema.safeParse(zeroes).success).toBe(false);
    });
  });
});

describe('holdAfterAgeFit', () => {
  it('a later unknown age keeps a yes that bound no age hold', () => {
    const got = bindApproval(input());
    if (got.kind !== 'bound') throw new Error('not bound');
    expect(got.approved.hold).toBeNull();
    expect(holdAfterAgeFit(shown(), got.approved, 'unknown')).toBeNull();
  });

  it('a later unknown age keeps the age hold the yes already bound', () => {
    const got = bindApproval(input({ ageFit: 'unknown' }));
    if (got.kind !== 'bound') throw new Error('not bound');
    expect(got.approved.hold).toBe('age_unconfirmed');
    expect(holdAfterAgeFit(shown(), got.approved, 'unknown')).toBe('age_unconfirmed');
  });

  it('a later outside-band age holds a yes that had no age hold', () => {
    const got = bindApproval(input());
    if (got.kind !== 'bound') throw new Error('not bound');
    expect(holdAfterAgeFit(shown(), got.approved, 'outside_band')).toBe('age_unconfirmed');
  });

  it('a later in-band age clears an age hold the yes had bound', () => {
    const got = bindApproval(input({ ageFit: 'unknown' }));
    if (got.kind !== 'bound') throw new Error('not bound');
    expect(got.approved.hold).toBe('age_unconfirmed');
    expect(holdAfterAgeFit(shown(), got.approved, 'in_band')).toBeNull();
  });
});
