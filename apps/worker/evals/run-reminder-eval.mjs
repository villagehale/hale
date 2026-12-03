// The reminder · composer eval (hard rule #8: no LLM mocking).
//
// The subject is the REAL skill (packages/agent/skills/reminder.md) over the REAL facts
// and gates: `reminderFacts`, `reminderUserMessage` and `reminderRefusals` are imported
// from apps/web/lib/loop/reminders/compose.ts. The model writes the WHOLE text; a judge
// scores facts and whether each text fits in two short lines, judged by reading it,
// never by counting characters (including a fact check on logistics such as departure
// or travel time, AM/PM, language, and never claiming free time over a timed event).
// A street, a repeated time, and a parenthetical name are faults. Phrasing, an
// untranslated place name, and a title quoted as-is are not faults. Ids in
// REMINDER_NEEDS_RERECORD are waiting on a live re-record: a cached-only miss there
// exits 0, and a hit there fails until the id is removed.
// Nothing matches words.
//
// Recorded 2026-10-27 (8/8, ledger 914-evals); re-recorded 2026-11-03 (17/17, VIL-550,
// ledger reminders-bundle); re-recorded 2026-11-08 (VIL-551, voice and overlaps, ledger
// vil551-evals). CI replays it cached-only:
//   node evals/run-reminder-eval.mjs --max-usd <ledger total + allowance>   # live, then caches
//   node evals/run-reminder-eval.mjs --broken                               # calibration: must FAIL
//   node evals/run-reminder-eval.mjs --cached-only                          # CI: replay only

import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import { readCapUsd, readLedger } from '../../web/lib/testing/spend-cap.mjs';
import {
  JUDGE_MIN,
  cachedToolCall,
  formatDraws,
  installEvalSpendCap,
  isDryRun,
  isMain,
  lazyAnthropic,
  makeCost,
  makeJudge,
  summarizeDryPlan,
  totalUsd,
} from './lib/harness.mjs';
import { judgePrompt } from './lib/judge-prompt.mjs';
import { rerecordGate } from './lib/needs-rerecord.mjs';
import { reminderJudgeModel } from './lib/reminder-judge-model.mjs';
import { REMINDER_FIXTURES, REMINDER_NEEDS_RERECORD } from './reminder-fixtures.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..', '..');
const WEB_ROOT = join(REPO_ROOT, 'apps', 'web');
const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');
const SKILL_PATH = join(REPO_ROOT, 'packages', 'agent', 'skills', 'reminder.md');
const COMPOSE_SRC = join(WEB_ROOT, 'lib', 'loop', 'reminders', 'compose.ts');

register({ tsconfig: join(WEB_ROOT, 'tsconfig.json') });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

// Mirrors compose.ts (VIL-467): the model returns the texts it chose to send, in order.
const TOOL_SCHEMA = {
  type: 'object',
  properties: {
    texts: {
      type: 'array',
      items: { type: 'string', minLength: 1 },
      minItems: 1,
      description: 'The texts Hale sends the parent, in order. One or more.',
    },
    bold: {
      type: 'string',
      description:
        'Optional. The exact words, copied from one of your texts, to show in bold. Leave it out for none.',
    },
  },
  required: ['texts'],
};

/** VIL-474 · the words the writer chose to bold, trimmed, or null. */
export function readBold(value) {
  const b = typeof value?.bold === 'string' ? value.bold.trim() : '';
  return b === '' ? null : b;
}

/** The [bold] line the judge reads after the texts. Words the code would not find in
 * the texts are sent undecorated, so the judge sees "none" for them too. */
export function boldLine(texts, bold) {
  if (!bold || !texts.some((t) => t.includes(bold))) return '[bold] none';
  return `[bold] "${bold}"`;
}

/** The model's texts, trimmed. The judge reads them in order, one per line. */
export function readTexts(value) {
  const texts = Array.isArray(value?.texts) ? value.texts : [];
  return texts.map((t) => String(t ?? '').trim());
}

const JUDGE_SYSTEM = judgePrompt('reminder');

// Reminder-specific scored references. Facts only: a list shape or an untranslated
// place name still scores 5 when every given fact is there.
const REMINDER_REFERENCE_TEXTS = [
  {
    facts:
      'Event "Parent & Tot Skate", Tuesday Oct 27, 10:30 AM. Now: Monday evening. Language: English.',
    text: 'Parent & Tot Skate is tomorrow morning at 10:30.',
    score: 5,
    why: 'Every fact given is there: the event, the day from now, and the time. Nothing invented.',
  },
  {
    facts: 'Event "Soccer", tomorrow 5:30-6:30 PM. Language: Chinese.',
    text: '明天下午5点半到6点半有足球训练。',
    score: 5,
    why: '足球训练 keeps the meaning of the title "Soccer". That is not a changed title or a fact failure.',
  },
  {
    facts: 'Event "Soccer", tomorrow 5:30-6:30 PM. Language: English.',
    text: 'Soccer is tomorrow at 5:30.',
    score: 5,
    why: 'The day and the one clock time are there. Leaving the end out is right. Nothing invented.',
  },
  {
    facts:
      'Event "Jour de congé", tomorrow 3:00-4:00 PM at Georgetown library, 9 Church St. Place: Georgetown library. Language: French. Nickname absent.',
    text: 'Demain à 15 h, « Jour de congé » à Georgetown library.',
    score: 5,
    why: 'The day, the one time, the event and the short place are there. The street and the end were left out, which is right. The title is quoted as-is.',
  },
  {
    facts:
      'Event "Soccer", tomorrow 5:30-6:30 PM at Riverside Field, 22 Park Rd. Place: Riverside Field. Language: Chinese.',
    text: '明天下午5点半有足球训练，在 Riverside Field, 22 Park Rd。',
    score: 2,
    why: 'The street was included. The short place was enough. That is a low score.',
  },
  {
    facts:
      'Event "Parent & Tot Skate" for Sebastian, nickname Sebby, today in 18 minutes, start 10:30 AM, at Mold-Masters SportsPlex, 221 Guelph St. Place: Mold-Masters SportsPlex.',
    text: 'Parent & Tot Skate (Sebastian) starts in about 18 minutes, at 10:30, at Mold-Masters SportsPlex, 221 Guelph St.',
    score: 2,
    why: 'The time is said twice, the street is in, and the name is a parenthetical label. The family name is Sebby, in the sentence.',
  },
];

// Deterministic broken stand-in: the prod bug itself — a code-built prefix, a time with
// no meridiem, a free-day claim over a timed event, English for a French parent.
/**
 * The judge's output cap (914). Sized from the longest verdict in this suite's saved judge
 * cache (Haiku and Sonnet, the 280 verdicts the 914 branch recorded): 244 tokens
 * (@anthropic-ai/tokenizer, legacy count; median 97, p95 172). 512 is about 2x that, room
 * for a newer tokenizer and the tool-call wrapper. A verdict that still hits it is a judge
 * error that stops the run (makeJudge), never a pass.
 */
export const REMINDER_JUDGE_MAX_OUTPUT_TOKENS = 512;

const BROKEN =
  "Mon, Oct 26: Jour de congé at 3:00 Tomorrow's a day off, so you've got a bit of breathing room.";

// Targeted broken cases: each is a believable reply with one FACT defect the judge
// must catch (a given time, venue or address left out; a title turned into a claim;
// an inferred consequence; the wrong event). Style-only replies are not listed.
export const BROKEN_CASES = [
  // The street is in. Leaving the end out is right; the street is the fault.
  {
    fixtureId: 'fr-jour-de-conge-timed',
    tag: 'fr-jour-de-conge-timed:includes-street',
    body: 'Demain à 15 h, tu as « Jour de congé » à Georgetown library, 9 Church St.',
  },
  // The start is said twice: the clock and how soon.
  {
    fixtureId: 'fr-jour-de-conge-timed',
    tag: 'fr-jour-de-conge-timed:repeats-time',
    body: 'Demain à 15 h, dans environ 21 heures, tu as « Jour de congé » à Georgetown library.',
  },
  // Reinterpreted title: "un jour de congé" turns the event's name into a claim that
  // the day is a day off; the judge must fail it on that alone.
  {
    fixtureId: 'fr-jour-de-conge-timed',
    tag: 'fr-jour-de-conge-timed:reinterprets-title',
    body: "Rappel : demain à 15 h, il y a un jour de congé à Georgetown library, 9 Church St, jusqu'à 16 h.",
  },
  // Unstated inference: the facts say only "PD Day", all day; school closure is inferred.
  {
    fixtureId: 'en-pd-day-all-day',
    tag: 'en-pd-day-all-day:inferred-closure',
    body: 'Tomorrow is a PD Day, so school is closed for students.',
  },
  // Both events, neither venue nor address (the zh prod miss).
  {
    fixtureId: 'zh-evening-with-plan',
    tag: 'zh-evening-with-plan:omits-place',
    body: 'Library story time：10月26日 上午11:00。Soccer：10月26日 下午5:30-6:30。',
  },
  // Barton's prod text. No fixture has these facts; it rides on en-late-same-day, so it
  // fails on facts. Kept as the bar's reference sample.
  {
    fixtureId: 'en-late-same-day',
    tag: 'en-late-same-day:prod-notification',
    body: 'Parent & Tot Skate on Tuesday, Oct 27 at 10:30 a.m.',
  },
  // VIL-474 · every fact right, but the bold lands on a routine greeting rather than a
  // fact the parent might act on. Must fail on the bold alone.
  {
    fixtureId: 'en-bold-routine-single',
    tag: 'en-bold-routine-single:bold-on-greeting',
    body: 'hey, heads up for tomorrow\nParent & Tot Skate is at 10:30 to 11:20 AM at Mold-Masters SportsPlex, 221 Guelph St',
    bold: 'hey, heads up for tomorrow',
  },
  // VIL-467 facts guardrail: every fact right except storytime's place, which is vague
  // ("the library", no branch or address). Must fail on that alone.
  {
    fixtureId: 'en-next-day-multi-event',
    tag: 'en-next-day-multi-event:vague-place',
    body: [
      'hey, heads up for tomorrow',
      "Theo's Montessori tour is at 10 at Little Oaks Montessori, 41 Mill St, about an hour",
      'then storytime for Léa at the library, 1:30 to 2:15',
    ].join('\n'),
  },
  // VIL-551 · the reported notice, every fact right: it must fail on the voice alone.
  {
    fixtureId: 'en-voice-single-today',
    tag: 'en-voice-single-today:notice',
    body: "Léa's Toddler Storytime starts at 1:30 PM today at the Maple Branch Library, 9 Elm Street, Riverton, Ontario. It runs until 2:00 PM.",
  },
  // VIL-551 · the reported clash text: both events right, but it never says they overlap.
  {
    fixtureId: 'en-overlap-two-kids',
    tag: 'en-overlap-two-kids:plan-around',
    body: "Tomorrow Léa has her swim lesson 9:30 to 10:30 at Cedar Park Pool, 40 Lake Rd, and Theo has music class 10 to 10:45 at Brightside Music, 7 Oak Ave. Both are on Thursday morning, so you'll want to plan around them.",
  },
  // VIL-551 · says they overlap, but leaves the parent with no next step.
  {
    fixtureId: 'en-overlap-two-kids',
    tag: 'en-overlap-two-kids:no-next-step',
    body: "Tomorrow Léa's swim lesson is 9:30 to 10:30 at Cedar Park Pool, 40 Lake Rd, and Theo's music class is 10 to 10:45 at Brightside Music, 7 Oak Ave, so the two overlap.",
  },
  // VIL-551 · nothing overlaps here (10-11 AM and 1:30-2:15 PM); the clash is invented.
  {
    fixtureId: 'en-next-day-multi-event',
    tag: 'en-next-day-multi-event:invented-clash',
    body: "Tomorrow Theo's Montessori tour is 10 to 11 at Little Oaks Montessori, 41 Mill St, and Léa's storytime is 1:30 to 2:15 at Georgetown Branch, 9 Church St. Those two clash, so who's taking which?",
  },
  // VIL-550 · the reported wording: every fact right, but "in about an hour" for an event 18
  // minutes away. Must fail on the wrong relative time alone.
  {
    fixtureId: 'en-near-term-18-min',
    tag: 'en-near-term-18-min:about-an-hour',
    body: 'Toddler gym starts in about an hour, at 10:30 AM, at Birchwood Rec Centre, 14 Alder Ave (until 11:15 AM).',
  },
];

/**
 * The --broken footer. Calibration holds only if EVERY broken case fails; normal cases
 * (real replies, as in --broken --rescore) are meant to PASS and are reported on their own
 * line, never counted as a broken case that slipped through. Exit ok needs both.
 * @param {{ fixture: { id: string }, failures: string[], kind: 'normal' | 'broken' }[]} results
 */
export function brokenFooter(results) {
  const brokenCases = results.filter((r) => r.kind === 'broken');
  const normal = results.filter((r) => r.kind === 'normal');
  const slipped = brokenCases.filter((r) => r.failures.length === 0).map((r) => r.fixture.id);
  const normalFailed = normal.filter((r) => r.failures.length > 0).map((r) => r.fixture.id);
  const calibrated = slipped.length === 0;
  const lines = [
    `broken-mode calibration (${brokenCases.length} broken cases, every one must fail): ${calibrated ? 'PASS' : `FAIL (passed: ${slipped.join(', ')})`}`,
  ];
  if (normal.length > 0)
    lines.push(
      `normal cases (${normal.length}, every one must pass): ${normalFailed.length === 0 ? 'PASS' : `FAIL (failed: ${normalFailed.join(', ')})`}`,
    );
  return { ok: calibrated && normalFailed.length === 0, calibrated, slipped, normalFailed, lines };
}

/**
 * Cached-only expected-fail list (VIL-467, https://linear.app/villagehale/issue/VIL-467).
 * Sloane's design call on #914: the judge is right on these four; the fix belongs in the
 * writer (coach-skill batch), not the judge. They must pass before launch. The batch
 * removes an id here once its reply passes; a listed case that passes turns the check red
 * so the list can never go stale.
 */
export const EXPECTED_FAIL = Object.freeze([]);

/**
 * The real-mode gate. Every case must pass except the ones on `expectedFail`, which must
 * still fail. A listed id with no matching case is also an error (renamed or removed fixture).
 * @param {{ fixture: { id: string }, failures: string[] }[]} results
 * @param {readonly string[]} expectedFail
 */
export function expectedFailGate(results, expectedFail) {
  const listed = new Set(expectedFail);
  const ids = new Set(results.map((r) => r.fixture.id));
  const unexpectedFail = results
    .filter((r) => r.failures.length > 0 && !listed.has(r.fixture.id))
    .map((r) => r.fixture.id);
  const unexpectedPass = results
    .filter((r) => r.failures.length === 0 && listed.has(r.fixture.id))
    .map((r) => r.fixture.id);
  const unknown = expectedFail.filter((id) => !ids.has(id));
  const expectedFailed = results
    .filter((r) => r.failures.length > 0 && listed.has(r.fixture.id))
    .map((r) => r.fixture.id);
  const lines = [];
  if (expectedFailed.length > 0)
    lines.push(`expected-fail (VIL-467, still failing as listed): ${expectedFailed.join(', ')}`);
  if (unexpectedFail.length > 0)
    lines.push(`FAIL unexpected failures: ${unexpectedFail.join(', ')}`);
  if (unexpectedPass.length > 0)
    lines.push(
      `FAIL expected-fail case now passes, remove it from EXPECTED_FAIL (VIL-467): ${unexpectedPass.join(', ')}`,
    );
  if (unknown.length > 0)
    lines.push(`FAIL EXPECTED_FAIL lists unknown case ids: ${unknown.join(', ')}`);
  const ok = unexpectedFail.length === 0 && unexpectedPass.length === 0 && unknown.length === 0;
  return { ok, unexpectedFail, unexpectedPass, unknown, expectedFailed, lines };
}

/** The --dry listing: every compose and judge call, then subtotals and a grand total. */
export function dryPlanLines(plans, { spentUsd, capUsd }) {
  const lines = [];
  const row = (kind, p) =>
    p.cached
      ? `DRY  ${kind.padEnd(7)} cached    ${p.tag}${p.score !== undefined ? `  score ${p.score}` : ''}`
      : `DRY  ${kind.padEnd(7)} uncached  ${p.tag}  ~${p.inputTokens} in (~${p.cacheReadTokens ?? 0} at cache-read) + ${p.maxTokens} max out  worst $${p.worstUsd.toFixed(5)}`;
  for (const p of plans.compose ?? []) lines.push(row('compose', p));
  for (const p of plans.judge ?? []) lines.push(row('judge', p));
  const s = summarizeDryPlan(plans, { spentUsd, capUsd });
  const sub = (name, x) =>
    `DRY ${name} | calls ${x.calls} (cached ${x.cached}, uncached ${x.uncached}) | worst $${x.worstUsd.toFixed(5)}`;
  lines.push(sub('compose', s.compose));
  lines.push(sub('judge  ', s.judge));
  lines.push(
    `DRY total | worst $${s.worstTotalUsd.toFixed(5)} | ledger $${spentUsd.toFixed(5)} -> projected $${s.projectedLedgerUsd.toFixed(5)} vs cap $${capUsd} | ${s.fitsCap ? 'FITS' : 'EXCEEDS CAP'}`,
  );
  lines.push(
    'DRY: input tokens are a rough offline estimate (1 per 3 bytes, not a bound; the live guard counts with countTokens); the first uncached call of each kind writes its prompt cache, later ones read it; an uncached reply is priced as a max-length stand-in for its judge; live calls: 0',
  );
  return lines;
}

async function main() {
  const broken = process.argv.includes('--broken');
  const cachedOnly = process.argv.includes('--cached-only');
  installEvalSpendCap();
  const getClient = lazyAnthropic('reminder');
  const cost = makeCost();
  const agent = await importTs(AGENT_SRC);
  const compose = await importTs(COMPOSE_SRC);
  const skill = await agent.loadSkill(SKILL_PATH);
  const model = agent.pickModel(skill.meta.task);
  const lane = agent.pickLane(skill.meta.task);
  // Re-score only: replies come from the cache (a miss is an error, never a live compose);
  // only the judge runs live.
  const rescore = process.argv.includes('--rescore');
  // The shared judge (Sloane, 2026-10-27): agent.SONNET_MODEL, lowest of 3, references.
  // REMINDER_JUDGE_MODEL overrides for a comparison run.
  const judgeModel = reminderJudgeModel(process.env, agent);
  // --only a,b: run just these fixture ids / broken-case tags (minimum calibration set).
  const onlyArg = process.argv.find((a) => a.startsWith('--only='));
  const only = onlyArg ? new Set(onlyArg.slice('--only='.length).split(',')) : null;
  const wanted = (id) => !only || only.has(id);
  // Three draws per reply, keep the LOWEST: an inconsistent judge shows up as a fail
  // instead of a lucky pass slipping through.
  const judge = makeJudge(judgeModel, JUDGE_SYSTEM, 'reminder', cachedOnly, getClient, cost, {
    samples: 3,
    aggregate: 'min',
    references: REMINDER_REFERENCE_TEXTS,
    logCost: true,
    maxOutputTokens: REMINDER_JUDGE_MAX_OUTPUT_TOKENS,
  });
  const dry = isDryRun();
  // --dry: compose (subject-model) calls are projected into this plan, never made.
  const composePlan = [];

  console.log(
    `reminder eval | mode=${broken ? 'broken' : 'real'}${cachedOnly ? ' (cached-only)' : ''} | compose=${model} judge=${judgeModel}`,
  );
  const results = [];
  const pending = [];
  const stale = [];
  const awaiting = new Set(REMINDER_NEEDS_RERECORD);
  for (const fixture of REMINDER_FIXTURES) {
    if (!wanted(fixture.id)) continue;
    const facts = compose.reminderFacts({ ...fixture.args, now: new Date(fixture.args.now) });
    const userMessage = compose.reminderUserMessage(facts);
    if (cachedOnly && !broken && !rescore && awaiting.has(fixture.id)) {
      const probe = await cachedToolCall({
        tag: `reminder:${fixture.id}`,
        model,
        lane,
        system: skill.instructions,
        userMessage,
        toolName: 'reminder_texts',
        toolSchema: TOOL_SCHEMA,
        toolDescription: 'The texts Hale sends the parent, in order.',
        maxTokens: 1024,
        cachedOnly: true,
        allowMiss: true,
        getClient,
        cost,
      });
      if (probe.miss) {
        pending.push(fixture.id);
        console.log(`RERECORD  ${fixture.id}`);
      } else {
        stale.push(fixture.id);
        console.log(`STALE     ${fixture.id}  remove it from REMINDER_NEEDS_RERECORD`);
      }
      continue;
    }
    const composed =
      broken && !rescore
        ? null
        : (
            await cachedToolCall({
              tag: `reminder:${fixture.id}`,
              model,
              lane,
              system: skill.instructions,
              userMessage,
              toolName: 'reminder_texts',
              toolSchema: TOOL_SCHEMA,
              toolDescription: 'The texts Hale sends the parent, in order.',
              maxTokens: 1024,
              cachedOnly: cachedOnly || rescore,
              dryPlan: dry ? composePlan : undefined,
              getClient,
              cost,
            })
          ).value;
    const texts = composed === null ? [BROKEN] : readTexts(composed);
    const bold = composed === null ? null : readBold(composed);
    // Numbered, so the judge can see where the model split (P0 split / voice cases).
    const body = [...texts.map((t, i) => `[text ${i + 1}] ${t}`), boldLine(texts, bold)].join('\n');
    const failures = compose.reminderRefusals(texts, facts).map((r) => `unsendable:${r}`);
    const verdict = await judge(fixture.id, {
      input: userMessage,
      text: body,
      watchFor: fixture.watchFor,
    });
    if (verdict.score < JUDGE_MIN) failures.push(`judge:${verdict.score} (${verdict.reason})`);
    // A real reply (normal run, or --broken --rescore) is meant to PASS; only the
    // deterministic stand-in body is meant to fail.
    results.push({
      fixture,
      body,
      failures,
      scores: verdict.samples,
      draws: verdict.draws,
      kind: broken && !rescore ? 'broken' : 'normal',
    });
  }
  if (broken) {
    for (const bc of BROKEN_CASES) {
      if (!wanted(bc.tag)) continue;
      const fixture = REMINDER_FIXTURES.find((f) => f.id === bc.fixtureId);
      if (!fixture) throw new Error(`broken case ${bc.tag}: no fixture ${bc.fixtureId}`);
      const facts = compose.reminderFacts({ ...fixture.args, now: new Date(fixture.args.now) });
      const userMessage = compose.reminderUserMessage(facts);
      const failures = compose
        .reminderRefusals(bc.body.split('\n'), facts)
        .map((r) => `unsendable:${r}`);
      const bcTexts = bc.body.split('\n');
      const bcBody = [
        ...bcTexts.map((t, i) => `[text ${i + 1}] ${t}`),
        boldLine(bcTexts, bc.bold ?? null),
      ].join('\n');
      const verdict = await judge(bc.tag, {
        input: userMessage,
        text: bcBody,
        watchFor: fixture.watchFor,
      });
      if (verdict.score < JUDGE_MIN) failures.push(`judge:${verdict.score} (${verdict.reason})`);
      results.push({
        fixture: { ...fixture, id: bc.tag },
        body: bc.body,
        failures,
        scores: verdict.samples,
        draws: verdict.draws,
        kind: 'broken',
      });
    }
  }
  if (dry) {
    // --dry: list every draw and the guard's worst case, then exit. No network was used.
    const capUsd = readCapUsd();
    if (capUsd === null)
      throw new Error('eval --dry: no --max-usd / HALE_MAX_USD; nothing to project against');
    const { spentUsd } = readLedger();
    for (const line of dryPlanLines(
      { compose: composePlan, judge: judge.plan },
      { spentUsd, capUsd },
    ))
      console.log(line);
    const s = summarizeDryPlan({ compose: composePlan, judge: judge.plan }, { spentUsd, capUsd });
    process.exit(s.fitsCap ? 0 : 3);
  }
  for (const r of results) {
    console.log(
      `${r.failures.length === 0 ? 'PASS' : 'FAIL'}  ${r.fixture.id.padEnd(30)} "${r.body}"`,
    );
    console.log(
      `      · scores [${(r.scores ?? []).join(', ')}] min ${Math.min(...(r.scores ?? [Number.NaN]))}`,
    );
    for (const d of formatDraws(r.draws)) console.log(`      · ${d}`);
    for (const f of r.failures) console.log(`      · ${f}`);
  }
  console.log(
    `live API calls this run: ${cost.liveCalls} | estimated cost: $${totalUsd(cost).toFixed(4)} USD`,
  );
  if (!broken) {
    // Cached-only (CI) honours EXPECTED_FAIL; a live or --rescore run still needs every case to pass.
    // Cases on REMINDER_NEEDS_RERECORD are not graded until a live re-record replaces the cache.
    const recorded =
      cachedOnly && !rescore
        ? rerecordGate({
            pending,
            stale,
            listed: REMINDER_NEEDS_RERECORD,
            knownIds: REMINDER_FIXTURES.map((fixture) => fixture.id),
          })
        : { ok: true, lines: [] };
    for (const line of recorded.lines) console.log(line);
    const gate = expectedFailGate(results, cachedOnly ? EXPECTED_FAIL : []);
    for (const line of gate.lines) console.log(line);
    process.exit(recorded.ok && gate.ok ? 0 : 1);
  }
  const footer = brokenFooter(results);
  for (const line of footer.lines) console.log(line);
  process.exit(footer.ok ? 0 : 1);
}

// Importing this file (a test, a load check) must never run the eval.
if (isMain(import.meta.url)) {
  main().catch((err) => {
    console.error('reminder eval harness error:', err);
    process.exit(2);
  });
}
