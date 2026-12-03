// The sign-up approval ask (VIL-927). Cached fixtures only in CI.
//
// A miss prints NEEDS_LIVE_RERECORD and does not call the model. A hit is graded
// by the same gate the runtime uses. Tapback and number cases are pure and do
// not need a recording.
//
//   node evals/run-signup-approval-eval.mjs --cached-only

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import { cacheGet, cacheKey } from './lib/harness.mjs';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const WEB_TSCONFIG = join(REPO_ROOT, 'apps', 'web', 'tsconfig.json');
register({ tsconfig: WEB_TSCONFIG });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

const cachedOnly = process.argv.includes('--cached-only');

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

const writer = await importTs(join(REPO_ROOT, 'apps', 'web', 'lib', 'signup', 'approval-ask.ts'));
const approval = await importTs(join(REPO_ROOT, 'apps', 'web', 'lib', 'signup', 'approval.ts'));
const { loadSkill } = await importTs(join(REPO_ROOT, 'packages', 'agent', 'src', 'skill.ts'));
const { pickLane } = await importTs(join(REPO_ROOT, 'packages', 'agent', 'src', 'model.ts'));

assertPure(approval);

const skill = await loadSkill(join(REPO_ROOT, 'packages', 'agent', 'skills', 'signup-approval-ask.md'));
const lane = pickLane(skill.meta.task);
const needs = [];
let failed = 0;

for (const item of CASES) {
  const userMessage = writer.signupApprovalAskUserMessage(item.facts, null);
  const canonical = JSON.stringify({
    model: lane.model,
    system: skill.instructions,
    userMessage,
    toolName: writer.SIGNUP_APPROVAL_ASK_TOOL,
    toolSchema: writer.SIGNUP_APPROVAL_ASK_TOOL_SCHEMA,
    lane,
  });
  const key = cacheKey(`signup-approval:${item.id}`, canonical);
  const cached = await cacheGet(key);
  if (!cached) {
    needs.push(item.id);
    console.log(`NEEDS_LIVE_RERECORD signup-approval:${item.id}`);
    continue;
  }
  const draft = cached.value;
  const violations = writer.signupApprovalAskViolations(draft, item.facts);
  if (violations.length > 0) {
    failed += 1;
    console.error(`FAIL signup-approval:${item.id} ${violations.join('; ')}`);
  } else {
    console.log(`ok signup-approval:${item.id}`);
  }
}

if (!cachedOnly) {
  console.log('live recording was not run; the cases above that missed stay NEEDS_LIVE_RERECORD');
}
if (failed > 0) process.exit(1);
console.log(
  needs.length === 0
    ? 'signup approval eval: cached cases passed'
    : `signup approval eval: ${needs.length} case(s) need a live re-record`,
);
