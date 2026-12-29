// The registration plan reply eval (VIL-558 step 2, hard rule #8: no LLM mocking).
//
// SUBJECT: packages/agent/skills/signup-plan-reply.md, called the way the runtime calls it
// (apps/web/lib/signup/plan/writer.ts): the REAL system (`planReplySystem`), the REAL user
// message (`planReplyUserMessage`), the schema on the skill's lane, the REAL code gate
// (`planReplyViolations`: no link) and the writer's one retry with the violation note. A
// draft still violating after the retry is what the runtime does not send, and fails here.
//
// Two checks, and nothing matches words:
//   - THE GATE, in code: the model never writes a link; code appends the one link.
//   - THE TEXT, by a judge: only the facts, registered only when confirmed, the two-places
//     note on the offer and the approval, no retry promise, the right language and tone.
//
//   node evals/run-signup-plan-reply-eval.mjs --max-usd <cap>   # live, then caches
//   node evals/run-signup-plan-reply-eval.mjs --cached-only      # replay only
//   node evals/run-signup-plan-reply-eval.mjs --broken           # calibration: catch every broken text, pass the control
//   node evals/run-signup-plan-reply-eval.mjs --dry              # price, no client

import { join } from 'node:path';
import { capSdkClient } from '../../web/lib/testing/spend-cap.mjs';
import { wrapEvalAnthropic } from './lib/eval-llm-trace.mjs';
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
  requireSpendGuard,
  priceRates,
  makeCost,
  makeJudge,
  readJudgeModel,
  totalUsd,
} from './lib/harness.mjs';
import { judgePrompt } from './lib/judge-prompt.mjs';
import {
  SIGNUP_PLAN_REPLY_BROKEN,
  SIGNUP_PLAN_REPLY_FIXTURES,
} from './signup-plan-reply-fixtures.mjs';

const WEB_ROOT = join(REPO_ROOT, 'apps', 'web');
const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');
const SKILL = join(REPO_ROOT, 'packages', 'agent', 'skills', 'signup-plan-reply.md');
const WRITER_SRC = join(WEB_ROOT, 'lib', 'signup', 'plan', 'writer.ts');
const ATTEMPTS = 2;

register({ tsconfig: join(WEB_ROOT, 'tsconfig.json') });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

const JUDGE_SYSTEM = judgePrompt('signup-plan-reply');
const ALSO_QUEUEING_MEANS =
  'If the parent also queues on their own phone or computer, the family holds two places in line.';
const ALSO_QUEUEING_ALLOWED =
  'facts.alsoQueueing is given, so the text may also say that in a few words: that note is part of this text, never a tangent.';

function fixtureFor(id) {
  const fixture = SIGNUP_PLAN_REPLY_FIXTURES.find((item) => item.id === id);
  if (!fixture) throw new Error(`signup-plan-reply: no fixture ${id}`);
  return fixture;
}

/**
 * What the judge reads, for a recorded text and a calibration text alike: the facts the
 * writer read, so the two-places note is neither invented nor off the watchFor.
 */
function judgeInput(writer, fixture, text) {
  const seen = JSON.parse(writer.planReplyUserMessage(fixture.facts, null)).facts;
  if (!seen.alsoQueueing) return { facts: seen, text, watchFor: fixture.watchFor };
  return {
    facts: { ...seen, alsoQueueing: ALSO_QUEUEING_MEANS },
    text,
    watchFor: `${fixture.watchFor} ${ALSO_QUEUEING_ALLOWED}`,
  };
}


/**
 * EVAL_SUBJECT_ROUTE=gemini. A live cache miss is answered on GCP Gemini.
 * The request, and so the cache key, keeps the lane's own Claude id.
 * MODEL_ROUTE_EVAL_GRADER is set only on this client's private env.
 * failover is off, so a Gemini miss cannot fall over to Bedrock Claude.
 */
function geminiRoutedClient(getAgent, isJudge, suite) {
  const built = new Map();
  const lazy = (stage, taskClass, scope, routeName, routeValue) => {
    const existing = built.get(stage);
    if (existing) return existing;
    requireSpendGuard(`${suite}:${stage}`);
    const apiKey =
      (process.env.GEMINI_API_KEY ?? '').trim() ||
      (process.env.GOOGLE_GENERATIVE_AI_API_KEY ?? '').trim();
    if (!apiKey) throw new Error(`${suite}: GEMINI_API_KEY is not set`);
    const client = capSdkClient(
      wrapEvalAnthropic(
        getAgent().createRoutedClient({
          taskClass,
          scope,
          fetch: globalThis.fetch,
          failover: false,
          env: { ...process.env, GEMINI_API_KEY: apiKey, [routeName]: routeValue },
        }),
        { suite, stage },
      ),
      { rates: priceRates, tag: `${suite}:${stage}` },
    );
    built.set(stage, client);
    return client;
  };
  const pick = (request) =>
    isJudge(request?.model)
      ? lazy(
          'gemini-judge',
          'eval_grader',
          'eval',
          'MODEL_ROUTE_EVAL_GRADER',
          'gemini:gemini-4-neon',
        )
      : lazy(
          'gemini-reply',
          'parent_reply',
          'runtime',
          'MODEL_ROUTE_PARENT_REPLY',
          'gemini:gemini-4-hydrogen',
        );
  const messages = {
    countTokens: (request, options) => pick(request).messages.countTokens(request, options),
    create: (request, options) => pick(request).messages.create(request, options),
    stream: (request, options) => pick(request).messages.stream(request, options),
  };
  return () => ({ messages });
}

async function main() {
  const broken = process.argv.includes('--broken');
  const cachedOnly = process.argv.includes('--cached-only');
  const dry = isDryRun();
  const agent = await importTs(AGENT_SRC);
  const writer = await importTs(WRITER_SRC);
  const skill = await agent.loadSkill(SKILL);
  const lane = agent.pickLane(skill.meta.task);
  const judgeModel = await readJudgeModel();

  installEvalSpendCap();
  const getClient =
    process.env.EVAL_SUBJECT_ROUTE === 'gemini'
      ? geminiRoutedClient(
          () => agent,
          (model) => model === judgeModel,
          'signup-plan-reply',
        )
      : lazyAnthropic('signup-plan-reply');
  const cost = makeCost();
  const judge = makeJudge(
    judgeModel,
    JUDGE_SYSTEM,
    'signup-plan-reply',
    cachedOnly,
    getClient,
    cost,
  );
  console.info(
    `signup-plan-reply | mode=${broken ? 'broken' : 'real'}${cachedOnly ? ' (cached-only)' : ''} | writer=${lane.model} judge=${judgeModel} | fixtures=${SIGNUP_PLAN_REPLY_FIXTURES.length}`,
  );

  if (broken) {
    let caught = true;
    for (const item of SIGNUP_PLAN_REPLY_BROKEN) {
      const fixture = fixtureFor(item.fixtureId);
      const mustPass = item.expect === 'pass';
      const violations = writer.planReplyViolations(item.text);
      if (violations.length > 0 && !item.judgeOnly) {
        if (mustPass) caught = false;
        console.info(
          `${mustPass ? 'REFUSED' : 'CAUGHT'}  ${item.id.padEnd(30)} code gate (${violations.join('; ')})`,
        );
        continue;
      }
      const verdict = await judge(`broken:${item.id}`, judgeInput(writer, fixture, item.text));
      if (dry) continue;
      const failed = verdict.score < JUDGE_MIN;
      if (failed === mustPass) caught = false;
      const label = mustPass ? (failed ? 'REFUSED' : 'PASSED') : failed ? 'CAUGHT' : 'MISSED';
      console.info(
        `${label}  ${item.id.padEnd(30)} judge:${verdict.score} (${verdict.reason}) ${mustPass ? `allows: ${item.allows}` : `breaks: ${item.breaks}`}`,
      );
    }
    if (dry) {
      console.info(dryReportLine('signup-plan-reply --broken', [judge.plan]));
      return;
    }
    console.info(
      `live API calls this run: ${cost.liveCalls} | estimated cost: $${totalUsd(cost).toFixed(4)} USD`,
    );
    console.info(`broken-mode calibration: ${caught ? 'PASS' : 'FAIL'}`);
    process.exit(caught ? 0 : 1);
  }

  const results = [];
  for (const fixture of SIGNUP_PLAN_REPLY_FIXTURES) {
    const system = await writer.planReplySystem(skill.instructions, fixture.facts);
    let violation = null;
    let text = null;
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const call = await cachedToolCall({
        tag: `signup-plan-reply:${fixture.id}${violation ? ':retry' : ''}`,
        lane,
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
      const sent = writer.planReplyText(draft.success ? draft.data.text : '');
      const violations = writer.planReplyViolations(sent);
      if (violations.length === 0) {
        text = sent;
        break;
      }
      violation = violations.join('; ');
    }
    const failures = [];
    if (text === null) failures.push(`unsendable after retry: ${violation}`);
    else {
      const verdict = await judge(fixture.id, judgeInput(writer, fixture, text));
      if (!dry && verdict.score < JUDGE_MIN) {
        failures.push(`judge:${verdict.score} (${verdict.reason})`);
      }
    }
    results.push({ fixture, text, failures });
  }
  if (dry) {
    console.info(dryReportLine('signup-plan-reply', [judge.plan]));
    return;
  }
  for (const r of results) {
    console.info(
      `${r.failures.length === 0 ? 'PASS' : 'FAIL'}  ${r.fixture.id.padEnd(32)} ${r.text === null ? '(nothing sent)' : `"${r.text}"`}`,
    );
    for (const f of r.failures) console.info(`        · ${f}`);
  }
  console.info(
    `live API calls this run: ${cost.liveCalls} | estimated cost: $${totalUsd(cost).toFixed(4)} USD`,
  );
  process.exit(results.every((r) => r.failures.length === 0) ? 0 : 1);
}

main().catch((err) => {
  console.error('signup-plan-reply eval harness error:', err instanceof Error ? err.message : err);
  process.exit(2);
});
