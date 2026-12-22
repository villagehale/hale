// Signup login-save eval (hard rule #8: no LLM mocking).
//
// SUBJECT: packages/agent/skills/signup-login-save.md, called the way the runtime
// calls it (apps/web/lib/signup/login-save-reader.ts).
//
// Not named run-*.mjs: CI replays every run-*.mjs cached-only, and this suite has
// no recording yet. Re-record with a live key, then rename to run-signup-login-save-eval.mjs.
//
//   node evals/signup-login-save-eval.mjs --max-usd <cap>   # live, then caches
//   node evals/signup-login-save-eval.mjs --cached-only      # replay only
//   node evals/signup-login-save-eval.mjs --dry              # price, no client

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import {
  REPO_ROOT,
  cachedToolCall,
  dryReportLine,
  installEvalSpendCap,
  isDryRun,
  lazyAnthropic,
  makeCost,
  totalUsd,
} from './lib/harness.mjs';
import { SIGNUP_LOGIN_SAVE_FIXTURES } from './signup-login-save-fixtures.mjs';

const WEB_ROOT = join(REPO_ROOT, 'apps', 'web');
const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');
const SKILL = join(REPO_ROOT, 'packages', 'agent', 'skills', 'signup-login-save.md');
const READER_SRC = join(WEB_ROOT, 'lib', 'signup', 'login-save-reader.ts');

register({ tsconfig: join(WEB_ROOT, 'tsconfig.json') });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

async function main() {
  const cachedOnly = process.argv.includes('--cached-only');
  const dry = isDryRun();
  const agent = await importTs(AGENT_SRC);
  const reader = await importTs(READER_SRC);
  const skill = await agent.loadSkill(SKILL);
  const lane = agent.pickLane(skill.meta.task);

  installEvalSpendCap();
  const getClient = lazyAnthropic('signup-login-save');
  const cost = makeCost();
  const failures = [];
  for (const fixture of SIGNUP_LOGIN_SAVE_FIXTURES) {
    const call = await cachedToolCall({
      tag: `signup-login-save:${fixture.id}`,
      lane,
      system: skill.instructions,
      userMessage: reader.signupLoginSaveUserMessage({
        text: fixture.text,
        host: fixture.host,
        activityLabel: fixture.activityLabel,
      }),
      toolName: reader.SIGNUP_LOGIN_SAVE_TOOL,
      toolDescription: reader.SIGNUP_LOGIN_SAVE_TOOL_DESCRIPTION,
      toolSchema: reader.SIGNUP_LOGIN_SAVE_TOOL_SCHEMA,
      maxTokens: reader.SIGNUP_LOGIN_SAVE_MAX_TOKENS,
      cachedOnly,
      getClient,
      cost,
    });
    if (dry) continue;
    const parsed = reader.signupLoginSaveSchema.safeParse(call.value);
    const reading = parsed.success ? { save: parsed.data.save } : null;
    const ok = reading !== null && reading.save === fixture.expect.save;
    if (!ok) failures.push(fixture.id);
    console.info(
      `${ok ? 'PASS' : 'FAIL'}  ${fixture.id.padEnd(28)} ${JSON.stringify(reading)}${ok ? '' : ` wanted ${JSON.stringify(fixture.expect)}`}`,
    );
  }
  if (dry) {
    console.info(dryReportLine('signup-login-save'));
    return;
  }
  const failed = failures.length;
  console.info(
    `signup-login-save | model=${lane.model} | fixtures=${SIGNUP_LOGIN_SAVE_FIXTURES.length} | failures=${failed} | live calls: ${cost.liveCalls} | $${totalUsd(cost).toFixed(4)}`,
  );
  console.info(`suite login-save: ${failed === 0 ? 'PASS' : 'FAIL'} (${failed})`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('signup-login-save eval harness error:', err instanceof Error ? err.message : err);
  process.exit(2);
});
