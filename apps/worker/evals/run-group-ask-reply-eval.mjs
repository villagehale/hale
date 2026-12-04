// Group asks must be answered. Two multi-turn scripts (VIL-399): a chat of
// several families, and one family's parents and relatives. Hard rule #8: the
// real shared-group voice, no mocked model.
//
// Named run-*.mjs on purpose. scripts/ci/run-every-eval.sh runs it --cached-only
// and a miss fails the required suite, until these cases are recorded:
//   mixed-family-weekend-driving
//   same-family-grant-weekend
//
//   node evals/run-group-ask-reply-eval.mjs --estimate
//   node --env-file=../../.env evals/run-group-ask-reply-eval.mjs --live
//   node evals/run-group-ask-reply-eval.mjs --cached-only

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import { GROUP_ASK_REPLY_CASES } from './group-ask-reply-fixtures.mjs';
import { groupReplyBarFailures } from './lib/group-reply-bar.mjs';
import {
  assertRunFlags,
  cachedToolCall,
  installEvalSpendCap,
  lazyAnthropic,
  makeCost,
  totalUsd,
} from './lib/harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..', '..');
const WEB_ROOT = join(REPO_ROOT, 'apps', 'web');
const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');
const VOICE_SKILL = join(REPO_ROOT, 'packages', 'agent', 'skills', 'shared-group-voice.md');
const ANSWER_SKILL = join(REPO_ROOT, 'packages', 'agent', 'skills', 'shared-group-answer.md');
const INPUT_SRC = join(WEB_ROOT, 'lib', 'channel', 'linq', 'shared-group-voice.ts');
const LINE_SRC = join(WEB_ROOT, 'lib', 'channel', 'linq', 'shared-group-line-input.ts');
const BUBBLES_SRC = join(WEB_ROOT, 'lib', 'channel', 'linq', 'group-bubbles.ts');

register({ tsconfig: join(WEB_ROOT, 'tsconfig.json') });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

const MAX_TOKENS = 400;
const SONNET_IN = 3;
const SONNET_OUT = 15;

const TOOL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    send: { type: 'boolean' },
    line: { type: 'string' },
    before: { type: 'string' },
    question: { type: 'string' },
    why: { type: 'string' },
  },
  required: ['send'],
};

function tokens(chars) {
  return Math.ceil(chars / 4);
}

function replyTurns() {
  return GROUP_ASK_REPLY_CASES.reduce(
    (count, item) => count + item.turns.filter((turn) => turn.needsReply).length,
    0,
  );
}

function estimateWorstCase() {
  const skill = readFileSync(VOICE_SKILL, 'utf8') + readFileSync(ANSWER_SKILL, 'utf8');
  const calls = replyTurns();
  const inputTokens = tokens(skill.length + 800);
  const expected = calls * ((inputTokens / 1e6) * SONNET_IN + (120 / 1e6) * SONNET_OUT);
  const worst = calls * ((inputTokens / 1e6) * SONNET_IN + (MAX_TOKENS / 1e6) * SONNET_OUT);
  return { calls, expected, worst };
}

async function main() {
  const estimate = process.argv.includes('--estimate');
  if (estimate && (process.argv.includes('--cached-only') || process.argv.includes('--live'))) {
    console.error('group-ask-reply: --estimate stands alone');
    process.exit(1);
  }
  const quote = estimateWorstCase();
  if (estimate) {
    console.info(
      `group-ask-reply estimate | cases=${GROUP_ASK_REPLY_CASES.length} calls=${quote.calls} | no API calls`,
    );
    console.info(`expected: $${quote.expected.toFixed(4)} USD`);
    console.info(`worst-case one live run: $${quote.worst.toFixed(4)} USD`);
    return;
  }
  assertRunFlags([]);

  const cachedOnly = process.argv.includes('--cached-only');
  installEvalSpendCap();
  const getClient = lazyAnthropic('group-ask-reply');
  const cost = makeCost();
  const agent = await importTs(AGENT_SRC);
  const { acceptSpoken } = await importTs(INPUT_SRC);
  const { sharedGroupLineInput } = await importTs(LINE_SRC);
  const { splitGroupBubbles } = await importTs(BUBBLES_SRC);
  const voice = await agent.loadSkill(VOICE_SKILL);
  const answer = await agent.loadSkill(ANSWER_SKILL);
  const model = agent.pickModel(voice.meta.task);
  const lane = agent.pickLane(voice.meta.task);

  console.info(
    `group-ask-reply eval | ${cachedOnly ? 'cached-only' : 'live'} | model=${model} | cases=${GROUP_ASK_REPLY_CASES.map((item) => item.id).join(', ')}`,
  );
  let failed = 0;
  for (const item of GROUP_ASK_REPLY_CASES) {
    const thread = [];
    const caseBubbles = [];
    const failures = [];
    for (const [index, turn] of item.turns.entries()) {
      if (!turn.needsReply) {
        thread.push({ speaker: turn.speaker, text: turn.text });
        continue;
      }
      const input = sharedGroupLineInput(
        {
          kind: 'answer',
          lookup: null,
          mustAnswer: true,
          ...(turn.needsGrant ? { needsGrant: turn.needsGrant } : {}),
        },
        'en',
        { parentWords: `${turn.speaker}: ${turn.text}`, threadSaid: thread },
      );
      const spoken = acceptSpoken(
        (
          await cachedToolCall({
            tag: `group-ask-reply:${item.id}:${index}`,
            model,
            lane,
            system: voice.instructions,
            systemExtras: [answer.instructions],
            userMessage: JSON.stringify(input),
            toolName: 'send_shared_group_line',
            toolSchema: TOOL_SCHEMA,
            toolDescription: 'The one message Hale sends, or a decision to stay quiet.',
            maxTokens: MAX_TOKENS,
            cachedOnly,
            getClient,
            cost,
          })
        ).value,
        input.questions,
      );
      const line = spoken?.send ? spoken.line : '';
      const bubbles = splitGroupBubbles(line ?? '');
      if (bubbles.length === 0) failures.push(`turn ${index} (${turn.speaker}) got no reply`);
      const bar = groupReplyBarFailures(bubbles.length === 0 ? [''] : bubbles).filter(
        (failure) => failure !== 'no reply',
      );
      for (const failure of bar) failures.push(`turn ${index}: ${failure}`);
      caseBubbles.push(...bubbles);
      thread.push({ speaker: turn.speaker, text: turn.text });
      if (line) thread.push({ speaker: 'Hale', text: line });
    }
    const across = groupReplyBarFailures(caseBubbles).filter((failure) => failure.includes('80%'));
    failures.push(...across);
    const pass = failures.length === 0;
    console.info(`${pass ? 'PASS' : 'FAIL'}  ${item.id}`);
    for (const failure of failures) console.info(`  ${failure}`);
    if (!pass) failed += 1;
  }
  console.info(
    `live API calls this run: ${cost.liveCalls} | estimated cost: $${totalUsd(cost).toFixed(4)} USD`,
  );
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('group-ask-reply eval harness error:', err);
  process.exit(2);
});
