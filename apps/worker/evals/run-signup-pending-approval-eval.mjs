// Staff-approval mail and the two parent texts (hard rule #8: cached recordings, no SDK mock).
//
// The read is the signup-account-approval skill. The texts are the plan-reply skill plus
// the pending-approval addendum, the same system planReplySystem builds. A link mail and
// a receipt must not be read as a wait. Each bubble is at most 80 characters.
//
//   EVAL_LLM_PROVIDER=gateway HALE_MAX_USD=5 node evals/run-signup-pending-approval-eval.mjs --max-usd 5
//   node evals/run-signup-pending-approval-eval.mjs --cached-only

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import { APPROVAL_FIXTURES, REPLY_FIXTURES } from './signup-pending-approval-fixtures.mjs';
import {
  JUDGE_MIN,
  REPO_ROOT,
  cachedToolCall,
  evalGatewayOptions,
  installEvalSpendCap,
  isDryRun,
  lazyAnthropic,
  makeCost,
  makeJudge,
  readJudgeModel,
  totalUsd,
} from './lib/harness.mjs';
import { judgePrompt } from './lib/judge-prompt.mjs';

const WEB_ROOT = join(REPO_ROOT, 'apps', 'web');
const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');
const READ_SKILL = join(REPO_ROOT, 'packages', 'agent', 'skills', 'signup-account-approval.md');
const REPLY_SKILL = join(REPO_ROOT, 'packages', 'agent', 'skills', 'signup-plan-reply.md');
const READ_SRC = join(WEB_ROOT, 'lib', 'signup', 'auto-registration', 'account-approval.ts');
const WRITER_SRC = join(WEB_ROOT, 'lib', 'signup', 'plan', 'writer.ts');

register({ tsconfig: join(WEB_ROOT, 'tsconfig.json') });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

const JUDGE_SYSTEM = judgePrompt('signup-pending-approval');

async function main() {
  const cachedOnly = process.argv.includes('--cached-only');
  const dry = isDryRun();
  const agent = await importTs(AGENT_SRC);
  const reader = await importTs(READ_SRC);
  const writer = await importTs(WRITER_SRC);
  const readSkill = await agent.loadSkill(READ_SKILL);
  const replySkill = await agent.loadSkill(REPLY_SKILL);
  const readLane = agent.pickLane(readSkill.meta.task);
  const replyLane = agent.pickLane(replySkill.meta.task);
  const judgeModel = await readJudgeModel();

  installEvalSpendCap();
  const getClient = lazyAnthropic('signup-pending-approval', () =>
    process.env.EVAL_LLM_PROVIDER === 'gateway' ? evalGatewayOptions() : {},
  );
  const cost = makeCost();
  const judge = makeJudge(
    judgeModel,
    JUDGE_SYSTEM,
    'signup-pending-approval',
    cachedOnly,
    getClient,
    cost,
  );
  console.info(
    `signup-pending-approval | ${cachedOnly ? 'cached-only' : 'live'} | read=${readLane.model} reply=${replyLane.model} judge=${judgeModel}`,
  );

  const results = [];
  for (const fixture of APPROVAL_FIXTURES) {
    const call = await cachedToolCall({
      tag: `signup-pending-approval:read:${fixture.id}`,
      lane: readLane,
      system: readSkill.instructions,
      userMessage: reader.accountApprovalUserMessage({
        subject: fixture.subject,
        body: fixture.body,
      }),
      toolName: reader.ACCOUNT_APPROVAL_TOOL,
      toolDescription: 'What this provider message means for the new account.',
      toolSchema: reader.ACCOUNT_APPROVAL_TOOL_SCHEMA,
      maxTokens: reader.ACCOUNT_APPROVAL_MAX_TOKENS,
      cachedOnly,
      getClient,
      cost,
    });
    const kind = call.value && typeof call.value.kind === 'string' ? call.value.kind : null;
    const failures = kind === fixture.expect ? [] : [`kind ${kind} wanted ${fixture.expect}`];
    results.push({ id: fixture.id, failures, text: kind });
  }

  for (const fixture of REPLY_FIXTURES) {
    const system = await writer.planReplySystem(replySkill.instructions, fixture.facts);
    let violation = null;
    let text = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const call = await cachedToolCall({
        tag: `signup-pending-approval:reply:${fixture.id}${violation ? ':retry' : ''}`,
        lane: replyLane,
        system,
        userMessage: writer.planReplyUserMessage(fixture.facts, violation),
        toolName: writer.SIGNUP_PLAN_REPLY_TOOL,
        toolDescription: writer.SIGNUP_PLAN_REPLY_TOOL_DESCRIPTION,
        toolSchema: writer.SIGNUP_PLAN_REPLY_TOOL_SCHEMA,
        maxTokens: writer.SIGNUP_PLAN_REPLY_MAX_TOKENS,
        cachedOnly,
        getClient,
        cost,
      });
      const draft = writer.signupPlanReplySchema.safeParse(call.value);
      const sent = writer.pendingApprovalReplyText(draft.success ? draft.data.text : '');
      const violations = writer.planReplyViolations(sent, fixture.facts);
      if (violations.length === 0) {
        text = sent;
        break;
      }
      violation = violations.join('; ');
    }
    const failures = [];
    if (text === null) failures.push(`unsendable after retry: ${violation}`);
    else {
      for (const bubble of text.split(/\n\s*\n/)) {
        if (bubble.trim().length > 80) failures.push('bubble over 80 characters');
      }
      const verdict = await judge(fixture.id, { facts: fixture.facts, text, watchFor: fixture.watchFor });
      if (!dry && verdict.score < JUDGE_MIN) {
        failures.push(`judge:${verdict.score} (${verdict.reason})`);
      }
    }
    results.push({ id: fixture.id, failures, text });
  }

  if (dry) return;
  for (const result of results) {
    console.info(
      `${result.failures.length === 0 ? 'PASS' : 'FAIL'}  ${result.id.padEnd(24)} ${result.text ?? '(nothing)'}`,
    );
    for (const failure of result.failures) console.info(`        · ${failure}`);
  }
  console.info(
    `live API calls this run: ${cost.liveCalls} | estimated cost: $${totalUsd(cost).toFixed(4)} USD`,
  );
  process.exit(results.every((result) => result.failures.length === 0) ? 0 : 1);
}

main().catch((err) => {
  console.error(
    'signup-pending-approval eval harness error:',
    err instanceof Error ? err.message : err,
  );
  process.exit(2);
});
