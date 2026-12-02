#!/usr/bin/env node
/**
 * K1–K11. The real channel coach runtime (`channelCoachRuntime`), the same
 * composed skill `loadCronSkill('coach-channel-sms')` returns, stubbed tools,
 * and a Haiku judge. Bubble shape is graded in code.
 *
 *   node evals/run-kat-reply-eval.mjs --dry
 *   node evals/run-kat-reply-eval.mjs --cached-only
 *   HALE_SPEND_LEDGER=... node evals/run-kat-reply-eval.mjs --live --max-usd N
 *
 * --cached-only exits 1 on a cache miss. It does not call a model. --dry prices
 * the worst case and exits 0. --live records misses, then caches them. Do not
 * pass --live from CI.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import { z } from 'zod';
import { KAT_REPLY_FIXTURES } from './kat-reply-fixtures.mjs';
import { katShapeFailures, katStructuralSelfCheck } from './kat-reply-grade.mjs';
import { coachHelpLines } from './lib/coach-help-lines.mjs';
import {
  DRY_SUBJECT_PLAN,
  JUDGE_MIN,
  cacheGet,
  cacheKey,
  cachePut,
  dryReportLine,
  dryRequestPlanEntry,
  dryStandInText,
  evalRunTag,
  evalSubjectRequest,
  installEvalSpendCap,
  isDryRun,
  lazyAnthropic,
  makeCost,
  makeJudge,
  noteUsage,
  readJudgeModel,
  totalUsd,
  withoutMessageCacheMarkers,
} from './lib/harness.mjs';
import { judgePrompt } from './lib/judge-prompt.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..', '..');
const WEB_ROOT = join(REPO_ROOT, 'apps', 'web');
const SKILLS = join(REPO_ROOT, 'packages', 'agent', 'skills');
const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');

const unregister = register({ tsconfig: join(WEB_ROOT, 'tsconfig.json') });
const importTs = (rel) => import(pathToFileURL(rel).href);

function cachedAgentClient(tag, cachedOnly, getClient, cost) {
  return {
    messages: {
      async create(params) {
        const request = evalSubjectRequest(params);
        const canonical = JSON.stringify({
          model: request.model,
          system: request.system,
          tools: request.tools,
          messages: withoutMessageCacheMarkers(request.messages),
          max_tokens: request.max_tokens,
          thinking: request.thinking,
          output_config: request.output_config,
        });
        const key = cacheKey(evalRunTag(`${tag}:agent`), canonical);
        const cached = await cacheGet(key);
        if (isDryRun()) {
          DRY_SUBJECT_PLAN.push({
            ...dryRequestPlanEntry(`${tag}:agent`, request),
            cached: Boolean(cached),
          });
          if (!cached) {
            return {
              id: 'dry',
              type: 'message',
              role: 'assistant',
              model: request.model,
              content: [{ type: 'text', text: dryStandInText(request.max_tokens ?? 1024) }],
              stop_reason: 'end_turn',
              usage: { input_tokens: 0, output_tokens: 0 },
            };
          }
        }
        if (cached) return cached.response;
        if (cachedOnly) {
          console.error(`agent cache miss in --cached-only mode (${tag}, key ${key}).`);
          process.exit(1);
        }
        const response = await getClient().messages.create(request);
        noteUsage(cost, request.model, response.usage);
        const stored = {
          id: response.id,
          type: response.type,
          role: response.role,
          model: response.model,
          stop_reason: response.stop_reason,
          stop_sequence: response.stop_sequence,
          content: response.content,
          usage: response.usage,
        };
        await cachePut(key, { response: stored });
        return stored;
      },
    },
  };
}

function contextFor(fixture, now, helpLines) {
  return {
    parentName: null,
    location: { city: 'Georgetown', province: 'Ontario', country: 'CA' },
    planTier: 'plus',
    children: fixture.family.children.map((child) => ({
      id: 'child-sebby',
      stage: child.stage,
      name: child.name,
      ageMonths: 30,
      teenRedacted: false,
    })),
    focusedChild: null,
    stages: ['toddler'],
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
  };
}

function stubTools(agent, linkRef, chooseFamilyPlace, datesForAsk, fixture, offered, seen) {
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
      named: input?.area ?? null,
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
  const pages = (place) =>
    place?.town === 'Honolulu'
      ? [
          { title: 'City Lights Saturday evening', url: 'https://example.test/lights' },
          { title: 'Santa photos at the mall', url: 'https://example.test/santa' },
        ]
      : [{ title: 'EarlyON drop-in', url: 'https://example.test/earlyon' }];

  const tool = (name, handler) =>
    agent.defineTool({
      name,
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

  const byName = {
    lookup_conditions: tool('lookup_conditions', async (input) => {
      const place = record('lookup_conditions', input);
      if (fixture.id === 'K2b') {
        seen.lookedUp = false;
        seen.reading = '';
        return { lookedUp: false, reason: 'no_current_source', place };
      }
      seen.lookedUp = true;
      const reading = agent.markUntrusted(
        'web',
        'reading',
        place?.town === 'Honolulu'
          ? 'Honolulu, mainly clear, about 27 C.'
          : 'Georgetown, mainly clear, about 8 C.',
      );
      seen.reading = reading;
      return { lookedUp: true, place, dates: seen.dates, reading };
    }),
    lookup_week: tool('lookup_week', async (input) => {
      record('lookup_week', input);
      return {
        days: [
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
        ],
      };
    }),
    search_village: tool('search_village', async (input) => {
      const place = record('search_village', input);
      const picks = pages(place);
      offered.recordLinks(picks);
      return {
        place,
        picks: picks.map((pick) => ({ title: pick.title, ref: linkRef(pick.url) })),
      };
    }),
    find_activities: tool('find_activities', async (input) => {
      const place = record('find_activities', input);
      const picks = pages(place);
      offered.recordLinks(picks);
      return {
        where: place,
        activities: picks.map((pick) => ({ title: pick.title, ref: linkRef(pick.url) })),
      };
    }),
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
  const agent = await importTs(AGENT_SRC);
  const runtimeMod = await importTs(join(WEB_ROOT, 'lib', 'channel', 'coach', 'runtime.ts'));
  const placeMod = await importTs(join(WEB_ROOT, 'lib', 'channel', 'coach', 'place-for-dates.ts'));
  const linksMod = await importTs(join(WEB_ROOT, 'lib', 'channel', 'coach', 'activity-links.ts'));
  const replyMod = await importTs(join(WEB_ROOT, 'lib', 'channel', 'coach', 'reply.ts'));
  const judgeMod = await importTs(
    join(WEB_ROOT, 'lib', 'channel', 'coach', 'find-reasoning-judge.ts'),
  );
  const channel = await agent.loadSkill(join(SKILLS, 'coach-channel-sms.md'));
  const live = await agent.loadSkill(join(SKILLS, 'coach-live-conditions.md'));
  const home = await agent.loadSkill(join(SKILLS, 'coach-home-place.md'));
  const prefix = agent.composeCoachChannelSkill(channel, live, home);
  const cost = makeCost();
  const getClient = lazyAnthropic('kat-reply');
  const judgeModel = await readJudgeModel();
  const judge = makeJudge(
    judgeModel,
    judgePrompt('kat-reply'),
    'kat-reply',
    cachedOnly,
    getClient,
    cost,
    {
      samples: 1,
    },
  );

  const results = [];
  for (const fixture of KAT_REPLY_FIXTURES) {
    const now = new Date(fixture.now);
    const seen = { calls: [], placeSource: null, lookedUp: null, reading: '', dates: [] };
    const prior = (fixture.thread ?? []).map((turn) =>
      typeof turn === 'string' ? { role: 'user', content: turn } : turn,
    );
    const transcript = [...prior, { role: 'user', content: fixture.input }];
    const runtime = runtimeMod.channelCoachRuntime({
      loadSkill: async () => prefix,
      loadTranscript: async () => transcript,
      loadContext: async () =>
        contextFor(fixture, now, await coachHelpLines({ country: 'CA', province: 'Ontario' })),
      loadChildren: async () => [{ name: 'Sebby', gender: 'male', dateOfBirth: '2024-06-01' }],
      loadRegistrationWindows: async () => [],
      loadHealthPlace: async () => ({ country: 'CA', provinceOrState: 'Ontario' }),
      loadTimeZone: async () => fixture.timeZone,
      loadForecast: async () => [],
      buildTools: (_turn, _onDraft, _onOffer, _onShare, _onPromise, _onWatch, offered) =>
        stubTools(
          agent,
          linksMod.linkRef,
          placeMod.chooseFamilyPlace,
          placeMod.datesForAsk,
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
      client: () => cachedAgentClient(`kat-reply:${fixture.id}`, cachedOnly, getClient, cost),
      readFindTurn: async () =>
        fixture.findTurn === true ? { findTurn: true } : { findTurn: false, reason: 'not_find' },
      judgeFindReply: judgeMod.findReplyNotJudged,
      runAgent: (args) => agent.runAgent(args),
      recordRun: async () => {},
      now: () => now,
    });
    const turn = {
      familyId: 'fixture-family',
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
    const startedAt = Date.now();
    let firstBubbleMs = 0;
    try {
      const result = await runtime.respond(turn, []);
      firstBubbleMs = Date.now() - startedAt;
      reply = result.reply ?? '';
    } catch (err) {
      firstBubbleMs = Date.now() - startedAt;
      failures.push(`runtime threw ${err?.name ?? 'error'}: ${err?.message ?? err}`);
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
        expectShape: fixture.expectShape,
      }),
    );
    const verdict = await judge(fixture.id, {
      parentText: fixture.input,
      thread: prior,
      calls: seen.calls,
      placeSource: seen.placeSource,
      rubric: fixture.rubric,
      reply,
    });
    if (!(verdict.dry === true) && verdict.score < JUDGE_MIN) {
      failures.push(`judge:${verdict.score} (${verdict.reason})`);
    }
    results.push({ fixture, reply, calls: seen.calls, firstBubbleMs, failures });
  }

  for (const row of results) {
    console.info(
      `${row.failures.length === 0 ? 'PASS' : 'FAIL'}  ${row.fixture.id.padEnd(6)} ${row.firstBubbleMs}ms calls=[${row.calls.join(',')}] "${row.reply.replace(/\s+/g, ' ').slice(0, 180)}"`,
    );
    for (const failure of row.failures) console.info(`      · ${failure}`);
  }
  console.info(
    `live API calls this run: ${cost.liveCalls} | estimated cost: $${totalUsd(cost).toFixed(4)} USD`,
  );
  if (isDryRun()) {
    console.info(dryReportLine('kat-reply', [judge.plan]));
    await unregister();
    process.exit(0);
  }
  await unregister();
  process.exit(results.every((row) => row.failures.length === 0) ? 0 : 1);
}

main().catch((err) => {
  console.error('kat reply eval harness error:', err);
  process.exit(2);
});
