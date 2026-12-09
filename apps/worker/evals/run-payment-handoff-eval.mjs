// Payment handoff copy and reply readings (hard rule #8: no LLM mocking).
//
// T1–T11 are SPEC §4 situations for payment-handoff-notice. T4 sends no text.
// R1–R5 are reply readings. The spec sentences are not templates. A judge scores
// the parent text. Bubbles of 80 characters or fewer are a code gate.
//
//   EVAL_LLM_PROVIDER=gateway HALE_MAX_USD=5 node evals/run-payment-handoff-eval.mjs
//   node evals/run-payment-handoff-eval.mjs --cached-only

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import {
  JUDGE_MIN,
  REPO_ROOT,
  cacheGet,
  cacheKey,
  cachedToolCall,
  evalGatewayOptions,
  evalRunTag,
  installEvalSpendCap,
  lazyAnthropic,
  makeCost,
  makeJudge,
  readJudgeModel,
  totalUsd,
} from './lib/harness.mjs';
import { judgePrompt } from './lib/judge-prompt.mjs';
import { rerecordGate } from './lib/needs-rerecord.mjs';
import {
  PAYMENT_HANDOFF_FIXTURES,
  PAYMENT_HANDOFF_NEEDS_RERECORD,
} from './payment-handoff-fixtures.mjs';

const WEB_ROOT = join(REPO_ROOT, 'apps', 'web');
const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');
const ATTEMPTS = 2;

register({ tsconfig: join(WEB_ROOT, 'tsconfig.json') });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

function writerKey(call) {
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

function noticeCall(notice, skill, lane, fixture, violation) {
  return {
    lane,
    tag: evalRunTag(`payment-handoff-notice:${fixture.id}${violation ? ':retry' : ''}`),
    system: skill.instructions,
    userMessage: notice.paymentNoticeUserMessage(fixture.facts, violation),
    toolName: notice.PAYMENT_NOTICE_TOOL,
    toolDescription: notice.PAYMENT_NOTICE_TOOL_DESCRIPTION,
    toolSchema: notice.PAYMENT_NOTICE_TOOL_SCHEMA,
    maxTokens: notice.PAYMENT_NOTICE_MAX_TOKENS,
  };
}

function replyCall(reply, skill, lane, fixture) {
  return {
    lane,
    tag: evalRunTag(`payment-handoff-reply:${fixture.id}`),
    system: skill.instructions,
    userMessage: reply.paymentReplyUserMessage(fixture),
    toolName: reply.PAYMENT_REPLY_TOOL,
    toolDescription: reply.PAYMENT_REPLY_TOOL_DESCRIPTION,
    toolSchema: reply.PAYMENT_REPLY_TOOL_SCHEMA,
    maxTokens: reply.PAYMENT_REPLY_MAX_TOKENS,
  };
}

async function main() {
  const cachedOnly = process.argv.includes('--cached-only');
  if (!cachedOnly && !process.env.HALE_MAX_USD) process.env.HALE_MAX_USD = '5';
  installEvalSpendCap();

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
  const judgeModel = await readJudgeModel();
  const getClient = lazyAnthropic('payment-handoff', () => evalGatewayOptions());
  const cost = makeCost();
  const judge = makeJudge(
    judgeModel,
    judgePrompt('payment-handoff'),
    'payment-handoff',
    cachedOnly,
    getClient,
    cost,
  );

  const pending = [];
  const stale = [];
  const unexpected = [];
  const awaiting = new Set(PAYMENT_HANDOFF_NEEDS_RERECORD);
  const results = [];

  for (const fixture of PAYMENT_HANDOFF_FIXTURES) {
    if (fixture.kind === 'silent') {
      const sends =
        notice.paymentMomentSends('expired_idle') || notice.paymentMomentSends('expired_retry');
      results.push({
        fixture,
        text: null,
        failures: sends ? ['the hold expiry still sends a text'] : [],
      });
      continue;
    }

    const first = fixture.kind === 'notice'
      ? noticeCall(notice, noticeSkill, noticeLane, fixture, null)
      : replyCall(reply, replySkill, replyLane, fixture);

    if (cachedOnly && awaiting.has(fixture.id)) {
      if ((await cacheGet(writerKey(first))) === undefined) {
        pending.push(fixture.id);
        console.info(`RERECORD  ${fixture.id}`);
      } else {
        stale.push(fixture.id);
        console.info(`STALE     ${fixture.id}`);
      }
      continue;
    }

    if (fixture.kind === 'reply') {
      if (cachedOnly && (await cacheGet(writerKey(first))) === undefined) {
        unexpected.push(fixture.id);
        continue;
      }
      const call = await cachedToolCall({ ...first, cachedOnly, getClient, cost });
      const parsed = reply.paymentReplySchema.safeParse(call.value);
      const reading = parsed.success ? reply.toPaymentReplyReading(parsed.data) : null;
      const failures = [];
      if (!reading || reading.verdict !== fixture.verdict) {
        failures.push(`verdict ${reading?.verdict ?? 'unreadable'}`);
      } else if (reading.verdict === 'unclear') {
        const question = reading.question ?? '';
        if (question.length > 80) failures.push('question over 80 characters');
        if (/\bfounding\b/i.test(question)) failures.push('founding');
        const verdict = await judge(`${fixture.id}:question`, {
          facts: { moment: 'unsure', link: null },
          text: question,
          watchFor: fixture.watchFor,
        });
        if (verdict.score < JUDGE_MIN) failures.push(`judge:${verdict.score} (${verdict.reason})`);
      }
      results.push({ fixture, text: reading?.question ?? reading?.verdict ?? null, failures });
      continue;
    }

    let violation = null;
    let text = null;
    let missed = false;
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const opts = noticeCall(notice, noticeSkill, noticeLane, fixture, violation);
      if (cachedOnly && (await cacheGet(writerKey(opts))) === undefined) {
        unexpected.push(`${fixture.id}${violation ? ' (retry)' : ''}`);
        missed = true;
        break;
      }
      const call = await cachedToolCall({ ...opts, cachedOnly, getClient, cost });
      const draft = notice.paymentNoticeSchema.safeParse(call.value);
      const raw = draft.success ? draft.data.text : '';
      const violations = notice.paymentNoticeViolations(raw, fixture.facts);
      if (violations.length === 0) {
        text = raw.trim();
        break;
      }
      violation = violations.join('; ');
    }
    if (missed) continue;
    const failures = [];
    if (text === null) failures.push(`unsendable after retry: ${violation}`);
    else {
      const verdict = await judge(fixture.id, {
        facts: fixture.facts,
        text,
        watchFor: fixture.watchFor,
      });
      if (verdict.score < JUDGE_MIN) failures.push(`judge:${verdict.score} (${verdict.reason})`);
    }
    results.push({ fixture, text, failures });
  }

  const passed = results.filter((result) => result.failures.length === 0);
  for (const result of results) {
    console.info(
      `${result.failures.length === 0 ? 'PASS' : 'FAIL'}  ${result.fixture.id.padEnd(6)} ${result.text ?? '(no text)'}`,
    );
    for (const failure of result.failures) console.info(`        · ${failure}`);
  }
  console.info(
    `live API calls this run: ${cost.liveCalls} | estimated cost: $${totalUsd(cost).toFixed(4)} USD`,
  );
  console.info(`passed ${passed.length} of ${results.length}`);
  const recorded = cachedOnly
    ? rerecordGate({
        pending,
        stale,
        unexpected,
        listed: PAYMENT_HANDOFF_NEEDS_RERECORD,
        knownIds: PAYMENT_HANDOFF_FIXTURES.map((fixture) => fixture.id),
      })
    : { ok: results.every((result) => result.failures.length === 0), lines: [] };
  for (const line of recorded.lines) console.info(line);
  process.exit(recorded.ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
