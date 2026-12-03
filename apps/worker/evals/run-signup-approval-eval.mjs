// The sign-up approval ask (VIL-927). Cached fixtures only in CI.
//
// A miss under --cached-only prints NEEDS_LIVE_RERECORD and does not call the model.
// A hit is graded by the same gate the runtime uses, including the writer's one retry
// with the violation note. Tapback and number cases are pure and do not need a recording.
//
//   node evals/run-signup-approval-eval.mjs --live --max-usd <cap>
//   node evals/run-signup-approval-eval.mjs --cached-only
//   node evals/run-signup-approval-eval.mjs --dry --max-usd <cap>
//

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import {
  assertRunFlags,
  cachedToolCall,
  cacheGet,
  cacheKey,
  dryReportLine,
  installEvalSpendCap,
  isDryRun,
  lazyAnthropic,
  makeCost,
  totalUsd,
} from './lib/harness.mjs';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const WEB_TSCONFIG = join(REPO_ROOT, 'apps', 'web', 'tsconfig.json');
register({ tsconfig: WEB_TSCONFIG });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

assertRunFlags(['--max-usd']);
const cachedOnly = process.argv.includes('--cached-only');
const dry = isDryRun();
installEvalSpendCap();

const SESSION = {
  label: 'Sat 9am',
  startsAt: '2026-12-13T14:00:00.000Z',
  endsAt: '2026-12-13T15:00:00.000Z',
  priceCents: 8500,
  full: false,
};

const CASES = [
  {
    id: 'en-exact-child-session-price',
    facts: {
      moment: 'ask',
      childFirstName: 'Maya',
      activityLabel: 'Saturday swim',
      sessions: [SESSION],
      shownPriceCents: 8500,
      registrationUrl: 'https://riverdale.example/swim',
      language: 'en',
      waitlist: false,
    },
  },
  {
    id: 'zh-exact-child-session-price',
    facts: {
      moment: 'ask',
      childFirstName: 'Maya',
      activityLabel: '周六游泳',
      sessions: [SESSION],
      shownPriceCents: 8500,
      registrationUrl: 'https://riverdale.example/swim',
      language: 'zh',
      waitlist: false,
    },
  },
  {
    id: 'ar-exact-child-session-price',
    facts: {
      moment: 'ask',
      childFirstName: 'Maya',
      activityLabel: 'سباحة السبت',
      sessions: [SESSION],
      shownPriceCents: 8500,
      registrationUrl: 'https://riverdale.example/swim',
      language: 'ar',
      waitlist: false,
    },
  },
  {
    id: 'price-change-reask',
    facts: {
      moment: 'price_change',
      childFirstName: 'Maya',
      activityLabel: 'Saturday swim',
      sessions: [{ ...SESSION, priceCents: 13500 }],
      shownPriceCents: 13500,
      registrationUrl: 'https://riverdale.example/swim',
      language: 'en',
      waitlist: false,
    },
  },
];

const ATTEMPTS = 2;
const TOOL_DESCRIPTION = 'Write the short bubbles that ask about this registration.';

function assertPure(approval) {
  const like = approval.signupReactionDecision({
    event: 'reaction.added',
    reactionType: 'like',
    onAsk: true,
    status: 'pending',
    proposedSessionId: 'sat-9',
    openSessionCount: 1,
  });
  if (like.action !== 'consent' || like.sessionId !== 'sat-9') {
    throw new Error(`tapback yes: ${JSON.stringify(like)}`);
  }
  const other = approval.signupReactionDecision({
    event: 'reaction.added',
    reactionType: 'love',
    onAsk: false,
    status: 'pending',
    proposedSessionId: 'sat-9',
    openSessionCount: 1,
  });
  if (other.action !== 'ignore') throw new Error('a tapback on another message must be ignored');
  const sessions = [
    { id: 'tue', label: 'Tue', startsAt: '', endsAt: '', full: false, priceCents: 8500 },
    { id: 'thu', label: 'Thu', startsAt: '', endsAt: '', full: false, priceCents: 8500 },
  ];
  const picked = approval.soleOpenSessionIndex('2', sessions);
  if (picked?.id !== 'thu') throw new Error('a sole 2 must pick the second session');
  if (approval.soleOpenSessionIndex('2 maybe', sessions) !== null) {
    throw new Error('a hedge around a number is not a pick');
  }
}

function requestCanonical(writer, skill, lane, userMessage) {
  return JSON.stringify({
    model: lane.model,
    system: skill.instructions,
    userMessage,
    toolName: writer.SIGNUP_APPROVAL_ASK_TOOL,
    toolSchema: writer.SIGNUP_APPROVAL_ASK_TOOL_SCHEMA,
    lane,
  });
}

function formatBubbles(draft) {
  if (!draft?.bubbles) return '(no bubbles)';
  return draft.bubbles.map((bubble, i) => `[${i + 1}] ${bubble}`).join(' / ');
}

const writer = await importTs(join(REPO_ROOT, 'apps', 'web', 'lib', 'signup', 'approval-ask.ts'));
const approval = await importTs(join(REPO_ROOT, 'apps', 'web', 'lib', 'signup', 'approval.ts'));
const { loadSkill } = await importTs(join(REPO_ROOT, 'packages', 'agent', 'src', 'skill.ts'));
const { pickLane } = await importTs(join(REPO_ROOT, 'packages', 'agent', 'src', 'model.ts'));

assertPure(approval);

const skill = await loadSkill(join(REPO_ROOT, 'packages', 'agent', 'skills', 'signup-approval-ask.md'));
const lane = pickLane(skill.meta.task);
const getClient = lazyAnthropic('signup-approval');
const cost = makeCost();
const needs = [];
let failed = 0;

console.info(
  `signup-approval | mode=${cachedOnly ? 'cached-only' : dry ? 'dry' : 'live'} | writer=${lane.model} | cases=${CASES.length}`,
);

for (const item of CASES) {
  let violation = null;
  let draft = null;
  let miss = false;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const userMessage = writer.signupApprovalAskUserMessage(item.facts, violation);
    const tag = `signup-approval:${item.id}${violation ? ':retry' : ''}`;
    if (cachedOnly) {
      const key = cacheKey(tag, requestCanonical(writer, skill, lane, userMessage));
      const cached = await cacheGet(key);
      if (!cached) {
        miss = true;
        needs.push(item.id);
        console.info(`NEEDS_LIVE_RERECORD ${tag}`);
        break;
      }
      draft = cached.value;
    } else {
      const call = await cachedToolCall({
        tag,
        lane,
        system: skill.instructions,
        userMessage,
        toolName: writer.SIGNUP_APPROVAL_ASK_TOOL,
        toolDescription: TOOL_DESCRIPTION,
        toolSchema: writer.SIGNUP_APPROVAL_ASK_TOOL_SCHEMA,
        maxTokens: writer.SIGNUP_APPROVAL_ASK_MAX_TOKENS,
        cachedOnly: false,
        getClient,
        cost,
      });
      draft = call.value;
      if (call.dry) break;
    }
    const violations = writer.signupApprovalAskViolations(draft, item.facts);
    if (violations.length === 0) {
      violation = null;
      break;
    }
    violation = violations.join('; ');
  }
  if (miss) continue;
  if (dry) continue;
  if (violation) {
    failed += 1;
    console.error(`FAIL signup-approval:${item.id} ${violation}`);
    console.error(`  ${formatBubbles(draft)}`);
  } else {
    console.info(`ok signup-approval:${item.id}`);
    console.info(`  ${formatBubbles(draft)}`);
  }
}

if (dry) {
  console.info(dryReportLine('signup-approval'));
  process.exit(0);
}
if (!cachedOnly) {
  console.info(
    `live API calls this run: ${cost.liveCalls} | estimated cost: $${totalUsd(cost).toFixed(4)} USD`,
  );
}
if (failed > 0) process.exit(1);
console.info(
  needs.length === 0
    ? 'signup approval eval: cached cases passed'
    : `signup approval eval: ${needs.length} case(s) need a live re-record`,
);
