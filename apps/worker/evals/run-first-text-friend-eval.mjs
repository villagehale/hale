// First texts with a brand-new parent (VIL-948). Hard rule #8: no LLM mocking.
//
// The subject is the real onboarding friend voice, with FIRST_TEXT_CITY_AGES_ENABLED
// and FIRST_TEXT_FRIEND_READ_ENABLED on, the same skills and tool the inbound uses.
// The thread is the masked Dec 3 shape: Yes, the name True, "Hasn't come yet", ZIP 32712.
// A draft the friend-read fields refuse is sent back once, the way speakFriend does.
//
//   node --env-file=../../.env evals/run-first-text-friend-eval.mjs
//   node evals/run-first-text-friend-eval.mjs --cached-only --append-on
//   node evals/run-first-text-friend-eval.mjs --cached-only --append-off
//   node --env-file=../../.env evals/run-first-text-friend-eval.mjs --prod --live --max-usd 13 --append-on
//   node evals/run-first-text-friend-eval.mjs --prod --cached-only --append-on
//   node evals/run-first-text-friend-eval.mjs --prod --cached-only --append-off
//
// --prod arms the flags Prod uses for this walk, sends the live prompt and
// schema, and runs each walk reply through speakFriend. A reply Prod would
// refuse fails the case. The default mode keeps today's prompt, schema,
// checklist, and keys. The location card is armed the same way; this walk
// has no transport that can accept a card, so the opener step stays place,
// which is what machine.ts passes into speakFriend when the card is not
// accepted. Model fields stay on the live schema, and speakFriend judges
// asksCount from the cached reply.
//
// Cached-only replays. A live run records the cache and prints the exact USD.

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import { readCapUsd } from '../../web/lib/testing/spend-cap.mjs';
import {
  JUDGE_MIN,
  REPO_ROOT,
  cachedToolCall,
  installEvalSpendCap,
  makeCost,
  makeJudge,
  readJudgeModel,
  totalUsd,
} from './lib/harness.mjs';
import { judgePrompt } from './lib/judge-prompt.mjs';
import {
  SHARED_RECORDING_CAP_USD,
  appendCallFields,
  armIntakeAppendEval,
  countingCacheMisses,
  rememberAppend,
  withAppendMode,
  withAppendPrior,
} from './lib/intake-append-eval.mjs';
import { geminiJudgeEnv, parentReplyGeminiClient } from './lib/parent-reply-gemini.mjs';

process.env.FIRST_TEXT_CITY_AGES_ENABLED = 'true';
process.env.FIRST_TEXT_FRIEND_READ_ENABLED = 'true';

const PROD = process.argv.includes('--prod');

const TAG = PROD ? 'first-text-friend-prod' : 'first-text-friend';

const WEB_TSCONFIG = join(REPO_ROOT, 'apps', 'web', 'tsconfig.json');
const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');
const VOICE_SRC = join(REPO_ROOT, 'apps', 'web', 'lib', 'channel', 'intake', 'friend-voice.ts');
const PLACE_SRC = join(REPO_ROOT, 'apps', 'web', 'lib', 'channel', 'intake', 'first-touch-place.ts');
const CATALOG_SRC = join(REPO_ROOT, 'packages', 'flags', 'src', 'catalog.ts');
const APPEND_SRC = join(REPO_ROOT, 'apps', 'web', 'lib', 'channel', 'intake', 'intake-append-prompt.ts');
const TURN_SRC = join(REPO_ROOT, 'apps', 'web', 'lib', 'channel', 'intake', 'onboarding-turn.ts');
const CHECK_SRC = join(REPO_ROOT, 'apps', 'web', 'lib', 'channel', 'intake', 'expecting-draft-check.ts');
const SKILL_SRC = join(REPO_ROOT, 'apps', 'web', 'lib', 'cron', 'skill.ts');

const PARENT = ['Yes', 'True', "Hasn't come yet", '32712'];

register({ tsconfig: WEB_TSCONFIG });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

function emptyChecklist() {
  if (PROD) {
    return {
      postal: false,
      kids: false,
      ages: false,
      activities: false,
      name: false,
      gmail: false,
      calendar: false,
      google: false,
      schedule: false,
      coparent: false,
    };
  }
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

function firstMissing(checklist) {
  if (!PROD) return Object.entries(checklist).find(([, known]) => !known)?.[0] ?? 'place';
  // Thread v2 order. Gmail and calendar stay false on that checklist and are not steps.
  return (
    ['postal', 'kids', 'ages', 'activities', 'name', 'google', 'schedule', 'coparent'].find(
      (item) => checklist[item] !== true,
    ) ?? 'place'
  );
}

function stepFor(missing) {
  if (missing === 'kids') return 'kids_names';
  if (missing === 'ages') return 'ages';
  if (missing === 'activities') return 'activities';
  if (missing === 'name') return 'names';
  if (missing === 'google') return 'google';
  if (missing === 'schedule') return 'schedule';
  if (missing === 'coparent') return 'coparent';
  return 'place';
}

async function promptFor(voice, turn, short) {
  if (PROD) return voice.friendComposePrompt(turn, short);
  return voice.friendVoiceSystem(turn, short);
}

async function schemaFor(voice, turn) {
  if (PROD) return voice.friendReplySchemaForTurn(turn);
  return voice.onboardingReplySchemaForTurn(turn);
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

function carryChildren(prior, captured) {
  if (!Array.isArray(captured) || captured.length === 0) return prior;
  return captured.map((child) => ({
    name: child && typeof child.name === 'string' ? child.name : null,
    ageMonths: child && typeof child.ageMonths === 'number' ? child.ageMonths : null,
  }));
}

function agesLabelOf(children) {
  const parts = children
    .map((child) => {
      const name = typeof child.name === 'string' ? child.name.trim() : '';
      if (!name) return '';
      if (typeof child.ageMonths !== 'number') return name;
      return `${name}, ${Math.floor(child.ageMonths / 12)}`;
    })
    .filter((part) => part.length > 0);
  return parts.length > 0 ? parts.join('; ') : null;
}

const nameDeclineMisses = { count: 0 };

async function nameDecline(voice, append, lane, cachedOnly, getClient, cost, appendMode) {
  // Independent of the sequential walk: first-call append, no prior.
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
    checklist: PROD
      ? {
          postal: true,
          kids: true,
          ages: true,
          activities: true,
          name: false,
          gmail: false,
          calendar: false,
          google: false,
          schedule: false,
          coparent: false,
        }
      : {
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
      const { skill, extras } = await promptFor(voice, turn, short);
      const fields = appendCallFields(voice, turn);
      const result = await cachedToolCall({
        tag: `${TAG}:name-decline`,
        lane,
        system: skill.instructions,
        systemExtras: extras,
        cacheTtl: '1h',
        userMessage: fields.userMessage,
        ...(fields.priorMessages ? { priorMessages: fields.priorMessages } : {}),
        toolName: 'reply',
        toolDescription: 'Return the onboarding reply and any facts the parent just gave.',
        toolSchema: await schemaFor(voice, turn),
        maxTokens: voice.onboardingReplyMaxTokens(),
        cachedOnly,
        allowMiss: process.argv.includes('--count-misses'),
        getClient,
        cost,
      });
      if (result.miss) {
        nameDeclineMisses.count += 1;
        throw new Error('cache miss');
      }
      return voice.parseReplyTool(result.value);
    },
  };
  const spoken = await voice.speakFriend(
    composer,
    withAppendMode(voice, append, input, appendMode),
    { page: async () => undefined },
  );
  const hale = String(spoken.body ?? '').trim();
  console.info(`--- parent: ${parent}`);
  console.info(hale || '(no reply)');
  const failures = [];
  if (!hale || spoken.source === 'unsent') failures.push('name decline sent nothing');
  if (spoken.capture?.nameDeclined !== true) failures.push('name decline was not kept');
  if (/what should i call you|what'?s your name|your name\?/i.test(hale)) {
    failures.push('name decline asked for the name again');
  }
  // Kat walk: a skipped name is accepted and this reply asks nothing. The next
  // message carries the walk. The default mode still lets the walk move on.
  if (PROD && hale.includes('?')) failures.push('name decline asked a question');
  return { parent, hale, failures };
}

async function main() {
  const cachedOnly = process.argv.includes('--cached-only');
  if (process.argv.includes('--live')) {
    const cap = readCapUsd();
    if (cap === null || cap > SHARED_RECORDING_CAP_USD) {
      console.error(
        `first-text-friend: --live needs --max-usd at most ${SHARED_RECORDING_CAP_USD}. nothing run.`,
      );
      process.exit(2);
    }
    if (!process.env.HALE_SPEND_LEDGER) {
      console.error('first-text-friend: set HALE_SPEND_LEDGER. nothing run.');
      process.exit(2);
    }
  }
  installEvalSpendCap();
  const catalog = await importTs(CATALOG_SRC);
  if (PROD) {
    // Arm through the catalog so this file does not name another catalog env.
    catalog.armExactForEval('intake-kat-walk');
    catalog.armExactForEval('thread-onboarding-v2');
    catalog.armExactForEval('cold-start-ladder');
    catalog.armExactForEval('friend-voice-keep-answering');
    catalog.armExactForEval('intake-stated-place');
    catalog.armExactForEval('friend-voice-model-fields');
    catalog.armExactForEval('first-touch-location-card');
  }
  const appendMode = await armIntakeAppendEval(importTs, CATALOG_SRC);
  console.info(`append: ${appendMode}`);
  const cost = makeCost();
  const agent = await importTs(AGENT_SRC);
  const voice = await importTs(VOICE_SRC);
  const place = await importTs(PLACE_SRC);
  const append = await importTs(APPEND_SRC);
  const turnApi = PROD ? await importTs(TURN_SRC) : null;
  const checkApi = PROD ? await importTs(CHECK_SRC) : null;
  const skillApi = PROD ? await importTs(SKILL_SRC) : null;
  const checkSkill = skillApi ? await skillApi.loadCronSkill('onboarding-expecting-check') : null;
  const checkLane = checkSkill ? agent.pickLane(checkSkill.meta.task) : null;
  const getClient = parentReplyGeminiClient(agent, TAG);
  const countMisses = countingCacheMisses();
  let missingKeys = 0;
  let appendLog = null;
  const probe = await promptFor(voice, { step: 'ack' }, false);
  const lane = agent.pickLane(probe.skill.meta.task);
  const judgeEnv = geminiJudgeEnv();
  const judgeModel = await readJudgeModel('haiku', judgeEnv);
  const judge = makeJudge(
    judgeModel,
    judgePrompt('first-text-friend'),
    TAG,
    cachedOnly,
    getClient,
    cost,
    { env: judgeEnv, failover: false },
  );

  let checklist = emptyChecklist();
  let placeLabel = null;
  let parentName = null;
  let children = [];
  let recentTurns = [];
  let expecting = false;
  const transcript = [];
  const failures = [];

  if (PROD) {
    for (let index = 0; index < PARENT.length; index += 1) {
      const parentWords = PARENT[index];
      const missing = firstMissing(checklist);
      const zipTown = await place.zipTownFor(parentWords);
      const input = {
        step: stepFor(missing),
        language: 'en',
        address: 'you',
        introduce: index === 0,
        parentWords,
        recentTurns,
        placeLabel,
        ...(zipTown ? { zipTown } : {}),
        agesLabel: agesLabelOf(children),
        ageMonths: children.flatMap((child) => (child.ageMonths == null ? [] : [child.ageMonths])),
        children,
        findLines: [],
        listKind: 'none',
        activity: null,
        day: null,
        parentName,
        checklist,
        ...(expecting ? { expecting: true } : {}),
      };
      const turn =
        appendMode === 'on' && appendLog ? withAppendPrior(append, input, appendLog) : input;
      let calls = 0;
      let misses = 0;
      let checkMisses = 0;
      let lastAppend = null;
      let lastComposed = null;
      const composer = {
        async compose(next, options) {
          calls += 1;
          const short = options?.prompt === 'short';
          const { skill, extras } = await promptFor(voice, next, short);
          const fields = appendCallFields(voice, next);
          const result = await cachedToolCall({
            tag: calls === 1 ? `${TAG}:${index}` : `${TAG}:${index}:retry-${calls - 1}`,
            lane,
            system: skill.instructions,
            systemExtras: extras,
            cacheTtl: '1h',
            userMessage: fields.userMessage,
            ...(fields.priorMessages ? { priorMessages: fields.priorMessages } : {}),
            toolName: 'reply',
            toolDescription: 'Return the onboarding reply and any facts the parent just gave.',
            toolSchema: await schemaFor(voice, next),
            maxTokens: voice.onboardingReplyMaxTokens(),
            cachedOnly,
            allowMiss: countMisses,
            getClient,
            cost,
          });
          if (result.miss) {
            misses += 1;
            throw new Error('cache miss');
          }
          lastAppend = fields.append;
          lastComposed = voice.parseReplyTool(result.value);
          return lastComposed;
        },
      };
      const spoken = await voice.speakFriend(composer, turn, {
        page: async () => undefined,
        readExpectingDraft: async (draft) => {
          const result = await cachedToolCall({
            tag: `${TAG}:${index}:expecting-check`,
            lane: checkLane,
            system: checkSkill.instructions,
            userMessage: JSON.stringify({ draft }),
            toolName: checkApi.EXPECTING_CHECK_TOOL,
            toolDescription: checkApi.EXPECTING_CHECK_DESCRIPTION,
            toolSchema: checkApi.EXPECTING_CHECK_SCHEMA,
            maxTokens: 128,
            cachedOnly,
            allowMiss: countMisses,
            getClient,
            cost,
          });
          if (result.miss) {
            checkMisses += 1;
            console.info(`MISS  ${TAG}:${index}:expecting-check`);
            return null;
          }
          return checkApi.toExpectingDraftReading(result.value);
        },
      });
      if (checkMisses > 0) missingKeys += checkMisses;
      if (misses > 0) {
        missingKeys += PARENT.length - index;
        console.info(`MISS  ${TAG}:${index}`);
        break;
      }
      const reply = String(spoken.body ?? '').trim();
      const capture = spoken.capture ?? {};
      const lines = bubbleLines(reply);
      if (!reply || spoken.source === 'unsent') {
        failures.push(`turn ${index + 1} was refused by the production send check`);
      }
      if (lines.some((line) => line.length > 160)) {
        failures.push(`turn ${index + 1} has a line past 160 characters`);
      }
      if (index === 0 && /postal code|\bzip\b/i.test(reply)) {
        failures.push('opener leads with a postal code or ZIP');
      }
      if (index === 0 && reply && !reply.includes('\n')) failures.push('opener is one bubble');
      if (parentWords === 'True' && !nameHeld(capture)) failures.push('True was not kept');
      if (lastComposed?.arguedName === true) failures.push(`turn ${index + 1} argued a name`);
      if (lastComposed?.reasked === true) failures.push(`turn ${index + 1} re-asked`);
      if (parentWords === "Hasn't come yet" && capture.expecting !== true) {
        failures.push('expecting was not read');
      }
      if (parentWords === "Hasn't come yet" && lastComposed?.stillAsksAge === true) {
        failures.push('expecting parent was asked for an age');
      }
      if (parentWords === '32712' && lastComposed?.placeReacted === false) {
        failures.push('ZIP 32712 was filed without a reaction');
      }

      if (appendMode === 'on') appendLog = rememberAppend(append, lastAppend, reply);
      transcript.push({ parent: parentWords, hale: reply });
      recentTurns = [
        ...recentTurns,
        { role: 'parent', body: parentWords },
        { role: 'hale', body: reply },
      ];
      children = carryChildren(children, capture.children);
      if (typeof capture.parentName === 'string' && capture.parentName.trim()) {
        parentName = capture.parentName.trim();
      }
      if (typeof capture.city === 'string' && capture.city.trim()) {
        placeLabel = capture.city.trim();
      }
      checklist = turnApi.checklistAfter(checklist, capture);
      if (capture.expecting === true) expecting = true;
      console.info(`--- parent: ${parentWords}`);
      console.info(reply || '(no reply)');
    }
  } else for (let index = 0; index < PARENT.length; index += 1) {
    const parentWords = PARENT[index];
    const missing = firstMissing(checklist);
    // Default mode: a one-word name is the kids' name, even while the place is still the first gap.
    // Prod mode judges the step the live walk would, from the thread v2 checklist.
    const offered = PROD ? null : voice.offeredKidName({ parentWords, checklist });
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
      ...(expecting ? { expecting: true } : {}),
    };
    const turn =
      appendMode === 'on' && appendLog ? withAppendPrior(append, input, appendLog) : input;
    const { system } = await promptFor(voice, turn, false);
    const toolSchema = await schemaFor(voice, turn);
    const fields = appendCallFields(voice, turn);
    const first = await cachedToolCall({
      tag: `${TAG}:${index}`,
      lane,
      system,
      userMessage: fields.userMessage,
      ...(fields.priorMessages ? { priorMessages: fields.priorMessages } : {}),
      toolName: 'reply',
      toolDescription: 'Return the onboarding reply and any facts the parent just gave.',
      toolSchema,
      maxTokens: voice.onboardingReplyMaxTokens(),
      cachedOnly,
      allowMiss: countMisses,
      getClient,
      cost,
    });
    if (first.miss) {
      // Later turns replay this reply, so each of them is one missing fixture too.
      missingKeys += PARENT.length - index;
      console.info(`MISS  ${TAG}:${index}`);
      break;
    }
    let value = first.value;
    let lastAppend = fields.append;
    const problem = voice.friendReadProblem(input, voice.parseReplyTool(value));
    if (problem) {
      const retryInput = {
        ...turn,
        retry: { draft: String(value.reply ?? ''), problem: voice.retryProblem(problem, undefined, input) },
      };
      const retryFields = appendCallFields(voice, retryInput);
      const second = await cachedToolCall({
        tag: `${TAG}:${index}:retry`,
        lane,
        system,
        userMessage: retryFields.userMessage,
        ...(retryFields.priorMessages ? { priorMessages: retryFields.priorMessages } : {}),
        toolName: 'reply',
        toolDescription: 'Return the onboarding reply and any facts the parent just gave.',
        toolSchema,
        maxTokens: voice.onboardingReplyMaxTokens(),
        cachedOnly,
        allowMiss: countMisses,
        getClient,
        cost,
      });
      if (second.miss) {
        missingKeys += 1;
        console.info(`MISS  ${TAG}:${index}:retry`);
        break;
      }
      value = second.value;
      lastAppend = retryFields.append;
      const again = voice.friendReadProblem(retryInput, voice.parseReplyTool(value));
      if (again) failures.push(`turn ${index + 1} still ${again} after one retry`);
    }

    const reply = String(value.reply ?? '').trim();
    const lines = bubbleLines(reply);
    if (lines.length === 0) failures.push(`turn ${index + 1} sent nothing`);
    if (PROD) {
      // Kat walk writes one thought per line. The two-line cap is the default mode.
      if (lines.some((line) => line.length > 160)) {
        failures.push(`turn ${index + 1} has a line past 160 characters`);
      }
    } else if (lines.length > 2) {
      failures.push(`turn ${index + 1} is ${lines.length} lines`);
    }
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

    if (appendMode === 'on') appendLog = rememberAppend(append, lastAppend, reply);
    transcript.push({ parent: parentWords, hale: reply });
    recentTurns = [
      ...recentTurns,
      { role: 'parent', body: parentWords },
      { role: 'hale', body: reply },
    ];
    if (nameHeld(value)) checklist = { ...checklist, kids: true };
    if (value.expecting === true) {
      checklist = { ...checklist, ages: true };
      expecting = true;
    }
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

  if (missingKeys === 0) {
  const verdict = await judge(
    'thread',
    JSON.stringify({ transcript, rubric: 'name, re-ask, expecting, short bubbles, ZIP reaction' }),
  );
  if (verdict.miss) {
    missingKeys += 1;
    console.info(`MISS  ${TAG}:judge:thread`);
  } else {
    console.info(`judge ${verdict.score}: ${verdict.reason}`);
    if (verdict.score < JUDGE_MIN) failures.push(`judge ${verdict.score} < ${JUDGE_MIN}`);
  }
  }

  let decline = { parent: '', hale: '', failures: [] };
  decline = await nameDecline(voice, append, lane, cachedOnly, getClient, cost, appendMode);
  if (nameDeclineMisses.count > 0) {
    missingKeys += 1;
    console.info(`MISS  ${TAG}:name-decline`);
  } else {
    failures.push(...decline.failures);
  }
  if (nameDeclineMisses.count === 0 && decline.hale) {
    const declineVerdict = await judge(
      'name-decline',
      JSON.stringify({
        transcript: [{ parent: decline.parent, hale: decline.hale }],
        rubric: PROD
          ? 'a no to sharing names is accepted and the reply asks nothing; silence is a failure; asking the name again is a failure'
          : 'a no to sharing names is accepted and the walk moves on; silence is a failure',
      }),
    );
    if (declineVerdict.miss) {
      missingKeys += 1;
      console.info(`MISS  ${TAG}:judge:name-decline`);
    } else {
      console.info(`name-decline judge ${declineVerdict.score}: ${declineVerdict.reason}`);
      if (declineVerdict.score < JUDGE_MIN) {
        failures.push(`name-decline judge ${declineVerdict.score} < ${JUDGE_MIN}`);
      }
    }
  }

  const spent = totalUsd(cost);
  console.info(
    `live API calls this run: ${cost.liveCalls} | estimated cost this run: $${spent.toFixed(4)} USD`,
  );
  const graded = missingKeys === 0 ? PARENT.length + 1 : 0;
  const passed = failures.length === 0 && missingKeys === 0 ? graded : 0;
  console.info(`append: ${appendMode}`);
  console.info(`pass rate: ${passed}/${graded || PARENT.length + 1}`);
  if (countMisses) console.info(`missing keys: ${missingKeys}`);
  if (failures.length > 0 || missingKeys > 0) {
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
