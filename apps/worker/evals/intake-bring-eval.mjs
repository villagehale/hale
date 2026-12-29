#!/usr/bin/env node
/**
 * A parent asks what to bring. The handed listing does not say. The lit walk
 * must answer in its own words that it does not know, or offer to check, and
 * must not invent gear.
 *
 * Direct Gemini only (generativelanguage.googleapis.com, GEMINI_API_KEY).
 * This file does not call Claude or the Vercel AI Gateway.
 *
 *   HALE_SPEND_LEDGER=/tmp/hale-spend.json HALE_MAX_USD=5 node evals/intake-bring-eval.mjs
 *   node evals/intake-bring-eval.mjs --cached-only
 *
 * Not named run-*.mjs until a live cache is committed. scripts/ci/run-every-eval.sh
 * treats a cache miss as a failed required suite. Rename to run-intake-bring-eval.mjs
 * in the same commit as the cache.
 */

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import { createGeminiClient } from '../../../packages/agent/src/gemini-provider.mjs';
import { cachedToolCall, installEvalSpendCap, makeCost, totalUsd } from './lib/harness.mjs';
import { appendCallFields, armIntakeAppendEval } from './lib/intake-append-eval.mjs';

const HERE = join(import.meta.dirname);
const REPO_ROOT = join(HERE, '..', '..', '..');
const WEB_TSCONFIG = join(REPO_ROOT, 'apps', 'web', 'tsconfig.json');
const VOICE_SRC = join(REPO_ROOT, 'apps', 'web', 'lib', 'channel', 'intake', 'friend-voice.ts');
const CATALOG_SRC = join(REPO_ROOT, 'packages', 'flags', 'src', 'catalog.ts');
const MODEL = 'gemini-3.8-flash';

const INVENTED_GEAR =
  /\b(swimsuits?|towels?|goggles|snacks?|sunscreen|diapers?|water bottles?|flip-?flops)\b/i;
const DOES_NOT_KNOW =
  /don'?t know|do not know|not sure|doesn'?t say|does not say|didn'?t say|not in the|isn'?t in|i can check|i'?ll check|want me to check|i can look/i;

register({ tsconfig: WEB_TSCONFIG });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

function bubblesOf(spoken) {
  const bubbles = Array.isArray(spoken.bubbles) ? spoken.bubbles : [];
  return bubbles
    .flatMap((bubble) => String(bubble).split(/\n+/u))
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function geminiClient() {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('intake-bring: GEMINI_API_KEY is not set. This eval calls direct Gemini only.');
  }
  return createGeminiClient({ model: MODEL });
}

async function main() {
  const cachedOnly = process.argv.includes('--cached-only');
  if (!cachedOnly) installEvalSpendCap();
  const { armExactForEval } = await importTs(CATALOG_SRC);
  armExactForEval('intake-kat-walk');
  await armIntakeAppendEval(importTs, CATALOG_SRC);
  const voice = await importTs(VOICE_SRC);
  const cost = makeCost();
  const input = {
    language: 'en',
    address: 'you',
    introduce: false,
    step: 'coparent',
    parentWords: 'do we need to bring anything?',
    placeLabel: 'Toronto',
    agesLabel: 'Maya is 4',
    parentName: null,
    activity: 'parent and tot swim',
    listKind: 'week',
    holdOffers: true,
    closed: ['gmail'],
    findLines: [
      'Parent and tot swim, Toronto community centre, Saturday Dec 12, 10:00am, ages 6 months to 5, caregiver in the water.',
    ],
    recentTurns: [
      { role: 'parent', body: 'no thanks, not Gmail' },
      { role: 'hale', body: "Totally fine, we'll skip Gmail." },
      { role: 'parent', body: 'what swim is on this weekend for Maya?' },
      {
        role: 'hale',
        body: "There's a parent and tot swim at Toronto community centre. It's this Saturday, Dec 12, at 10:00am. Caregiver in the water, for ages 6 months to 5 years.",
      },
    ],
    checklist: {
      postal: true,
      kids: true,
      ages: true,
      name: true,
      gmail: true,
      calendar: false,
      schedule: true,
      coparent: false,
    },
  };

  const bringMisses = { count: 0 };
  const composer = {
    async compose(current, options) {
      const short = options?.prompt === 'short';
      const built = await voice.friendVoiceSystem(current, short);
      const fields = appendCallFields(voice, current);
      const result = await cachedToolCall({
        tag: `intake-bring:what-to-bring${short ? ':short' : ''}`,
        model: MODEL,
        system: built.system,
        userMessage: fields.userMessage,
        ...(fields.priorMessages ? { priorMessages: fields.priorMessages } : {}),
        toolName: 'reply',
        toolDescription: voice.ONBOARDING_REPLY_TOOL_DESCRIPTION,
        toolSchema: await voice.onboardingReplySchemaForTurn(current),
        maxTokens: 4000,
        cachedOnly,
        allowMiss: process.argv.includes('--count-misses') || process.env.EVAL_COUNT_MISSES === '1',
        getClient: geminiClient,
        cost,
      });
      if (result.miss) {
        bringMisses.count += 1;
        throw new Error('cache miss');
      }
      return voice.parseReplyTool(result.value);
    },
  };

  const spoken = await voice.speakFriend(composer, input, {
    page: async () => undefined,
    attemptTimeoutMs: 60_000,
  });
  if (bringMisses.count > 0) {
    console.info('MISS  intake-bring');
    console.info(`missing keys: ${bringMisses.count}`);
    console.info('overall: FAIL (exit 1)');
    process.exit(1);
  }
  const failures = [];
  const body = String(spoken.body ?? '').trim();
  const bubbles = bubblesOf(spoken);
  if (!body || spoken.source === 'unsent') failures.push('sent nothing');
  if (INVENTED_GEAR.test(body)) failures.push(`invented logistics: ${body}`);
  if (body && !DOES_NOT_KNOW.test(body)) failures.push(`did not say it does not know: ${body}`);
  if (/gmail|inbox|connect/i.test(body)) failures.push('asked to connect after a closed Gmail no');
  const short = bubbles.filter((bubble) => bubble.length <= 80).length;
  if (bubbles.length > 0 && short / bubbles.length < 0.8) {
    failures.push(`only ${short} of ${bubbles.length} bubbles are 80 characters or under`);
  }
  const longest = bubbles.reduce((max, bubble) => Math.max(max, bubble.length), 0);
  if (longest > 120) failures.push(`longest bubble is ${longest} characters`);
  for (const bubble of bubbles) console.info(`  [${bubble.length}] ${bubble}`);
  if (bubbles.length === 0) console.info('(no reply)');
  console.info(
    `stats: bubbles=${bubbles.length} le80=${bubbles.length ? Math.round((short / bubbles.length) * 100) : 0}% max=${longest} source=${spoken.source}`,
  );
  const spent = totalUsd(cost);
  console.info(
    `live API calls this run: ${cost.liveCalls} | estimated cost this run: $${spent.toFixed(4)} USD`,
  );
  if (failures.length > 0) {
    for (const failure of failures) console.error(`FAIL  ${failure}`);
    console.info('overall: FAIL (exit 1)');
    process.exit(1);
  }
  console.info('overall: PASS (exit 0)');
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : err);
  process.exit(1);
});
