// Proactive decider, batch mode (PROACTIVE_BATCH_WRITER_ENABLED): the backlog fixtures in
// proactive-decider-batch-fixtures.mjs, graded on what the decider keeps and drops.
//
// SUBJECT: packages/agent/skills/proactive-decider.md plus proactive-decider-batch.md,
// built the way apps/web/lib/channel/proactive/decide.ts builds them with the flag on:
// the two skills as system, the snapshot (with each item's `what` and `queuedAt`) as the
// user message, and the batch tool schema from the runtime's own tools.ts.
//
// Recorded on Gemini (GCP credit), never direct Anthropic (Prod-only), capped by
// HALE_MAX_USD (default $5 per run):
//   GEMINI_API_KEY=... HALE_SPEND_LEDGER=/tmp/ledger.json node evals/run-proactive-decider-batch-eval.mjs
//   node evals/run-proactive-decider-batch-eval.mjs --cached-only    # CI: replay, zero API calls

import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tsImport } from 'tsx/esm/api';
import { createGeminiClient } from '../../../packages/agent/src/gemini-provider.mjs';
import { capSdkClient, installSpendCap, readLedger } from '../../web/lib/testing/spend-cap.mjs';
import {
  REPO_ROOT,
  cacheGet,
  cacheKey,
  cachePut,
  evalRunTag,
  makeCost,
  noteUsage,
  priceRates,
  requireSpendGuard,
  totalUsd,
} from './lib/harness.mjs';
import { PROACTIVE_DECIDER_BATCH_FIXTURES } from './proactive-decider-batch-fixtures.mjs';

const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');
const SKILLS = join(REPO_ROOT, 'packages', 'agent', 'skills');
const PROACTIVE = join(REPO_ROOT, 'apps', 'web', 'lib', 'channel', 'proactive');
const TOOLS_SRC = join(PROACTIVE, 'tools.ts');
const DATETIME_SRC = join(REPO_ROOT, 'apps', 'web', 'lib', 'format', 'datetime.ts');
const MODEL = 'gemini-4-hydrogen';
const DEFAULT_CAP_USD = 5;

export function gradeBatch(fixture, decision) {
  if (!decision) return ['answer did not parse'];
  const failures = [];
  const want = fixture.expect;
  const sent = new Set(decision.itemIds);
  const dropped = new Set(decision.dropItemIds ?? []);
  if (want.action && decision.action !== want.action) {
    failures.push(`action ${decision.action} !== ${want.action}`);
  }
  for (const id of want.includes ?? []) if (!sent.has(id)) failures.push(`missing item ${id}`);
  for (const id of want.excludes ?? []) if (sent.has(id)) failures.push(`sent ${id}`);
  for (const id of want.keeps ?? []) if (dropped.has(id)) failures.push(`dropped ${id}`);
  for (const id of want.drops ?? []) if (!dropped.has(id)) failures.push(`kept ${id}`);
  if (want.atMostOne) {
    const both = want.atMostOne.filter((id) => sent.has(id));
    if (both.length > 1) failures.push(`sent repeats ${both.join('|')}`);
  }
  if (want.dropsAtLeast) {
    const n = want.dropsAtLeast.of.filter((id) => dropped.has(id)).length;
    if (n < want.dropsAtLeast.n) {
      failures.push(
        `dropped ${n} of ${want.dropsAtLeast.of.join('|')}, want ${want.dropsAtLeast.n}`,
      );
    }
  }
  const offered = new Set(fixture.snapshot.candidates.map((item) => item.id));
  for (const id of [...sent, ...dropped]) {
    if (!offered.has(id)) failures.push(`invented item ${id}`);
  }
  return failures;
}

async function main() {
  const cachedOnly = process.argv.includes('--cached-only');
  if (!cachedOnly && !process.env.HALE_MAX_USD) process.env.HALE_MAX_USD = String(DEFAULT_CAP_USD);
  const cap = cachedOnly ? null : installSpendCap(process.argv);
  if (cap !== null) {
    console.info(
      `spend cap $${cap.toFixed(4)} | already spent $${readLedger().spentUsd.toFixed(4)}`,
    );
  }
  const agent = await tsImport(AGENT_SRC, import.meta.url);
  const tools = await tsImport(TOOLS_SRC, import.meta.url);
  const { formatSnapshotLocalNow } = await tsImport(DATETIME_SRC, import.meta.url);
  const base = await agent.loadSkill(join(SKILLS, 'proactive-decider.md'));
  const batch = await agent.loadSkill(join(SKILLS, 'proactive-decider-batch.md'));
  const system = `${base.instructions}\n\n${batch.instructions}`;
  let client;
  const getClient = () => {
    requireSpendGuard('proactive-decider-batch');
    client ??= capSdkClient(
      createGeminiClient({
        apiKey: process.env.GEMINI_API_KEY,
        model: MODEL,
        fetch: globalThis.fetch,
      }),
      { rates: priceRates, tag: 'proactive-decider-batch' },
    );
    return client;
  };
  const cost = makeCost();
  console.info(
    `proactive-decider-batch | ${cachedOnly ? 'cached-only' : 'live'} | model=${MODEL} | fixtures=${PROACTIVE_DECIDER_BATCH_FIXTURES.length}`,
  );
  let failed = 0;
  const misses = [];
  for (const fixture of PROACTIVE_DECIDER_BATCH_FIXTURES) {
    const { timeZone, now, ...rest } = fixture.snapshot;
    const userMessage = JSON.stringify({
      timeZone,
      now,
      localNow: formatSnapshotLocalNow(new Date(now), timeZone),
      ...rest,
    });
    const tag = evalRunTag(`proactive-decider-batch:${fixture.id}`);
    const request = {
      model: MODEL,
      max_tokens: tools.DECIDER_MAX_TOKENS,
      system,
      tools: [
        {
          name: tools.DECIDER_TOOL,
          description: 'Your one decision for this family right now.',
          input_schema: tools.DECIDER_TOOL_SCHEMA_BATCH,
        },
      ],
      tool_choice: { type: 'tool', name: tools.DECIDER_TOOL },
      messages: [{ role: 'user', content: userMessage }],
    };
    const key = cacheKey(tag, JSON.stringify(request));
    let value = (await cacheGet(key))?.value ?? null;
    if (value === null) {
      if (cachedOnly) {
        misses.push(`${fixture.id}  ${key}`);
        console.info(`MISS  ${fixture.id}`);
        continue;
      }
      const response = await getClient().messages.create(request);
      if (response.stop_reason === 'max_tokens')
        throw new Error(`${tag}: truncated, nothing cached`);
      const toolUse = response.content.find(
        (block) => block.type === 'tool_use' && block.name === tools.DECIDER_TOOL,
      );
      if (!toolUse) throw new Error(`${tag}: no ${tools.DECIDER_TOOL} tool call`);
      noteUsage(cost, MODEL, response.usage);
      await cachePut(key, { value: toolUse.input, stopReason: response.stop_reason });
      value = toolUse.input;
    }
    const decision = tools.parseDeciderDecision(value);
    const failures = gradeBatch(fixture, decision);
    if (failures.length > 0) failed += 1;
    console.info(
      `${failures.length === 0 ? 'PASS' : 'FAIL'}  ${fixture.id}  sent=[${decision?.itemIds.join(',')}] dropped=[${(decision?.dropItemIds ?? []).join(',')}]`,
    );
    for (const failure of failures) console.info(`        - ${failure}`);
  }
  if (misses.length > 0) {
    console.error(`cache miss in --cached-only mode; record live on Gemini:\n${misses.join('\n')}`);
    process.exit(1);
  }
  const total = PROACTIVE_DECIDER_BATCH_FIXTURES.length;
  console.info(
    `\n${total - failed}/${total} passed | live API calls: ${cost.liveCalls} | estimated cost: $${totalUsd(cost).toFixed(4)} USD`,
  );
  if (failed > 0) process.exit(1);
}

function runningAsScript() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (runningAsScript()) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
