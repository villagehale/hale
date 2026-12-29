import { describe, expect, it } from 'vitest';
import { type PlanReadOffer, type PlanReading, toPlanReading } from '../plan/reader';
import { planReadTerms, writerTerms } from './ask';
import { type BindResult, bindApproval } from './bind';
import type { SignupTermsShown } from './types';

type Session = SignupTermsShown['sessions'][number];

const session = (
  sessionId: string,
  cents: number | null,
  tax: Session['tax'] = 'included',
): Session => ({
  sessionId,
  rates: cents === null ? [] : [{ rate: 'resident', cents }],
  tax,
  source: 'course_model',
});

const shownWith = (...sessions: Session[]): SignupTermsShown => ({
  v: 1,
  read: 'course_model',
  program: { courseIds: ['c-1'], name: 'Parent and Tot Swim' },
  residency: 'resident',
  age: { fit: 'in_band', band: '4 to 6', rule: null },
  prerequisite: { required: 'no', quote: null },
  refund: null,
  currency: 'cad',
  countsAgainstSeason: false,
  priorChargeUnknown: false,
  sessions,
});

const SESSION_ROWS = ['s-1', 's-2'].map((id, index) => ({
  id,
  label: `Sat ${9 + index}:30`,
  startsAt: `2026-03-2${index + 1}T09:30:00`,
  endsAt: `2026-03-2${index + 1}T10:30:00`,
  full: false,
  priceCents: null,
}));

/** The model's reading of a yes to `choiceIds`, as the terms tool returns it. */
const modelYes = (
  text: string,
  maxPriceCents: number | null,
  choiceIds = ['s-1'],
): {
  reason: string;
  said: string | null;
  named: null;
  verdict: 'approve' | 'unclear';
  choiceIds: string[];
  maxPriceCents: number | null;
  waiverSaid: null;
  waiverAccepted: false;
  question: string | null;
  taxAccepted: boolean;
} => ({
  reason: 'r',
  said: text,
  named: null,
  verdict: 'approve',
  choiceIds,
  maxPriceCents,
  waiverSaid: null,
  waiverAccepted: false,
  question: null,
  taxAccepted: false,
});

function run(
  shown: SignupTermsShown,
  text: string,
  maxPriceCents: number | null,
  choiceIds = ['s-1'],
  modelOver: Partial<ReturnType<typeof modelYes>> = {},
): { reading: PlanReading | null; bound: BindResult | null } {
  const offer: PlanReadOffer = {
    status: 'pending',
    activity: 'Parent and Tot Swim',
    host: 'register.example-rec.test',
    opensAt: new Date('2026-02-24T11:30:00.000Z'),
    approvedPriceCents: null,
    plan: null,
    asksWaiver: false,
    sessions: SESSION_ROWS,
    terms: planReadTerms(shown),
  };
  const reading = toPlanReading(
    { ...modelYes(text, maxPriceCents, choiceIds), ...modelOver },
    offer,
    text,
  );
  if (reading?.verdict !== 'approve') return { reading, bound: null };
  const bound = bindApproval({
    shown,
    askedMessageId: 'm-1',
    sessions: SESSION_ROWS,
    activityLabel: 'Parent and Tot Swim',
    choiceIds: reading.choiceIds,
    ageFit: 'in_band',
    taxBound: { kind: 'rate', basisPoints: 1300 },
    timeZone: 'America/Toronto',
  });
  return { reading, bound };
}

const amountOf = (bound: BindResult | null, index = 0) =>
  bound?.kind === 'bound' ? bound.approved.sessions[index]?.amount : null;

const EXACT = (cents: number, plusTax: unknown = null) => ({
  kind: 'exact',
  cents: [cents],
  currency: 'cad',
  plusTax,
});

describe('a class that needs something first', () => {
  const needsLevel: SignupTermsShown = {
    ...shownWith(session('s-1', 12000)),
    prerequisite: { required: 'yes', quote: 'Must have completed Level 1' },
  };

  for (const text of ['yes', 'yes, she finished level 1']) {
    it(`"${text}" binds the price and the stop at checkout`, () => {
      const { reading, bound } = run(needsLevel, text, 12000, ['s-1'], { said: 'yes' });
      expect(reading?.verdict).toBe('approve');
      expect(bound?.kind === 'bound' && bound.approved.hold).toBe('prerequisite_unconfirmed');
      expect(amountOf(bound)).toEqual(EXACT(12000));
    });
  }
});

describe('what a yes to a stated price binds', () => {
  for (const [text, cents] of [
    ['yes please', 8488],
    ['sure, the 4pm one', 12000],
    ['yes for level 3', 12000],
  ] as const) {
    it(`binds the stated price and nothing else: ${text}`, () => {
      const { reading, bound } = run(shownWith(session('s-1', cents)), text, cents);
      expect(reading?.verdict).toBe('approve');
      expect(amountOf(bound)).toEqual(EXACT(cents));
      expect(bound?.kind === 'bound' && bound.approved.maxCents).toBe(cents);
    });
  }

  it('a plain yes to a plus-tax class binds the price and its tax (control)', () => {
    const { reading, bound } = run(shownWith(session('s-1', 12000, 'plus_tax')), 'yes', 12000);
    expect(reading?.verdict).toBe('approve');
    expect(amountOf(bound)).toEqual(EXACT(12000, { kind: 'rate', basisPoints: 1300 }));
  });

  it('the price said back on a plus-tax class binds when the model approved it', () => {
    const { reading, bound } = run(
      shownWith(session('s-1', 12000, 'plus_tax')),
      'yes, $120 is fine',
      12000,
      ['s-1'],
      { taxAccepted: true },
    );
    expect(reading?.verdict).toBe('approve');
    expect(amountOf(bound)).toEqual(EXACT(12000, { kind: 'rate', basisPoints: 1300 }));
  });

  it('"up to $80" on a class with two rates asks when the model reads a limit', () => {
    const twoRates: Session = {
      ...session('s-1', 8000),
      rates: [
        { rate: 'resident', cents: 8000 },
        { rate: 'non_resident', cents: 12000 },
      ],
    };
    const { reading, bound } = run(
      { ...shownWith(twoRates), residency: 'unknown' },
      'yes, up to $80',
      12000,
      ['s-1'],
      {
        verdict: 'unclear',
        said: null,
        choiceIds: [],
        maxPriceCents: null,
        question: 'May Hale pay the stated price?',
      },
    );
    expect(reading?.verdict).toBe('unclear');
    expect(bound).toBeNull();
  });

  it('a two-session pick asks when the model reads a limit beside it', () => {
    const shown = shownWith(session('s-1', 8000), session('s-2', 12000));
    const { reading, bound } = run(shown, 'yes both, $80', 12000, ['s-1', 's-2'], {
      verdict: 'unclear',
      said: null,
      choiceIds: [],
      maxPriceCents: null,
      question: 'May Hale pay the stated price?',
    });
    expect(reading?.verdict).toBe('unclear');
    expect(bound).toBeNull();
  });

  for (const text of ['yes, $84.88 is fine', 'oui, 84,88 $ ça va', '可以，84.88加币']) {
    it(`the stated price said back binds when the model approved it: ${text}`, () => {
      const { reading, bound } = run(shownWith(session('s-1', 8488)), text, 8488, ['s-1'], {
        taxAccepted: true,
      });
      expect(reading?.verdict).toBe('approve');
      expect(amountOf(bound)).toEqual(EXACT(8488));
    });
  }

  for (const text of [
    'yes up to $100',
    'level 3 100 dollars max',
    'last year it was $40 so this is fine',
    'yes, as long as it is under 150 bucks',
  ]) {
    it(`asks and binds nothing when the model reads a limit: ${text}`, () => {
      const { reading, bound } = run(shownWith(session('s-1', 12000)), text, 12000, ['s-1'], {
        verdict: 'unclear',
        said: null,
        choiceIds: [],
        maxPriceCents: null,
        question: 'May Hale pay the stated price?',
      });
      expect(reading).toMatchObject({ verdict: 'unclear', named: null });
      expect(reading?.verdict === 'unclear' && reading.question).toMatch(/stated price/);
      expect(bound).toBeNull();
    });
  }

  it('a figure the model took as the most, in no currency, asks and binds nothing', () => {
    const { reading, bound } = run(shownWith(session('s-1', 12000)), 'yes up to 100', 10000);
    expect(reading?.verdict).toBe('unclear');
    expect(bound).toBeNull();
  });

  it("a price stated for a session they did not pick is no echo of this one's", () => {
    const shown = shownWith(session('s-1', 8400), session('s-2', 12000));
    const { reading, bound } = run(shown, 'yes the second one, $84 max', 12000, ['s-2'], {
      verdict: 'unclear',
      said: null,
      choiceIds: [],
      maxPriceCents: null,
      question: 'May Hale pay the stated price?',
    });
    expect(reading?.verdict).toBe('unclear');
    expect(bound).toBeNull();
  });

  it('a limit on a free class asks when the model reads it', () => {
    const { reading } = run(shownWith(session('s-1', 0)), 'yes, up to $20', 0, ['s-1'], {
      verdict: 'unclear',
      said: null,
      choiceIds: [],
      maxPriceCents: null,
      question: 'May Hale go ahead with the free class?',
    });
    expect(reading?.verdict).toBe('unclear');
  });

  it('a plain yes to a free class binds free (control)', () => {
    const { bound } = run(shownWith(session('s-1', 0)), 'yes', 0);
    expect(amountOf(bound)).toEqual({ kind: 'free' });
  });
});

describe('what a yes to a session with no stated price binds', () => {
  it.each([
    ['yes', null],
    ['yes up to $150', 15000],
    ['yes up to ¥5000', 500000],
    ['500元', 50000],
    ['up to one fifty', 15000],
    ['yes, $100 or $150', 10000],
  ])('case %# binds the checkout hold and no amount', (text, modelFigure) => {
    const { reading, bound } = run(shownWith(session('s-1', null)), text, modelFigure);
    expect(reading).toMatchObject({ verdict: 'approve', maxPriceCents: 0 });
    expect(bound).toMatchObject({
      kind: 'bound',
      approved: { hold: 'price_unstated', maxCents: 0 },
    });
    expect(amountOf(bound)).toEqual({ kind: 'unstated' });
  });

  it('a plain yes to one priced and one unpriced session holds the whole pick', () => {
    const shown = shownWith(session('s-1', 12000), session('s-2', null));
    const { bound } = run(shown, 'yes both', 12000, ['s-1', 's-2']);
    expect(amountOf(bound, 0)).toEqual(EXACT(12000));
    expect(amountOf(bound, 1)).toEqual({ kind: 'unstated' });
    expect(bound).toMatchObject({ approved: { hold: 'price_unstated', maxCents: 0 } });
  });

  it('a limit beside a yes to that mix asks when the model reads it', () => {
    const shown = shownWith(session('s-1', 12000), session('s-2', null));
    const { reading, bound } = run(shown, 'yes both, up to $120', 12000, ['s-1', 's-2'], {
      verdict: 'unclear',
      said: null,
      choiceIds: [],
      maxPriceCents: null,
      question: 'May Hale pay the stated price?',
    });
    expect(reading?.verdict).toBe('unclear');
    expect(bound).toBeNull();
  });

  it('a free session beside an unpriced one is held, and is never called free', () => {
    const shown = shownWith(session('s-1', 0), session('s-2', null));
    const { bound } = run(shown, 'yes both', 0, ['s-1', 's-2']);
    expect(amountOf(bound, 0)).toEqual({ kind: 'free' });
    expect(amountOf(bound, 1)).toEqual({ kind: 'unstated' });
    expect(bound).toMatchObject({ approved: { hold: 'price_unstated', maxCents: 0 } });
    expect(writerTerms(shown)).toMatchObject({ free: false, unread: ['refund', 'price'] });
  });

  it('a priced class keeps its price and no hold (control)', () => {
    const { bound } = run(shownWith(session('s-1', 8488)), 'yes', 8488);
    expect(amountOf(bound)).toEqual(EXACT(8488));
    expect(bound).toMatchObject({ approved: { hold: null, maxCents: 8488 } });
  });
});

describe('tax unknown', () => {
  it('a yes the model marked as covering any tax binds the stated price and records that acceptance', () => {
    const text = 'Yes, $62.10 (plus tax if any) is fine';
    const shown = shownWith(session('s-1', 6210, 'unknown'));
    const offer: PlanReadOffer = {
      status: 'pending',
      activity: 'Gymnastics - Beginner',
      host: 'register.example-rec.test',
      opensAt: new Date('2026-02-24T11:30:00.000Z'),
      approvedPriceCents: null,
      plan: null,
      asksWaiver: false,
      sessions: SESSION_ROWS,
      terms: planReadTerms(shown),
    };
    const reading = toPlanReading(
      { ...modelYes(text, 6210), taxAccepted: true },
      offer,
      text,
    );
    expect(reading).toMatchObject({ verdict: 'approve', maxPriceCents: 6210, taxAccepted: true });
    const bound = bindApproval({
      shown,
      askedMessageId: 'm-1',
      sessions: SESSION_ROWS,
      activityLabel: 'Gymnastics - Beginner',
      choiceIds: ['s-1'],
      ageFit: 'in_band',
      taxBound: { kind: 'ceiling', basisPoints: 1500 },
      timeZone: 'America/Toronto',
      taxUnknownAccepted: true,
    });
    expect(amountOf(bound)).toEqual(EXACT(6210));
    expect(bound).toMatchObject({
      kind: 'bound',
      approved: { maxCents: 6210, taxUnknownAccepted: true },
    });
  });

  it('a yes the model did not mark as covering tax asks and binds nothing', () => {
    const { reading, bound } = run(
      shownWith(session('s-1', 6210, 'unknown')),
      'Yes, please sign her up, $62.10',
      6210,
      ['s-1'],
      { taxAccepted: false },
    );
    expect(reading?.verdict).toBe('unclear');
    expect(bound).toBeNull();
  });
});
