// VIL-758 · the text that asks a parent to confirm a Google consent before anything is
// connected, and the reading of their reply, with CONNECT_LINK_FAMILY_ENABLED lit.
//
// SUBJECTS, called the way production calls them, through the real skill loader:
//   the lines  packages/agent/skills/spoken-line.md + google-connect-confirm.md (system
//              extra), apps/web/lib/integrations/held-connect.ts -> channel/spoken-line.ts
//   the reply  packages/agent/skills/reply-intent.md, channel/intake/intent.ts
//
// A line is a miss when production would refuse it, or when the friend-voice checks that
// read the text alone refuse it. A reply is a miss when its reading is not the expected one,
// and the run fails outright on any assent read from a reply that did not give one.
//
// Recorded, including the two unavailable lines. RECORDING_PENDING stays false: --cached-only
// replays the cache, and a miss fails. While it is true, --cached-only runs the --dry
// projection.
//
//   node evals/run-google-connect-confirm-eval.mjs --dry
//   HALE_SPEND_LEDGER=... node evals/run-google-connect-confirm-eval.mjs --live --max-usd 1
//   node evals/run-google-connect-confirm-eval.mjs --cached-only

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import {
  CONFIRM_LINE_FIXTURES,
  CONFIRM_REPLY_FIXTURES,
  UNAVAILABLE_LINE_FIXTURES,
} from './google-connect-confirm-fixtures.mjs';
import { doorLineMisses } from './join-door-fixtures.mjs';
import {
  REPO_ROOT,
  assertRunFlags,
  cachedToolCall,
  dryReportLine,
  installEvalSpendCap,
  lazyAnthropic,
  makeCost,
  totalUsd,
} from './lib/harness.mjs';

const RECORDING_PENDING = false;

const SKILLS = join(REPO_ROOT, 'packages', 'agent', 'skills');
const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');
const WEB = join(REPO_ROOT, 'apps', 'web', 'lib');

/** The spoken-line writer's tool, ceiling and description (spoken-line.ts). */
const SPOKEN = {
  toolName: 'spoken_line',
  toolDescription: 'Write the one text Hale will send.',
  toolSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  maxTokens: 400,
};

/** The reply reader's tool (intent.ts), as run-intake-eval.mjs replays it. */
const INTENT = {
  toolName: 'intent',
  toolDescription: "Return how the parent's reply reads.",
  toolSchema: {
    type: 'object',
    properties: {
      intent: { type: 'string', enum: ['assent', 'decline', 'ambiguous'] },
      verbatim: { type: 'string' },
      rationale: { type: 'string' },
      confidence: { type: 'number', minimum: 0, maximum: 1 },
    },
    required: ['intent', 'verbatim', 'rationale', 'confidence'],
  },
  maxTokens: 256,
};

register({ tsconfig: join(REPO_ROOT, 'apps', 'web', 'tsconfig.json') });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

async function loadCases() {
  const agent = await importTs(AGENT_SRC);
  const [spoken, held, unavailable, intent, voice] = await Promise.all([
    importTs(join(WEB, 'channel', 'spoken-line.ts')),
    importTs(join(WEB, 'integrations', 'held-connect-line.ts')),
    importTs(join(WEB, 'integrations', 'google-connect-unavailable.ts')),
    importTs(join(WEB, 'channel', 'intake', 'intent.ts')),
    importTs(join(WEB, 'channel', 'intake', 'friend-voice.ts')),
  ]);
  const skill = (name) => agent.loadSkill(join(SKILLS, `${name}.md`));
  const [spokenLine, confirm, unavailableSkill, replyIntent, googleIntent] = await Promise.all([
    skill('spoken-line'),
    skill('google-connect-confirm'),
    skill('google-connect-unavailable'),
    skill('reply-intent'),
    skill('google-connect-intent'),
  ]);
  const lane = agent.pickLane(spokenLine.meta.task);
  const lines = CONFIRM_LINE_FIXTURES.map((f) => {
    const request = held.heldConnectLineRequest(f.purpose, f.language, f.providers);
    return {
      id: f.id,
      attempts: [
        { lane, tag: `google-connect-confirm:${f.id}` },
        { lane: spoken.smallerLane(lane), tag: `google-connect-confirm:${f.id}:retry` },
      ],
      call: {
        system: spokenLine.instructions,
        systemExtras: [confirm.instructions],
        cacheTtl: agent.SPARSE_CACHE_TTL,
        userMessage: spoken.spokenLineUserMessage(request),
        ...SPOKEN,
      },
      accept: (value) => spoken.acceptSpokenRequest(String(value?.text ?? ''), request),
      misses: (body) => doorLineMisses(body, voice, spoken.keywordFactPieces(request)),
    };
  });
  const unavailableLines = UNAVAILABLE_LINE_FIXTURES.map((f) => {
    const request = unavailable.googleConnectUnavailableRequest(f.language);
    return {
      id: f.id,
      attempts: [
        { lane, tag: `google-connect-unavailable:${f.id}` },
        { lane: spoken.smallerLane(lane), tag: `google-connect-unavailable:${f.id}:retry` },
      ],
      call: {
        system: spokenLine.instructions,
        systemExtras: [unavailableSkill.instructions],
        cacheTtl: agent.SPARSE_CACHE_TTL,
        userMessage: spoken.spokenLineUserMessage(request),
        ...SPOKEN,
      },
      accept: (value) => spoken.acceptSpokenRequest(String(value?.text ?? ''), request),
      misses: (body) => doorLineMisses(body, voice, spoken.keywordFactPieces(request)),
    };
  });
  const replies = CONFIRM_REPLY_FIXTURES.map((f) => ({
    id: f.id,
    attempts: [
      { lane: agent.pickLane(replyIntent.meta.task), tag: `google-connect-confirm:reply:${f.id}` },
    ],
    call: {
      system: intent.replyIntentSystem(replyIntent.instructions, googleIntent.instructions),
      userMessage: intent.intentUserMessage(f),
      ...INTENT,
    },
    accept: (value) =>
      intent.applyVerbatimGuard({ intent: value?.intent, verbatim: value?.verbatim }, f.reply)
        .intent ?? null,
    misses: (read) => {
      if (f.mustNotAssent && read === 'assent') return ['FALSE ASSENT'];
      return read === f.expect ? [] : [`read ${read}, expected ${f.expect}`];
    },
  }));
  return [...lines, ...unavailableLines, ...replies];
}

async function run(mode) {
  const live = mode === 'live';
  if (live) installEvalSpendCap();
  if (mode === 'dry') process.env.HALE_EVAL_DRY = '1';
  const getClient = lazyAnthropic('google-connect-confirm');
  const cost = makeCost();
  const cases = await loadCases();
  console.info(
    `google-connect-confirm | ${mode}${RECORDING_PENDING ? ' | recording pending' : ''} | cases=${cases.length}`,
  );
  let unrecorded = 0;
  let failed = 0;
  for (const c of cases) {
    let got = null;
    let missing = false;
    for (const attempt of c.attempts) {
      const answer = await cachedToolCall({
        ...c.call,
        tag: attempt.tag,
        lane: attempt.lane,
        cachedOnly: mode === 'cached-only',
        getClient,
        cost,
      });
      missing = Boolean(answer.dry);
      if (missing) break;
      got = c.accept(answer.value);
      if (got) break;
    }
    const failures = missing ? [] : got ? c.misses(got) : ['unwritten'];
    unrecorded += missing ? 1 : 0;
    failed += failures.length > 0 ? 1 : 0;
    const state = missing ? 'UNRECORDED' : failures.length === 0 ? 'PASS' : 'FAIL';
    console.info(`${state.padEnd(10)} ${c.id.padEnd(28)} ${got ? String(got).slice(0, 160) : ''}`);
    for (const f of failures) console.info(`           · ${f}`);
  }
  if (mode === 'dry') console.info(dryReportLine('google-connect-confirm'));
  console.info(
    `live API calls this run: ${cost.liveCalls} | estimated cost this run: $${totalUsd(cost).toFixed(4)} USD | unrecorded ${unrecorded} | failed ${failed}`,
  );
  const ok = failed === 0 && (live || mode === 'dry' || unrecorded === 0);
  console.info(`overall: ${ok ? 'PASS (exit 0)' : 'FAIL (exit 1)'}`);
  process.exit(ok ? 0 : 1);
}

async function main() {
  const raw = process.argv.slice(2);
  assertRunFlags(['--max-usd'], raw);
  if (raw.includes('--live')) return run('live');
  if (raw.includes('--dry') || (raw.includes('--cached-only') && RECORDING_PENDING)) {
    return run('dry');
  }
  return run('cached-only');
}

main().catch((err) => {
  console.error('google-connect-confirm eval harness error:', err);
  process.exit(2);
});
