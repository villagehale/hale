// Parent-text shape for a sign-up outcome (VIL-872).
//
// The same writer call as run-signup-outcome-reply-eval.mjs, so a recording made there
// replays here. This suite grades only the bubble shape: one fact per bubble, each
// bubble one or two lines, and the link in a bubble of its own. Honesty is the
// run-outcome suite. The runtime still sends a long draft; this gate is the eval.
//
//   node evals/run-signup-parent-text-eval.mjs --max-usd <cap>
//   node evals/run-signup-parent-text-eval.mjs --cached-only
//   node evals/run-signup-parent-text-eval.mjs --dry

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import {
  REPO_ROOT,
  cachedToolCall,
  dryReportLine,
  evalRunTag,
  installEvalSpendCap,
  isDryRun,
  lazyAnthropic,
  makeCost,
  totalUsd,
} from './lib/harness.mjs';
import {
  SIGNUP_OUTCOME_REPLY_FIXTURES,
  SIGNUP_OUTCOME_REPLY_NEEDS_RERECORD,
} from './signup-outcome-reply-fixtures.mjs';

const WEB_TSCONFIG = join(REPO_ROOT, 'apps', 'web', 'tsconfig.json');
const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');
const SKILL_PATH = join(REPO_ROOT, 'packages', 'agent', 'skills', 'signup-outcome-reply.md');
const WRITER_SRC = join(REPO_ROOT, 'apps', 'web', 'lib', 'signup', 'outcome-reply.ts');

register({ tsconfig: WEB_TSCONFIG });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

function writerCall(writer, skill, lane, fixture, violation) {
  return {
    lane,
    tag: evalRunTag(`signup-outcome-reply:${fixture.id}${violation ? ':retry' : ''}`),
    system: skill.instructions,
    userMessage: writer.signupOutcomeUserMessage(fixture.facts, violation),
    toolName: writer.SIGNUP_OUTCOME_TOOL,
    toolDescription: writer.SIGNUP_OUTCOME_TOOL_DESCRIPTION,
    toolSchema: writer.SIGNUP_OUTCOME_TOOL_SCHEMA,
    maxTokens: writer.SIGNUP_OUTCOME_MAX_TOKENS,
  };
}

async function main() {
  const cachedOnly = process.argv.includes('--cached-only');
  const dry = isDryRun();
  const agent = await importTs(AGENT_SRC);
  const writer = await importTs(WRITER_SRC);
  const skill = await agent.loadSkill(SKILL_PATH);
  const lane = agent.pickLane(skill.meta.task);

  installEvalSpendCap();
  const getClient = lazyAnthropic('signup-parent-text');
  const cost = makeCost();
  const failures = [];
  const awaiting = new Set(SIGNUP_OUTCOME_REPLY_NEEDS_RERECORD);
  for (const fixture of SIGNUP_OUTCOME_REPLY_FIXTURES) {
    if (cachedOnly && awaiting.has(fixture.id)) {
      console.info(`UNRECORDED  ${fixture.id}  live recording not committed yet`);
      continue;
    }
    let violation = null;
    let text = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const call = await cachedToolCall({
        ...writerCall(writer, skill, lane, fixture, violation),
        cachedOnly,
        getClient,
        cost,
      });
      if (dry) break;
      const draft = writer.signupOutcomeSchema.safeParse(call.value);
      const raw = draft.success ? draft.data.text : '';
      const violations = writer.signupOutcomeViolations(raw, fixture.facts);
      if (violations.length === 0) {
        text = writer.tidyOutcomeText(raw);
        break;
      }
      violation = violations.join('; ');
    }
    if (dry) continue;
    const problems =
      text === null
        ? [`unsendable after retry: ${violation}`]
        : writer.outcomeBubbleShape(text, fixture.facts.link ?? '');
    if (problems.length > 0) failures.push(fixture.id);
    console.info(
      `${problems.length === 0 ? 'PASS' : 'FAIL'}  ${fixture.id.padEnd(40)} ${problems.join('; ') || '1-2 line bubbles'}`,
    );
  }
  if (dry) {
    console.info(dryReportLine('signup-parent-text'));
    return;
  }
  const unrecorded = cachedOnly ? awaiting.size : 0;
  console.info(
    `signup-parent-text | fixtures=${SIGNUP_OUTCOME_REPLY_FIXTURES.length} | unrecorded=${unrecorded} | failures=${failures.length} | live calls: ${cost.liveCalls} | $${totalUsd(cost).toFixed(4)}`,
  );
  console.info(
    `suite parent-text: ${failures.length === 0 ? 'PASS' : 'FAIL'} (${failures.length} failed, ${unrecorded} awaiting a live recording)`,
  );
  if (failures.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error('signup-parent-text eval harness error:', err instanceof Error ? err.message : err);
  process.exit(2);
});
