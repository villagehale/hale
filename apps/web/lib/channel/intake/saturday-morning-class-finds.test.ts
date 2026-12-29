import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createActivityFinder } from '~/lib/channel/activity/lane';
import type { ActiveNetItem, TorontoRecClient } from '~/lib/channel/activity/toronto-rec';
import { resetTorontoPlaceCache } from '~/lib/channel/activity/toronto-place';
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
import { loadOpenSession } from './session';
import { withModelFields } from './scripted-friend-voice.fixture';
import { FakeTransport, type InboundMessage } from './transport';

/**
 * After an art turn, a fresh Saturday morning class ask for a 7-year-old under
 * $20. The model leaves the earlier art words off when this ask does not keep
 * that interest. Search returns a fitting open class, not a full wrong-age
 * art workshop.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14165550993';
const NOW = new Date('2026-12-29T21:44:00.000Z');
const EMPTY: IntakeCollected = { children: [], postalCode: null };

beforeEach(() => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  vi.stubEnv('FIRST_TOUCH_LADDER_ENABLED', 'on');
  vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
  vi.stubEnv('FIRST_TEXT_CITY_AGES_ENABLED', 'true');
  vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', 'false');
  resetTorontoPlaceCache();
  vi.stubGlobal('fetch', async () => ({
    ok: true,
    json: async () => ({ features: [] }),
  }));
});

afterEach(() => {
  process.env.APP_ENCRYPTION_KEY = '';
  resetTorontoPlaceCache();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function catalogRow(input: {
  id: number;
  name: string;
  age: string;
  time: string;
  fee: string;
  open: number;
  enrolled: number;
  venue: string;
  day?: string;
}): ActiveNetItem {
  return {
    id: input.id,
    name: input.name,
    age_description: input.age,
    days_of_week: input.day ?? 'Sat',
    time_range: input.time,
    date_range: 'January 23, 2027',
    date_range_end: '2027-01-23',
    detail_url: `https://ca.apm.activecommunities.com/toronto/Activity_Search/class/${input.id}?locale=en-US`,
    fee: { label: input.fee },
    location: { label: input.venue },
    total_open: input.open + input.enrolled,
    already_enrolled: input.enrolled,
  };
}

const TEXTURE_ART = catalogRow({
  id: 223435,
  name: 'Workshop: Winter Texture Art with Caregiver',
  age: 'Age at least 3 yrs but less than 5 yrs,',
  time: '11:00 AM - Noon',
  fee: '$7.36',
  open: 0,
  enrolled: 12,
  venue: 'Edithvale Cmty Centre',
});

const LIGHT_CIRCUIT = catalogRow({
  id: 205724,
  name: 'Workshop: Light Circuit (Lewis Latimer)',
  age: 'Age at least 6 yrs but less than 9 yrs,',
  time: '10:30 AM - 11:15 AM',
  fee: '$5.52',
  open: 6,
  enrolled: 2,
  venue: 'Toronto Pan Am Sports Centre',
});

const YOUNG_ARTIST = catalogRow({
  id: 204604,
  name: 'Young Artist',
  age: 'Age at least 6 yrs but less than 13 yrs,',
  time: '9:30 AM - 10:30 AM',
  fee: '$63.72',
  open: 7,
  enrolled: 3,
  venue: 'Gord and Irene Risk Cmty Rec Centre',
});

const ADAPTED_YOUNG_ARTIST = catalogRow({
  id: 221916,
  name: 'Adapted Young Artist',
  age: 'Age at least 6 yrs but less than 13 yrs,',
  time: '10:00 AM - 11:00 AM',
  fee: '$63.72',
  open: 6,
  enrolled: 2,
  venue: 'Centennial Park Cmty Rec Centre',
});

const SUNDAY_ART: ActiveNetItem = {
  ...catalogRow({
    id: 204610,
    name: 'Sunday Young Artist',
    age: 'Age at least 6 yrs but less than 13 yrs,',
    time: '10:00 AM - 11:00 AM',
    fee: '$18.00',
    open: 5,
    enrolled: 1,
    venue: 'East York Cmty Centre',
  }),
  days_of_week: 'Sun',
};

const CHEAPER_ART = catalogRow({
  id: 204611,
  name: 'Art Studio Drawing',
  age: 'Age at least 6 yrs but less than 13 yrs,',
  time: '10:00 AM - 11:00 AM',
  fee: '$12.00',
  open: 4,
  enrolled: 1,
  venue: 'East York Cmty Centre',
});

function catalogClient(
  rowsFor: (keyword: string) => ActiveNetItem[],
  seenKeywords?: string[],
): TorontoRecClient {
  return {
    async activeNet(input) {
      seenKeywords?.push(input.keyword);
      const days = (input as { daysOfWeek?: string | null }).daysOfWeek;
      const rows = rowsFor(input.keyword).filter((row) => {
        const day = (row.days_of_week ?? '').toLowerCase();
        if (days === '0000001') return day.includes('sat');
        if (days === '1000000') return day.includes('sun');
        return true;
      });
      const page = input.page ?? 1;
      return rows.slice((page - 1) * 20, page * 20);
    },
    async dropIn() {
      return [];
    },
    async location() {
      return null;
    },
  };
}

function classFinder(rowsFor: (keyword: string) => ActiveNetItem[], seenKeywords?: string[]) {
  return createActivityFinder(
    () => {
      throw new Error('model');
    },
    { torontoClient: catalogClient(rowsFor, seenKeywords) },
  );
}

async function classVoice(input: FriendVoiceInput) {
  const words = input.parentWords.trim();
  const capture: OnboardingCapture = { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' };

  if (/east end/i.test(words) && /\b7\b/.test(words)) {
    capture.city = 'Toronto';
    capture.findArea = 'east end';
    capture.children = [{ name: 'Ada', ageMonths: 84, agePrecision: 'years' }];
    capture.ageGiven = true;
    return withModelFields(input, {
      reply: 'Toronto east end, and Ada is 7.\n\nWhat are they doing now?',
      asks: true,
      capture,
    });
  }

  if (/art class/i.test(words)) {
    capture.findAsk = 'art';
    capture.findKeywords = ['art'];
    capture.findArea = 'east end';
    const line = input.findLines[0];
    const named = line ? (JSON.parse(line) as { name?: string }) : null;
    return withModelFields(input, {
      reply: named ? `${named.name} is an art class.\n\nWant that one?` : 'Looking for an art class.',
      asks: true,
      capture,
    });
  }

  if (/saturday morning/i.test(words) || /under \$20/i.test(words)) {
    capture.findAsk = undefined;
    capture.findKeywords = [];
    capture.findArea = 'east end';
    capture.findDay = 'saturday';
    capture.findTimeOfDay = 'morning';
    capture.findMaxPrice = 20;
    capture.findWindow = 'saturday';
    const fit = input.findLines
      .map((line) => {
        try {
          return JSON.parse(line) as {
            name?: string;
            misses?: unknown;
            openings?: number;
          };
        } catch {
          return null;
        }
      })
      .find((row) => row?.name && row.misses == null && (row.openings ?? 0) > 0);
    return withModelFields(input, {
      reply: fit?.name
        ? `${fit.name} is a Saturday morning class under $20, with spots open.\n\nWant that one?`
        : 'Looking for a Saturday morning class under $20.',
      asks: true,
      capture,
    });
  }

  return withModelFields(input, {
    reply: "What's their name?",
    asks: true,
    capture,
  });
}

function harness(finder: ReturnType<typeof classFinder>): {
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
    friendVoice: { compose: classVoice },
    readAreaPlace: async (text) => {
      if (/east end/i.test(text)) {
        return { city: 'Toronto', area: 'east end', region: 'Ontario', country: 'CA' };
      }
      return null;
    },
    now: NOW,
  };
  return { fake, transport, deps };
}

let sequence = 0;
function inbound(transport: FakeTransport, body: string): InboundMessage {
  sequence += 1;
  return transport.inbound(PHONE, body, {
    providerId: `saturday-class-${sequence}`,
    receivedAt: new Date(NOW.getTime() + sequence * 60_000),
  });
}

it('after an art turn, a fresh Saturday morning ask returns a fitting class with open spots', async () => {
  const seenLines: string[] = [];
  const finder = classFinder((keyword) => {
    if (keyword === 'art') return [TEXTURE_ART, YOUNG_ARTIST];
    return [TEXTURE_ART, LIGHT_CIRCUIT, YOUNG_ARTIST];
  });
  const { fake, transport, deps } = harness(finder);
  deps.friendVoice = {
    async compose(input) {
      if (input.search?.ran === true && /saturday morning/i.test(input.parentWords)) {
        seenLines.push(...input.findLines);
      }
      return classVoice(input);
    },
  };
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });

  await say('Hey Hale');
  await say('Toronto east end, Ada is 7');
  await say('Can you find an art class?');
  const before = transport.bodies().length;
  await say(
    'Can you find a Saturday morning class for Ada, my 7-year-old, under $20? Just looking, don\'t sign her up.',
  );

  const fitLines = seenLines.filter((line) => {
    try {
      const row = JSON.parse(line) as { misses?: unknown };
      return row.misses == null;
    } catch {
      return false;
    }
  });
  expect(fitLines.some((line) => line.includes('Light Circuit'))).toBe(true);
  expect(fitLines.some((line) => line.includes('Winter Texture Art'))).toBe(false);
  expect(
    fitLines.some((line) => {
      try {
        const row = JSON.parse(line) as { openings?: number };
        return typeof row.openings === 'number' && row.openings > 0;
      } catch {
        return false;
      }
    }),
  ).toBe(true);

  const sent = transport.bodies().slice(before).join('\n');
  expect(sent).toMatch(/Light Circuit/);
  expect(sent).not.toMatch(/Winter Texture Art/);
});

it('a Saturday morning search under $1 offers the open age-fit class closest above that max', async () => {
  const seenLines: string[] = [];
  const badminton = catalogRow({
    id: 210001,
    name: 'Badminton',
    age: 'Age at least 6 yrs but less than 13 yrs,',
    time: '10:00 AM - 11:00 AM',
    fee: '$63.72',
    open: 5,
    enrolled: 1,
    venue: 'East York Cmty Centre',
  });
  const finder = classFinder(() => [badminton, LIGHT_CIRCUIT, YOUNG_ARTIST]);
  const { fake, transport, deps } = harness(finder);
  deps.friendVoice = {
    async compose(input) {
      if (input.search?.ran === true && /under \$1/i.test(input.parentWords)) {
        seenLines.push(...input.findLines);
      }
      const words = input.parentWords.trim();
      if (/under \$1/i.test(words)) {
        const capture: OnboardingCapture = {
          ...EMPTY_ONBOARDING_CAPTURE,
          language: 'en',
          findArea: 'east end',
          findDay: 'saturday',
          findTimeOfDay: 'morning',
          findMaxPrice: 1,
          findWindow: 'saturday',
        };
        const line = input.findLines[0];
        const named = line
          ? (JSON.parse(line) as { name?: string; misses?: string[]; price?: string })
          : null;
        return withModelFields(input, {
          reply: named?.name
            ? `Nothing under $1 fits. ${named.name} is the closest, at ${named.price}.\n\nWant that one?`
            : 'Nothing under $1 fits.\n\nWant me to look at another day?',
          asks: true,
          capture,
        });
      }
      return classVoice(input);
    },
  };
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });

  await say('Hey Hale');
  await say('Toronto east end, Ada is 7');
  await say('Can you find a Saturday morning class for Ada, my 7-year-old, under $1?');

  expect(seenLines.length).toBeGreaterThan(0);
  const row = JSON.parse(seenLines[0] ?? '{}') as {
    name?: string;
    price?: string;
    misses?: string[];
    openings?: number;
  };
  expect(row.name).toBe('Workshop: Light Circuit (Lewis Latimer)');
  expect(row.price).toBe('$5.52');
  expect(row.openings).toBe(6);
  expect(row.misses).toEqual(['price']);
  expect(seenLines.every((line) => line.includes('Light Circuit'))).toBe(true);
  expect(seenLines.some((line) => /Badminton|Young Artist/.test(line))).toBe(false);
});

it('a Saturday morning art search with no fit returns one open age-fit alternative', async () => {
  const seenLines: string[] = [];
  const finder = classFinder(() => [ADAPTED_YOUNG_ARTIST, TEXTURE_ART, YOUNG_ARTIST]);
  const { fake, transport, deps } = harness(finder);
  deps.friendVoice = {
    async compose(input) {
      if (input.search?.ran === true && /saturday morning art/i.test(input.parentWords)) {
        seenLines.push(...input.findLines);
      }
      const words = input.parentWords.trim();
      if (/saturday morning art/i.test(words)) {
        const capture: OnboardingCapture = {
          ...EMPTY_ONBOARDING_CAPTURE,
          language: 'en',
          findAsk: 'art',
          findKeywords: ['art'],
          findArea: 'east end',
          findDay: 'saturday',
          findTimeOfDay: 'morning',
          findMaxPrice: 20,
        };
        const line = input.findLines[0];
        const named = line
          ? (JSON.parse(line) as { name?: string; misses?: string[]; price?: string })
          : null;
        return withModelFields(input, {
          reply: named?.name
            ? `Nothing under $20 fits. ${named.name} is the closest, at ${named.price}.\n\nWant that one?`
            : 'Nothing under $20 fits.\n\nWant me to look at another day?',
          asks: true,
          capture,
        });
      }
      return classVoice(input);
    },
  };
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });

  await say('Hey Hale');
  await say('Toronto east end, Ada is 7');
  await say('Saturday morning art class under $20');

  expect(seenLines).toHaveLength(1);
  const row = JSON.parse(seenLines[0] ?? '{}') as {
    name?: string;
    misses?: string[];
    openings?: number;
  };
  expect(row.name).toBe('Young Artist');
  expect(row.openings).toBe(7);
  expect(row.misses).toEqual(['price']);
  expect(seenLines[0]).not.toMatch(/Winter Texture Art/);
  expect(seenLines[0]).not.toMatch(/Adapted Young Artist/);
});

it('after an art turn, anything cheaper keeps the art search', async () => {
  const seenKeywords: string[] = [];
  const seenLines: string[] = [];
  let artSearches = 0;
  const finder = classFinder((keyword) => {
    if (keyword === 'art') {
      artSearches += 1;
      // The first art turn offers the dearer class, so cheaper can still name the other.
      return artSearches === 1 ? [YOUNG_ARTIST] : [YOUNG_ARTIST, CHEAPER_ART];
    }
    return [LIGHT_CIRCUIT, YOUNG_ARTIST, CHEAPER_ART];
  }, seenKeywords);
  const { fake, transport, deps } = harness(finder);
  deps.friendVoice = {
    async compose(input) {
      const words = input.parentWords.trim();
      if (/anything cheaper/i.test(words)) {
        if (input.search?.ran === true) seenLines.push(...input.findLines);
        const capture: OnboardingCapture = {
          ...EMPTY_ONBOARDING_CAPTURE,
          language: 'en',
          findAsk: 'art',
          findKeywords: ['art'],
          findArea: 'east end',
          findPreferCheap: true,
        };
        const line = input.findLines.find((text) => /Studio Drawing/.test(text));
        const named = line ? (JSON.parse(line) as { name?: string; price?: string }) : null;
        return withModelFields(input, {
          reply: named?.name
            ? `${named.name} is the cheaper art class, at ${named.price}.\n\nWant that one?`
            : 'Looking for a cheaper art class.',
          asks: true,
          capture,
        });
      }
      return classVoice(input);
    },
  };
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });

  await say('Hey Hale');
  await say('Toronto east end, Ada is 7');
  await say('Can you find an art class?');
  seenKeywords.length = 0;
  const before = transport.bodies().length;
  await say('anything cheaper?');

  expect(seenKeywords.some((keyword) => keyword === 'art')).toBe(true);
  expect(seenKeywords.some((keyword) => keyword === '')).toBe(false);
  expect(seenLines.some((line) => /Studio Drawing/.test(line))).toBe(true);
  expect(seenLines.some((line) => /Light Circuit/.test(line))).toBe(false);
  const sent = transport.bodies().slice(before).join('\n');
  expect(sent).toMatch(/Studio Drawing/);
  expect(sent).not.toMatch(/Light Circuit/);
});

it('after an art turn, what about Sunday keeps the art search', async () => {
  const seenKeywords: string[] = [];
  const seenLines: string[] = [];
  const finder = classFinder((keyword) => {
    if (keyword === 'art') return [YOUNG_ARTIST, SUNDAY_ART];
    return [LIGHT_CIRCUIT, SUNDAY_ART];
  }, seenKeywords);
  const { fake, transport, deps } = harness(finder);
  deps.friendVoice = {
    async compose(input) {
      const words = input.parentWords.trim();
      if (/what about Sunday/i.test(words)) {
        if (input.search?.ran === true) seenLines.push(...input.findLines);
        const capture: OnboardingCapture = {
          ...EMPTY_ONBOARDING_CAPTURE,
          language: 'en',
          findAsk: 'art',
          findKeywords: ['art'],
          findArea: 'east end',
          findDay: 'sunday',
          findWindow: 'sunday',
        };
        const line = input.findLines.find((text) => /Sunday Young Artist/.test(text));
        const named = line ? (JSON.parse(line) as { name?: string }) : null;
        return withModelFields(input, {
          reply: named?.name
            ? `${named.name} is a Sunday art class.\n\nWant that one?`
            : 'Looking for a Sunday art class.',
          asks: true,
          capture,
        });
      }
      return classVoice(input);
    },
  };
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });

  await say('Hey Hale');
  await say('Toronto east end, Ada is 7');
  await say('Can you find an art class?');
  seenKeywords.length = 0;
  const before = transport.bodies().length;
  await say('what about Sunday?');

  expect(seenKeywords.some((keyword) => keyword === 'art')).toBe(true);
  expect(seenKeywords.some((keyword) => keyword === '')).toBe(false);
  expect(seenLines.some((line) => /Sunday Young Artist/.test(line))).toBe(true);
  expect(seenLines.some((line) => /Light Circuit/.test(line))).toBe(false);
  const sent = transport.bodies().slice(before).join('\n');
  expect(sent).toMatch(/Sunday Young Artist/);
  expect(sent).not.toMatch(/Light Circuit/);
});

it('persists a cleared interest and does not hand art to the second speak', async () => {
  const firstSpeakFacts: { findAsk?: string; findKeywords?: readonly string[] }[] = [];
  const secondSpeakFacts: { findAsk?: string; findKeywords?: readonly string[] }[] = [];
  const finder = classFinder((keyword) => {
    if (keyword === 'art') return [TEXTURE_ART, YOUNG_ARTIST];
    return [TEXTURE_ART, LIGHT_CIRCUIT, YOUNG_ARTIST];
  });
  const { fake, transport, deps } = harness(finder);
  deps.friendVoice = {
    async compose(input) {
      if (/saturday morning/i.test(input.parentWords)) {
        const facts = { findAsk: input.findAsk, findKeywords: input.findKeywords };
        if (input.search?.ran === true) secondSpeakFacts.push(facts);
        else firstSpeakFacts.push(facts);
      }
      return classVoice(input);
    },
  };
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });

  await say('Hey Hale');
  await say('Toronto east end, Ada is 7');
  await say('Can you find an art class?');
  await say(
    'Can you find a Saturday morning class for Ada, my 7-year-old, under $20? Just looking, don\'t sign her up.',
  );

  expect(firstSpeakFacts[0]?.findAsk).toBe('art');
  expect(secondSpeakFacts[0]?.findAsk ?? '').not.toMatch(/art/i);
  expect(secondSpeakFacts[0]?.findKeywords ?? []).not.toEqual(expect.arrayContaining(['art']));
  const given = (await loadOpenSession(fake.db, PHONE))?.firstTouch?.given;
  expect(given?.findAsk ?? '').not.toMatch(/art/i);
  expect(given?.findKeywords ?? []).not.toEqual(expect.arrayContaining(['art']));
});

it('retries a pending broad search without restoring the cleared art interest', async () => {
  const seenKeywords: string[] = [];
  const finder = classFinder((keyword) => {
    if (keyword === 'art') return [TEXTURE_ART, YOUNG_ARTIST];
    return [TEXTURE_ART, LIGHT_CIRCUIT, YOUNG_ARTIST];
  }, seenKeywords);
  const pendingFinder = {
    async find(query: Parameters<typeof finder.find>[0], options?: Parameters<typeof finder.find>[1]) {
      if (options?.day === 'saturday' || options?.toronto?.day === 'saturday') {
        return { found: false as const, reason: 'ground_failed' as const };
      }
      return finder.find(query, options);
    },
  };
  const { fake, transport, deps } = harness(finder);
  deps.weekFinder = pendingFinder;
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });

  await say('Hey Hale');
  await say('Toronto east end, Ada is 7');
  await say('Can you find an art class?');
  seenKeywords.length = 0;
  await say(
    'Can you find a Saturday morning class for Ada, my 7-year-old, under $20? Just looking, don\'t sign her up.',
  );
  const afterClear = (await loadOpenSession(fake.db, PHONE))?.firstTouch?.given;
  expect(afterClear?.findAsk ?? '').not.toMatch(/art/i);
  expect(afterClear?.findDay).toBe('saturday');
  expect(afterClear?.findMaxPrice).toBe(20);

  seenKeywords.length = 0;
  deps.weekFinder = finder;
  await say('ok');
  expect(seenKeywords.length).toBeGreaterThan(0);
  expect(seenKeywords.some((keyword) => keyword === 'art')).toBe(false);
});

it('after a cleared interest, a later cheaper refinement does not restore art', async () => {
  const seenKeywords: string[] = [];
  const finder = classFinder((keyword) => {
    if (keyword === 'art') return [TEXTURE_ART, YOUNG_ARTIST];
    return [TEXTURE_ART, LIGHT_CIRCUIT, YOUNG_ARTIST];
  }, seenKeywords);
  const { fake, transport, deps } = harness(finder);
  deps.friendVoice = {
    async compose(input) {
      if (/anything cheaper/i.test(input.parentWords)) {
        const capture: OnboardingCapture = {
          ...EMPTY_ONBOARDING_CAPTURE,
          language: 'en',
          findPreferCheap: true,
          findDay: 'saturday',
          findTimeOfDay: 'morning',
          findMaxPrice: 20,
        };
        return withModelFields(input, {
          reply: 'Looking for a cheaper Saturday morning class.\n\nWant that one?',
          asks: true,
          capture,
        });
      }
      return classVoice(input);
    },
  };
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });

  await say('Hey Hale');
  await say('Toronto east end, Ada is 7');
  await say('Can you find an art class?');
  await say(
    'Can you find a Saturday morning class for Ada, my 7-year-old, under $20? Just looking, don\'t sign her up.',
  );
  const afterClear = (await loadOpenSession(fake.db, PHONE))?.firstTouch?.given;
  expect(afterClear?.findAsk ?? '').not.toMatch(/art/i);

  seenKeywords.length = 0;
  await say('anything cheaper?');
  expect(seenKeywords.length).toBeGreaterThan(0);
  expect(seenKeywords.some((keyword) => keyword === 'art')).toBe(false);
});

it('an off-topic turn keeps the stored art interest', async () => {
  const finder = classFinder((keyword) => {
    if (keyword === 'art') return [TEXTURE_ART, YOUNG_ARTIST];
    return [TEXTURE_ART, LIGHT_CIRCUIT, YOUNG_ARTIST];
  });
  const { fake, transport, deps } = harness(finder);
  deps.friendVoice = {
    async compose(input) {
      if (/need an app/i.test(input.parentWords)) {
        return withModelFields(input, {
          reply: 'Nope, no app needed — everything happens right here over text.',
          asks: false,
          capture: { ...EMPTY_ONBOARDING_CAPTURE, language: 'en', findKeywords: [] },
        });
      }
      return classVoice(input);
    },
  };
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });

  await say('Hey Hale');
  await say('Toronto east end, Ada is 7');
  await say('Can you find an art class?');
  await say('Do I need an app for this?');

  const given = (await loadOpenSession(fake.db, PHONE))?.firstTouch?.given;
  expect(given?.findAsk).toBe('art');
  expect(given?.findKeywords).toEqual(['art']);
});

it('the second speak cannot erase the first speak art interest', async () => {
  const finder = classFinder((keyword) => {
    if (keyword === 'art') return [TEXTURE_ART, YOUNG_ARTIST];
    return [TEXTURE_ART, LIGHT_CIRCUIT, YOUNG_ARTIST];
  });
  const { fake, transport, deps } = harness(finder);
  deps.friendVoice = {
    async compose(input) {
      if (/saturday morning/i.test(input.parentWords)) {
        const capture: OnboardingCapture = {
          ...EMPTY_ONBOARDING_CAPTURE,
          language: 'en',
          findArea: 'east end',
          findDay: 'saturday',
          findTimeOfDay: 'morning',
          findMaxPrice: 20,
          findWindow: 'saturday',
        };
        if (input.search?.ran === true) {
          capture.findKeywords = [];
          return withModelFields(input, {
            reply: 'Young Artist is a Saturday morning art class.\n\nWant that one?',
            asks: true,
            capture,
          });
        }
        capture.findAsk = 'art';
        capture.findKeywords = ['art'];
        return withModelFields(input, {
          reply: 'Looking for a Saturday morning art class.',
          asks: true,
          capture,
        });
      }
      return classVoice(input);
    },
  };
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });

  await say('Hey Hale');
  await say('Toronto east end, Ada is 7');
  await say('Can you find an art class?');
  await say(
    'Can you find a Saturday morning class for Ada, my 7-year-old, under $20? Just looking, don\'t sign her up.',
  );

  const given = (await loadOpenSession(fake.db, PHONE))?.firstTouch?.given;
  expect(given?.findAsk).toBe('art');
  expect(given?.findKeywords).toEqual(['art']);
});

it('a pending named retry keeps the stored art interest', async () => {
  const seenKeywords: string[] = [];
  const finder = classFinder((keyword) => {
    if (keyword === 'art') return [TEXTURE_ART, YOUNG_ARTIST];
    return [TEXTURE_ART, LIGHT_CIRCUIT, YOUNG_ARTIST];
  }, seenKeywords);
  const pendingFinder = {
    async find(query: Parameters<typeof finder.find>[0], options?: Parameters<typeof finder.find>[1]) {
      if (options?.toronto?.keyword === 'art') {
        return { found: false as const, reason: 'ground_failed' as const };
      }
      return finder.find(query, options);
    },
  };
  const { fake, transport, deps } = harness(finder);
  deps.weekFinder = pendingFinder;
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });

  await say('Hey Hale');
  await say('Toronto east end, Ada is 7');
  await say('Can you find an art class?');
  const pending = (await loadOpenSession(fake.db, PHONE))?.firstTouch?.given;
  expect(pending?.findAsk).toBe('art');

  seenKeywords.length = 0;
  deps.weekFinder = finder;
  deps.friendVoice = {
    async compose(input) {
      if (/^ok$/i.test(input.parentWords.trim())) {
        return withModelFields(input, {
          reply: 'Still looking for that art class.',
          asks: true,
          capture: { ...EMPTY_ONBOARDING_CAPTURE, language: 'en', findKeywords: [] },
        });
      }
      return classVoice(input);
    },
  };
  await say('ok');
  expect(seenKeywords.some((keyword) => keyword === 'art')).toBe(true);
  const given = (await loadOpenSession(fake.db, PHONE))?.firstTouch?.given;
  expect(given?.findAsk).toBe('art');
  expect(given?.findKeywords).toEqual(['art']);
});
