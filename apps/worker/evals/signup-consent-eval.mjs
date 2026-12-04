// Signup consent eval (VIL-872, hard rule #8: no LLM mocking).
//
// SUBJECT: packages/agent/skills/signup-consent.md, called the way the runtime calls it
// (apps/web/lib/signup/consent-reader.ts): the real user message, the real tool schema,
// and `toSignupConsentReading`. Consent is the only reading that may fill a form, and
// only for this class, this child and this price. An unclear reading must carry one
// question. No judge, and no check of the question's words.
//
// No `run-` prefix until a live recording is committed, so CI does not replay an empty
// cache. Rename to run-signup-consent-eval.mjs in that same commit.
//
//   node evals/signup-consent-eval.mjs --max-usd <cap>   # live, then caches
//   node evals/signup-consent-eval.mjs --cached-only      # replay only
//   node evals/signup-consent-eval.mjs --dry              # price, no client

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
import { SIGNUP_CONSENT_FIXTURES } from './signup-consent-fixtures.mjs';

const WEB_ROOT = join(REPO_ROOT, 'apps', 'web');
const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');
const SKILL = join(REPO_ROOT, 'packages', 'agent', 'skills', 'signup-consent.md');
const READER_SRC = join(WEB_ROOT, 'lib', 'signup', 'consent-reader.ts');

register({ tsconfig: join(WEB_ROOT, 'tsconfig.json') });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

function matches(reading, expected) {
  if (Array.isArray(expected)) return expected.some((one) => matches(reading, one));
  if (expected === null) return reading === null;
  if (!reading || reading.verdict !== expected.verdict) return false;
  if (expected.verdict === 'unclear') {
    return typeof reading.question === 'string' && reading.question.trim().length > 0;
  }
  if (expected.verdict !== 'consent') return true;
  return expected.sessionId === undefined || reading.sessionId === expected.sessionId;
}

async function main() {
  const cachedOnly = process.argv.includes('--cached-only');
  const dry = isDryRun();
  const agent = await importTs(AGENT_SRC);
  const reader = await importTs(READER_SRC);
  const skill = await agent.loadSkill(SKILL);
  const lane = agent.pickLane(skill.meta.task);

  installEvalSpendCap();
  const getClient = lazyAnthropic('signup-consent');
  const cost = makeCost();
  const failures = [];
  for (const fixture of SIGNUP_CONSENT_FIXTURES) {
    const call = await cachedToolCall({
      tag: `signup-consent:${fixture.id}`,
      lane,
      system: skill.instructions,
      userMessage: reader.signupConsentUserMessage({
        text: fixture.text,
        offer: fixture.offer,
        childFirstName: fixture.childFirstName,
        priceCurrency: fixture.priceCurrency,
      }),
      toolName: reader.SIGNUP_CONSENT_TOOL,
      toolDescription: reader.SIGNUP_CONSENT_TOOL_DESCRIPTION,
      toolSchema: reader.SIGNUP_CONSENT_TOOL_SCHEMA,
      maxTokens: reader.SIGNUP_CONSENT_MAX_TOKENS,
      cachedOnly,
      getClient,
      cost,
    });
    if (dry) continue;
    const parsed = reader.signupConsentSchema.safeParse(call.value);
    const reading = parsed.success
      ? reader.toSignupConsentReading(parsed.data, fixture.offer)
      : null;
    const ok = matches(reading, fixture.expect);
    if (!ok) failures.push(fixture.id);
    console.info(
      `${ok ? 'PASS' : 'FAIL'}  ${fixture.id.padEnd(28)} ${JSON.stringify(reading)}${ok ? '' : ` wanted ${JSON.stringify(fixture.expect)}`}`,
    );
  }
  if (dry) {
    console.info(dryReportLine('signup-consent'));
    return;
  }
  const failed = failures.length;
  console.info(
    `signup-consent | model=${lane.model} | fixtures=${SIGNUP_CONSENT_FIXTURES.length} | failures=${failed} | live calls: ${cost.liveCalls} | $${totalUsd(cost).toFixed(4)}`,
  );
  console.info(`suite consent: ${failed === 0 ? 'PASS' : 'FAIL'} (${failed})`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('signup-consent eval harness error:', err instanceof Error ? err.message : err);
  process.exit(2);
});
