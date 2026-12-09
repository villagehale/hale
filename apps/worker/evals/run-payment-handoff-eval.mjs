// Payment handoff copy and reply readings (hard rule #8: no LLM mocking).
//
// T1–T11 are situations for payment-handoff-notice. R1–R5 are situations for
// payment-handoff-reply. Cached-only. A miss on PAYMENT_HANDOFF_NEEDS_RERECORD is
// expected until a live run records it. A listed hit is stale.
//
//   HALE_MAX_USD=5 node evals/run-payment-handoff-eval.mjs
//   node evals/run-payment-handoff-eval.mjs --cached-only

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import { REPO_ROOT, cacheGet, cacheKey, installEvalSpendCap } from './lib/harness.mjs';
import { rerecordGate } from './lib/needs-rerecord.mjs';
import {
  PAYMENT_HANDOFF_FIXTURES,
  PAYMENT_HANDOFF_NEEDS_RERECORD,
} from './payment-handoff-fixtures.mjs';

const WEB_ROOT = join(REPO_ROOT, 'apps', 'web');
const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');

register({ tsconfig: join(WEB_ROOT, 'tsconfig.json') });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

function callKey(call) {
  return cacheKey(
    call.tag,
    JSON.stringify({
      model: call.lane.model,
      system: call.system,
      userMessage: call.userMessage,
      toolName: call.toolName,
      toolSchema: call.toolSchema,
      lane: call.lane,
    }),
  );
}

async function main() {
  const cachedOnly = process.argv.includes('--cached-only');
  installEvalSpendCap();
  if (!cachedOnly && !process.env.HALE_MAX_USD) process.env.HALE_MAX_USD = '5';

  const agent = await importTs(AGENT_SRC);
  const notice = await importTs(join(WEB_ROOT, 'lib/signup/payment-handoff/notice.ts'));
  const reply = await importTs(join(WEB_ROOT, 'lib/signup/payment-handoff/reply-read.ts'));
  const noticeSkill = await agent.loadSkill(
    join(REPO_ROOT, 'packages/agent/skills/payment-handoff-notice.md'),
  );
  const replySkill = await agent.loadSkill(
    join(REPO_ROOT, 'packages/agent/skills/payment-handoff-reply.md'),
  );
  const noticeLane = agent.pickLane(noticeSkill.meta.task);
  const replyLane = agent.pickLane(replySkill.meta.task);

  const pending = [];
  const stale = [];
  const unexpected = [];
  const awaiting = new Set(PAYMENT_HANDOFF_NEEDS_RERECORD);

  for (const fixture of PAYMENT_HANDOFF_FIXTURES) {
    const call =
      fixture.kind === 'notice'
        ? {
            tag: `payment-handoff-notice:${fixture.id}`,
            lane: noticeLane,
            system: noticeSkill.instructions,
            userMessage: notice.paymentNoticeUserMessage(fixture.facts, null),
            toolName: notice.PAYMENT_NOTICE_TOOL,
            toolSchema: notice.PAYMENT_NOTICE_TOOL_SCHEMA,
          }
        : {
            tag: `payment-handoff-reply:${fixture.id}`,
            lane: replyLane,
            system: replySkill.instructions,
            userMessage: reply.paymentReplyUserMessage(fixture),
            toolName: reply.PAYMENT_REPLY_TOOL,
            toolSchema: reply.PAYMENT_REPLY_TOOL_SCHEMA,
          };
    const key = callKey(call);
    const cached = await cacheGet(key);
    if (cachedOnly && awaiting.has(fixture.id)) {
      if (cached === undefined) {
        pending.push(fixture.id);
        console.info(`RERECORD  ${fixture.id}`);
      } else {
        stale.push(fixture.id);
        console.info(`STALE     ${fixture.id}`);
      }
      continue;
    }
    if (cached === undefined) {
      unexpected.push(fixture.id);
      continue;
    }
    if (fixture.kind === 'notice') {
      const text = typeof cached.value?.text === 'string' ? cached.value.text : '';
      const violations = notice.paymentNoticeViolations(text, fixture.facts);
      const bubbles = text.split('\n\n').map((bubble) => bubble.trim()).filter(Boolean);
      const long = bubbles.some((bubble) => bubble.length > 160);
      if (violations.length > 0 || long) unexpected.push(`${fixture.id}:shape`);
    } else {
      const verdict = cached.value?.verdict;
      if (verdict !== fixture.verdict) unexpected.push(`${fixture.id}:verdict`);
    }
  }

  const gate = rerecordGate({
    pending,
    stale,
    unexpected,
    listed: PAYMENT_HANDOFF_NEEDS_RERECORD,
    knownIds: PAYMENT_HANDOFF_FIXTURES.map((fixture) => fixture.id),
  });
  for (const line of gate.lines) console.info(line);
  process.exit(gate.ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
