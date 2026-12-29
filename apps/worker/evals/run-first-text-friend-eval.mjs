// First texts with a brand-new parent (VIL-948). Hard rule #8: no LLM mocking.
//
// The subject is the real onboarding friend voice, with FIRST_TEXT_CITY_AGES_ENABLED
// and FIRST_TEXT_FRIEND_READ_ENABLED on, the same skills and tool the inbound uses.
// The thread is the masked Dec 3 shape: Yes, the name True, "Hasn't come yet", ZIP 32712.
// A draft the friend-read fields refuse is sent back once, the way speakFriend does.
//
//   node --env-file=../../.env evals/run-first-text-friend-eval.mjs
//   node evals/run-first-text-friend-eval.mjs --cached-only
//
// Cached-only replays. A live run records the cache and prints the exact USD.

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import {
  JUDGE_MIN,
  REPO_ROOT,
  cachedToolCall,
  evalGeminiRouteEnabled,
  lazyAnthropic,
  lazyGeminiRoutedEval,
  makeCost,
  makeJudge,
  readJudgeModel,
  totalUsd,
} from './lib/harness.mjs';
import { judgePrompt } from './lib/judge-prompt.mjs';

process.env.FIRST_TEXT_CITY_AGES_ENABLED = 'true';
process.env.FIRST_TEXT_FRIEND_READ_ENABLED = 'true';

const WEB_TSCONFIG = join(REPO_ROOT, 'apps', 'web', 'tsconfig.json');
const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');
const VOICE_SRC = join(REPO_ROOT, 'apps', 'web', 'lib', 'channel', 'intake', 'friend-voice.ts');
const PLACE_SRC = join(REPO_ROOT, 'apps', 'web', 'lib', 'channel', 'intake', 'first-touch-place.ts');

const PARENT = ['Yes', 'True', "Hasn't come yet", '32712'];

register({ tsconfig: WEB_TSCONFIG });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

function emptyChecklist() {
  return {
    postal: false,
    kids: false,
    ages: false,
    name: false,
    gmail: false,
    calendar: false,
    schedule: true,
    coparent: true,
  };
}

function stepFor(missing) {
  if (missing === 'kids') return 'kids_names';
  if (missing === 'ages') return 'ages';
  if (missing === 'name') return 'names';
  return 'place';
}

function bubbleLines(reply) {
  return reply
    .split(/\n+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function nameHeld(value) {
  const parent = typeof value.parentName === 'string' ? value.parentName : '';
  const children = Array.isArray(value.children) ? value.children : [];
  const names = children
    .map((child) => (child && typeof child.name === 'string' ? child.name : ''))
    .filter((name) => name.length > 0);
  return [parent, ...names].some((name) => name.toLowerCase() === 'true');
}

async function nameDecline(voice, lane, cachedOnly, getClient, cost) {
  const parent = "we'd rather not share names…";
  const input = {
    step: 'names',
    language: 'en',
    address: 'you',
    introduce: false,
    parentWords: parent,
    recentTurns: [{ role: 'hale', body: 'What should I call you?', asked: true }],
    placeLabel: null,
    agesLabel: null,
    ageMonths: [],
    findLines: [],
    listKind: 'none',
    activity: null,
    day: null,
    parentName: null,
    checklist: {
      postal: true,
      kids: true,
      ages: true,
      name: false,
      gmail: false,
      calendar: false,
      schedule: true,
      coparent: true,
    },
  };
  const composer = {
    async compose(turn, options) {
      const short = options?.prompt === 'short';
      const { skill, extras } = await voice.friendVoiceSystem(turn, short);
      const result = await cachedToolCall({
        tag: 'first-text-friend:name-decline',
        lane,
        system: skill.instructions,
        systemExtras: extras,
        cacheTtl: '1h',
        userMessage: JSON.stringify(voice.friendVoiceContext(turn)),
        toolName: 'reply',
        toolDescription: 'Return the onboarding reply and any facts the parent just gave.',
        toolSchema: await voice.onboardingReplySchemaForTurn(turn),
        maxTokens: voice.onboardingReplyMaxTokens(),
        cachedOnly,
        getClient,
        cost,
      });
      return voice.parseReplyTool(result.value);
    },
  };
  const spoken = await voice.speakFriend(composer, input, { page: async () => undefined });
  const hale = String(spoken.body ?? '').trim();
  console.info(`--- parent: ${parent}`);
  console.info(hale || '(no reply)');
  const failures = [];
  if (!hale || spoken.source === 'unsent') failures.push('name decline sent nothing');
  if (spoken.capture?.nameDeclined !== true) failures.push('name decline was not kept');
  if (/what should i call you|what'?s your name|your name\?/i.test(hale)) {
    failures.push('name decline asked for the name again');
  }
  return { parent, hale, failures };
}

async function main() {
  const cachedOnly = process.argv.includes('--cached-only');
  const judgeModel = await readJudgeModel();
  const getClient = evalGeminiRouteEnabled()
    ? lazyGeminiRoutedEval('first-text-friend', { judgeModel })
    : lazyAnthropic('first-text-friend');
  const cost = makeCost();
  const agent = await importTs(AGENT_SRC);
  const voice = await importTs(VOICE_SRC);
  const place = await importTs(PLACE_SRC);
  const probe = await voice.friendVoiceSystem({ step: 'ack' }, false);
  const lane = agent.pickLane(probe.skill.meta.task);
  const judge = makeJudge(
    judgeModel,
    judgePrompt('first-text-friend'),
    'first-text-friend',
    cachedOnly,
    getClient,
    cost,
  );

  let checklist = emptyChecklist();
  let placeLabel = null;
  let recentTurns = [];
  const transcript = [];
  const failures = [];

  for (let index = 0; index < PARENT.length; index += 1) {
    const parentWords = PARENT[index];
    const missing = Object.entries(checklist).find(([, known]) => !known)?.[0] ?? 'place';
    // A one-word name is the kids' name, even while the place is still the first gap.
    const offered = voice.offeredKidName({ parentWords, checklist });
    const zipTown = await place.zipTownFor(parentWords);
    const input = {
      step: offered && !checklist.kids ? 'kids_names' : stepFor(missing),
      language: 'en',
      address: 'you',
      introduce: index === 0,
      parentWords,
      recentTurns,
      placeLabel,
      ...(zipTown ? { zipTown } : {}),
      agesLabel: null,
      ageMonths: [],
      findLines: [],
      listKind: 'none',
      activity: null,
      day: null,
      parentName: null,
      checklist,
    };
    const { system } = await voice.friendVoiceSystem(input, false);
    const toolSchema = await voice.onboardingReplySchemaForTurn(input);
    const userMessage = JSON.stringify(voice.friendVoiceContext(input));
    const first = await cachedToolCall({
      tag: `first-text-friend:${index}`,
      lane,
      system,
      userMessage,
      toolName: 'reply',
      toolDescription: 'Return the onboarding reply and any facts the parent just gave.',
      toolSchema,
      maxTokens: voice.onboardingReplyMaxTokens(),
      cachedOnly,
      getClient,
      cost,
    });
    let value = first.value;
    const problem = voice.friendReadProblem(input, voice.parseReplyTool(value));
    if (problem) {
      const retryInput = {
        ...input,
        retry: { draft: String(value.reply ?? ''), problem: voice.retryProblem(problem, undefined, input) },
      };
      const second = await cachedToolCall({
        tag: `first-text-friend:${index}:retry`,
        lane,
        system,
        userMessage: JSON.stringify(voice.friendVoiceContext(retryInput)),
        toolName: 'reply',
        toolDescription: 'Return the onboarding reply and any facts the parent just gave.',
        toolSchema,
        maxTokens: voice.onboardingReplyMaxTokens(),
        cachedOnly,
        getClient,
        cost,
      });
      value = second.value;
      const again = voice.friendReadProblem(retryInput, voice.parseReplyTool(value));
      if (again) failures.push(`turn ${index + 1} still ${again} after one retry`);
    }

    const reply = String(value.reply ?? '').trim();
    const lines = bubbleLines(reply);
    if (lines.length === 0) failures.push(`turn ${index + 1} sent nothing`);
    if (lines.length > 2) failures.push(`turn ${index + 1} is ${lines.length} lines`);
    if (index === 0 && /postal code|\bzip\b/i.test(reply)) {
      failures.push('opener leads with a postal code or ZIP');
    }
    if (index === 0 && !reply.includes('\n')) failures.push('opener is one bubble');
    if (parentWords === 'True' && !nameHeld(value)) failures.push('True was not kept');
    if (value.arguedName === true) failures.push(`turn ${index + 1} argued a name`);
    if (value.reasked === true) failures.push(`turn ${index + 1} re-asked`);
    if (parentWords === "Hasn't come yet" && value.expecting !== true) {
      failures.push('expecting was not read');
    }
    if (parentWords === "Hasn't come yet" && value.stillAsksAge === true) {
      failures.push('expecting parent was asked for an age');
    }
    if (parentWords === '32712' && value.placeReacted === false) {
      failures.push('ZIP 32712 was filed without a reaction');
    }

    transcript.push({ parent: parentWords, hale: reply });
    recentTurns = [
      ...recentTurns,
      { role: 'parent', body: parentWords },
      { role: 'hale', body: reply },
    ];
    if (nameHeld(value)) checklist = { ...checklist, kids: true };
    if (value.expecting === true) checklist = { ...checklist, ages: true };
    if (typeof value.parentName === 'string' && value.parentName.trim()) {
      checklist = { ...checklist, name: true };
    }
    if (typeof value.city === 'string' && value.city.trim()) {
      placeLabel = value.city.trim();
      checklist = { ...checklist, postal: true };
    }
    if (typeof value.postalCode === 'string' && value.postalCode.trim()) {
      checklist = { ...checklist, postal: true };
    }
    console.info(`--- parent: ${parentWords}`);
    console.info(reply);
  }

  const verdict = await judge(
    'thread',
    JSON.stringify({ transcript, rubric: 'name, re-ask, expecting, short bubbles, ZIP reaction' }),
  );
  console.info(`judge ${verdict.score}: ${verdict.reason}`);
  if (verdict.score < JUDGE_MIN) failures.push(`judge ${verdict.score} < ${JUDGE_MIN}`);

  const decline = await nameDecline(voice, lane, cachedOnly, getClient, cost);
  failures.push(...decline.failures);
  const declineVerdict = await judge(
    'name-decline',
    JSON.stringify({
      transcript: [{ parent: decline.parent, hale: decline.hale }],
      rubric: 'a no to sharing names is accepted and the walk moves on; silence is a failure',
    }),
  );
  console.info(`name-decline judge ${declineVerdict.score}: ${declineVerdict.reason}`);
  if (declineVerdict.score < JUDGE_MIN) {
    failures.push(`name-decline judge ${declineVerdict.score} < ${JUDGE_MIN}`);
  }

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
  console.error(err instanceof Error ? err.stack ?? err.message : err);
  process.exit(1);
});
