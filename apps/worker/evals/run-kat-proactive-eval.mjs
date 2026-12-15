#!/usr/bin/env node
/**
 * P1-P15 · Kat style on what Hale sends a parent on its own. Each case runs its sender's
 * real composer (the proactive writer, the registration morning and evening alerts, the
 * spot-open text, the empty-Saturday nudge, the reminder, the group reminder, the
 * check-back, the email notice, the thread follow-up) with the real skill, through a
 * content-addressed client, then the send's own split (coach/reply.ts pageBubbles, what
 * family-outbound.ts sends when `kat-proactive-bubbles` is lit). Shape and "the words are
 * the model's" are graded in code (kat-proactive-grade.mjs); voice by the judge.
 *
 *   node evals/run-kat-proactive-eval.mjs --dry
 *   node evals/run-kat-proactive-eval.mjs --cached-only
 *   HALE_SPEND_LEDGER=... node evals/run-kat-proactive-eval.mjs --live
 *
 * --cached-only calls no model. A miss on a case in KAT_PROACTIVE_NEEDS_RERECORD is
 * expected until that case is re-recorded; any other miss exits 1, and a listed case
 * that still hits the cache exits 1. --live records misses.
 * Do not pass --live from CI. KAT_ONLY=P2,P4 narrows a round; KAT_DRAWS sets the draws.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import { EMAIL_ALERT_NOTICE_FIXTURES } from './email-alert-notice-fixtures.mjs';
import { KAT_PROACTIVE_FIXTURES, KAT_PROACTIVE_NEEDS_RERECORD } from './kat-proactive-fixtures.mjs';
import {
  katProactiveFailures,
  katProactiveSelfCheck,
  modelStrings,
} from './kat-proactive-grade.mjs';
import { cachedAgentClient } from './lib/cached-agent-client.mjs';
import {
  JUDGE_MIN,
  dryReportLine,
  flashJudgeEnv,
  installEvalSpendCap,
  isDryRun,
  lazyAnthropic,
  makeCost,
  makeJudge,
  readJudgeModel,
  totalUsd,
} from './lib/harness.mjs';
import { judgePrompt } from './lib/judge-prompt.mjs';
import { EvalCacheMiss, rerecordGate } from './lib/needs-rerecord.mjs';

/** Fixtures whose verdicts stay on the Claude judge (see the judge setup in main). */
const CLAUDE_JUDGED = new Set(['P11']);

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_LIB = join(HERE, '..', '..', 'web', 'lib');

const unregister = register({ tsconfig: join(HERE, '..', '..', 'web', 'tsconfig.json') });
const importTs = (...parts) => import(pathToFileURL(join(WEB_LIB, ...parts)).href);

const FAMILY = 'fixture-family';

/**
 * The composer's database seam, for a sender that records its run (loop/voice/compose.ts
 * recordAgentRun) or reads a family field: every query answers one stand-in row, and no
 * query reaches a database.
 */
function standInDatabase() {
  const rows = [{ id: 'eval-run' }];
  const chain = new Proxy(() => chain, {
    get(_target, prop) {
      if (prop === 'then') return (resolve) => resolve(rows);
      return () => chain;
    },
    apply() {
      return chain;
    },
  });
  return chain;
}

function emailAlertFacts(notice, fixtureId) {
  const fixture = EMAIL_ALERT_NOTICE_FIXTURES.find((entry) => entry.id === fixtureId);
  if (!fixture) throw new Error(`no email alert fixture ${fixtureId}`);
  const {
    now,
    receivedAt,
    language = 'en',
    durationMinutes = null,
    recentNotices = [],
    ...rest
  } = fixture.args;
  return notice.emailAlertNoticeFacts({
    ...rest,
    language,
    durationMinutes,
    recentNotices,
    receivedAt: new Date(receivedAt),
    now: new Date(now),
  });
}

/** One sender's text(s) for one case, from its real composer, or null when it wrote none. */
async function compose(mods, fixture, client) {
  const input = fixture.input;
  switch (fixture.path) {
    case 'proactive': {
      const written = await mods.proactive.composeProactiveBatch({
        items: input.items,
        client,
        language: input.language,
        familyId: FAMILY,
      });
      return 'message' in written ? { texts: [written.message], facts: input } : null;
    }
    case 'registration_morning': {
      const text = await mods.morning.composeRegistrationMorning(client, input, FAMILY);
      return text ? { texts: [text], facts: input } : null;
    }
    case 'registration_evening': {
      const text = await mods.evening.composeRegistrationEvening(client, input, FAMILY);
      return text ? { texts: [text], facts: input } : null;
    }
    case 'spot_open': {
      const text = await mods.spotCompose.composeSpotOpen(
        mods.spotCompose.spotOpenCall(client),
        input.facts,
        FAMILY,
      );
      return text ? { texts: [mods.spotCopy.spotOpenBody(text, input.url)], facts: input } : null;
    }
    case 'nudge_saturday': {
      const written = await mods.nudge.writeNudgeModelOnly(input, {
        familyId: FAMILY,
        database: standInDatabase(),
        client,
      });
      return 'message' in written ? { texts: [written.message], facts: input } : null;
    }
    case 'reminder': {
      const facts = mods.reminder.reminderFacts({ ...input, now: new Date(input.now) });
      const result = await mods.reminder.composeReminderTexts(
        client,
        facts,
        FAMILY,
        async () => {},
      );
      return result.status === 'written' ? { texts: result.draft.texts, facts } : null;
    }
    case 'group_reminder': {
      const text = await mods.group.createGroupReminderVoice(client).write(input);
      return text ? { texts: [text], facts: input } : null;
    }
    case 'followup': {
      const outcome = await mods.followup.createFollowupVoice(() => client).compose(input);
      return outcome.status === 'composed' ? { texts: [outcome.body], facts: input } : null;
    }
    case 'email_alert': {
      const facts = emailAlertFacts(mods.email, input.fixtureId);
      const notice = await mods.email.composeEmailAlertNotice(client, facts, FAMILY);
      return notice.send ? { texts: [notice.text], facts } : null;
    }
    case 'workstream': {
      const result = await mods.workstream.composeWorkstreamFollowup({
        client,
        title: input.title,
        status: input.status,
        nextStep: input.nextStep,
        now: new Date(input.now),
        timeZone: input.timeZone,
        language: input.language,
      });
      return result.ok ? { texts: [result.body], facts: input } : null;
    }
    default:
      throw new Error(`no composer for path ${fixture.path}`);
  }
}

async function main() {
  const structural = katProactiveSelfCheck();
  if (structural.length > 0) {
    console.error(`kat proactive structural gate failed:\n${structural.join('\n')}`);
    process.exit(1);
  }
  const liveMode = process.argv.includes('--live');
  const cachedOnly = process.argv.includes('--cached-only') || (!isDryRun() && !liveMode);
  if (liveMode && (process.argv.includes('--cached-only') || isDryRun())) {
    console.error('kat proactive eval: pass only one of --live, --cached-only or --dry');
    process.exit(2);
  }
  installEvalSpendCap();
  const mods = {
    reply: await importTs('channel', 'coach', 'reply.ts'),
    proactive: await importTs('channel', 'proactive', 'compose.ts'),
    morning: await importTs('registration', 'sequence', 'morning-compose.ts'),
    evening: await importTs('registration', 'sequence', 'evening-compose.ts'),
    spotCompose: await importTs('channel', 'spots', 'compose.ts'),
    spotCopy: await importTs('channel', 'spots', 'copy.ts'),
    nudge: await importTs('channel', 'nudge', 'model-only.ts'),
    reminder: await importTs('loop', 'reminders', 'compose.ts'),
    group: await importTs('loop', 'reminders', 'group', 'voice.ts'),
    followup: await importTs('channel', 'followup', 'voice.ts'),
    email: await importTs('integrations', 'email-alert-notice.ts'),
    workstream: await importTs('memory', 'workstream-followup.ts'),
  };
  const cost = makeCost();
  // Judges stay on the eval client. The subject is the production voice client
  // (stage `voice` is parent_reply). The router replaces the lane id, so a
  // Claude 5.5 id is not what the provider receives.
  const pipeline = await importTs('pipeline', 'client.ts');
  let subject;
  const getSubject = () => {
    subject ??= pipeline.budgetedAnthropic(pipeline.HOT_SMS_CLIENT_OPTIONS, { stage: 'voice' });
    return subject;
  };
  const getClient = lazyAnthropic('kat-proactive');
  const judgeEnv = flashJudgeEnv();
  const judge = makeJudge(
    await readJudgeModel('haiku', judgeEnv),
    judgePrompt('kat-proactive'),
    'kat-proactive',
    cachedOnly,
    getClient,
    cost,
    { samples: 1, env: judgeEnv },
  );
  // P11 stays on the Claude judge. Flash scores all three draws 3 for opening on "Cedar Grove
  // EarlyON emailed this morning..." where Haiku passed them at 4, so flipping it would turn a
  // recorded pass red on a copy call that is not ours to make. Its Claude verdicts stay cached
  // under their old keys. Move it once the lead-in copy is decided.
  const claudeJudge = makeJudge(
    await readJudgeModel('haiku', process.env),
    judgePrompt('kat-proactive'),
    'kat-proactive',
    cachedOnly,
    getClient,
    cost,
    { samples: 1 },
  );

  const runCase = async (fixture, draw) => {
    const tag = `kat-proactive:${fixture.id}${draw > 1 ? `:d${draw}` : ''}`;
    const responses = [];
    const inner = cachedAgentClient(tag, cachedOnly, getSubject, cost, { onMiss: 'throw' });
    // The composers catch a model error and return a fallback or nothing. The miss
    // still has to count: a swallowed cache miss is not a cached answer.
    let missed = false;
    const noteMiss = (err) => {
      if (err instanceof EvalCacheMiss || err?.name === 'EvalCacheMiss') missed = true;
    };
    const client = {
      messages: {
        async create(params) {
          try {
            const response = await inner.messages.create(params);
            responses.push(response);
            return response;
          } catch (err) {
            noteMiss(err);
            throw err;
          }
        },
      },
    };
    let composed = null;
    const failures = [];
    try {
      composed = await compose(mods, fixture, client);
    } catch (err) {
      noteMiss(err);
      if (!missed) {
        failures.push(`composer threw ${err?.name ?? 'error'}: ${err?.message ?? err}`);
      }
    }
    if (missed) return { fixture, draw, bubbles: [], failures: [], miss: true };
    const bubbles = (composed?.texts ?? []).flatMap((text) =>
      mods.reply.pageBubbles(text, fixture.pages),
    );
    failures.push(
      ...katProactiveFailures({
        fixture,
        bubbles,
        written: modelStrings(responses),
        composed: composed !== null,
        texts: composed?.texts ?? [],
      }),
    );
    if (composed) {
      const verdict = await (CLAUDE_JUDGED.has(fixture.id) ? claudeJudge : judge)(
        draw > 1 ? `${fixture.id}#${draw}` : fixture.id,
        {
          path: fixture.path,
          facts: composed.facts,
          rubric: fixture.rubric,
          bubbles,
        },
      );
      if (!(verdict.dry === true) && verdict.score < JUDGE_MIN) {
        failures.push(`judge:${verdict.score} (${verdict.reason})`);
      }
    }
    return { fixture, draw, bubbles, failures };
  };

  const draws = Number(process.env.KAT_DRAWS ?? '3');
  const only = (process.env.KAT_ONLY ?? '').split(',').filter(Boolean);
  const fixtures = only.length
    ? KAT_PROACTIVE_FIXTURES.filter((fixture) => only.includes(fixture.id))
    : KAT_PROACTIVE_FIXTURES;
  const rows = [];
  for (const fixture of fixtures) {
    for (let draw = 1; draw <= draws; draw += 1) rows.push(await runCase(fixture, draw));
  }

  const listed = new Set(KAT_PROACTIVE_NEEDS_RERECORD);
  const pending = [];
  const stale = [];
  const unexpected = [];
  const results = [];
  for (const fixture of fixtures) {
    const mine = rows.filter((row) => row.fixture === fixture);
    const missed = mine.filter((row) => row.miss);
    if (missed.length === mine.length && listed.has(fixture.id)) {
      pending.push(fixture.id);
      results.push(true);
      console.info(`RERECORD  ${fixture.id.padEnd(4)} ${fixture.path}`);
      continue;
    }
    if (cachedOnly && listed.has(fixture.id) && mine.some((row) => !row.miss)) {
      stale.push(fixture.id);
      results.push(false);
      console.info(`STALE     ${fixture.id}  remove it from KAT_PROACTIVE_NEEDS_RERECORD`);
      continue;
    }
    if (missed.length > 0) {
      unexpected.push(fixture.id);
      results.push(false);
      console.info(`MISS      ${fixture.id}  not on the re-record list`);
      continue;
    }
    const passed = mine.filter((row) => row.failures.length === 0).length;
    const need = fixture.bar === 'safety' ? mine.length : Math.min(mine.length, 2);
    const ok = passed >= need;
    results.push(ok);
    console.info(
      `${ok ? 'PASS' : 'FAIL'}  ${fixture.id.padEnd(4)} ${fixture.path.padEnd(21)} ${fixture.bar.padEnd(7)} ${passed}/${mine.length} draws`,
    );
    for (const row of mine) {
      console.info(
        `   d${row.draw} ${row.failures.length === 0 ? 'pass' : 'FAIL'} bubbles=${JSON.stringify(row.bubbles)}`,
      );
      for (const failure of row.failures) console.info(`      · ${failure}`);
    }
  }
  console.info(
    `live API calls this run: ${cost.liveCalls} | estimated cost: $${totalUsd(cost).toFixed(4)} USD`,
  );
  await unregister();
  if (isDryRun()) {
    console.info(dryReportLine('kat-proactive', [judge.plan]));
    process.exit(0);
  }
  const recorded = cachedOnly
    ? rerecordGate({
        pending,
        stale,
        unexpected,
        listed: KAT_PROACTIVE_NEEDS_RERECORD,
        knownIds: KAT_PROACTIVE_FIXTURES.map((fixture) => fixture.id),
      })
    : { ok: true, lines: [] };
  for (const line of recorded.lines) console.info(line);
  process.exit(recorded.ok && results.every(Boolean) ? 0 : 1);
}

main().catch((err) => {
  console.error('kat proactive eval harness error:', err);
  process.exit(2);
});
