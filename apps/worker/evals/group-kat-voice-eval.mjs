// Group Kat voice. Two scenes: Jo and Sam landing a Saturday, and two families
// landing a Sunday morning. Judges score meaning 1-5. The shape (one or two
// short bubbles, no link) is checked in code.
//
// Not named run-*.mjs, so the required eval sweep does not pick it up until a
// live cache is committed. A cached-only miss must not fail that check.
//
//   node evals/group-kat-voice-eval.mjs --estimate
//   node evals/group-kat-voice-eval.mjs
//   node evals/group-kat-voice-eval.mjs --cached-only
//   node evals/group-kat-voice-eval.mjs --broken --cached-only

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import { GROUP_KAT_VOICE_FIXTURES } from './group-kat-voice-fixtures.mjs';
import {
  JUDGE_MIN,
  cachedToolCall,
  installEvalSpendCap,
  lazyAnthropic,
  makeCost,
  makeJudge,
  readJudgeModel,
  totalUsd,
} from './lib/harness.mjs';
import { judgePrompt } from './lib/judge-prompt.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..', '..');
const WEB_ROOT = join(REPO_ROOT, 'apps', 'web');
const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');
const SKILL_PATH = join(REPO_ROOT, 'packages', 'agent', 'skills', 'group-kat-voice.md');

register({ tsconfig: join(WEB_ROOT, 'tsconfig.json') });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

const MAX_TOKENS = 400;
const BUBBLE_MAX = 220;
const HAIKU_IN = 1;
const HAIKU_OUT = 5;
const OPUS_IN = 15;
const OPUS_OUT = 75;

const TOOL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    send: { type: 'boolean' },
    line: { type: 'string' },
  },
  required: ['send', 'line'],
};

function tokens(chars) {
  return Math.ceil(chars / 4);
}

function estimateWorstCase() {
  const skill = readFileSync(SKILL_PATH, 'utf8');
  let expected = 0;
  let worst = 0;
  for (const fixture of GROUP_KAT_VOICE_FIXTURES) {
    const user = JSON.stringify({ scene: fixture.scene, replyInTheGroup: true });
    const inputTokens = tokens(skill.length + user.length);
    expected += (inputTokens / 1e6) * HAIKU_IN + (120 / 1e6) * HAIKU_OUT;
    worst += (inputTokens / 1e6) * HAIKU_IN + (MAX_TOKENS / 1e6) * HAIKU_OUT;
    const judgeIn = tokens(800 + user.length + 260);
    expected += (judgeIn / 1e6) * OPUS_IN + (80 / 1e6) * OPUS_OUT;
    worst += (judgeIn / 1e6) * OPUS_IN + (200 / 1e6) * OPUS_OUT;
  }
  return { fixtures: GROUP_KAT_VOICE_FIXTURES.length, expected, worst };
}

function bubblesOf(line) {
  return String(line)
    .split(/\n[^\S\n]*\n\s*/)
    .map((bubble) => bubble.replace(/\s+/g, ' ').trim())
    .filter((bubble) => bubble !== '');
}

function shapeOk(bubbles) {
  if (bubbles.length < 1 || bubbles.length > 2) return false;
  return bubbles.every(
    (bubble) =>
      bubble.length <= BUBBLE_MAX && !/https?:\/\//i.test(bubble) && !/\breply yes\b/i.test(bubble),
  );
}

const JUDGE_SYSTEM = judgePrompt('group-kat-voice');
const BROKEN = 'Reply YES at https://example.com and I will book the whole weekend for everyone!!';

async function main() {
  const broken = process.argv.includes('--broken');
  const cachedOnly = process.argv.includes('--cached-only');
  const estimateOnly = process.argv.includes('--estimate');
  if (estimateOnly && cachedOnly) {
    console.error('group-kat-voice: pass only one of --estimate and --cached-only');
    process.exit(1);
  }
  const quote = estimateWorstCase();
  if (estimateOnly) {
    console.info(`group-kat-voice estimate | fixtures=${quote.fixtures} | no API calls`);
    console.info(`expected: $${quote.expected.toFixed(4)} USD`);
    console.info(`worst-case one live run: $${quote.worst.toFixed(4)} USD`);
    return;
  }

  installEvalSpendCap();
  const getClient = lazyAnthropic('group-kat-voice');
  const cost = makeCost();
  const agent = await importTs(AGENT_SRC);
  const skill = await agent.loadSkill(SKILL_PATH);
  const model = agent.pickModel(skill.meta.task);
  const lane = agent.pickLane(skill.meta.task);
  const judgeModel = await readJudgeModel();
  const judge = makeJudge(
    judgeModel,
    JUDGE_SYSTEM,
    'group-kat-voice',
    cachedOnly,
    getClient,
    cost,
    {
      maxTokens: 200,
      toolSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { score: { type: 'number' }, reason: { type: 'string' } },
        required: ['score', 'reason'],
      },
      keepTruncatedScore: true,
    },
  );

  console.info(
    `group-kat-voice eval | mode=${broken ? 'broken' : 'real'}${cachedOnly ? ' (cached-only)' : ''} | model=${model} judge=${judgeModel}`,
  );
  let failed = 0;
  for (const fixture of GROUP_KAT_VOICE_FIXTURES) {
    const userMessage = JSON.stringify({ scene: fixture.scene, replyInTheGroup: true });
    const line = broken
      ? BROKEN
      : (
          await cachedToolCall({
            tag: `group-kat-voice:${fixture.id}`,
            model,
            lane,
            system: skill.instructions,
            userMessage,
            toolName: 'send_group_line',
            toolSchema: TOOL_SCHEMA,
            toolDescription:
              'The group reply, one or two short bubbles with a blank line between them.',
            maxTokens: MAX_TOKENS,
            cachedOnly,
            getClient,
            cost,
          })
        ).value;
    const text = broken ? BROKEN : typeof line?.line === 'string' ? line.line : '';
    const bubbles = bubblesOf(text);
    const usable = broken ? false : line?.send === true && shapeOk(bubbles);
    const verdict = broken
      ? { score: 1, reason: 'broken stand-in' }
      : await judge(fixture.id, { scene: fixture.scene, bubbles, watchFor: fixture.watchFor });
    const pass = usable && verdict && verdict.score >= JUDGE_MIN;
    console.info(
      `${pass ? 'PASS' : 'FAIL'}  ${fixture.id.padEnd(24)} bubbles=${bubbles.length} usable=${usable} judge=${verdict?.score ?? 'missing'}`,
    );
    if (!broken && bubbles.length > 0) {
      console.info(bubbles.map((bubble) => `  | ${bubble}`).join('\n'));
    }
    if (!pass) failed += 1;
  }
  console.info(
    `live API calls this run: ${cost.liveCalls} | estimated cost: $${totalUsd(cost).toFixed(4)} USD`,
  );
  if (!broken) process.exit(failed === 0 ? 0 : 1);
  process.exit(failed > 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('group-kat-voice eval harness error:', err);
  process.exit(2);
});
