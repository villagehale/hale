import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { invokeTool } from '@hale/agent';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WATCH_CONSENT_SCOPE } from '~/lib/channel/intake/watch-consent';
import {
  type SpotWatchIntent,
  armWatchedSpot,
  releaseWatchedSpot,
} from '~/lib/channel/spots/store';
import { POLICY_VERSION } from '~/lib/consent';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { findReplyNotJudged } from './find-reasoning-judge';
import { channelCoachRuntime, productionChannelCoachPorts } from './runtime';

/**
 * MAX_ENTITLEMENTS_ENABLED from the family row to the two things a parent meets: the live
 * watch cap and the search budget. Everything between is real: the runtime, the production
 * ports, the plan read off `families`, the count over both watch tables, the guarded
 * invoker, and the request the search builds. A unit test hands the tool its plan and its
 * count, so it cannot see any of those drop out. The model is a script of tool calls: no
 * request leaves the process, so a search is recorded and then fails.
 */

const net = vi.hoisted(() => ({ searchBudgets: [] as unknown[] }));

vi.mock('~/lib/pipeline/client', async (importOriginal) => {
  const refuse = (params: { tools?: { name: string; max_uses?: number }[] }) => {
    const search = params.tools?.find((tool) => tool.name === 'web_search');
    if (search) net.searchBudgets.push(search.max_uses);
    throw new Error('max-entitlements.pglite.test: no model call leaves this process');
  };
  const client = () => ({ messages: { create: refuse, stream: refuse } });
  return {
    ...(await importOriginal<typeof import('~/lib/pipeline/client')>()),
    activityClient: client,
    budgetedAnthropic: client,
  };
});

const CONVERSATION_ID = '66666666-6666-4666-8666-666666666666';
const NOW = new Date('2026-11-08T15:00:00.000Z');
const THROUGH_PRODUCTION = 15_000;
const MODEL_ANSWER = 'Those are the ones I can keep an eye on.';

const FULL_COURSE = '85770d4d-bce9-4e53-b969-cf7e88775180';
const COURSE_URL = courseUrl(FULL_COURSE);
const FULL_PAGE = readFileSync(
  join(__dirname, '..', 'spots', 'fixtures', 'open-window-markham.html'),
  'utf8',
);

function courseUrl(courseId: string): string {
  return `https://cityofmarkham.perfectmind.com/Clients/BookMe4LandingPages/CoursesLandingPage?widgetId=15f6af07-39c5-473e-b053-96653f77a406&courseId=${courseId}`;
}

type PlanTier = schema.Family['planTier'];
interface Household {
  familyId: string;
  parentUserId: string;
}

let db: TestDb;
let portalReads: string[] = [];

beforeAll(async () => {
  db = await createTestDb();
  vi.stubGlobal('fetch', async (input: unknown) => {
    const url = String(input);
    if (url !== COURSE_URL) {
      throw new Error(`max-entitlements.pglite.test: unexpected network call to ${url}`);
    }
    portalReads.push(url);
    return new Response(FULL_PAGE, { headers: { 'content-type': 'text/html' } });
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await db.close();
});

beforeEach(() => {
  vi.stubEnv('WATCHED_SPOTS_ENABLED', 'true');
  vi.stubEnv('F14_ENABLED', 'true');
  vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', 'true');
  portalReads = [];
  net.searchBudgets.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function household(planTier: PlanTier): Promise<Household> {
  const family = await seedFamily(db.database);
  await db.database
    .update(schema.families)
    .set({ planTier, areaCoarse: 'M4K' })
    .where(eq(schema.families.id, family.familyId));
  await db.database.insert(schema.consentRecords).values({
    userId: family.parentUserId,
    familyId: family.familyId,
    consentType: 'proactive_watch',
    granted: true,
    consentScope: WATCH_CONSENT_SCOPE,
    policyVersion: POLICY_VERSION,
    evidence: { verbatimReply: 'yes please' },
  });
  return family;
}

async function watchPage(home: Household, url: string): Promise<string> {
  const intent: SpotWatchIntent = {
    url,
    host: 'cityofmarkham.perfectmind.com',
    portalLabel: "Markham's portal",
    label: 'Preschool swim',
    instant: false,
    lastState: 'full',
    sessionStartsAt: null,
    sessionAnchor: null,
  };
  const armed = await armWatchedSpot(db.database, {
    ...home,
    intent,
    channelMessageId: 'CM-seed',
    now: NOW,
  });
  if (armed.status !== 'armed') throw new Error(`seed: the arm was ${armed.status}`);
  return armed.spotId;
}

async function watchPages(home: Household, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const course = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    ids.push(await watchPage(home, courseUrl(course)));
  }
  return ids;
}

async function watchProviders(home: Household, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    const providerHost = `${home.familyId}-${i}.example`;
    const [target] = await db.database
      .insert(schema.providerWatchTargets)
      .values({ providerHost, sourceUrl: `https://${providerHost}/page`, kind: 'openings' })
      .returning({ id: schema.providerWatchTargets.id });
    if (!target) throw new Error('seed: no provider target');
    await db.database.insert(schema.familyWatchSubscriptions).values({
      ...home,
      targetId: target.id,
      sourceRef: `fill:${i}`,
      consentConversationId: CONVERSATION_ID,
      consentMessageSha256: '0'.repeat(64),
      consentQuote: 'watch',
    });
  }
}

/** One turn through the real runtime: the script calls `tool` once per input. */
async function turn(home: Household, body: string, tool: string, inputs: readonly unknown[]) {
  const outcomes: unknown[] = [];
  const result = await channelCoachRuntime({
    ...productionChannelCoachPorts(db.database),
    readFindTurn: async () => ({ findTurn: false, reason: 'not_find' }),
    judgeFindReply: findReplyNotJudged,
    loadForecast: async () => [],
    runAgent: async (args) => {
      const registered = args.tools.find((candidate) => candidate.name === tool);
      if (!registered) throw new Error(`the production coach registers no ${tool}`);
      for (const input of inputs) {
        outcomes.push(
          await invokeTool(registered, input, args.toolContext, args.guardDeps).catch(
            (err: Error) => err.message,
          ),
        );
      }
      return {
        answer: MODEL_ANSWER,
        steps: 1,
        hitMaxSteps: false,
        truncatedRetries: 0,
        truncated: false,
        usage: {
          promptTokens: 0,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          completionTokens: 0,
        },
      };
    },
  }).respond(
    {
      ...home,
      conversationId: CONVERSATION_ID,
      body,
      now: NOW,
      standingQuestions: [],
      audience: 'direct',
    },
    [],
  );
  return { outcomes, spotWatch: result.spotWatch, reply: result.reply };
}

function askToWatch(home: Household) {
  return turn(home, `can you watch this for a spot? ${COURSE_URL}`, 'watch_for_opening', [
    { url: COURSE_URL, label: 'Tuesday preschool swim' },
  ]);
}

async function expectArmed(home: Household) {
  const { outcomes, spotWatch } = await askToWatch(home);
  expect(outcomes).toEqual([{ watching: true }]);
  expect(spotWatch).toMatchObject({ url: COURSE_URL, label: 'Tuesday preschool swim' });
  expect(portalReads).toEqual([COURSE_URL]);
}

async function expectRefusedAt(home: Household, cap: number) {
  const { outcomes, spotWatch, reply } = await askToWatch(home);
  expect(outcomes).toEqual([
    `This household is already watching ${cap} classes, which is their cap of ${cap}.`,
  ]);
  expect(reply).toBe(MODEL_ANSWER);
  expect(spotWatch).toBeNull();
  expect(portalReads).toEqual([]);
}

describe('MAX_ENTITLEMENTS_ENABLED · the live watch cap, from the family row', () => {
  it(
    'counts both watch tables and refuses Plus its ninth, without reading the page',
    async () => {
      const home = await household('plus');
      await watchPages(home, 6);
      await watchProviders(home, 2);
      await expectRefusedAt(home, 8);
    },
    THROUGH_PRODUCTION,
  );

  it(
    'arms the eighth: a watch that ended and another family’s watches take no slot',
    async () => {
      const neighbour = await household('plus');
      await watchPages(neighbour, 8);
      const home = await household('plus');
      const [ended] = await watchPages(home, 8);
      await releaseWatchedSpot(db.database, {
        spotId: ended as string,
        reason: 'parent_stopped',
        now: NOW,
      });
      await expectArmed(home);
    },
    THROUGH_PRODUCTION,
  );

  it(
    'takes a page this family already watches again when the cap is full',
    async () => {
      const home = await household('plus');
      await watchPage(home, COURSE_URL);
      await watchPages(home, 7);
      await expectArmed(home);
    },
    THROUGH_PRODUCTION,
  );

  it(
    'holds a family with no paid plan to the same eight',
    async () => {
      const home = await household('free');
      await watchPages(home, 8);
      await expectRefusedAt(home, 8);
    },
    THROUGH_PRODUCTION,
  );

  it(
    'gives Max its twenty, and refuses the twenty-first',
    async () => {
      const home = await household('family');
      await watchPages(home, 19);
      await expectArmed(home);

      portalReads = [];
      await watchPage(home, courseUrl('11111111-1111-4111-8111-111111111111'));
      await expectRefusedAt(home, 20);
    },
    THROUGH_PRODUCTION,
  );

  it.each(['plus', 'family'] as const)(
    'caps nobody with the flag off: %s',
    async (planTier) => {
      vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', 'false');
      const home = await household(planTier);
      await watchPages(home, 20);
      await expectArmed(home);
    },
    THROUGH_PRODUCTION,
  );
});

describe('MAX_ENTITLEMENTS_ENABLED · the provider watch cap, from the family row', () => {
  const ASK = 'please check this page for openings';

  async function askForProviderWatch(home: Household, spotId: string) {
    const { outcomes, reply } = await turn(home, ASK, 'add_watch_target', [
      { sourceRef: `spot:${spotId}`, kind: 'openings', parentAgreement: ASK },
    ]);
    expect(reply).toBe(MODEL_ANSWER);
    return outcomes;
  }

  beforeEach(() => {
    vi.stubEnv('BROWSER_USE_WATCH_ENABLED', 'true');
  });

  it.each([
    { planTier: 'plus', cap: 8 },
    { planTier: 'free', cap: 8 },
    { planTier: 'family', cap: 20 },
  ] as const)(
    '$planTier: takes watch $cap and refuses the next',
    async ({ planTier, cap }) => {
      const home = await household(planTier);
      const [spotId] = await watchPages(home, 1);
      await watchProviders(home, cap - 2);
      expect(await askForProviderWatch(home, spotId as string)).toEqual([
        expect.objectContaining({ watching: true, kind: 'openings' }),
      ]);

      const other = await watchPage(home, courseUrl('22222222-2222-4222-8222-222222222222'));
      await releaseWatchedSpot(db.database, {
        spotId: spotId as string,
        reason: 'parent_stopped',
        now: NOW,
      });
      expect(await askForProviderWatch(home, other)).toEqual([
        `This household is already watching ${cap} classes, which is their cap of ${cap}.`,
      ]);
    },
    THROUGH_PRODUCTION,
  );

  it.each(['plus', 'family'] as const)(
    'caps nobody with the flag off: %s',
    async (planTier) => {
      vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', 'false');
      const home = await household(planTier);
      const [spotId] = await watchPages(home, 1);
      await watchProviders(home, 20);
      expect(await askForProviderWatch(home, spotId as string)).toEqual([
        expect.objectContaining({ watching: true, kind: 'openings' }),
      ]);
    },
    THROUGH_PRODUCTION,
  );
});

describe('MAX_ENTITLEMENTS_ENABLED · the search budget, from the family row', () => {
  const SUBJECTS = ['gymnastics', 'swimming', 'music class', 'pottery', 'soccer'];

  it.each([
    { flag: 'true', planTier: 'family', calls: 4, perCall: 8 },
    { flag: 'true', planTier: 'plus', calls: 2, perCall: 3 },
    { flag: 'true', planTier: 'free', calls: 2, perCall: 3 },
    { flag: 'false', planTier: 'family', calls: 2, perCall: 3 },
    { flag: 'false', planTier: 'plus', calls: 2, perCall: 3 },
  ] as const)(
    'flag $flag, plan $planTier: $calls calls a turn, $perCall web searches each',
    async ({ flag, planTier, calls, perCall }) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', flag);
      const home = await household(planTier);

      const { outcomes, reply } = await turn(
        home,
        'what is on?',
        'find_activities',
        SUBJECTS.map((subject) => ({ subject })),
      );

      const refused = `You have already searched the web ${calls} times this turn. Answer with what those searches found.`;
      expect(outcomes).toEqual(
        SUBJECTS.map((_, i) =>
          i < calls ? expect.objectContaining({ found: false, reason: 'ground_failed' }) : refused,
        ),
      );
      // One call spends `perCall` searches side by side, each `max_uses: 1`.
      // A ground that throws is tried once more, so the turn records twice that.
      expect(net.searchBudgets.every((uses) => uses === 1)).toBe(true);
      expect(net.searchBudgets.length).toBe(calls * perCall * 2);
      expect(reply).toBe(MODEL_ANSWER);
    },
    THROUGH_PRODUCTION,
  );
});
