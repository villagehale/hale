import { describe, expect, it, vi } from 'vitest';
import type { ActiveNetActivityFacts, ActiveNetTermFacts } from '~/lib/signup/activenet-detail';
import type { PlanReplyFacts } from '~/lib/signup/plan/writer';
import {
  type IntakeActivityDeps,
  ageFitForKnownAge,
  childrenForProvision,
  httpsUrlsIn,
  intakeActivityReply,
  intakeActivityUrl,
  pickedListingPage,
  spokenChildAge,
} from './activity-handoff';

const SOCCER = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/55821';
const CONNECT = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=hale';

const ACTIVITY: ActiveNetActivityFacts = {
  name: 'Saturday Soccer',
  priceCents: 12000,
  opensAt: null,
  sessions: [
    {
      id: '55821-sat',
      label: 'Saturday 10:00 at Agincourt Cmty Rec Centre',
      startsAt: '2026-09-12T14:00:00.000Z',
      endsAt: '2026-09-12T15:00:00.000Z',
      full: false,
      priceCents: 12000,
    },
  ],
};

const TERMS: ActiveNetTermFacts = {
  activityId: '55821',
  name: 'Saturday Soccer',
  priceCents: 12000,
  refundQuote: 'Refunds up to 7 days before the first class.',
  ageBand: '3 to 5 years',
  ageRule: null,
  ageAsOf: 'today',
  prerequisite: { required: 'no', quote: null },
  currency: 'cad',
  tax: 'included',
};

const OFFER =
  "Saturday Soccer at Agincourt Cmty Rec Centre is $120. Refunds up to 7 days before the first class. The page says ages 3 to 5. I can sign Leo up and I'll stop at checkout so you can pay.";

const CHINESE =
  '周六足球是 Saturday Soccer，在 Agincourt Cmty Rec Centre，120加元。开课前7天可退。页面写的是3到5岁。我可以帮孩子报名，付款那一步停下来给你。';

function readers() {
  return {
    readActivity: vi.fn(async () => ACTIVITY),
    readTerms: vi.fn(async () => TERMS),
  };
}

describe('intake activity handoff', () => {
  it('reads an ActiveNet link and offers that activity, not the walk', async () => {
    const read = readers();
    const recordOffer = vi.fn(async () => ({ ok: true as const, text: OFFER }));
    const result = await intakeActivityReply(
      {
        parentWords: `can you sign Leo up ${SOCCER}`,
        signupAsk: true,
        childName: 'Leo',
        language: 'en',
        now: new Date('2026-09-01T15:00:00.000Z'),
        timeZone: 'America/Toronto',
        familyId: 'family-1',
        parentUserId: 'parent-1',
      },
      {
        ...read,
        recordOffer,
        childFor: async () => ({ id: 'child-leo', name: 'Leo' }),
      },
    );
    expect(result && 'body' in result).toBe(true);
    if (!result || !('body' in result)) return;
    expect(read.readActivity).toHaveBeenCalledWith(SOCCER);
    expect(recordOffer).toHaveBeenCalledWith(
      expect.objectContaining({ url: SOCCER, childId: 'child-leo', childName: 'Leo' }),
    );
    expect(result.body).toContain('Saturday Soccer');
    expect(result.body).toContain('Agincourt Cmty Rec Centre');
    expect(result.body).toContain('Refunds up to 7 days');
    expect(result.body).toContain('3 to 5');
    expect(result.body).toContain('stop at checkout');
    expect(result.body).not.toContain('Guardian Swim');
    expect(result.body).not.toMatch(/can't open links|don't do sign-ups/i);
    expect(result.bubbles.at(-1)).toBe(SOCCER);
    expect(result.bubbles.slice(0, -1).join('\n')).not.toContain('https://');
  });

  it('uses the linked activity when the parent writes in Chinese', async () => {
    const read = readers();
    const write = vi.fn(async () => CHINESE);
    const result = await intakeActivityReply(
      {
        parentWords: `孩子想踢球 ${SOCCER}`,
        signupAsk: true,
        childName: null,
        language: 'zh',
        now: new Date('2026-09-01T15:00:00.000Z'),
        timeZone: 'America/Toronto',
        familyId: null,
        parentUserId: null,
      },
      { ...read, write },
    );
    expect(result && 'body' in result).toBe(true);
    if (!result || !('body' in result)) return;
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({ activityLabel: 'Saturday Soccer', language: 'zh' }),
    );
    expect(result.activityName).toBe('Saturday Soccer');
    expect(result.body).toContain('Saturday Soccer');
    expect(result.body).toContain('Agincourt Cmty Rec Centre');
    expect(result.body).not.toContain('Guardian Swim');
    expect(result.bubbles.at(-1)).toBe(SOCCER);
  });

  it('does not read a connect link unless they asked to sign up', async () => {
    const readActivity = vi.fn(async () => ACTIVITY);
    expect(intakeActivityUrl({ parentWords: CONNECT, signupAsk: false })).toBeNull();
    const result = await intakeActivityReply(
      {
        parentWords: CONNECT,
        signupAsk: false,
        childName: null,
        language: 'en',
        now: new Date('2026-09-01T15:00:00.000Z'),
        timeZone: null,
        familyId: null,
        parentUserId: null,
      },
      { readActivity },
    );
    expect(result).toBeNull();
    expect(readActivity).not.toHaveBeenCalled();
  });

  it('finds the https link and leaves other schemes', () => {
    expect(httpsUrlsIn(`see ${SOCCER} and javascript:alert(1)`)).toEqual([SOCCER]);
  });

  it('does not hand an older link to a later name', () => {
    expect(
      intakeActivityUrl({
        parentWords: 'Sam',
        earlier: [`can you sign Leo up ${SOCCER}`],
        signupAsk: false,
      }),
    ).toBeNull();
  });

  it('uses a link from the same burst when this signup ask has none', () => {
    expect(
      intakeActivityUrl({
        parentWords: 'yes sign him up',
        earlier: [`can you sign Leo up ${SOCCER}`],
        signupAsk: true,
      }),
    ).toBe(SOCCER);
  });

  it('reads a link glued to the words in front of it', () => {
    const glued = `帮我给Leo报这个${SOCCER}`;
    expect(glued.includes(' ')).toBe(false);
    expect(httpsUrlsIn(glued)).toEqual([SOCCER]);
    expect(intakeActivityUrl({ parentWords: glued, signupAsk: true })).toBe(SOCCER);
  });

  it('reads an ActiveNet link written without https://', () => {
    const bare = SOCCER.replace(/^https:\/\//u, '');
    expect(httpsUrlsIn(`sign Leo up ${bare}`)).toEqual([SOCCER]);
    expect(httpsUrlsIn(`帮我给Leo报这个${bare}`)).toEqual([SOCCER]);
    expect(intakeActivityUrl({ parentWords: bare, signupAsk: false })).toBe(SOCCER);
  });

  it('hands a signup ask with no link to the activity just offered', async () => {
    const read = readers();
    const write = vi.fn(async () => OFFER);
    const result = await intakeActivityReply(
      {
        parentWords: 'sign Leo up for the Saturday one',
        signupAsk: true,
        signupPage: SOCCER,
        offeredPages: [SOCCER],
        childName: 'Leo',
        language: 'en',
        now: new Date('2026-09-01T15:00:00.000Z'),
        timeZone: 'America/Toronto',
        familyId: null,
        parentUserId: null,
      },
      { ...read, write },
    );
    expect(result && 'body' in result && result.body.length > 0).toBe(true);
    if (!result || !('body' in result)) return;
    expect(read.readActivity).toHaveBeenCalledWith(SOCCER);
    expect(result.body).toContain('Saturday Soccer');
    expect(result.body).toContain('Agincourt Cmty Rec Centre');
    expect(result.bubbles.at(-1)).toBe(SOCCER);
  });

  it('tells the writer the place, the refund, the computed age, and the parent words', async () => {
    const write = vi.fn(async (_facts: PlanReplyFacts) => '周六的足球，我填到付款那一步停下。');
    const now = new Date('2026-12-14T15:00:00.000Z');
    const result = await intakeActivityReply(
      {
        parentWords: '帮我给Leo报这个',
        signupAsk: true,
        signupPage: SOCCER,
        offeredPages: [SOCCER],
        childName: 'Leo',
        language: 'en',
        now,
        timeZone: 'America/Toronto',
        familyId: 'family-1',
        parentUserId: 'parent-1',
      },
      {
        readActivity: async () => ({ ...ACTIVITY, venue: 'Toronto Pan Am Sports Centre' }),
        readTerms: async () => ({
          ...TERMS,
          ageRule: {
            MinAge: 3,
            MinAgeMonths: 0,
            MaxAge: 5,
            MaxAgeMonths: 0,
            StartDateValue: null,
          },
          ageAsOf: 'today',
        }),
        write,
        childFor: async () => ({ id: 'child-leo', name: 'Leo' }),
        childBirth: async () => ({
          dateOfBirth: '2020-09-20',
          dobPrecision: 'exact',
        }),
      },
    );
    expect(result && 'body' in result && result.body).toContain(SOCCER);
    const facts = write.mock.calls[0]?.[0];
    if (!facts) throw new Error('writer was not called');
    expect(facts.venue).toBe('Toronto Pan Am Sports Centre');
    expect(facts.parentWords).toContain('帮我给Leo报这个');
    expect(facts.terms?.refund).toContain('Refunds');
    expect(facts.terms?.ageBand).toBe('3 to 5 years');
    expect(spokenChildAge('2020-09-20', now)).toEqual({ years: 6, months: 2 });
    expect(facts.childAge).toEqual({ years: 6, months: 2 });
    expect(facts.terms?.ageFit).toBe('outside_band');
    expect(JSON.stringify(facts)).not.toContain('2020-09-20');
  });

  it('uses a known age of 6 against 6 to under 9, and does not save an offer outside the band', async () => {
    const underNine = {
      MinAge: 6,
      MinAgeMonths: 0,
      MaxAge: 8,
      MaxAgeMonths: 11,
      StartDateValue: null,
    };
    expect(ageFitForKnownAge(underNine, { months: 72, precision: 'years' })).toBe('in_band');
    expect(ageFitForKnownAge(underNine, { months: 108, precision: 'years' })).toBe('outside_band');
    const write = vi.fn(async (_facts: PlanReplyFacts) => OFFER);
    const storeOffer = vi.fn<NonNullable<IntakeActivityDeps['storeOffer']>>(async () => ({
      ok: true,
    }));
    const database = {} as never;
    const saved = await intakeActivityReply(
      {
        parentWords: `sign him up ${SOCCER}`,
        signupAsk: true,
        childName: null,
        language: 'en',
        now: new Date('2026-12-14T15:00:00.000Z'),
        timeZone: 'America/Toronto',
        familyId: 'family-1',
        parentUserId: 'parent-1',
        database,
        knownAge: { months: 72, precision: 'years' },
      },
      {
        readActivity: async () => ACTIVITY,
        readTerms: async () => ({
          ...TERMS,
          ageBand: 'at least 6 but less than 9',
          ageRule: underNine,
        }),
        write,
        childFor: async () => ({ id: 'child-1', name: null }),
        childBirth: async () => null,
        storeOffer,
      },
    );
    expect(saved && 'body' in saved && saved.body).toContain(SOCCER);
    const facts = write.mock.calls[0]?.[0];
    expect(facts?.childAge).toEqual({ years: 6, months: 0 });
    expect(facts?.terms?.ageFit).toBe('in_band');
    expect(facts?.terms?.hold).toBeNull();
    expect(storeOffer).toHaveBeenCalled();
    const stored = storeOffer.mock.calls[0]?.[0];
    expect(stored?.terms?.shown?.age?.fit).toBe('in_band');
    expect(stored?.terms?.shown?.refund?.quote).toContain('Refunds');
    expect(JSON.stringify(facts)).not.toContain('dateOfBirth');

    storeOffer.mockClear();
    const outside = await intakeActivityReply(
      {
        parentWords: `sign him up ${SOCCER}`,
        signupAsk: true,
        childName: 'Leo',
        language: 'en',
        now: new Date('2026-12-14T15:00:00.000Z'),
        timeZone: 'America/Toronto',
        familyId: 'family-1',
        parentUserId: 'parent-1',
        database,
        knownAge: { months: 108, precision: 'years' },
      },
      {
        readActivity: async () => ACTIVITY,
        readTerms: async () => ({
          ...TERMS,
          ageBand: 'at least 6 but less than 9',
          ageRule: underNine,
        }),
        write: async () => OFFER,
        childFor: async () => ({ id: 'child-leo', name: 'Leo' }),
        childBirth: async () => null,
        storeOffer,
      },
    );
    expect(outside && 'body' in outside && outside.body.length).toBeGreaterThan(0);
    expect(storeOffer).not.toHaveBeenCalled();
  });

  it('keeps the end of a long offer', async () => {
    const tail = 'so I will stop at checkout for you to tap.';
    const prose = `${'Saturday soccer at the centre is one hundred twenty dollars. '.repeat(6)}${tail}`;
    const result = await intakeActivityReply(
      {
        parentWords: `sign Leo up ${SOCCER}`,
        signupAsk: true,
        childName: 'Leo',
        language: 'en',
        now: new Date('2026-09-01T15:00:00.000Z'),
        timeZone: 'America/Toronto',
        familyId: null,
        parentUserId: null,
      },
      {
        readActivity: async () => ACTIVITY,
        readTerms: async () => TERMS,
        write: async () => prose,
      },
    );
    expect(result && 'body' in result && result.body).toContain('tap.');
    expect(result && 'bubbles' in result && result.bubbles.join(' ')).toContain(tail);
  });

  it('a signup ask that names one listing is that offer, without a copied page', async () => {
    const swim = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/207168';
    const listings = [
      {
        lines: ['Guardian Swim at the pool (ages 6-8) - Saturdays 9:00'],
        pages: [swim],
      },
      {
        lines: ['Story time at the library - Tuesdays 10:30'],
        pages: [SOCCER],
      },
    ];
    expect(pickedListingPage('the Saturday one', listings)).toBe(swim);
    expect(
      pickedListingPage('the Saturday one', [
        listings[0] ?? { lines: [], pages: [] },
        {
          lines: ['Lane swim Saturdays at the other pool'],
          pages: [SOCCER],
        },
      ]),
    ).toBeNull();
    expect(
      intakeActivityUrl({
        parentWords: 'the Saturday one',
        signupAsk: true,
        offeredPages: [swim, SOCCER],
        listings,
      }),
    ).toBe(swim);
    const write = vi.fn(async () => OFFER);
    const result = await intakeActivityReply(
      {
        parentWords: 'sign Leo up for the Saturday one',
        signupAsk: true,
        childName: 'Leo',
        language: 'en',
        now: new Date('2026-09-01T15:00:00.000Z'),
        timeZone: 'America/Toronto',
        familyId: null,
        parentUserId: null,
        offeredPages: [swim, SOCCER],
        listings,
      },
      {
        readActivity: async () => ({ ...ACTIVITY, name: 'Guardian Swim' }),
        readTerms: async () => TERMS,
        write,
      },
    );
    expect(write).toHaveBeenCalled();
    expect(result && 'body' in result).toBe(true);
    if (!result || !('body' in result)) return;
    expect(result.body).toContain('$120');
    expect(result.body).toContain('Refunds up to 7 days');
    expect(result.body).toContain('3 to 5');
    expect(result.body).toContain('I can sign Leo up');
    expect(result.bubbles.at(-1)).toBe(swim);
    expect(result.body).not.toBe('I can help get Leo started.');
  });

  it('does not follow a page the model invented', () => {
    expect(
      intakeActivityUrl({
        parentWords: 'sign Leo up for the Saturday one',
        signupAsk: true,
        signupPage: 'https://evil.example/saturday',
        offeredPages: [SOCCER],
      }),
    ).toBeNull();
  });
});

describe('expecting provision', () => {
  it('provisions an expecting parent with no child and no birth date', () => {
    expect(childrenForProvision(null, true)).toEqual([]);
    expect(childrenForProvision([{ name: 'Leo', ageMonths: 36 }], false)).toEqual([
      { name: 'Leo', ageMonths: 36 },
    ]);
    expect(childrenForProvision(null, false)).toBeNull();
  });
});
