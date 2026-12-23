import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ActivityQuery } from '~/lib/channel/activity/deidentify';
import type { ActivityFindOptions, ActivityFinder } from '~/lib/channel/activity/lane';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import type { IntakeCollected } from './extract';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeSilentAnswerComposer,
  makeFakeDb,
} from './fakes';
import type { FriendVoiceInput } from './friend-voice';
import { type IntakeDeps, handleInboundSms } from './machine';
import { EMPTY_ONBOARDING_CAPTURE, type OnboardingCapture } from './onboarding-turn';
import { scriptedFriendVoice, withModelFields } from './scripted-friend-voice.fixture';
import { loadOpenSession } from './session';
import { FakeTransport, type InboundMessage } from './transport';

/**
 * Prod replay of five VIP threads. A parent who gives age and area, even
 * without naming an activity, must get a live class. The composer here is a
 * stand-in for the model: it fills the same fields the live model fills, and
 * it leaves findAsk empty when the parent did not name an activity. Code is
 * what must run the search, keep the area, and keep the constraints.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14375550189';
const NOW = new Date('2026-12-22T17:05:12.000Z');
const EMPTY: IntakeCollected = { children: [], postalCode: null };

const GYM_URL =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/tiny-gym/1?locale=en-US';
const SKATE_URL =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/learn-to-skate/2?locale=en-US';
const TODDLER_URL =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/toddler-gym/3?locale=en-US';
const BALLET_FAR =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/ballet-fairmount/4?locale=en-US';
const ACRO_NEAR =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/acro-east/5?locale=en-US';
const CREATIVE_NEAR =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/creative-east/6?locale=en-US';

beforeEach(() => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  vi.stubEnv('FIRST_TOUCH_LADDER_ENABLED', 'on');
  vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
  vi.stubEnv('FIRST_TEXT_CITY_AGES_ENABLED', 'true');
  vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', 'false');
});

afterEach(() => {
  process.env.APP_ENCRYPTION_KEY = '';
  vi.unstubAllEnvs();
});

it('1d7e08c0: age and east end get a class before the name, with no activity named', async () => {
  const calls: FindCall[] = [];
  const { fake, transport, deps } = harness(danceFinder(calls), vipVoice);
  const say = talk(fake, transport, deps);

  await say('Toronto, in the east end. My daughter is 4.');
  expect(calls.length).toBeGreaterThan(0);
  const first = transport.bodies().join('\n');
  expect(first).toMatch(/Dance: Ballet|Acro Dance/);
  expect(first).not.toMatch(/\[link-[0-9a-f]{6}\]/i);
  expect((await loadOpenSession(fake.db, PHONE))?.collected.children[0]?.name ?? null).toBeNull();

  await say('Jo');
  const beforeHello = transport.bodies().length;
  await say('Hello?');
  const helloBodies = transport.bodies().slice(beforeHello).join('\n');
  expect(helloBodies).toMatch(/Dance: Ballet|Acro Dance/);
  expect(helloBodies).not.toMatch(/what(?:'s| is) (?:her|their|your).{0,20}name/i);
});

it('73988362: east end, ages, and a postal code get a class without the kids names', async () => {
  const calls: FindCall[] = [];
  const { fake, transport, deps } = harness(gymFinder(calls), vipVoice);
  const say = talk(fake, transport, deps);

  await say(
    "We live in east end (O'Connor and Bermondsey). My toddler is 25 months and newborn is 6 weeks old.",
  );
  await say('M4B 1B3');
  expect(calls.length).toBeGreaterThan(0);
  expect(transport.bodies().join('\n')).toMatch(/Tiny Gym|Toddler/);
  const kids = (await loadOpenSession(fake.db, PHONE))?.collected.children ?? [];
  expect(kids.every((child) => !child.name)).toBe(true);

  const beforeHello = transport.bodies().length;
  await say('Hello?');
  const hello = transport.bodies().slice(beforeHello).join('\n');
  expect(hello).toMatch(/Tiny Gym|Toddler/);
  expect(hello).not.toMatch(/little ones' names/i);
});

it('89dc8e7d: east end and a 15-month-old get a class, and Hello does not re-ask the name', async () => {
  const calls: FindCall[] = [];
  const { fake, transport, deps } = harness(toddlerFinder(calls), vipVoice);
  const say = talk(fake, transport, deps);

  await say('east end for a 15 month old toddler');
  expect(calls.length).toBeGreaterThan(0);
  const first = transport.bodies().join('\n');
  expect(first).toMatch(/Toddler Gym/);
  expect(first).not.toMatch(/which city/i);
  expect((await loadOpenSession(fake.db, PHONE))?.firstTouch?.place?.city).toBe('Toronto');

  const beforeHello = transport.bodies().length;
  await say('Hello?');
  const hello = transport.bodies().slice(beforeHello).join('\n');
  expect(hello).toMatch(/Toddler Gym/);
  expect(hello).not.toMatch(/what(?:'s| is) (?:their|your).{0,20}name/i);
});

it('sends the real class URL when the reply cites a find ref, and drops an unknown marker', async () => {
  const calls: FindCall[] = [];
  const { fake, transport, deps } = harness(gymFinder(calls), async (input) => {
    const words = input.parentWords.trim();
    if (/east end gym/i.test(words)) {
      const line = input.findLines[0];
      const ref = line ? (JSON.parse(line) as { ref?: string }).ref : undefined;
      return withModelFields(input, {
        reply: ref
          ? `Tiny Gym is on in the east end [${ref}]. [link-e7af1b]\n\nWhat's their name?`
          : "Tiny Gym is on in the east end. [link-e7af1b]\n\nWhat's their name?",
        asks: true,
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          city: 'Toronto',
          findArea: 'east end',
          children: [{ name: null, ageMonths: 30, agePrecision: 'months' }],
          language: 'en',
        },
      });
    }
    return vipVoice(input);
  });
  const say = talk(fake, transport, deps);
  await say('east end gym for a 2.5 year old');
  const sent = transport.bodies().join('\n');
  expect(sent).toMatch(/Tiny Gym/);
  expect(sent).toContain(GYM_URL);
  expect(sent).not.toMatch(/\[link-[0-9a-f]{6}\]/i);
});

it('89a16ee3: finds gymnastics after Toronto east end, without the child name', async () => {
  const calls: FindCall[] = [];
  const { fake, transport, deps } = harness(gymFinder(calls), vipVoice);
  const say = talk(fake, transport, deps);

  await say("Hey Hale, what's going on? (via eemf) 2.5 years gymnastics please");
  const before = transport.bodies().length;
  await say('Toronto east end');

  expect(calls.some((call) => keywordOf(call) === 'gymnastics')).toBe(true);
  const sent = transport.bodies().slice(before).join('\n');
  expect(sent).toMatch(/Tiny Gym/);
  expect((await loadOpenSession(fake.db, PHONE))?.collected.children[0]?.name ?? null).toBeNull();
});

it('06c0ccfa: answers Toronto 4 year old even when the first draft reasks', async () => {
  const calls: FindCall[] = [];
  const { fake, transport, deps } = harness(skateFinder(calls), async (input) => {
    if (/Toronto 4 year old/i.test(input.parentWords)) {
      const found = namedFrom(input);
      return withModelFields(input, {
        reply: found
          ? `${found} is on in Toronto.\n\nWhereabouts are you?`
          : 'What are their names?',
        asks: true,
        reasked: !found,
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          city: 'Toronto',
          children: [{ name: null, ageMonths: 48, agePrecision: 'years' }],
          language: 'en',
        },
      });
    }
    return vipVoice(input);
  });
  const say = talk(fake, transport, deps);
  await say('skating classes');
  const before = transport.bodies().length;
  await say('Toronto 4 year old');
  const answered = transport.bodies().slice(before).join('\n');
  expect(answered.trim().length).toBeGreaterThan(0);
});

it('06c0ccfa: finds skating after the intersection, without the child name', async () => {
  const calls: FindCall[] = [];
  const { fake, transport, deps } = harness(skateFinder(calls), vipVoice);
  const say = talk(fake, transport, deps);

  await say('skating classes');
  await say('Toronto 4 year old');
  const before = transport.bodies().length;
  await say('Closest intersection would be Don Valley Parkway and Lawerence');

  expect(calls.some((call) => keywordOf(call) === 'skate' || keywordOf(call) === 'skating')).toBe(
    true,
  );
  expect(transport.bodies().slice(before).join('\n')).toMatch(/Learn to Skate/);
  expect((await loadOpenSession(fake.db, PHONE))?.collected.children[0]?.name ?? null).toBeNull();
});

it('73988362: finds classes after the postal code, without the kids names', async () => {
  const calls: FindCall[] = [];
  const { fake, transport, deps } = harness(gymFinder(calls), vipVoice);
  const say = talk(fake, transport, deps);

  await say(
    "We live in east end (O'Connor and Bermondsey). My toddler is 25 months and newborn is 6 weeks old. Any classes?",
  );
  const before = transport.bodies().length;
  await say('M4B 1B3');

  expect(calls.length).toBeGreaterThan(0);
  expect(transport.bodies().slice(before).join('\n')).toMatch(/Tiny Gym|Toddler/);
  const kids = (await loadOpenSession(fake.db, PHONE))?.collected.children ?? [];
  expect(kids.every((child) => !child.name)).toBe(true);
});

it('89dc8e7d: east end on the first text is Toronto, and the later class ask still finds', async () => {
  const calls: FindCall[] = [];
  const { fake, transport, deps } = harness(toddlerFinder(calls), vipVoice);
  const say = talk(fake, transport, deps);

  await say(
    'Hale, what are some classes and activities available in the east end for a 15 month old toddler?',
  );
  const first = transport.bodies().join('\n');
  expect(first).not.toMatch(/which city/i);
  expect((await loadOpenSession(fake.db, PHONE))?.firstTouch?.place?.city).toBe('Toronto');

  const before = transport.bodies().length;
  await say(
    'Run the same analysis, but for classes starting around March to May, for toddlers aged 18-20 months.',
  );
  expect(calls.length).toBeGreaterThan(0);
  expect(transport.bodies().slice(before).join('\n')).toMatch(/Toddler/);
});

it('1d7e08c0: keeps non-ballet, east end, price and commitment, and does not re-ask the name', async () => {
  const calls: FindCall[] = [];
  const { fake, transport, deps } = harness(danceFinder(calls), vipVoice);
  const say = talk(fake, transport, deps);

  await say('Toronto east end, Jo is 4');
  await say('Jo');
  const beforeDance = transport.bodies().length;
  await say(
    'Jo does gymnastics and swimming but wants dance. Tried ballet and wants something different, not too expensive, no 6-month commitment, transit accessible.',
  );
  const afterAsk = transport.bodies().slice(beforeDance).join('\n');
  expect(afterAsk).toMatch(/Acro/);
  expect(afterAsk).toMatch(/\$62/);
  expect(afterAsk).toMatch(/short session|East York|transit/i);
  expect(afterAsk).not.toMatch(/Ballet/);
  expect(calls.some((call) => call.options?.near === 'east end')).toBe(true);
  expect(
    calls.some(
      (call) =>
        (call.options?.toronto?.exclude ?? []).includes('ballet') ||
        call.options?.toronto?.preferCheap === true,
    ),
  ).toBe(true);

  const nameAsks = transport.bodies().filter((body) => /what should I call you/i.test(body));
  const beforeFar = transport.bodies().length;
  await say("Those are both really really far, I'm in the east end.");
  const farReply = transport.bodies().slice(beforeFar).join('\n');
  expect(farReply).toMatch(/Creative Movement/);
  expect(farReply).toMatch(/Jimmie Simpson/);
  expect(farReply).not.toMatch(/Acro Dance|Hip Hop|Main Square|Fairmount Park|Matty Eckler/);
  expect(calls.some((call) => (call.options?.offered ?? []).includes('Acro Dance'))).toBe(true);
  expect(transport.bodies().filter((body) => /what should I call you/i.test(body)).length).toBe(
    nameAsks.length,
  );

  const beforeAcro = transport.bodies().length;
  await say('Thank you - I love the idea of Acro, I just wish it were more available near us.');
  expect(
    calls.filter((call) => keywordOf(call) === 'acro' || keywordOf(call) === 'dance').length,
  ).toBeGreaterThan(1);
  expect(transport.bodies().slice(beforeAcro).join('\n')).not.toMatch(
    /Hopefully more Acro spots pop up/,
  );
});

function namedFrom(input: FriendVoiceInput): string | null {
  for (const line of input.findLines) {
    try {
      const parsed = JSON.parse(line) as { name?: unknown; venue?: unknown };
      const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
      if (!name) continue;
      const venue = typeof parsed.venue === 'string' ? parsed.venue.trim() : '';
      return venue ? `${name} at ${venue}` : name;
    } catch {
      if (line.trim()) return line.trim();
    }
  }
  return null;
}

type FindCall = { query: ActivityQuery; options?: ActivityFindOptions };

function keywordOf(call: FindCall): string {
  return (
    call.options?.toronto?.keyword ??
    call.options?.toronto?.keywords?.[0] ??
    call.query.subject ??
    ''
  ).toLowerCase();
}

function gymFinder(calls: FindCall[]): ActivityFinder {
  return {
    async find(query, options) {
      calls.push({ query, options });
      return {
        found: true,
        picks: [
          {
            name: 'Tiny Gym',
            ageFit: 'Age at least 2 yrs but less than 6 yrs',
            when: 'Saturdays 10:00 AM, East York',
            price: '$63.72',
            openings: 4,
            sourceName: 'City of Toronto',
            source: 'web',
            url: GYM_URL,
          },
        ],
      };
    },
  };
}

function skateFinder(calls: FindCall[]): ActivityFinder {
  return {
    async find(query, options) {
      calls.push({ query, options });
      return {
        found: true,
        picks: [
          {
            name: 'Learn to Skate',
            ageFit: 'Age at least 3 yrs but less than 6 yrs',
            when: 'Mondays 5:00 PM, East York',
            price: '$70.00',
            openings: 3,
            sourceName: 'City of Toronto',
            source: 'web',
            url: SKATE_URL,
          },
        ],
      };
    },
  };
}

function toddlerFinder(calls: FindCall[]): ActivityFinder {
  return {
    async find(query, options) {
      calls.push({ query, options });
      return {
        found: true,
        picks: [
          {
            name: 'Toddler Gym',
            ageFit: 'Age at least 12 months but less than 24 months',
            when: 'March to May, East York',
            price: '$55.00',
            openings: 5,
            sourceName: 'City of Toronto',
            source: 'web',
            url: TODDLER_URL,
          },
        ],
      };
    },
  };
}

function danceFinder(calls: FindCall[]): ActivityFinder {
  return {
    async find(query, options) {
      calls.push({ query, options });
      const exclude = options?.toronto?.exclude ?? [];
      const ballet = {
        name: 'Dance: Ballet',
        ageFit: 'Age at least 3 yrs but less than 6 yrs',
        when: 'Saturdays 9:00 AM, Fairmount Park',
        price: '$180.00',
        openings: 2,
        venue: 'Fairmount Park Community Centre',
        sourceName: 'City of Toronto',
        source: 'web' as const,
        url: BALLET_FAR,
      };
      const acro = {
        name: 'Acro Dance',
        ageFit: 'Age at least 3 yrs but less than 6 yrs',
        when: 'Tuesdays 4:30 PM, East York',
        price: '$62.00',
        openings: 4,
        venue: 'East York Community Centre',
        sourceName: 'City of Toronto',
        source: 'web' as const,
        url: ACRO_NEAR,
      };
      const creative = {
        name: 'Dance: Creative Movement',
        ageFit: 'Age at least 3 yrs but less than 6 yrs',
        when: 'Saturdays 10:00 AM',
        price: '$62.00',
        openings: 5,
        venue: 'Jimmie Simpson Rec Centre',
        distanceKm: 1.1,
        area: 'South Riverdale',
        sourceName: 'City of Toronto',
        source: 'web' as const,
        url: CREATIVE_NEAR,
      };
      const offered = options?.offered ?? [];
      const unused = [ballet, acro, creative].filter(
        (pick) => !offered.some((key) => key.toLowerCase() === pick.name.toLowerCase()),
      );
      const pool = unused.length > 0 ? unused : [ballet, acro, creative];
      const picks = exclude.includes('ballet')
        ? pool.filter((pick) => pick.name !== 'Dance: Ballet')
        : pool;
      return { found: true, picks: picks.length > 0 ? picks : pool };
    },
  };
}

async function vipVoice(input: FriendVoiceInput) {
  const words = input.parentWords.trim();
  const capture: OnboardingCapture = {
    ...EMPTY_ONBOARDING_CAPTURE,
    language: 'en',
  };

  if (/gymnastics please/i.test(words)) {
    capture.findAsk = 'gymnastics';
    capture.findKeywords = ['gymnastics'];
    capture.children = [{ name: null, ageMonths: 30, agePrecision: 'months' }];
    return withModelFields(input, {
      reply: 'Gymnastics for a 2.5-year-old. Which city are you in?',
      asks: true,
      capture,
    });
  }
  if (/^Toronto east end$/i.test(words)) {
    capture.city = 'Toronto';
    capture.findArea = 'east end';
    const found = namedFrom(input);
    return withModelFields(input, {
      reply: found
        ? `${found} is on in the east end.\n\nWhat's your little one's name?`
        : "Got it, Toronto east end. I'll look up gymnastics there.\n\nWhat's your little one's name?",
      asks: true,
      capture,
    });
  }
  if (/^skating classes$/i.test(words)) {
    capture.findAsk = 'skate';
    capture.findKeywords = ['skate', 'skating'];
    return withModelFields(input, {
      reply: 'Skating classes. Which city are you in, and how old are they?',
      asks: true,
      capture,
    });
  }
  if (/Toronto 4 year old/i.test(words)) {
    capture.city = 'Toronto';
    capture.children = [{ name: null, ageMonths: 48, agePrecision: 'years' }];
    return withModelFields(input, {
      reply: 'Toronto, and a 4-year-old. Whereabouts are you?',
      asks: true,
      capture,
    });
  }
  if (/Don Valley Parkway/i.test(words)) {
    capture.findArea = 'Don Valley Parkway and Lawrence';
    const found = namedFrom(input);
    return withModelFields(input, {
      reply: found
        ? `${found} is on near there.\n\nWhat's your 4-year-old's first name?`
        : "Got it, near Don Valley Parkway and Lawerence.\n\nWhat's your 4-year-old's first name?",
      asks: true,
      capture,
    });
  }
  if (/O'Connor and Bermondsey/i.test(words)) {
    capture.findArea = 'east end';
    capture.children = [
      { name: null, ageMonths: 25, agePrecision: 'months' },
      { name: null, ageMonths: 1, agePrecision: 'months' },
    ];
    const found = namedFrom(input);
    return withModelFields(input, {
      reply: found
        ? `${found} is on in the east end.\n\nWhat are the kids' names?`
        : input.placeLabel
          ? "East end, Toronto. What are the kids' names?"
          : 'East end, a 25-month-old and a 6-week-old. What is the postal code?',
      asks: true,
      capture,
    });
  }
  if (/M4B 1B3/i.test(words)) {
    capture.postalCode = 'M4B 1B3';
    const found = namedFrom(input);
    return withModelFields(input, {
      reply: found
        ? `${found} is on.\n\nWhat are the kids' names?`
        : "Got it, M4B.\n\nWhat are the kids' names?",
      asks: true,
      capture,
    });
  }
  if (/east end for a 15 month old/i.test(words)) {
    capture.findArea = 'east end';
    capture.children = [{ name: null, ageMonths: 15, agePrecision: 'months' }];
    const found = namedFrom(input);
    return withModelFields(input, {
      reply: found
        ? `${found} is on for your 15-month-old in the east end.\n\nWhat's their name?`
        : input.placeLabel
          ? "Hi, I'm Hale. I can look up east end classes for your 15-month-old.\n\nWhat's their name?"
          : "Hi, I'm Hale. I can look up east end classes for your 15-month-old.\n\nWhich city are you in?",
      asks: true,
      capture,
    });
  }
  if (/in the east end\. My daughter is 4/i.test(words)) {
    capture.city = 'Toronto';
    capture.findArea = 'east end';
    capture.children = [{ name: null, ageMonths: 48, agePrecision: 'years' }];
    const found = namedFrom(input);
    return withModelFields(input, {
      reply: found
        ? `${found} is on in the east end.\n\nWhat's her first name?`
        : "Got it, Toronto east end with your 4-year-old!\n\nWhat's her first name?",
      asks: true,
      capture,
    });
  }
  if (/^Hello\?$/i.test(words)) {
    const found = namedFrom(input);
    return withModelFields(input, {
      reply: found
        ? `${found} is still the class that fits.`
        : "Hey, I'm here! What are their names?",
      asks: !found,
      capture,
    });
  }
  if (/March to May/i.test(words)) {
    capture.findAsk = 'classes';
    capture.findKeywords = ['classes'];
    capture.findArea = 'east end';
    // The fake db cannot rewrite a child's derived birth date. The find still
    // has to run for the March to May ask.
    capture.children = [{ name: null, ageMonths: 15, agePrecision: 'months' }];
    const found = namedFrom(input);
    return withModelFields(input, {
      reply: found
        ? `${found} is on for March to May.\n\nWhat's your toddler's name, or would you rather skip that?`
        : "I'll look up March to May classes for 18-20 month olds in Toronto.\n\nWhat's your toddler's name, or would you rather skip that?",
      asks: true,
      capture,
    });
  }
  if (/Jo is 4/i.test(words)) {
    capture.city = 'Toronto';
    capture.findArea = 'east end';
    capture.children = [{ name: null, ageMonths: 48, agePrecision: 'years' }];
    const found = namedFrom(input);
    return withModelFields(input, {
      reply: found
        ? `${found} is on in the east end.\n\nWhat's their name?`
        : "Toronto east end, and a 4-year-old. What's their name?",
      asks: true,
      capture,
    });
  }
  if (/^Jo$/i.test(words)) {
    capture.children = [{ name: 'Jo', ageMonths: null, agePrecision: null }];
    return withModelFields(input, {
      reply: 'Jo. What should I call you?',
      asks: true,
      capture,
    });
  }
  if (/wants dance/i.test(words)) {
    const lines = input.findLines;
    capture.findAsk = 'dance';
    capture.findKeywords = ['dance', 'acro'];
    capture.findArea = 'east end';
    capture.findExclude = ['ballet'];
    capture.findPreferCheap = true;
    capture.findShortCommitment = true;
    capture.activities = [
      { child: 'Jo', activity: 'gymnastics', when: null },
      { child: 'Jo', activity: 'swimming', when: null },
    ];
    if (lines.length === 0 && input.search?.ran !== true) {
      return withModelFields(input, {
        reply: 'The dance classes showing up right now are all ballet.\n\nWhat should I call you?',
        asks: true,
        capture,
      });
    }
    const named = lines.some((line) => /Acro/i.test(line))
      ? 'Acro Dance at East York Community Centre.\n\n$62, short session, on transit.'
      : 'Dance: Ballet at Fairmount Park Community Centre.';
    return withModelFields(input, {
      reply: `${named}\n\nWant that one?`,
      asks: true,
      capture,
    });
  }
  if (/really really far/i.test(words)) {
    const lines = input.findLines;
    capture.findAsk = 'dance';
    capture.findKeywords = ['dance', 'acro'];
    capture.findArea = 'east end';
    capture.findExclude = ['ballet'];
    if (lines.length === 0 && input.search?.ran !== true) {
      return withModelFields(input, {
        reply:
          'Dance: Ballet at Fairmount Park.\nDance: Ballet at Matty Eckler.\n\nWhat should I call you?',
        asks: true,
        capture,
      });
    }
    const line = lines[0];
    let named = 'Dance: Creative Movement at Jimmie Simpson Rec Centre is closer.';
    if (line) {
      try {
        const parsed = JSON.parse(line) as { name?: unknown; venue?: unknown };
        const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
        const venue = typeof parsed.venue === 'string' ? parsed.venue.trim() : '';
        if (name && venue) named = `${name} at ${venue} is closer.`;
        else if (name) named = `${name} is closer.`;
      } catch {
        named = `${line} is closer.`;
      }
    }
    return withModelFields(input, {
      reply: `${named}\n\nWant that one?`,
      asks: true,
      capture,
    });
  }
  if (/love the idea of Acro/i.test(words)) {
    const lines = input.findLines;
    capture.findAsk = 'acro';
    capture.findKeywords = ['acro'];
    capture.findArea = 'east end';
    if (lines.length === 0 && input.search?.ran !== true) {
      return withModelFields(input, {
        reply: 'Hopefully more Acro spots pop up in the east end soon.',
        asks: false,
        capture,
      });
    }
    return withModelFields(input, {
      reply: 'Acro Dance is still the east-end option.\n\nWant that one?',
      asks: true,
      capture,
    });
  }
  return scriptedFriendVoice.compose(input);
}

function harness(
  finder: ActivityFinder,
  compose: (input: FriendVoiceInput) => ReturnType<typeof vipVoice>,
): {
  fake: ReturnType<typeof makeFakeDb>;
  transport: FakeTransport;
  deps: IntakeDeps;
} {
  const fake = makeFakeDb();
  const transport = new FakeTransport();
  const deps: IntakeDeps = {
    transport,
    threadMessage: async () => 'conv-1',
    openQuestions: fakeNoOpenQuestions,
    extractor: new FakeExtractor([EMPTY]),
    intentReader: new FakeIntentReader([
      { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
    ]),
    radar: {
      async compose() {
        throw new Error('radar catalog');
      },
    },
    answerComposer: fakeSilentAnswerComposer,
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => NOW.getTime()),
    weekFinder: finder,
    friendVoice: { compose },
    readAreaPlace: async (text) => {
      if (
        /east end/i.test(text) ||
        /O'Connor and Bermondsey/i.test(text) ||
        /east end gym/i.test(text)
      ) {
        return { city: 'Toronto', area: 'east end', region: 'Ontario', country: 'CA' };
      }
      return null;
    },
    now: NOW,
  };
  return { fake, transport, deps };
}

let sequence = 0;
function talk(fake: ReturnType<typeof makeFakeDb>, transport: FakeTransport, deps: IntakeDeps) {
  return (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
}

function inbound(transport: FakeTransport, body: string): InboundMessage {
  sequence += 1;
  return transport.inbound(PHONE, body, {
    providerId: `vip-${sequence}`,
    receivedAt: new Date(NOW.getTime() + sequence * 60_000),
  });
}
