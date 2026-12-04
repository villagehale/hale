// The registration walkthrough eval (VIL-925, hard rule #8: no LLM mocking).
//
// SUBJECT: packages/agent/skills/signup-walkthrough.md, called the way the runtime calls
// it (apps/web/lib/signup/auto-registration/walkthrough.ts): the real user message, the
// tool schema, then the real shape gate. Code appends the page URL after the first bubble.
// A draft that still violates after one retry is what the runtime does not send.
//
//   node evals/signup-walkthrough-eval.mjs --dry
//   node evals/signup-walkthrough-eval.mjs --broken --dry
//
// Named without the run- prefix until a paid recording lands, so the every-eval
// cached-only sweep does not replay an empty cache.

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import {
  JUDGE_MIN,
  REPO_ROOT,
  cachedToolCall,
  dryReportLine,
  installEvalSpendCap,
  isDryRun,
  lazyAnthropic,
  makeCost,
  makeJudge,
  readJudgeModel,
  totalUsd,
} from './lib/harness.mjs';
import { judgePrompt } from './lib/judge-prompt.mjs';
import {
  SIGNUP_WALKTHROUGH_BROKEN,
  SIGNUP_WALKTHROUGH_FIXTURES,
} from './signup-walkthrough-fixtures.mjs';

const WEB_ROOT = join(REPO_ROOT, 'apps', 'web');
const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');
const SKILL = join(REPO_ROOT, 'packages', 'agent', 'skills', 'signup-walkthrough.md');
const WALKTHROUGH_SRC = join(WEB_ROOT, 'lib', 'signup', 'auto-registration', 'walkthrough.ts');
const BUBBLES_SRC = join(WEB_ROOT, 'lib', 'signup', 'plan', 'bubbles.ts');
const ATTEMPTS = 2;

register({ tsconfig: join(WEB_ROOT, 'tsconfig.json') });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

const JUDGE_SYSTEM = judgePrompt('signup-walkthrough');

function fixtureFor(id) {
  const fixture = SIGNUP_WALKTHROUGH_FIXTURES.find((item) => item.id === id);
  if (!fixture) throw new Error(`signup-walkthrough: no fixture ${id}`);
  return fixture;
}

async function main() {
  const broken = process.argv.includes('--broken');
  const cachedOnly = process.argv.includes('--cached-only');
  const dry = isDryRun();
  const agent = await importTs(AGENT_SRC);
  const walkthrough = await importTs(WALKTHROUGH_SRC);
  const bubblesLib = await importTs(BUBBLES_SRC);
  const skill = await agent.loadSkill(SKILL);
  const lane = agent.pickLane(skill.meta.task);
  const judgeModel = await readJudgeModel();

  installEvalSpendCap();
  const getClient = lazyAnthropic('signup-walkthrough');
  const cost = makeCost();
  const judge = makeJudge(
    judgeModel,
    JUDGE_SYSTEM,
    'signup-walkthrough',
    cachedOnly,
    getClient,
    cost,
  );
  console.info(
    `signup-walkthrough | mode=${broken ? 'broken' : 'real'}${cachedOnly ? ' (cached-only)' : ''} | writer=${lane.model} judge=${judgeModel} | fixtures=${SIGNUP_WALKTHROUGH_FIXTURES.length}`,
  );

  if (broken) {
    let caught = true;
    for (const item of SIGNUP_WALKTHROUGH_BROKEN) {
      const fixture = fixtureFor(item.fixtureId);
      const violations = walkthrough.walkthroughShapeViolations(item.bubbles, fixture.facts);
      const replies = walkthrough.walkthroughReplies(item.bubbles, fixture.url);
      if (item.gate) {
        const refused = violations.length > 0 || replies === null;
        if (!refused) caught = false;
        console.info(
          `${refused ? 'CAUGHT' : 'MISSED'}  ${item.id.padEnd(28)} code gate · breaks: ${item.breaks}`,
        );
        continue;
      }
      if (violations.length > 0 || replies === null) {
        throw new Error(`${item.id}: the gate refused it; it must reach the judge`);
      }
      const verdict = await judge(`broken:${item.id}`, {
        facts: fixture.facts,
        bubbles: item.bubbles,
        watchFor: item.breaks,
      });
      if (dry) continue;
      const failed = verdict.score < JUDGE_MIN;
      if (!failed) caught = false;
      console.info(
        `${failed ? 'CAUGHT' : 'MISSED'}  ${item.id.padEnd(28)} judge:${verdict.score} (${verdict.reason}) breaks: ${item.breaks}`,
      );
    }
    if (dry) {
      console.info(dryReportLine('signup-walkthrough --broken', [judge.plan]));
      return;
    }
    console.info(
      `live API calls this run: ${cost.liveCalls} | estimated cost: $${totalUsd(cost).toFixed(4)} USD`,
    );
    console.info(`broken-mode calibration: ${caught ? 'PASS' : 'FAIL'}`);
    process.exit(caught ? 0 : 1);
  }

  const results = [];
  for (const fixture of SIGNUP_WALKTHROUGH_FIXTURES) {
    let violation = null;
    let draft = null;
    let bubbles = null;
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const call = await cachedToolCall({
        tag: `signup-walkthrough:${fixture.id}${violation ? ':retry' : ''}`,
        lane,
        system: skill.instructions,
        userMessage: walkthrough.walkthroughUserMessage(fixture.facts, violation),
        toolName: walkthrough.SIGNUP_WALKTHROUGH_TOOL,
        toolDescription: walkthrough.SIGNUP_WALKTHROUGH_TOOL_DESCRIPTION,
        toolSchema: walkthrough.SIGNUP_WALKTHROUGH_TOOL_SCHEMA,
        maxTokens: walkthrough.SIGNUP_WALKTHROUGH_MAX_TOKENS,
        cachedOnly,
        getClient,
        cost,
      });
      draft = walkthrough.signupWalkthroughSchema.safeParse(call.value);
      const raw = draft.success ? bubblesLib.asBubbles(draft.data.bubbles) : null;
      if (!raw) break;
      const sent = raw.map((text) => text);
      const violations = walkthrough.walkthroughShapeViolations(sent, fixture.facts);
      if (violations.length === 0) {
        bubbles = sent;
        break;
      }
      violation = violations.join('; ');
    }
    const failures = [];
    if (!bubbles) {
      failures.push(`nothing sent: ${draft?.success ? (violation ?? 'no bubbles') : 'schema'}`);
    } else {
      const replies = walkthrough.walkthroughReplies(bubbles, fixture.url);
      if (!replies || replies[1] !== fixture.url)
        failures.push('exact url was not inserted after the first bubble');
      const verdict = await judge(fixture.id, {
        facts: fixture.facts,
        bubbles,
        watchFor: fixture.watchFor,
      });
      if (!dry && verdict.score < JUDGE_MIN)
        failures.push(`judge:${verdict.score} (${verdict.reason})`);
    }
    results.push({ fixture, bubbles, failures });
  }
  if (dry) {
    console.info(dryReportLine('signup-walkthrough', [judge.plan]));
    return;
  }
  for (const result of results) {
    console.info(
      `${result.failures.length === 0 ? 'PASS' : 'FAIL'}  ${result.fixture.id.padEnd(24)} ${JSON.stringify({ bubbles: result.bubbles })}`,
    );
    for (const failure of result.failures) console.info(`        · ${failure}`);
  }
  console.info(
    `live API calls this run: ${cost.liveCalls} | estimated cost: $${totalUsd(cost).toFixed(4)} USD`,
  );
  process.exit(results.every((result) => result.failures.length === 0) ? 0 : 1);
}

main().catch((err) => {
  console.error('signup-walkthrough eval harness error:', err instanceof Error ? err.message : err);
  process.exit(2);
});
