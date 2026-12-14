import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ActivityQuery } from '~/lib/channel/activity/deidentify';
import type { ActivityFindOptions, ActivityFinder } from '~/lib/channel/activity/lane';
import { isTorontoTown } from '~/lib/channel/activity/toronto-rec';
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
import {
  FIND_TURN_P50_STAGES_MS,
  FIND_TURN_P50_TARGET_MS,
  FIND_TURN_WORST_TARGET_MS,
  FriendAttemptTimeout,
  type FriendVoiceInput,
} from './friend-voice';
import { type IntakeDeps, handleInboundSms } from './machine';
import {
  catalogTown,
  namedFindLine,
  rawAskForFind,
  rawCatalogKeyword,
  runNamedFind,
  urlsNamedInListing,
} from './named-find';
import { EMPTY_ONBOARDING_CAPTURE, type OnboardingCapture } from './onboarding-turn';
import { scriptedFriendVoice, withModelFields } from './scripted-friend-voice.fixture';
import { loadOpenSession } from './session';
import { FakeTransport, type InboundMessage } from './transport';

/**
 * The EEMF transcript. On main the music turn is handed no listings and the
 * retry lets a bare "nothing" go out. Here the model sets findAsk, the machine
 * searches, and the reply that is sent has a listing or a question.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14165550123';
const NOW = new Date('2026-12-14T04:04:00.000Z');
const EMPTY: IntakeCollected = { children: [], postalCode: null };
const BARE_NOTHING = 'Nothing for music classes in Toronto right now.';

it('hands a find as fields, with no English label for the model to copy', () => {
  const nearby = namedFindLine({
    name: 'Young Artist',
    ageFit: 'Age at least 3 yrs but less than 6 yrs',
    when: 'Wednesdays 6:45 PM, Park Lawn',
    price: '$63.72',
    openings: 8,
    alternative: 'nearby_age',
    sourceName: 'City of Toronto',
    source: 'web',
  });
  expect(JSON.parse(nearby)).toEqual({
    name: 'Young Artist',
    ageFit: 'Age at least 3 yrs but less than 6 yrs',
    when: 'Wednesdays 6:45 PM, Park Lawn',
    price: '$63.72',
    openings: 8,
    alternative: 'nearby_age',
  });
  expect(nearby).not.toMatch(/Nearby age|Other session|spots open/);
  expect(
    JSON.parse(
      namedFindLine({
        name: 'Adapted Young Artist',
        ageFit: '   ',
        when: null,
        price: null,
        alternative: 'other_session',
        sourceName: 'City of Toronto',
        source: 'web',
      }),
    ),
  ).toEqual({ name: 'Adapted Young Artist', price: null, alternative: 'other_session' });
});
const MUSIC_URL =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/making-music/214024?locale=en-US';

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

it('answers a music ask during the cold start with a listing, never a bare nothing', async () => {
  const calls: { query: ActivityQuery; options?: ActivityFindOptions }[] = [];
  const finder: ActivityFinder = {
    async find(query, options) {
      calls.push({ query, options });
      if (options?.toronto?.keyword === 'music') {
        return {
          found: true,
          picks: [
            {
              name: 'Making Music',
              ageFit: 'Age at least 3 yrs but less than 6 yrs,',
              when: 'Thursdays 6:00 PM - 7:00 PM, Hilltop Cmty School',
              price: '$63.72',
              openings: 8,
              sourceName: 'City of Toronto',
              source: 'web',
              url: MUSIC_URL,
            },
          ],
        };
      }
      return {
        found: true,
        picks: [
          {
            name: 'Weekend skate',
            ageFit: 'all ages',
            when: 'Saturday',
            price: null,
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://www.toronto.ca/explore-enjoy/recreation/skating/',
          },
        ],
      };
    },
  };
  const { fake, transport, deps } = harness(finder);
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });

  await say('Hey Hale (via eemf)');
  await say('Toronto, 3');
  expect(calls).toHaveLength(0);
  await say('A');
  const before = transport.bodies().length;
  await say("I'm looking for music classes");

  const music = calls.filter((call) => call.options?.toronto?.keyword === 'music');
  expect(music.length).toBeGreaterThan(0);
  expect(music[0]?.options?.ageMonths).toContain(36);
  expect(music[0]?.query.subject).toBe('music');
  const sent = transport.bodies().slice(before).join('\n');
  expect(sent).toMatch(/Making Music/);
  expect(sent).toMatch(/\?/);
  expect(sent).not.toContain(BARE_NOTHING);
  expect((await loadOpenSession(fake.db, PHONE))?.state).toBe('awaiting_cold_start');
});

it('searches when the activities answer names an activity and never sets findAsk', async () => {
  const calls: { query: ActivityQuery; options?: ActivityFindOptions }[] = [];
  const finder: ActivityFinder = {
    async find(query, options) {
      calls.push({ query, options });
      return {
        found: true,
        picks: [
          {
            name: 'Ultra Swim',
            ageFit: 'Age at least 3 yrs but less than 6 yrs,',
            when: 'Thursdays 6:00 PM',
            price: null,
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://www.toronto.ca/explore-enjoy/recreation/swimming/',
          },
        ],
      };
    },
  };
  const { fake, transport, deps } = harness(finder);
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale (via eemf)');
  await say('Toronto, 3');
  await say('A');
  const before = transport.bodies().length;
  await say('swim');
  const swim = calls.filter((call) => call.options?.toronto?.catalog === 'swim');
  expect(swim.length).toBeGreaterThan(0);
  expect(swim[0]?.options?.ageMonths).toContain(36);
  const sent = transport.bodies().slice(before);
  const joined = sent.join('\n');
  expect(joined).toMatch(/Ultra Swim/);
  expect(joined).toMatch(/No price posted/);
  expect(joined).toMatch(/\?/);
  expect(joined).not.toContain('What should I call you?');
  expect(sent.filter((body) => body.includes('Ultra Swim'))).toHaveLength(1);
});

it('says what it can look up for a city outside the catalog, without a web search', async () => {
  const calls: { query: ActivityQuery; options?: ActivityFindOptions }[] = [];
  const finder: ActivityFinder = {
    async find(query, options) {
      calls.push({ query, options });
      return { found: false, reason: 'no_picks' };
    },
  };
  const { fake, transport, deps } = harness(finder);
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale (via eemf)');
  await say('Mississauga, 3');
  await say('A');
  const before = calls.length;
  const beforeBodies = transport.bodies().length;
  await say("I'm looking for music classes");
  expect(calls.length).toBe(before);
  const sent = transport.bodies().slice(beforeBodies).join('\n');
  expect(sent).toMatch(/Toronto/);
  expect(sent).toMatch(/Mississauga/);
  expect(sent).toMatch(/\?/);
  expect(sent).not.toContain(BARE_NOTHING);
});

it('says Toronto is the catalog for Vancouver and does not ask for a postal code', async () => {
  const calls: { query: ActivityQuery; options?: ActivityFindOptions }[] = [];
  const seen: FriendVoiceInput[] = [];
  const finder: ActivityFinder = {
    async find(query, options) {
      calls.push({ query, options });
      return { found: false, reason: 'no_picks' };
    },
  };
  const { fake, transport, deps } = harness(finder, (input) => {
    seen.push(input);
  });
  await handleInboundSms(fake.db, inbound(transport, "we're in vancouver"), {
    ...deps,
    now: new Date(NOW),
  });
  expect(calls).toHaveLength(0);
  const turn = seen.find((input) => input.catalogOutside === 'Vancouver');
  expect(turn?.checklist?.postal).toBe(true);
  expect(turn?.placeLabel).toBe('Vancouver');
  const sent = transport.bodies().join('\n');
  expect(sent).toMatch(/I only cover Toronto right now/);
  expect(sent).not.toMatch(/postal/i);
  expect(sent.match(/postal/gi) ?? []).toHaveLength(0);
});

it('sends one link per listing and does not repeat a shared map link', async () => {
  const map =
    'https://www.toronto.ca/explore-enjoy/parks-recreation/program-activities/sports/drop-in-sports-map/';
  const found = await runNamedFind({
    finder: {
      async find() {
        return {
          found: true,
          picks: [
            {
              name: 'Leisure Skate',
              ageFit: 'all ages',
              when: 'Saturday',
              price: null,
              sourceName: 'City of Toronto',
              source: 'web',
              url: map,
            },
            {
              name: 'Leisure Skate: Child with Caregiver',
              ageFit: 'all ages',
              when: 'Sunday',
              price: null,
              sourceName: 'City of Toronto',
              source: 'web',
              url: map,
            },
          ],
        };
      },
    },
    town: 'Toronto',
    keyword: 'skating lessons',
    keywords: ['skating lessons'],
    window: null,
    ageMonths: [36],
    now: NOW,
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(found.urls).toEqual([map]);
  expect(found.lines).toHaveLength(2);
  expect(found.lines.every((line) => JSON.parse(line).price === null)).toBe(true);
});

it('sends one link per named option, in the order the reply names them', () => {
  const drawing = namedFindLine({
    name: 'Drawing Studio',
    ageFit: '4 to 6',
    when: 'Tuesdays 4:00 PM, Fairbank',
    price: '$40',
    sourceName: 'City of Toronto',
    source: 'web',
    url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/drawing-studio/1',
  });
  const painting = namedFindLine({
    name: 'Painting Lab',
    ageFit: '4 to 6',
    when: 'Thursdays 4:00 PM, Fairbank',
    price: '$40',
    sourceName: 'City of Toronto',
    source: 'web',
    url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/painting-lab/2',
  });
  const scattered = namedFindLine({
    name: 'Kids Studio',
    ageFit: '4 to 6',
    when: 'Tuesdays 5:00 PM, Fairbank',
    price: '$40',
    sourceName: 'City of Toronto',
    source: 'web',
    url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/kids-studio/3',
  });
  const urls = [
    'https://ca.apm.activecommunities.com/toronto/Activity_Search/drawing-studio/1',
    'https://ca.apm.activecommunities.com/toronto/Activity_Search/painting-lab/2',
    'https://ca.apm.activecommunities.com/toronto/Activity_Search/kids-studio/3',
  ];
  const body =
    'Painting Lab on Thursdays.\n\nDrawing Studio is the other one for kids.\n\nWant the Thursday page?';
  expect(urlsNamedInListing(body, [drawing, painting, scattered], urls)).toEqual([
    urls[1],
    urls[0],
  ]);
});

it('a postal with no covered municipality is outside the catalog', async () => {
  const calls: string[] = [];
  const finder: ActivityFinder = {
    async find() {
      calls.push('find');
      return { found: false, reason: 'no_picks' };
    },
  };
  const ottawa = catalogTown({
    kind: 'postal',
    city: null,
    municipality: null,
    areaCoarse: 'K1A',
  });
  expect(ottawa).toBe('K1A');
  expect(isTorontoTown(ottawa ?? '')).toBe(false);
  const outside = await runNamedFind({
    finder,
    town: ottawa,
    keyword: 'swim',
    window: null,
    ageMonths: [60],
    now: NOW,
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(outside.status).toBe('outside');
  expect(calls).toEqual([]);

  const toronto = catalogTown({
    kind: 'postal',
    city: null,
    municipality: 'toronto',
    areaCoarse: 'M5V',
  });
  expect(toronto).toBe('Toronto');
  expect(isTorontoTown(toronto ?? '')).toBe(true);
  const inside = await runNamedFind({
    finder,
    town: toronto,
    keyword: 'swim',
    window: null,
    ageMonths: [60],
    now: NOW,
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(inside.status).not.toBe('outside');
  expect(calls.length).toBeGreaterThan(0);
});

it('keeps only the link for the program and section the reply names', () => {
  const house = namedFindLine({
    name: 'Soccer: House League',
    ageFit: '4 to 6',
    when: 'Saturdays 9:00 AM, Regent Park Community Centre',
    price: '$80',
    sourceName: 'City of Toronto',
    source: 'web',
    url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/soccer-house-league/207141',
  });
  const clinic = namedFindLine({
    name: 'Soccer: Clinic',
    ageFit: '4 to 6',
    when: 'Mondays 4:00 PM, Regent Park Community Centre',
    price: '$40',
    sourceName: 'City of Toronto',
    source: 'web',
    url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/clinic-soccer/207168',
  });
  const camp = namedFindLine({
    name: 'CampTO Plus: Soccer',
    ageFit: '4 to 6',
    when: 'Saturdays 9:00 AM, Regent Park Community Centre',
    price: '$120',
    sourceName: 'City of Toronto',
    source: 'web',
    url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/campto-plus-soccer/214160',
  });
  const urls = [
    'https://ca.apm.activecommunities.com/toronto/Activity_Search/soccer-house-league/207141',
    'https://ca.apm.activecommunities.com/toronto/Activity_Search/clinic-soccer/207168',
    'https://ca.apm.activecommunities.com/toronto/Activity_Search/campto-plus-soccer/214160',
  ];
  const body =
    'Soccer: House League, Saturdays, Regent Park, $80.\n\nWant me to pull up the sign-up page?';
  expect(urlsNamedInListing(body, [house, clinic, camp], urls)).toEqual([urls[0]]);
  const saturday = namedFindLine({
    name: 'Learn To Skate - Beginner',
    ageFit: '3 to 6',
    when: 'Saturdays 9:00 AM, Earlscourt',
    price: '$20',
    sourceName: 'City of Toronto',
    source: 'web',
    url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/learn-to-skate-beginner/1',
  });
  const sunday = namedFindLine({
    name: 'Learn To Skate - Beginner',
    ageFit: '3 to 6',
    when: 'Sundays 9:00 AM, Earlscourt',
    price: '$20',
    sourceName: 'City of Toronto',
    source: 'web',
    url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/learn-to-skate-beginner/2',
  });
  const monday = namedFindLine({
    name: 'Learn To Skate - Beginner',
    ageFit: '3 to 6',
    when: 'Mondays 9:00 AM, Earlscourt',
    price: '$20',
    sourceName: 'City of Toronto',
    source: 'web',
    url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/learn-to-skate-beginner/3',
  });
  const skateUrls = [
    'https://ca.apm.activecommunities.com/toronto/Activity_Search/learn-to-skate-beginner/1',
    'https://ca.apm.activecommunities.com/toronto/Activity_Search/learn-to-skate-beginner/2',
    'https://ca.apm.activecommunities.com/toronto/Activity_Search/learn-to-skate-beginner/3',
  ];
  const two = 'Learn To Skate - Beginner is on Saturdays and Sundays.\n\nWant the Saturday page?';
  expect(urlsNamedInListing(two, [saturday, sunday, monday], skateUrls)).toEqual([
    skateUrls[0],
    skateUrls[1],
  ]);
});

it('answers an activity with one quick capture and one listing reply, and no retry', async () => {
  const composes: { quick: boolean; lines: number }[] = [];
  const finder: ActivityFinder = {
    async find() {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return {
        found: true,
        picks: [
          {
            name: 'Ultra Swim',
            ageFit: 'Age at least 3 yrs but less than 6 yrs,',
            when: 'Thursdays 6:00 PM',
            price: null,
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://www.toronto.ca/explore-enjoy/recreation/swimming/',
          },
        ],
      };
    },
  };
  const { fake, transport, deps } = harness(finder, undefined, (quick, lines) => {
    composes.push({ quick, lines });
  });
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale (via eemf)');
  await say('Toronto, 3');
  await say('A');
  composes.length = 0;
  const started = Date.now();
  await say('swim');
  const elapsed = Date.now() - started;
  expect(composes.map((row) => row.quick)).toEqual([true, false]);
  expect(composes[0]?.lines).toBe(0);
  expect(composes[1]?.lines).toBeGreaterThan(0);
  expect(elapsed).toBeLessThan(500);
});

it('reads the catalog while capture is still running', async () => {
  const stages = FIND_TURN_P50_STAGES_MS;
  expect(stages.capture + stages.listing).toBeLessThanOrEqual(FIND_TURN_P50_TARGET_MS);
  expect(stages.capture + stages.catalog + stages.listing).toBeLessThan(FIND_TURN_WORST_TARGET_MS);
  // The shape that took 14–48s: a capture, three serial page waits, and a listing plus a retry.
  const serialCounterfactual = stages.capture + stages.catalog * 3 + stages.listing * 2;
  const finder: ActivityFinder = {
    async find() {
      await new Promise((resolve) => setTimeout(resolve, stages.catalog));
      return {
        found: true,
        picks: [
          {
            name: 'Ultra Swim',
            ageFit: 'Age at least 3 yrs but less than 6 yrs,',
            when: 'Thursdays 6:00 PM',
            price: null,
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://www.toronto.ca/explore-enjoy/recreation/swimming/',
          },
        ],
      };
    },
  };
  const logs: unknown[][] = [];
  const original = console.info.bind(console);
  const spy = vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => {
    logs.push(args);
    original(...args);
  });
  try {
    const { fake, transport, deps } = harness(finder, undefined, undefined, (quick, lines) => {
      if (quick && lines === 0) return stages.capture;
      if (lines > 0) return stages.listing;
      return 0;
    });
    const say = (body: string) =>
      handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
    await say('Hey Hale (via eemf)');
    await say('Toronto, 3');
    await say('A');
    const started = Date.now();
    await say('swim');
    const elapsed = Date.now() - started;
    const timing = logs.find((args) => args[1] === 'cold-start find: listing sent');
    const fields = timing?.[0] as
      | {
          captureMs?: number;
          catalogMs?: number;
          catalogWaitMs?: number;
          overlapped?: boolean;
          listingMs?: number;
          toSendMs?: number;
          sent?: boolean;
        }
      | undefined;
    console.info(
      {
        beforeObservedMs: '14000-48000',
        beforeShape:
          'serial full compose, judge retries, serial catalog pages, second full compose',
        stagesMs: stages,
        serialCounterfactualMs: serialCounterfactual,
        worstCapMs: FIND_TURN_WORST_TARGET_MS,
        measuredMs: elapsed,
        logged: fields,
      },
      'cold-start find: timing',
    );
    expect(fields?.sent).toBe(true);
    expect(fields?.overlapped).toBe(true);
    expect(fields?.captureMs).toBeGreaterThanOrEqual(stages.capture - 100);
    expect(fields?.catalogWaitMs).toBeLessThan(stages.catalog);
    expect(fields?.listingMs).toBeGreaterThanOrEqual(stages.listing - 100);
    // The listing starts when the catalog returns, while capture is still running.
    expect(fields?.toSendMs).toBeLessThan(stages.capture + stages.listing);
    expect(elapsed).toBeLessThan(serialCounterfactual);
    expect(transport.bodies().filter((body) => body.includes('Ultra Swim'))).toHaveLength(1);
  } finally {
    spy.mockRestore();
  }
}, 20_000);

it('sends a reply when every capture attempt times out', async () => {
  const finder: ActivityFinder = {
    async find() {
      return {
        found: true,
        picks: [
          {
            name: 'Ultra Swim',
            ageFit: 'Age at least 3 yrs but less than 6 yrs,',
            when: 'Thursdays 6:00 PM',
            price: null,
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://www.toronto.ca/explore-enjoy/recreation/swimming/',
          },
        ],
      };
    },
  };
  let captures = 0;
  const { fake, transport, deps } = harness(
    finder,
    undefined,
    (quick, lines) => {
      if (quick && lines === 0) captures += 1;
    },
    undefined,
    true,
  );
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale (via eemf)');
  await say('Toronto, 3');
  await say('A');
  const done = await say('swim');
  expect(captures).toBeGreaterThan(0);
  expect(done.status).toBe('first_touch');
  const sent = transport.bodies().join('\n');
  expect(sent).toMatch(/Ultra Swim/);
  expect(sent.trim().length).toBeGreaterThan(0);
});

it('seeds the catalog from the whole message, not a word list', () => {
  expect(rawCatalogKeyword('swim')).toBe('swim');
  expect(rawCatalogKeyword('skating lessons')).toBe('skating lessons');
  expect(rawCatalogKeyword('March break camp')).toBe('March break camp');
  expect(rawCatalogKeyword('no thanks')).toBe('no thanks');
  expect(rawCatalogKeyword('sign Leo up for the Saturday one')).toBeNull();
  expect(rawCatalogKeyword("I'm looking for music classes")).toBeNull();
  expect(rawAskForFind("I'm looking for music classes")).toBe("I'm looking for music classes");
  expect(rawAskForFind('swim')).toBeNull();
  expect(rawAskForFind('which one?')).toBe('which one?');
  expect(rawAskForFind('x'.repeat(81))).toBeNull();
});

it('searches the raw ask when capture times out on a longer message', async () => {
  const calls: { keyword?: string | null }[] = [];
  const finder: ActivityFinder = {
    async find(_query, options) {
      calls.push({ keyword: options?.toronto?.keyword });
      return {
        found: true,
        picks: [
          {
            name: 'Making Music',
            ageFit: 'Age at least 3 yrs but less than 6 yrs,',
            when: 'Thursdays 6:00 PM',
            price: '$63.72',
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/making-music/214024',
          },
        ],
      };
    },
  };
  const { fake, transport, deps } = harness(finder, undefined, undefined, undefined, true);
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale (via eemf)');
  await say('Toronto, 3');
  await say('A');
  const done = await say("I'm looking for music classes");
  expect(done.status).toBe('first_touch');
  expect(calls.some((call) => call.keyword === "I'm looking for music classes")).toBe(true);
  const sent = transport.bodies().join('\n');
  expect(sent).toMatch(/Making Music/);
  expect(sent).toMatch(/\?/);
  expect(sent).not.toMatch(/What should I call you/);
});

function harness(
  finder: ActivityFinder,
  onInput?: (input: FriendVoiceInput) => void,
  onCompose?: (quick: boolean, lines: number) => void,
  pace?: (quick: boolean, lines: number) => number,
  failCapture = false,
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
    friendVoice: {
      async compose(input: FriendVoiceInput, options) {
        onInput?.(input);
        const quick = options?.quick === true;
        const lines = input.findLines.length;
        onCompose?.(quick, lines);
        if (failCapture && input.step === 'activities' && lines === 0) {
          throw new FriendAttemptTimeout();
        }
        const wait = pace?.(quick, lines) ?? (options?.fast ? 20 : 0);
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        return compose(input);
      },
    },
    now: NOW,
  };
  return { fake, transport, deps };
}

let sequence = 0;
function inbound(transport: FakeTransport, body: string): InboundMessage {
  sequence += 1;
  return transport.inbound(PHONE, body, {
    providerId: `music-${sequence}`,
    receivedAt: new Date(NOW.getTime() + sequence * 60_000),
  });
}

async function compose(input: FriendVoiceInput) {
  const words = input.parentWords.trim();
  if (input.catalogOutside === 'Vancouver') {
    return withModelFields(input, {
      reply: 'I only cover Toronto right now.\n\nHow old are the kids?',
      asks: true,
      capture: {
        ...EMPTY_ONBOARDING_CAPTURE,
        city: 'Vancouver',
        language: 'en' as const,
      },
    });
  }
  if (words === 'Mississauga, 3') {
    return withModelFields(input, {
      reply: 'Mississauga, and a 3-year-old. What are their names?',
      asks: true,
      capture: {
        ...EMPTY_ONBOARDING_CAPTURE,
        city: 'Mississauga',
        children: [{ name: null, ageMonths: 36, agePrecision: 'years' as const }],
        language: 'en' as const,
      },
    });
  }
  if (words === 'Toronto, 3') {
    return withModelFields(input, {
      reply: 'Toronto, and a 3-year-old. What are their names?',
      asks: true,
      capture: {
        ...EMPTY_ONBOARDING_CAPTURE,
        city: 'Toronto',
        children: [{ name: null, ageMonths: 36, agePrecision: 'years' as const }],
        language: 'en' as const,
      },
    });
  }
  if (input.step === 'kids_names' && words === 'A') {
    const turn = await scriptedFriendVoice.compose(input);
    const capture = turn.capture as OnboardingCapture;
    return {
      ...turn,
      capture: {
        ...capture,
        children: [{ name: 'A', ageMonths: null, agePrecision: null }],
      },
    };
  }
  if (words === 'swim') {
    if (input.findLines.length === 0 && input.search?.ran !== true) {
      return withModelFields(input, {
        reply: 'What should I call you?',
        asks: true,
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          findAsk: 'swim',
          findKeywords: ['swim'],
          activities: [{ child: 'A', activity: 'swim', when: null }],
          language: 'en' as const,
        },
      });
    }
    const line = input.findLines[0];
    const price = line ? (JSON.parse(line) as { price?: string | null }).price : 'set';
    return withModelFields(input, {
      reply: `I found Ultra Swim.${price == null ? ' No price posted.' : ''}\n\nWant that one?`,
      asks: true,
      listingNext: true,
      capture: {
        ...EMPTY_ONBOARDING_CAPTURE,
        activities: [{ child: 'A', activity: 'swim', when: null }],
        language: 'en' as const,
      },
    });
  }
  if (/music classes/i.test(words)) {
    if (input.catalogOutside) {
      return withModelFields(input, {
        reply: `I look up City of Toronto programs. I don't have ${input.catalogOutside}'s list yet.\n\nWhat else should I look for?`,
        asks: true,
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          findAsk: 'music',
          activities: [{ child: 'A', activity: 'music', when: null }],
          language: 'en' as const,
        },
      });
    }
    const lines = input.findLines;
    if (lines.length === 0 && input.search?.ran !== true) {
      return withModelFields(input, {
        reply: BARE_NOTHING,
        asks: false,
        saysNothing: true,
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          findAsk: 'music',
          activities: [{ child: null, activity: 'music', when: null }],
          language: 'en' as const,
        },
      });
    }
    return withModelFields(input, {
      reply: 'I found Making Music.\n\nWant that one?',
      asks: true,
      listingNext: true,
      capture: {
        ...EMPTY_ONBOARDING_CAPTURE,
        findAsk: 'music',
        activities: [{ child: 'A', activity: 'music', when: null }],
        language: 'en' as const,
      },
    });
  }
  return scriptedFriendVoice.compose(input);
}
