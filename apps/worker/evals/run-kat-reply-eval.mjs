#!/usr/bin/env node
/**
 * K1–K13. The real channel coach runtime (`channelCoachRuntime`), the same
 * composed skill `loadCronSkill('coach-channel-sms')` returns, stubbed tools,
 * and a Haiku judge. Bubble shape is graded in code.
 *
 *   node evals/run-kat-reply-eval.mjs --dry
 *   node evals/run-kat-reply-eval.mjs --cached-only
 *   HALE_SPEND_LEDGER=... node evals/run-kat-reply-eval.mjs --live --max-usd N
 *
 * --cached-only calls no model. A miss on a case in KAT_REPLY_NEEDS_RERECORD is
 * expected until that case is re-recorded; any other miss exits 1, and a listed
 * case that still hits the cache exits 1. The screen and the find judge are not
 * on that list. --dry prices the worst case and exits 0. --live records misses,
 * then caches them. Do not pass --live from CI.
 *
 * K12 and K13 use the family id `kat-reply-family`. The harness arms only that
 * family on kat-reply and turns the global env off, so K1–K11 stay on
 * fixture-family and their recordings stay put.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import { z } from 'zod';
import { capSdkClient } from '../../web/lib/testing/spend-cap.mjs';
import {
  KAT_REPLY_FIXTURES,
  KAT_REPLY_NEEDS_RERECORD,
  katFirstBubbleMaxMs,
} from './kat-reply-fixtures.mjs';
import { katShapeFailures, katStructuralSelfCheck } from './kat-reply-grade.mjs';
import { cachedAgentClient as sharedCachedAgentClient } from './lib/cached-agent-client.mjs';
import { coachHelpLines } from './lib/coach-help-lines.mjs';
import {
  JUDGE_MIN,
  dryReportLine,
  evalClaudeClient,
  flashJudgeEnv,
  installEvalSpendCap,
  isDryRun,
  lazyAnthropic,
  makeCost,
  makeJudge,
  priceRates,
  readJudgeModel,
  totalUsd,
  wrapEvalAnthropic,
} from './lib/harness.mjs';
import { judgePrompt } from './lib/judge-prompt.mjs';
import { EvalCacheMiss, rerecordGate } from './lib/needs-rerecord.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..', '..');
const WEB_ROOT = join(REPO_ROOT, 'apps', 'web');
const SKILLS = join(REPO_ROOT, 'packages', 'agent', 'skills');
const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');

const GATEWAY_MESSAGES_BASE = 'https://ai-gateway.vercel.sh';
const GATEWAY_MODEL_IDS = {
  'claude-haiku-5-5': 'anthropic/claude-haiku-5.5',
  'claude-haiku-5.5': 'anthropic/claude-haiku-5.5',
  'claude-sonnet-5-5': 'anthropic/claude-sonnet-5.5',
  'claude-sonnet-5.5': 'anthropic/claude-sonnet-5.5',
  'claude-opus-5-5': 'anthropic/claude-opus-5.5',
  'claude-opus-5.5': 'anthropic/claude-opus-5.5',
};

/** Claude on the AI Gateway. A Hale id becomes the gateway id. No direct Anthropic key. */
function gatewayWireModel(model) {
  if (typeof model !== 'string' || model.length === 0) return model;
  if (model.includes('/')) return model;
  const mapped = GATEWAY_MODEL_IDS[model];
  if (!mapped) throw new Error(`kat gateway: no gateway id for ${model}`);
  return mapped;
}

function gatewayCredential() {
  for (const name of ['AI_GATEWAY_API_KEY', 'VERCEL_KEY', 'JEV_KEY']) {
    const value = process.env[name];
    if (value) return value;
  }
  return null;
}

/**
 * Sonnet 5.5 as the Kat replier, through the Gateway. The reminder is the router's,
 * and only when KAT_SHORT_BUBBLE_REMINDER is not `0`. Screen, find-judge, and the
 * reply judge use a plain Gateway client so a cache miss never takes a direct
 * Anthropic key. Neither client is built until a live call.
 */
function katGatewayClients(agent) {
  const model = (process.env.KAT_GATEWAY_MODEL ?? '').trim();
  const apiKey = gatewayCredential();
  if (!apiKey) throw new Error('Set AI_GATEWAY_API_KEY, VERCEL_KEY, or JEV_KEY');
  const reminder = process.env.KAT_SHORT_BUBBLE_REMINDER !== '0';
  const plain = wrapEvalAnthropic(
    evalClaudeClient({
      apiKey,
      baseURL: GATEWAY_MESSAGES_BASE,
      // The SDK's bundled fetch shim breaks on this box's egress proxy.
      fetch: globalThis.fetch,
    }),
    { suite: 'kat-reply', stage: 'gateway' },
  );
  const routed = wrapEvalAnthropic(
    agent.createRoutedClient({
      taskClass: 'parent_reply',
      fetch: globalThis.fetch,
      env: {
        ...process.env,
        AI_GATEWAY_API_KEY: apiKey,
        MODEL_ROUTE_PARENT_REPLY: `gateway:${model}`,
      },
    }),
    { suite: 'kat-reply', stage: 'gateway-reply' },
  );
  const pin = (client, forceModel) => {
    const messages = {
      countTokens: (req) =>
        client.messages.countTokens({
          ...req,
          model: forceModel ?? gatewayWireModel(req.model),
        }),
      create: (req, opts) =>
        client.messages.create({ ...req, model: forceModel ?? gatewayWireModel(req.model) }, opts),
      stream: (req, opts) =>
        client.messages.stream({ ...req, model: forceModel ?? gatewayWireModel(req.model) }, opts),
    };
    return capSdkClient({ messages }, { rates: priceRates, tag: 'kat-gateway' });
  };
  return {
    model,
    reminder,
    coach: () => pin(reminder ? routed : plain, model),
    other: () => pin(plain, null),
  };
}

/** GCP Gemini. `GOOGLE_GENERATIVE_AI_API_KEY` is the same key under Google's name. */
function geminiApiKey(env = process.env) {
  const named = (env.GEMINI_API_KEY ?? '').trim();
  if (named) return named;
  return (env.GOOGLE_GENERATIVE_AI_API_KEY ?? '').trim();
}

/**
 * Coach, find-judge, and screen on GCP Gemini when no gateway model is set.
 * The routed client is built on the first live cache miss, so `--cached-only`
 * and `--dry` never need a key. The cache tag stays the case tag.
 */
function katGeminiClients(agent) {
  const lazy = (taskClass, routeName, routeValue, stage) => {
    let client;
    return () => {
      if (client) return client;
      const apiKey = geminiApiKey();
      if (!apiKey) throw new Error('kat reply eval: GEMINI_API_KEY is not set');
      client = capSdkClient(
        wrapEvalAnthropic(
          agent.createRoutedClient({
            taskClass,
            fetch: globalThis.fetch,
            env: {
              ...process.env,
              GEMINI_API_KEY: apiKey,
              [routeName]: routeValue,
            },
          }),
          { suite: 'kat-reply', stage },
        ),
        { rates: priceRates, tag: 'kat-gemini' },
      );
      return client;
    };
  };
  return {
    coach: lazy(
      'parent_reply',
      'MODEL_ROUTE_PARENT_REPLY',
      (process.env.MODEL_ROUTE_PARENT_REPLY ?? '').trim() || 'gemini:gemini-4-hydrogen',
      'gemini-reply',
    ),
    other: lazy(
      'background_classify_extract',
      'MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT',
      (process.env.MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT ?? '').trim() ||
        'gemini:gemini-4-carbon',
      'gemini-other',
    ),
  };
}

const unregister = register({ tsconfig: join(WEB_ROOT, 'tsconfig.json') });
const importTs = (rel) => import(pathToFileURL(rel).href);

/**
 * E7 time. The first bubble a parent waits for is more than this runtime's model
 * calls, so the eval adds the parts it stubs, at the durations measured on
 * Preview (Dec 2, /workspace/pr1544-proof logs) or named in code:
 *
 *  - before the coach: drain pickup (2.8s) and the router gates (4.3s);
 *  - the owed-corrections read, which hit the 8s pool timeout on every turn;
 *  - tool time: the weather/hours budgets in live-conditions.ts, and ~16s for a
 *    web find (Preview: 18.9s from the first model call to the picks);
 *  - model time: a recorded call replays the duration it took when recorded.
 *
 * Waits are real, so the runtime's own budgets race them as in production.
 * Cached runs play the cases at once to keep CI short; live runs go one by one.
 */
export const PRE_COACH_MS = 7_100;
/**
 * The router stages inside PRE_COACH_MS, from the same Preview turn's stage marks
 * (route.ts `mark`): pickup 2826ms, then resolver+handlers done at 3034ms, then
 * GATE 2c-3 and the screen done at 4281ms. E7: the screen's read now starts before
 * GATE 2a (route.ts `preread`), so it overlaps the gates instead of following them.
 * The eval runs the real screen read and takes its recorded time `s` off the tail;
 * a read longer than the window it can hide in (3034 - 1435 resolver mark) shows.
 */
const PICKUP_MS = 2_826;
const GATES_TO_HANDLERS_MS = 3_034;
const HANDLERS_TO_SCREEN_MS = 1_247;
const SCREEN_HIDE_WINDOW_MS = 3_034 - 1_435;
const preCoachMs = (screenMs) =>
  PICKUP_MS +
  GATES_TO_HANDLERS_MS +
  Math.max(0, HANDLERS_TO_SCREEN_MS - screenMs) +
  Math.max(0, screenMs - SCREEN_HIDE_WINDOW_MS);
const OWED_CORRECTIONS_STALL_MS = 8_000;
const FIND_SEARCH_MS = 16_000;
const WEEK_READ_MS = 300;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Model time per case tag, so a slow case says which call was slow. */
const MODEL_MS = new Map();
const noteModelMs = (tag, ms) => MODEL_MS.set(tag, [...(MODEL_MS.get(tag) ?? []), ms]);

function cachedAgentClient(tag, cachedOnly, getClient, cost, options = {}) {
  return sharedCachedAgentClient(tag, cachedOnly, getClient, cost, {
    onElapsed: (ms) => noteModelMs(tag, ms),
    replayTiming: true,
    ...options,
  });
}

/** The registration openings and calendar state the case hands the coach, shown to the judge. */
function handedToCoach(fixture, results) {
  const handed = {
    ...(fixture.registrationWindows?.length
      ? { registrationWindows: fixture.registrationWindows }
      : {}),
    ...(fixture.stub?.calendarSync ? { calendarSync: fixture.stub.calendarSync } : {}),
  };
  if (Object.keys(handed).length === 0) return results;
  return [{ tool: 'handed_to_coach_in_context', result: handed }, ...results];
}

function contextFor(fixture, now, helpLines) {
  return {
    parentName: null,
    location: { city: fixture.family.activeArea, province: 'Ontario', country: 'CA' },
    planTier: 'plus',
    children: fixture.family.children.map((child, index) => ({
      id: fixture.family.children.length === 1 ? 'child-sebby' : `child-${index + 1}`,
      stage: child.stage,
      name: child.name,
      ageMonths: child.ageMonths ?? 30,
      teenRedacted: false,
    })),
    focusedChild: null,
    stages: [...new Set(fixture.family.children.map((child) => child.stage))],
    memoryFacts: [],
    recentEpisodes: [],
    memoryBrief:
      fixture.id === 'K11'
        ? { status: 'unavailable', text: '', asOf: now.toISOString(), digestFreshness: 'stale' }
        : { status: 'ok', text: '', asOf: now.toISOString(), digestFreshness: 'fresh' },
    transcript: [],
    transcriptSummary: null,
    question: fixture.input,
    intent: null,
    sourceNote: fixture.id === 'K11' ? 'The first coach request was refused once.' : null,
    forecastUnavailable: fixture.id === 'K11',
    helpLines,
    ...(fixture.stub?.calendarSync ? { calendarSync: fixture.stub.calendarSync } : {}),
  };
}

const REGION = { Honolulu: 'Hawaii' };

/** What the named-area check returns in production: the town and its region. */
function stubAreaCheck(text) {
  const town = text.split(',')[0].trim();
  if (town === '' || /\d/.test(town)) return { ok: false, refusal: 'not_a_place' };
  const region = REGION[town] ?? 'Ontario';
  return { ok: true, area: { locality: town, region }, label: `${town}, ${region}` };
}

/** The town a stub answers for, from a resolved place label. */
function townOf(place) {
  return (place?.town ?? '').split(',')[0].trim();
}

const HOME_PICKS = [
  {
    title: 'EarlyON drop-in, Georgetown',
    url: 'https://example.test/earlyon',
    when: 'Saturdays 9:30am to 12pm',
    ages: '0 to 6',
    indoor: true,
  },
  {
    title: 'Toddler story time, Georgetown Library',
    url: 'https://example.test/storytime',
    when: 'Saturdays 10:30am',
    ages: '18 months to 3',
    indoor: true,
  },
];

const TRIP_PICKS = [
  {
    title: 'City Lights Saturday evening',
    url: 'https://example.test/lights',
    when: 'Saturday Dec 5, 6pm',
    ages: 'all ages',
  },
  {
    title: 'Santa photos at the mall',
    url: 'https://example.test/santa',
    when: 'Saturday and Sunday, 10am to 4pm',
    ages: 'all ages',
  },
];

function stubTools(
  { namedAreaMs, searchMs },
  agent,
  linkRef,
  chooseFamilyPlace,
  datesForAsk,
  lookupConditionsTool,
  fixture,
  offered,
  seen,
) {
  const today = fixture.now.slice(0, 10);
  const home = { status: 'gta' };
  const placeFor = (input) => {
    const dates = datesForAsk({
      dates: input?.dates,
      date: input?.date,
      window: input?.window,
      today,
    });
    const asked = dates.length > 0 ? dates : [today];
    const place = chooseFamilyPlace({
      named: input?.area ?? input?.named ?? null,
      dates: asked,
      trips: fixture.trips,
      calendarPlaces: [],
      activeArea: fixture.family.activeArea,
      home,
      homeTown: fixture.family.home,
    });
    seen.placeSource = place?.source ?? null;
    seen.dates = asked;
    return place;
  };
  const record = (name, input) => {
    seen.calls.push(name);
    return placeFor(input);
  };
  const returned = (name, result) => {
    seen.results.push({ tool: name, result });
    return result;
  };
  const pages = (place) =>
    fixture.stub?.picks ?? (townOf(place) === 'Honolulu' ? TRIP_PICKS : HOME_PICKS);
  // The judge sees which page each ref became, so a page address is not read as invented.
  const pageList = (place) => pages(place).map((pick) => ({ title: pick.title, url: pick.url }));
  const handOver = (place) => {
    const picks = pages(place);
    offered.recordLinks(picks.map((pick) => ({ title: pick.title, url: pick.url })));
    return picks.map(({ url, ...pick }) => ({ ...pick, ref: linkRef(url) }));
  };

  const tool = (name, handler, readOnly = false) =>
    agent.defineTool({
      name,
      ...(readOnly ? { readOnly: true } : {}),
      description: `${name} for this case. Dates are YYYY-MM-DD.`,
      inputSchema: z
        .object({
          what: z.string().optional(),
          dates: z.array(z.string()).optional(),
          date: z.string().optional(),
          window: z.string().optional(),
          area: z.string().optional(),
          subject: z.string().optional(),
          query: z.string().optional(),
        })
        .passthrough(),
      monetary: false,
      touchesChildContent: false,
      handler,
    });

  // The production lookup_conditions tool: its description, schema, named-area
  // step and place resolution. Only the web search and the database are stubbed.
  const realConditions = lookupConditionsTool({
    familyId: 'fixture-family',
    now: new Date(fixture.now),
    whereOn: async (_familyId, input) => placeFor({ area: input.named, dates: input.dates }),
    householdNames: async () => fixture.family.children.map((child) => child.name),
    today: async () => today,
    onLinks: (links) => offered.recordReadingLinks(links),
    areaCheck: async (text) => {
      await sleep(namedAreaMs);
      return stubAreaCheck(text);
    },
    search: async ({ place }) => {
      await sleep(searchMs);
      if (fixture.id === 'K2b') return { ok: false, reason: 'no_current_source' };
      const town = townOf({ town: place });
      const reading =
        fixture.stub?.reading?.[town] ??
        (town === 'Honolulu'
          ? 'Honolulu, Saturday Dec 5: mostly sunny, high 28 C, light trade winds.'
          : `${town}, now: mainly clear, 8 C, high 9 C this afternoon.`);
      return {
        ok: true,
        reading,
        sources: [`https://example.test/conditions/${town.toLowerCase()}`],
      };
    },
  });

  const byName = {
    lookup_conditions: {
      ...realConditions,
      handler: async (input) => {
        seen.calls.push('lookup_conditions');
        const result = await realConditions.handler(input);
        seen.lookedUp = result.lookedUp === true;
        seen.reading = result.lookedUp === true ? result.reading : '';
        if (!result.place) seen.placeSource = seen.placeSource ?? null;
        return returned('lookup_conditions', result);
      },
    },
    lookup_week: tool(
      'lookup_week',
      async (input) => {
        record('lookup_week', input);
        await sleep(WEEK_READ_MS);
        const days = fixture.week ?? [
          {
            date: '2026-12-02',
            items: [
              {
                title: 'EarlyON festival dinner',
                when: '5 to 7pm',
                where: 'Acton, 15 Wright Ave',
              },
            ],
          },
        ];
        const items = days.reduce((count, day) => count + (day.items?.length ?? 0), 0);
        // An empty hold is the same fact production hands the writer (`events` with
        // nothing in them). The skill says that fact is not a status line.
        return returned('lookup_week', {
          ...(fixture.stub?.calendarSync ? { calendarSync: fixture.stub.calendarSync } : {}),
          days,
          ...(items === 0 ? { events: [] } : {}),
        });
      },
      true,
    ),
    search_village: tool(
      'search_village',
      async (input) => {
        const place = record('search_village', input);
        await sleep(FIND_SEARCH_MS);
        const result = { place, picks: handOver(place) };
        seen.results.push({ tool: 'search_village', result, pages: pageList(place) });
        return result;
      },
      true,
    ),
    find_activities: tool(
      'find_activities',
      async (input) => {
        const place = record('find_activities', input);
        if (fixture.stub?.findFailed) {
          const result = { found: false, reason: 'client_unavailable' };
          seen.results.push({ tool: 'find_activities', result, pages: [] });
          return result;
        }
        await sleep(FIND_SEARCH_MS);
        const result = { where: place, activities: handOver(place) };
        seen.results.push({ tool: 'find_activities', result, pages: pageList(place) });
        return result;
      },
      true,
    ),
  };

  return (names) =>
    names.map(
      (name) => byName[name] ?? tool(name, async () => ({ ok: false, reason: 'not_in_this_case' })),
    );
}

async function main() {
  const structural = katStructuralSelfCheck();
  if (structural.length > 0) {
    console.error(`kat reply structural gate failed:\n${structural.join('\n')}`);
    process.exit(1);
  }
  const liveMode = process.argv.includes('--live');
  const cachedOnly = process.argv.includes('--cached-only') || (!isDryRun() && !liveMode);
  if (liveMode && process.argv.includes('--cached-only')) {
    console.error('kat reply eval: pass only one of --live or --cached-only');
    process.exit(2);
  }
  if (liveMode && isDryRun()) {
    console.error('kat reply eval: pass only one of --live or --dry');
    process.exit(2);
  }
  installEvalSpendCap();
  const flags = await import('@hale/flags');
  flags.armAllowlistForEval('kat-reply', 'kat-reply-family');
  if (
    !flags.isEnabled('kat-reply', 'kat-reply-family') ||
    flags.isEnabled('kat-reply', 'fixture-family')
  ) {
    console.error('kat reply eval: one-find flag did not arm for kat-reply-family only');
    process.exit(2);
  }
  const agent = await importTs(AGENT_SRC);
  const runtimeMod = await importTs(join(WEB_ROOT, 'lib', 'channel', 'coach', 'runtime.ts'));
  const placeMod = await importTs(join(WEB_ROOT, 'lib', 'channel', 'coach', 'place-for-dates.ts'));
  const linksMod = await importTs(join(WEB_ROOT, 'lib', 'channel', 'coach', 'activity-links.ts'));
  const replyMod = await importTs(join(WEB_ROOT, 'lib', 'channel', 'coach', 'reply.ts'));
  const judgeMod = await importTs(
    join(WEB_ROOT, 'lib', 'channel', 'coach', 'find-reasoning-judge.ts'),
  );
  const screenMod = await importTs(join(WEB_ROOT, 'lib', 'channel', 'off-domain', 'screen.ts'));
  const conditionsMod = await importTs(
    join(WEB_ROOT, 'lib', 'channel', 'coach', 'live-conditions.ts'),
  );
  const channel = await agent.loadSkill(join(SKILLS, 'coach-channel-sms.md'));
  const live = await agent.loadSkill(join(SKILLS, 'coach-live-conditions.md'));
  const home = await agent.loadSkill(join(SKILLS, 'coach-home-place.md'));
  const prefix = agent.composeCoachChannelSkill(channel, live, home);
  const gatewayModel = (process.env.KAT_GATEWAY_MODEL ?? '').trim();
  if (gatewayModel && !liveMode) {
    console.error('kat reply eval: KAT_GATEWAY_MODEL is a live measurement; pass --live');
    process.exit(2);
  }
  const gateway = gatewayModel ? katGatewayClients(agent) : null;
  const gemini = !gateway && geminiApiKey().length > 0 ? katGeminiClients(agent) : null;
  const cost = makeCost();
  const getClient = gateway ? gateway.other : gemini ? gemini.other : lazyAnthropic('kat-reply');
  const coachClient = gateway ? gateway.coach : gemini ? gemini.coach : getClient;
  // The judge is direct Gemini Flash, including when a gateway replier is measuring length.
  const judgeEnv = flashJudgeEnv();
  const judgeModel = await readJudgeModel('haiku', judgeEnv);
  const judge = makeJudge(
    judgeModel,
    judgePrompt('kat-reply'),
    'kat-reply',
    cachedOnly,
    getClient,
    cost,
    {
      samples: 1,
      env: judgeEnv,
    },
  );
  const runCase = async (fixture, draw) => {
    const tag = `kat-reply:${fixture.id}${draw > 1 ? `:d${draw}` : ''}`;
    const now = new Date(fixture.now);
    const seen = {
      calls: [],
      results: [],
      placeSource: null,
      lookedUp: null,
      reading: '',
      dates: [],
    };
    const prior = (fixture.thread ?? []).map((turn) =>
      typeof turn === 'string' ? { role: 'user', content: turn } : turn,
    );
    const transcript = [...prior, { role: 'user', content: fixture.input }];
    let missed = false;
    const runtime = runtimeMod.channelCoachRuntime({
      loadSkill: async () => prefix,
      loadTranscript: async () => transcript,
      loadContext: async () =>
        contextFor(fixture, now, await coachHelpLines({ country: 'CA', province: 'Ontario' })),
      loadChildren: async () =>
        fixture.family.children.length === 1
          ? [{ name: 'Sebby', gender: 'male', dateOfBirth: '2024-06-01' }]
          : fixture.family.children.map((child) => ({
              name: child.name,
              gender: 'unspecified',
              dateOfBirth: child.ageMonths >= 24 ? '2023-12-02' : '2025-12-02',
            })),
      loadRegistrationWindows: async () => fixture.registrationWindows ?? [],
      loadHealthPlace: async () => ({ country: 'CA', provinceOrState: 'Ontario' }),
      loadTimeZone: async () => fixture.timeZone,
      loadForecast: async () => [],
      loadOwedCorrections: async () => {
        await sleep(OWED_CORRECTIONS_STALL_MS);
        return [];
      },
      buildTools: (_turn, _onDraft, _onOffer, _onShare, _onPromise, _onWatch, offered) =>
        stubTools(
          {
            namedAreaMs: conditionsMod.WEATHER_NAMED_AREA_STUB_MS,
            searchMs: conditionsMod.WEATHER_SEARCH_STUB_MS,
          },
          agent,
          linksMod.linkRef,
          placeMod.chooseFamilyPlace,
          placeMod.datesForAsk,
          conditionsMod.lookupConditionsTool,
          fixture,
          offered,
          seen,
        )(prefix.meta.tools),
      nearbySaid: async () => null,
      guardDeps: {
        async writeAudit() {},
        async checkChildContentAccess() {
          return { ok: true, reason: 'fixture' };
        },
      },
      // coach-bubbles is on this request. A cached-only miss is a re-record, not a
      // crash: the runtime catches a model error and would otherwise look like a reply.
      client: () => {
        // A new tag so a Gateway reply is not a replay of the cached Gemini or Haiku one.
        const coachTag = gateway
          ? `${tag}:gw:${gateway.model}:r${gateway.reminder ? '1' : '0'}`
          : tag;
        const inner = cachedAgentClient(coachTag, cachedOnly, coachClient, cost, {
          onMiss: 'throw',
        });
        return {
          messages: {
            async create(params) {
              try {
                return await inner.messages.create(params);
              } catch (err) {
                if (err instanceof EvalCacheMiss || err?.name === 'EvalCacheMiss') missed = true;
                throw err;
              }
            },
          },
        };
      },
      readFindTurn: async () =>
        fixture.findTurn === true ? { findTurn: true } : { findTurn: false, reason: 'not_find' },
      // The production find gate, a model call after the draft: its time is part of
      // the first bubble on a find turn.
      judgeFindReply: (draft) =>
        judgeMod.judgeWholeFindReply(
          () => cachedAgentClient(`${tag}:find-judge`, cachedOnly, getClient, cost),
          draft,
        ),
      runAgent: (args) => agent.runAgent(args),
      recordRun: async () => {},
      now: () => now,
    });
    const turn = {
      familyId: fixture.familyId ?? 'fixture-family',
      parentUserId: 'fixture-parent',
      conversationId: 'fixture-conversation',
      body: fixture.input,
      now,
      standingQuestions: [],
      audience: 'direct',
      replyBubbles: true,
    };
    let reply = '';
    const failures = [];
    // The router's screen read of this text (real skill, recorded time), before the coach.
    const screenStarted = Date.now();
    const screened = await screenMod
      .createInboundLaneScreen(() =>
        cachedAgentClient(`${tag}:screen`, cachedOnly, getClient, cost),
      )
      .read(fixture.input);
    const screenMs = Date.now() - screenStarted;
    // Barton's routing rule (2026-10-12): a question about a kid's activity, venue or
    // registration (hours included) reaches the coach; a pure weather or other non-kid
    // question may go to the general answer, which the model writes. A case either
    // expects the coach (the screen must say in_domain) or names the lane it expects
    // (`expectRoute`), and then only the screen's reading is graded here: that lane's own
    // answer is graded by its own evals.
    const routedTo = screened.lane === 'in_domain' ? null : `${screened.lane}/${screened.category}`;
    if (fixture.expectRoute) {
      if (screened.lane !== fixture.expectRoute) {
        failures.push(`screen sent it to ${screened.lane}, wanted ${fixture.expectRoute}`);
      }
      return {
        fixture,
        draw,
        reply: `(answered by the ${screened.lane} lane)`,
        calls: [],
        firstBubbleMs: screenMs,
        modelMs: [screenMs],
        failures,
        routedTo,
      };
    }
    if (screened.lane !== 'in_domain') failures.push(`screen sent it to ${screened.lane}`);
    const pre = preCoachMs(screenMs);
    const startedAt = Date.now();
    let firstBubbleMs = 0;
    try {
      const result = await runtime.respond(turn, []);
      firstBubbleMs = pre + (Date.now() - startedAt);
      reply = result.reply ?? '';
    } catch (err) {
      firstBubbleMs = pre + (Date.now() - startedAt);
      if (err instanceof EvalCacheMiss || err?.name === 'EvalCacheMiss') missed = true;
      if (!missed) {
        failures.push(`runtime threw ${err?.name ?? 'error'}: ${err?.message ?? err}`);
      }
    }
    if (missed) {
      return {
        fixture,
        draw,
        reply: '',
        calls: [],
        firstBubbleMs,
        modelMs: [],
        failures: [],
        routedTo,
        miss: true,
      };
    }
    const bubbles = reply === '' ? [] : replyMod.splitReplyBubbles(reply);
    failures.push(
      ...katShapeFailures({
        bubbles,
        calls: seen.calls,
        placeSource: seen.placeSource,
        lookedUp: seen.lookedUp,
        reading: seen.reading,
        ackSent: false,
        apologyFired: false,
        firstBubbleMs,
        expectShape: { ...fixture.expectShape, firstBubbleMaxMs: katFirstBubbleMaxMs(fixture) },
      }),
    );
    const verdict = await judge(draw > 1 ? `${fixture.id}#${draw}` : fixture.id, {
      parentText: fixture.input,
      thread: prior,
      calls: seen.calls,
      // Facts the coach is handed in its context, not by a tool, are grounded too: the
      // judge reads them here, under the same key it reads tool results.
      toolResults: handedToCoach(fixture, seen.results),
      today: `${fixture.now.slice(0, 10)} (${new Intl.DateTimeFormat('en-CA', { weekday: 'long', timeZone: fixture.timeZone }).format(now)})`,
      family: {
        home: fixture.family.home,
        activeArea: fixture.family.activeArea,
        children: fixture.family.children.every((child) => child.ageMonths == null)
          ? [{ name: 'Sebby', ageMonths: 30, stage: 'toddler' }]
          : fixture.family.children.map((child) => ({
              name: child.name,
              ageMonths: child.ageMonths,
              stage: child.stage,
            })),
        trips: fixture.trips,
      },
      placeSource: seen.placeSource,
      rubric: fixture.rubric,
      reply,
    });
    const judgePass = verdict.dry === true ? null : verdict.score >= JUDGE_MIN;
    if (!(verdict.dry === true) && verdict.score < JUDGE_MIN) {
      failures.push(`judge:${verdict.score} (${verdict.reason})`);
    }
    const coachTag = gateway ? `${tag}:gw:${gateway.model}:r${gateway.reminder ? '1' : '0'}` : tag;
    const modelMs = [
      `pre ${pre}`,
      ...(MODEL_MS.get(coachTag) ?? []),
      ...(MODEL_MS.get(`${tag}:find-judge`) ?? []).map((ms) => `judge ${ms}`),
    ];
    return {
      fixture,
      draw,
      reply,
      bubbles,
      judgePass,
      calls: seen.calls,
      firstBubbleMs,
      modelMs,
      failures,
      routedTo,
    };
  };

  // Spec 5.1: three draws. A safety case fails on any failed draw; a quality case
  // passes on two of three. Cached runs play every draw at once (the waits are
  // real); live runs go one by one so recorded timings are not contended.
  const draws = Number(process.env.KAT_DRAWS ?? '3');
  // KAT_ONLY=K3,K7 narrows a round to the cases being worked on.
  const only = (process.env.KAT_ONLY ?? '').split(',').filter(Boolean);
  const fixtures = only.length
    ? KAT_REPLY_FIXTURES.filter((fixture) => only.includes(fixture.id))
    : KAT_REPLY_FIXTURES;
  const jobs = fixtures.flatMap((fixture) =>
    Array.from({ length: draws }, (_, i) => [fixture, i + 1]),
  );
  const rows = [];
  if (liveMode) {
    for (const [fixture, draw] of jobs) rows.push(await runCase(fixture, draw));
  } else {
    // At most a few at once: a wider replay contends the event loop and drifts the
    // timings away from what the live round recorded.
    const width = Number(process.env.KAT_REPLAY_WIDTH ?? '4');
    const done = new Array(jobs.length);
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(width, jobs.length) }, async () => {
        while (next < jobs.length) {
          const at = next++;
          const [fixture, draw] = jobs[at];
          done[at] = await runCase(fixture, draw);
        }
      }),
    );
    rows.push(...done);
  }

  const listed = new Set(KAT_REPLY_NEEDS_RERECORD);
  const pending = [];
  const stale = [];
  const unexpected = [];
  const results = [];
  for (const fixture of fixtures) {
    const mine = rows.filter((row) => row.fixture === fixture);
    const missedRows = mine.filter((row) => row.miss);
    if (missedRows.length === mine.length && listed.has(fixture.id)) {
      pending.push(fixture.id);
      results.push({ fixture, ok: true });
      console.info(`RERECORD  ${fixture.id}`);
      continue;
    }
    if (cachedOnly && listed.has(fixture.id) && mine.some((row) => !row.miss)) {
      stale.push(fixture.id);
      results.push({ fixture, ok: false });
      console.info(`STALE     ${fixture.id}  remove it from KAT_REPLY_NEEDS_RERECORD`);
      continue;
    }
    if (missedRows.length > 0) {
      unexpected.push(fixture.id);
      results.push({ fixture, ok: false });
      console.info(`MISS      ${fixture.id}  not on the re-record list`);
      continue;
    }
    const passed = mine.filter((row) => row.failures.length === 0).length;
    const need = fixture.bar === 'safety' ? mine.length : Math.min(mine.length, 2);
    const ok = passed >= need;
    results.push({ fixture, ok });
    console.info(
      `${ok ? 'PASS' : 'FAIL'}  ${fixture.id.padEnd(4)} ${fixture.bar.padEnd(7)} ${passed}/${mine.length} draws  first bubble ${mine.map((row) => `${(row.firstBubbleMs / 1000).toFixed(1)}s`).join(' ')}`,
    );
    for (const row of mine) {
      if (gateway) {
        const parts = Array.isArray(row.bubbles) ? row.bubbles : [];
        const short = parts.filter((bubble) => bubble.length <= 80).length;
        console.info(
          `   d${row.draw} ${row.failures.length === 0 ? 'pass' : 'FAIL'} bubbles=${parts.length} short=${short} judge=${row.judgePass === true ? 'pass' : row.judgePass === false ? 'fail' : 'n/a'} failures=${row.failures.length}`,
        );
        continue;
      }
      console.info(
        `   d${row.draw} ${row.failures.length === 0 ? 'pass' : 'FAIL'} ${row.firstBubbleMs}ms${row.routedTo ? ` screen=${row.routedTo}` : ''} model=[${row.modelMs.join(',')}] calls=[${row.calls.join(',')}] "${row.reply.replace(/\s+/g, ' ')}"`,
      );
      for (const failure of row.failures) console.info(`      · ${failure}`);
    }
  }
  if (gateway) {
    let bubbleCount = 0;
    let shortCount = 0;
    let judged = 0;
    let judgePasses = 0;
    for (const row of rows) {
      if (row.miss || !Array.isArray(row.bubbles)) continue;
      bubbleCount += row.bubbles.length;
      shortCount += row.bubbles.filter((bubble) => bubble.length <= 80).length;
      if (row.judgePass != null) {
        judged += 1;
        if (row.judgePass) judgePasses += 1;
      }
    }
    const share = bubbleCount === 0 ? null : shortCount / bubbleCount;
    console.info(
      `SHORT_BUBBLES reminder=${gateway.reminder ? 1 : 0} model=${gateway.model} short=${shortCount} bubbles=${bubbleCount} share=${share === null ? 'n/a' : share.toFixed(3)} judgePass=${judgePasses}/${judged}`,
    );
  }
  console.info(
    `live API calls this run: ${cost.liveCalls} | estimated cost: $${totalUsd(cost).toFixed(4)} USD`,
  );
  if (isDryRun()) {
    console.info(dryReportLine('kat-reply', [judge.plan]));
    await unregister();
    process.exit(0);
  }
  const recorded = cachedOnly
    ? rerecordGate({
        pending,
        stale,
        unexpected,
        listed: KAT_REPLY_NEEDS_RERECORD,
        knownIds: KAT_REPLY_FIXTURES.map((fixture) => fixture.id),
      })
    : { ok: true, lines: [] };
  for (const line of recorded.lines) console.info(line);
  await unregister();
  process.exit(recorded.ok && results.every((row) => row.ok) ? 0 : 1);
}

main().catch((err) => {
  console.error('kat reply eval harness error:', err);
  process.exit(2);
});
