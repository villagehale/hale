// Live family-screen eval. Not named run-*.mjs, so CI's cached sweep does not run it.
//
// The screening text is the capped plain-text body, the same string production hands
// the judge. Must-alert fixtures are `kid`. Lookalikes and noise are not. The model
// is Gemini 4 Carbon, the same pin as the kid-relevance eval, and it is not stubbed.
// Default spend cap is $5 (HALE_MAX_USD).
//
//   GEMINI_API_KEY=... node evals/gmail-family-screen-eval.mjs

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import { REPO_ROOT } from './lib/harness.mjs';
import { kidRelevanceGeminiClient } from './lib/kid-relevance-client.mjs';

const WEB_ROOT = join(REPO_ROOT, 'apps', 'web');
const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');
const SKILL_PATH = join(REPO_ROOT, 'packages', 'agent', 'skills', 'kid-item-classifier.md');
const CONTRACT = join(WEB_ROOT, 'lib', 'integrations', 'kid-relevance', 'skill-contract.ts');
const JUDGE_ROUTE = join(WEB_ROOT, 'lib', 'integrations', 'kid-relevance', 'judge-route.ts');
const FIXTURES = join(
  WEB_ROOT,
  'lib',
  'integrations',
  'kid-relevance',
  'family-screen-fixtures.ts',
);
const SCREEN = join(WEB_ROOT, 'lib', 'integrations', 'kid-relevance', 'screen-mail.ts');

const unregisterTs = register({ tsconfig: join(WEB_ROOT, 'tsconfig.json') });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

const NOW = new Date('2026-12-14T12:00:00.000Z');

function dobFor(ageMonths) {
  const born = new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth() - ageMonths, 1));
  return born.toISOString().slice(0, 10);
}

async function main() {
  if (!process.env.HALE_MAX_USD) process.env.HALE_MAX_USD = '5';
  const agent = await importTs(AGENT_SRC);
  const contract = await importTs(CONTRACT);
  const route = await importTs(JUDGE_ROUTE);
  const fixtures = await importTs(FIXTURES);
  const screen = await importTs(SCREEN);
  const skill = await agent.loadSkill(SKILL_PATH);
  const lane = { ...agent.pickLane(skill.meta.task), model: route.KID_RELEVANCE_MODEL };
  const getClient = kidRelevanceGeminiClient(agent, route.KID_RELEVANCE_MODEL);

  const items = fixtures.FAMILY_SCREEN_FIXTURES.map((fixture) => ({
    fixture,
    source: 'gmail',
    title: screen.screenMailText(fixture.body),
    startsAt: null,
    place: null,
    sender: fixture.sender,
  }));
  const children = fixtures.FAMILY_SCREEN_CHILDREN.map((child) => ({
    name: child.name,
    dateOfBirth: dobFor(child.ageMonths),
  }));
  const input = contract.kidSkillInputFor(items, children, [], NOW);
  for (const [index, item] of input.items.entries()) {
    const fixture = items[index].fixture;
    if (fixture.signal && !item.text.includes(fixture.signal)) {
      console.error(`${fixture.id}: screening text dropped the body signal`);
      process.exit(1);
    }
    if (fixture.signal && item.text.indexOf(fixture.signal) <= 500) {
      console.error(`${fixture.id}: signal is inside the old 500-character window`);
      process.exit(1);
    }
  }

  const verdictsContract = contract.kidVerdictsContract(input.children.map((child) => child.name));
  console.info(
    `gmail-family-screen | model=${lane.model} cap=$${process.env.HALE_MAX_USD} items=${input.items.length}`,
  );
  const { value } = await agent.forceToolJson({
    lane,
    system: skill.instructions,
    userMessage: contract.kidSkillMessage(input),
    toolName: contract.KID_VERDICT_TOOL,
    toolDescription: contract.KID_VERDICT_TOOL_DESCRIPTION,
    inputJsonSchema: verdictsContract.jsonSchema,
    maxTokens: contract.KID_JUDGE_MAX_TOKENS,
    client: getClient(),
    schema: verdictsContract.schema,
  });
  const byRef = new Map(value.verdicts.map((entry) => [entry.ref, entry]));
  let failed = 0;
  for (const [index, item] of input.items.entries()) {
    const fixture = items[index].fixture;
    const answer = byRef.get(item.ref);
    const verdict = answer?.verdict ?? 'missing';
    const ok = fixture.expect === 'alert' ? verdict === 'kid' : verdict !== 'kid';
    if (!ok) failed += 1;
    console.info(`${ok ? 'ok' : 'FAIL'} ${fixture.id} expect=${fixture.expect} got=${verdict}`);
  }
  console.info(`failed=${failed}`);
  unregisterTs();
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : 'gmail-family-screen failed');
  process.exit(1);
});
