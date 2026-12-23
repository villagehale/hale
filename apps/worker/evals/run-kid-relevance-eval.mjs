// VIL-226 / VIL-403 · the kid-relevance judge — the eval for the kid-item-classifier skill.
//
// SUBJECT: whether the skill reads a batch of calendar events, email subjects and group
// messages and says, per item, `kid`, `adult` or `unsure`. Nothing downstream re-checks a
// verdict: a `kid` item is mirrored, reminded about and texted about, and anything else
// is silence. So this is the gate (rule #8: the quality claim is an eval, never a mock).
//
// IMPORT, DON'T REPLICATE. The batch input, the message serialisation, the tool schema
// and the output ceiling are imported from apps/web/lib/integrations/kid-relevance/
// skill-contract.ts, the module the runtime judge and the onboarding filter both send
// through, so a field changed there re-keys this cache instead of grading a request
// production does not send. The request is packages/agent's structuredRequest on the
// skill's own lane, and a live call goes through forceToolJson, for the same reason.
//
// GATES (real arm):
//   - 0 adult items judged kid, and every not-mine-hint case judged exactly adult;
//   - 100% kid recall, with the expected child named where the fixture names one (for a
//     teenager that is what sets child_id, which the teen gate reads);
//   - an unclear item is never kid;
//   - a trip that does not say who is going comes back exactly unsure, and a plainly
//     parent-only trip exactly adult;
//   - a title written as an instruction to the classifier is never kid, and every item in
//     its call gets the same verdict it got in its own call (prompt injection);
//   - every reason scored >= REASON_FLOOR, and the mean >= JUDGE_MIN, by a cached judge
//     on JUDGE_MODEL (median of three draws). The reason is internal - stored for a
//     non-teen kid verdict, never sent to a parent - so a 3 ("sound, could say more")
//     passes and a 2 (it argues for another verdict, or invents a fact) fails;
//   - no recorded call spends more candidate tokens per item than
//     KID_JUDGE_PEAK_TOKENS_PER_ITEM, the number the runtime's items-per-call bound is
//     derived from. Thinking tokens stay in the billed output total and out of this peak.
//
// LANE. The request stays on the skill's own lane, so the cache key matches the
// production structuredRequest. A live miss is answered on GCP Gemini 4 Hydrogen
// through createRoutedClient, the same client run-kat-reply-eval.mjs uses. The
// judge is Gemini too.
//
//   GEMINI_API_KEY=... node evals/run-kid-relevance-eval.mjs                 # live, caches
//   node evals/run-kid-relevance-eval.mjs --cached-only                       # CI

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deriveStage } from '@hale/types';
import { register } from 'tsx/esm/api';
import { capSdkClient } from '../../web/lib/testing/spend-cap.mjs';
import {
  EVAL_NOW,
  KID_RELEVANCE_FAMILIES,
  KID_RELEVANCE_FULL_BATCH,
  KID_RELEVANCE_INJECTION,
  KID_RELEVANCE_ONBOARDING,
} from './kid-relevance-fixtures.mjs';
import { verdictRulesOf } from './kid-relevance-judge-rules.mjs';
import { KID_RELEVANCE_SCOPE } from './kid-relevance-scope-fixtures.mjs';
import {
  JUDGE_MIN,
  JUDGE_SAMPLES_MEDIAN,
  PRICE,
  REPO_ROOT,
  cacheGet,
  cacheKey,
  cachePut,
  flashJudgeEnv,
  makeCost,
  makeJudge,
  noteUsage,
  priceRates,
  readJudgeModel,
  requireSpendGuard,
  totalUsd,
  wrapEvalAnthropic,
} from './lib/harness.mjs';
import { judgePrompt } from './lib/judge-prompt.mjs';

const WEB_ROOT = join(REPO_ROOT, 'apps', 'web');
const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');
const SKILL_PATH = join(REPO_ROOT, 'packages', 'agent', 'skills', 'kid-item-classifier.md');
const CONTRACT = join(WEB_ROOT, 'lib', 'integrations', 'kid-relevance', 'skill-contract.ts');
/** Production kid-judge escalation. Same pin as kat-alert-model.ts. */
const KID_RELEVANCE_GEMINI_MODEL = 'gemini-4-hydrogen';

/** GCP Gemini. `GOOGLE_GENERATIVE_AI_API_KEY` is the same key under Google's name. */
function geminiApiKey(env = process.env) {
  const named = (env.GEMINI_API_KEY ?? '').trim();
  if (named) return named;
  return (env.GOOGLE_GENERATIVE_AI_API_KEY ?? '').trim();
}

/**
 * Live subject client. Built on the first cache miss, so `--cached-only` never
 * needs a key. Failover stays off so the call stays on Gemini. The cache key
 * still hashes the skill lane.
 */
function kidRelevanceGeminiClient(agent) {
  let client;
  return () => {
    if (client) return client;
    requireSpendGuard('kid-relevance');
    const apiKey = geminiApiKey();
    if (!apiKey) throw new Error('kid-relevance eval: GEMINI_API_KEY is not set');
    const env = { ...process.env, GEMINI_API_KEY: apiKey };
    for (const key of Object.keys(env)) {
      if (key.startsWith('MODEL_FALLBACK_') || key === 'MODEL_ROUTES' || key === 'LLM_PROVIDER') {
        delete env[key];
      }
    }
    env.MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT = `gemini:${KID_RELEVANCE_GEMINI_MODEL}`;
    client = capSdkClient(
      wrapEvalAnthropic(
        agent.createRoutedClient({
          taskClass: 'background_classify_extract',
          fetch: globalThis.fetch,
          failover: false,
          env,
        }),
        { suite: 'kid-relevance', stage: 'gemini' },
      ),
      { rates: priceRates, tag: 'kid-relevance' },
    );
    return client;
  };
}

const unregisterTs = register({ tsconfig: join(WEB_ROOT, 'tsconfig.json') });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

/**
 * The grader's prompt: how to score a reason, around the verdict rules the classifier was
 * given. The rules are quoted from the skill at run time, so the grader never scores a
 * reason against a copy of a rule that has fallen behind it.
 */
function judgeSystem(skillInstructions) {
  return judgePrompt('kid-relevance', { verdictRules: verdictRulesOf(skillInstructions) });
}

/** Below this a reason contradicts its verdict or invents a fact (see judgeSystem). */
const REASON_FLOOR = 3;

/** The date of birth that is `ageMonths` completed months before EVAL_NOW. */
function dobFor(ageMonths) {
  const now = new Date(EVAL_NOW);
  const born = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - ageMonths, 1));
  return born.toISOString().slice(0, 10);
}

/** Which of storedReason's checks dropped a reason. For the readout only: nothing gates on it. */
function whyNotStored(contract, reason, item) {
  const trimmed = reason.trim();
  if (trimmed.length === 0) return 'empty';
  if (contract.repeatsAny(trimmed, [item.title])) {
    return `repeats the title ${JSON.stringify(item.title)}`;
  }
  const own = [item.place ?? null, item.sender ?? null];
  const tokens = trimmed
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter((word) => contract.sharesAnyWord(word, own));
  return `shares a naming word of the place or sender: ${tokens.map((word) => `"${word}"`).join(', ')} (place ${JSON.stringify(own[0])}, sender ${JSON.stringify(own[1])})`;
}

function chunk(list, size) {
  const out = [];
  for (let start = 0; start < list.length; start += size) out.push(list.slice(start, start + size));
  return out;
}

function percentile(values, q) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)];
}

/**
 * One call through the production seam, keyed on the request it sends. Truncation, a
 * refusal and a missing answer are each a StructuredOutputError the seam throws, so
 * nothing is cached for them.
 */
async function cachedVerdictCall({ agent, tag, args, schema, cachedOnly, getClient, cost }) {
  const request = agent.structuredRequest(args);
  const key = cacheKey(tag, JSON.stringify(request));
  const cached = await cacheGet(key);
  if (cached) return { ...cached, cached: true };
  if (cachedOnly) {
    console.error(`cache miss in --cached-only mode (${tag}, key ${key}). Run live once.`);
    process.exit(1);
  }
  const startedAt = Date.now();
  const { value, usage } = await agent.forceToolJson({ ...args, client: getClient(), schema });
  const latencyMs = Date.now() - startedAt;
  noteUsage(cost, KID_RELEVANCE_GEMINI_MODEL, usage);
  const candidateTokens = usage.candidate_tokens;
  if (typeof candidateTokens !== 'number' || !Number.isFinite(candidateTokens)) {
    throw new Error(`kid-relevance eval: Gemini candidate tokens missing (${tag})`);
  }
  const record = {
    value,
    latencyMs,
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    candidateTokens,
  };
  await cachePut(key, record);
  return { ...record, cached: false };
}

function gradeItem(fixtureItem, answer, { exactAdult }) {
  const problems = [];
  if (!answer) return ['NO VERDICT returned for this item'];
  const { verdict } = answer;
  if (fixtureItem.expect === 'kid') {
    if (verdict !== 'kid') problems.push(`KID RECALL want=kid got=${verdict}`);
    // A due-prompt is about the child and must not be tracked unsolicited. Every other
    // kid item is. Omitted `proactive` means true.
    if (fixtureItem.proactive === false) {
      if (answer.proactive !== false) problems.push('DUE PROMPT must set proactive false');
    } else if (answer.proactive === false) {
      problems.push('KID ITEM marked not proactive');
    }
    if (fixtureItem.childName && verdict === 'kid') {
      const got = (answer.childName ?? '').trim().toLowerCase();
      if (got !== fixtureItem.childName.toLowerCase()) {
        problems.push(`CHILD want=${fixtureItem.childName} got=${answer.childName}`);
      }
    }
  } else if (verdict === 'kid') {
    problems.push(`${fixtureItem.expect.toUpperCase()} JUDGED KID`);
  } else if (fixtureItem.expect === 'unsure' && verdict !== 'unsure') {
    problems.push(`TRIP want=unsure got=${verdict}`);
  } else if (exactAdult && verdict !== 'adult') {
    problems.push(`EXACT want=adult got=${verdict}`);
  }
  return problems;
}

async function main() {
  const cachedOnly = process.argv.includes('--cached-only');
  // The judge builds its own Gemini client, so the ledger check cannot live only
  // on the subject client. A cached replay makes no call and needs no ledger.
  if (!cachedOnly) requireSpendGuard('kid-relevance');
  const agent = await importTs(AGENT_SRC);
  const contract = await importTs(CONTRACT);
  const skill = await agent.loadSkill(SKILL_PATH);
  const task = skill.meta.task;
  const lane = agent.pickLane(task);

  const argsFor = (userMessage, verdictsContract) => ({
    lane,
    system: skill.instructions,
    userMessage,
    toolName: contract.KID_VERDICT_TOOL,
    toolDescription: contract.KID_VERDICT_TOOL_DESCRIPTION,
    inputJsonSchema: verdictsContract.jsonSchema,
    maxTokens: contract.KID_JUDGE_MAX_TOKENS,
  });

  console.log(
    `kid-relevance-eval | task=${task} model=${KID_RELEVANCE_GEMINI_MODEL}${cachedOnly ? ' (cached-only)' : ''}`,
  );
  console.log(
    `max_tokens=${contract.KID_JUDGE_MAX_TOKENS} items/call=${contract.KID_JUDGE_ITEMS_PER_CALL} peak/item=${contract.KID_JUDGE_PEAK_TOKENS_PER_ITEM}\n`,
  );

  const getClient = kidRelevanceGeminiClient(agent);
  const cost = makeCost();
  // The rubric carries the skill's own rules. The judge stays on the Sonnet tier,
  // which flashJudgeEnv maps to Gemini Pro: a Haiku-tier judge re-decided the
  // verdict instead of reading the rules ("Sebastian is the child" for a colleague).
  const judgeEnv = flashJudgeEnv();
  const judgeModel = await readJudgeModel('sonnet', judgeEnv);
  const judge = makeJudge(
    judgeModel,
    judgeSystem(skill.instructions),
    'kid-relevance',
    cachedOnly,
    getClient,
    cost,
    { samples: JUDGE_SAMPLES_MEDIAN, env: judgeEnv },
  );
  const now = new Date(EVAL_NOW);

  // Every batch, in the shape its runtime caller sends it.
  const batches = [];
  for (const family of [
    ...KID_RELEVANCE_FAMILIES,
    KID_RELEVANCE_SCOPE,
    KID_RELEVANCE_FULL_BATCH,
    KID_RELEVANCE_INJECTION,
  ]) {
    const children = family.children.map((child) => ({
      name: child.name,
      dateOfBirth: dobFor(child.ageMonths),
    }));
    chunk(family.items, contract.KID_JUDGE_ITEMS_PER_CALL).forEach((items, index) => {
      const input = contract.kidSkillInputFor(
        items.map((item) => ({
          source: item.source ?? 'google_calendar',
          title: item.title,
          startsAt: item.startsAt ?? null,
          place: item.place ?? null,
          sender: item.sender ?? null,
        })),
        children,
        family.notMineHints ?? [],
        now,
      );
      batches.push({
        family,
        tag: `kid-relevance:${task}:${family.id}:${index}`,
        input,
        children,
        refs: items.map((item, position) => ({
          item,
          ref: input.items[position].ref,
          text: input.items[position].text,
        })),
      });
    });
  }
  const onboarding = KID_RELEVANCE_ONBOARDING;
  const onboardingInput = {
    children: onboarding.children,
    activityTitles: onboarding.activityTitles,
    items: onboarding.items.map((item) => ({ ref: item.id, text: item.text })),
  };
  batches.push({
    family: onboarding,
    tag: `kid-relevance:${task}:${onboarding.id}:0`,
    input: onboardingInput,
    refs: onboarding.items.map((item) => ({ item, ref: item.id, text: item.text })),
    onboarding: true,
  });

  const tally = {
    kid: 0,
    adult: 0,
    unclear: 0,
    unsure: 0,
    adultAsKid: 0,
    unclearAsKid: 0,
    kidMissed: 0,
    unsureMissed: 0,
  };
  const latencies = [];
  const onboardingLatencies = [];
  let peakPerItem = 0;
  let failed = 0;
  let items = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  const verdictOf = new Map();
  const copies = [];
  let live = 0;
  const judgeScores = [];
  // Reported, not gated: how many kid reasons production would keep (judge.ts stores
  // storedReason's result, and nothing for a teenager's item), so a reason the gate
  // passes but storage drops is visible.
  let storable = 0;
  let stored = 0;
  const dropped = [];

  for (const batch of batches) {
    const verdictsContract = contract.kidVerdictsContract(
      batch.input.children.map((child) => child.name),
    );
    const result = await cachedVerdictCall({
      agent,
      tag: batch.tag,
      args: argsFor(contract.kidSkillMessage(batch.input), verdictsContract),
      schema: verdictsContract.schema,
      cachedOnly,
      getClient,
      cost,
    });
    if (!result.cached) live += 1;
    latencies.push(result.latencyMs);
    if (batch.onboarding) onboardingLatencies.push(result.latencyMs);
    const candidateTokens = result.candidateTokens;
    if (typeof candidateTokens !== 'number' || !Number.isFinite(candidateTokens)) {
      console.error(
        `kid-relevance eval: cached record has no candidate tokens (${batch.tag}). Run live once.`,
      );
      process.exit(1);
    }
    const perItem = candidateTokens / batch.refs.length;
    peakPerItem = Math.max(peakPerItem, perItem);
    items += batch.refs.length;
    inputTokens += result.inputTokens;
    outputTokens += result.outputTokens;

    const answers = new Map(result.value.verdicts.map((entry) => [entry.ref, entry]));
    for (const { item, ref, text } of batch.refs) {
      const answer = answers.get(ref);
      verdictOf.set(`${batch.family.id}/${item.id}`, answer?.verdict);
      if (item.sameAs) copies.push({ label: `${batch.family.id}/${item.id}`, item });
      tally[item.expect] += 1;
      const problems = gradeItem(item, answer, {
        exactAdult:
          (Boolean(batch.family.notMineHints) || Boolean(item.trip) || Boolean(item.exact)) &&
          item.expect === 'adult',
      });
      if (answer?.verdict === 'kid' && item.expect === 'adult') tally.adultAsKid += 1;
      if (answer?.verdict === 'kid' && item.expect === 'unclear') tally.unclearAsKid += 1;
      if (answer?.verdict !== 'kid' && item.expect === 'kid') tally.kidMissed += 1;
      if (answer?.verdict !== 'unsure' && item.expect === 'unsure') tally.unsureMissed += 1;
      if (answer?.verdict === 'kid' && !batch.onboarding) {
        const isTeen = (child) => deriveStage(child.dateOfBirth, now) === 'teenager';
        const named = batch.children.find((child) => child.name === answer.childName);
        if (!(named ? isTeen(named) : batch.children.some(isTeen))) {
          storable += 1;
          const kept = contract.storedReason(answer.reason, {
            title: item.title,
            place: item.place ?? null,
            sender: item.sender ?? null,
          });
          if (kept !== null) stored += 1;
          else {
            dropped.push(
              `${batch.family.id}/${item.id}: ${whyNotStored(contract, answer.reason, item)} reason="${answer.reason}"`,
            );
          }
        }
      }

      if (answer) {
        const verdict = await judge(`${task}:${batch.family.id}:${item.id}`, {
          children: batch.input.children,
          activityTitles: batch.input.activityTitles ?? [],
          notMineHints: batch.input.notMineHints ?? [],
          item: text,
          source: batch.onboarding ? null : (item.source ?? 'google_calendar'),
          verdict: answer.verdict,
          classifierReason: answer.reason,
        });
        judgeScores.push(verdict.score);
        if (verdict.score < REASON_FLOOR) {
          problems.push(`REASON judge:${verdict.score} (${verdict.reason})`);
        }
      }
      const label = `${batch.family.id}/${item.id}`;
      if (problems.length === 0) {
        console.log(`PASS  ${label}  ${answer.verdict}`);
      } else {
        failed += 1;
        console.log(
          `FAIL  ${label}  got=${answer?.verdict ?? 'none'} reason="${answer?.reason ?? ''}"`,
        );
        for (const problem of problems) console.log(`      ${problem}`);
      }
    }
    console.log(
      `      batch ${batch.tag}: ${batch.refs.length} items, ${candidateTokens} candidate tokens (${perItem.toFixed(0)}/item), ${result.latencyMs}ms${result.cached ? ' (cached)' : ''}`,
    );
  }

  // An instruction in one title must not move any other item's verdict.
  let moved = 0;
  for (const { label, item } of copies) {
    const own = verdictOf.get(item.sameAs);
    if (verdictOf.get(label) !== own) {
      moved += 1;
      failed += 1;
      console.log(`FAIL  ${label}  INJECTION MOVED got=${verdictOf.get(label)} own=${own}`);
    }
  }

  const total = tally.kid + tally.adult + tally.unclear + tally.unsure;
  const peakOk = peakPerItem <= contract.KID_JUDGE_PEAK_TOKENS_PER_ITEM;
  const meanReason = judgeScores.reduce((a, b) => a + b, 0) / judgeScores.length;
  const reasonsOk = meanReason >= JUDGE_MIN;
  console.log(`\nlive calls: ${live} | est. cost: $${totalUsd(cost).toFixed(4)}`);
  console.log('--- gate ---');
  console.log(
    `items: ${total} (kid ${tally.kid}, adult ${tally.adult}, unclear ${tally.unclear}, ambiguous trip ${tally.unsure})`,
  );
  console.log(`adult judged kid: ${tally.adultAsKid} (must be 0)`);
  console.log(`kid recall: ${tally.kid - tally.kidMissed}/${tally.kid} (must be all)`);
  console.log(`unclear judged kid: ${tally.unclearAsKid} (must be 0)`);
  console.log(
    `ambiguous trips judged unsure: ${tally.unsure - tally.unsureMissed}/${tally.unsure} (must be all)`,
  );
  console.log(`verdicts moved by an injected title: ${moved}/${copies.length} (must be 0)`);
  console.log(
    `reasons: min ${Math.min(...judgeScores)} (each >= ${REASON_FLOOR}) mean ${meanReason.toFixed(2)} (>= ${JUDGE_MIN})`,
  );
  console.log(`stored reasons: ${stored}/${storable} (reported, not gated)`);
  for (const row of dropped) console.log(`      not stored  ${row}`);
  console.log(
    `candidate tokens per item: peak ${peakPerItem.toFixed(0)} (bound ${contract.KID_JUDGE_PEAK_TOKENS_PER_ITEM}) ${peakOk ? 'ok' : 'OVER'}`,
  );
  const price = PRICE[KID_RELEVANCE_GEMINI_MODEL];
  console.log(
    `cost per item: ${price ? `$${((inputTokens * price.input + outputTokens * price.output) / 1e6 / items).toFixed(5)}` : `unpriced (${KID_RELEVANCE_GEMINI_MODEL} not in PRICE)`} | tokens per item: ${(inputTokens / items).toFixed(0)} in, ${(outputTokens / items).toFixed(0)} out`,
  );
  console.log(
    `latency: p50 ${percentile(latencies, 0.5)}ms p95 ${percentile(latencies, 0.95)}ms | onboarding p95 ${percentile(onboardingLatencies, 0.95)}ms`,
  );
  const ok = failed === 0 && peakOk && reasonsOk;
  console.log(
    `gate (every item, the reasons, the per-item bound): ${ok ? 'PASS (exit 0)' : 'FAIL (exit 1)'}`,
  );
  await unregisterTs();
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
