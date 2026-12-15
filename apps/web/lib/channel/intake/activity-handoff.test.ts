import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActiveNetActivityFacts, ActiveNetTermFacts } from '~/lib/signup/activenet-detail';
import {
  activityLinksInTranscript,
  childrenForProvision,
  httpsUrlsIn,
  intakeActivityReply,
  intakeActivityUrl,
  rememberedActivityUrl,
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
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reads an ActiveNet link and offers that activity, not the walk', async () => {
    vi.stubEnv('AUTHORIZED_SIGNUP_ENABLED', 'on');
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

  it('reads the earlier ActiveNet link on a signup ask that has no link of its own', async () => {
    const read = readers();
    const write = vi.fn(async () => OFFER);
    const result = await intakeActivityReply(
      {
        parentWords: 'yes sign Leo up',
        remembered: SOCCER,
        signupAsk: true,
        childName: 'Leo',
        language: 'en',
        now: new Date('2026-09-01T15:00:00.000Z'),
        timeZone: 'America/Toronto',
        familyId: null,
        parentUserId: null,
      },
      { ...read, write },
    );
    expect(read.readActivity).toHaveBeenCalledWith(SOCCER);
    expect(result && 'body' in result && result.body).toContain('Saturday Soccer');
  });

  it('carries an earlier ActiveNet link when this turn asks to sign up', () => {
    expect(
      intakeActivityUrl({
        parentWords: 'yes sign Leo up',
        remembered: SOCCER,
        signupAsk: true,
      }),
    ).toBe(SOCCER);
    expect(rememberedActivityUrl([`here it is ${SOCCER}`, CONNECT])).toBe(SOCCER);
  });

  it('does not treat a connect link as the class from an earlier turn', () => {
    expect(
      intakeActivityUrl({
        parentWords: 'sign him up',
        remembered: CONNECT,
        signupAsk: true,
      }),
    ).toBeNull();
    expect(
      intakeActivityUrl({
        parentWords: 'his name is Leo',
        remembered: SOCCER,
        signupAsk: false,
      }),
    ).toBeNull();
  });

  it('keeps an earlier class link available to the coach offer', () => {
    expect(
      activityLinksInTranscript([
        { role: 'user', content: `the class is ${SOCCER}` },
        { role: 'assistant', content: CONNECT },
        { role: 'user', content: 'yes sign him up' },
      ]),
    ).toContain(SOCCER);
    expect(activityLinksInTranscript([{ role: 'user', content: CONNECT }])).toEqual([]);
  });

  it('reads a 7-year-old as inside ages 6 to 12', async () => {
    const seen: Array<{
      terms?: { ageFit?: string; hold?: string | null };
      signupLater?: boolean;
    }> = [];
    const write = vi.fn(async (facts: { terms?: { ageFit?: string; hold?: string | null } }) => {
      seen.push(facts);
      return 'Saturday soccer fits Leo.';
    });
    await intakeActivityReply(
      {
        parentWords: SOCCER,
        signupAsk: true,
        childName: 'Leo',
        language: 'en',
        now: new Date('2026-12-13T15:00:00.000Z'),
        timeZone: 'America/Toronto',
        familyId: 'family-1',
        parentUserId: 'parent-1',
      },
      {
        readActivity: async () => ACTIVITY,
        readTerms: async () => ({
          ...TERMS,
          ageBand: 'Ages 6-12',
          ageRule: {
            MinAge: 6,
            MinAgeMonths: 0,
            MaxAge: 12,
            MaxAgeMonths: 0,
            StartDateValue: null,
          },
          ageAsOf: 'today',
        }),
        childFor: async () => ({
          id: 'child-leo',
          name: 'Leo',
          dateOfBirth: '2019-06-15',
          dobPrecision: 'exact',
        }),
        write,
      },
    );
    expect(seen[0]?.terms?.ageFit).toBe('in_band');
    expect(seen[0]?.terms?.hold).toBeNull();
  });

  it('finds the class and does not ask for a yes while the family is off the signup list', async () => {
    vi.stubEnv('AUTHORIZED_SIGNUP_ENABLED', 'on');
    vi.stubEnv('AUTHORIZED_SIGNUP_FAMILIES', 'someone-else');
    const recordOffer = vi.fn(async () => ({ ok: true as const, text: OFFER }));
    const seen: Array<{ signupLater?: boolean }> = [];
    const write = vi.fn(async (facts: { signupLater?: boolean }) => {
      seen.push(facts);
      return 'Saturday soccer is at Agincourt. I can help you sign up soon.';
    });
    const result = await intakeActivityReply(
      {
        parentWords: SOCCER,
        signupAsk: true,
        childName: 'Leo',
        language: 'en',
        now: new Date('2026-09-01T15:00:00.000Z'),
        timeZone: 'America/Toronto',
        familyId: 'family-1',
        parentUserId: 'parent-1',
      },
      {
        ...readers(),
        recordOffer,
        write,
        childFor: async () => ({ id: 'child-leo', name: 'Leo' }),
      },
    );
    expect(recordOffer).not.toHaveBeenCalled();
    expect(seen[0]?.signupLater).toBe(true);
    expect(result && 'body' in result && result.body).toContain('soon');
    if (result && 'body' in result) expect(result.offerId).toBeUndefined();
  });

  it('stamps the intake offer on the turn that sends it', () => {
    const source = readFileSync(new URL('./machine.ts', import.meta.url), 'utf8');
    const send = source.slice(source.indexOf('const deliverSpoken'));
    const offer = send.indexOf('if (spoken.activityOffer)');
    const card = send.indexOf("pending === 'google'");
    expect(offer).toBeGreaterThan(-1);
    expect(card).toBeGreaterThan(offer);
    expect(source).toContain('keepIntakeActivityOffer');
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
