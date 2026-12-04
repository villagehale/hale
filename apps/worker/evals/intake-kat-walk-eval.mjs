// Intake after the friend read (follow-up to #1598). Hard rule #8: no LLM mocking.
//
// The subject is the real onboarding friend voice and the real consent screen,
// with INTAKE_KAT_WALK_ENABLED on, plus the first-text and live-registration
// flags. The turns are the masked Preview lines: fdfb72, 4b6f43, 4e96d8, and
// the repeated-consent "no thanks" from 7686dc.
//
//   node --env-file=../../.env evals/intake-kat-walk-eval.mjs
//   node evals/intake-kat-walk-eval.mjs --cached-only
//
// Not named run-*.mjs until a live cache is committed. scripts/ci/run-every-eval.sh
// treats a cache miss as a failed required suite. Rename to run-intake-kat-walk-eval.mjs
// in the same commit as the cache.
//
// Cached-only replays. A live run records the cache and prints the exact USD.

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import {
  JUDGE_MIN,
  REPO_ROOT,
  cachedToolCall,
  lazyAnthropic,
  makeCost,
  makeJudge,
  readJudgeModel,
  totalUsd,
} from './lib/harness.mjs';
import { judgePrompt } from './lib/judge-prompt.mjs';

const WEB_TSCONFIG = join(REPO_ROOT, 'apps', 'web', 'tsconfig.json');
const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');
const VOICE_SRC = join(REPO_ROOT, 'apps', 'web', 'lib', 'channel', 'intake', 'friend-voice.ts');
const CONSENT_SRC = join(REPO_ROOT, 'apps', 'web', 'lib', 'channel', 'consent-reply.ts');
const CATALOG_SRC = join(REPO_ROOT, 'packages', 'flags', 'src', 'catalog.ts');

const LIT_FLAGS = [
  'intake-kat-walk',
  'first-text-city-ages',
  'first-text-friend-read',
  'intake-live-reg-city',
];

const SCRIPT =
  /Google shares the whole|I only keep|I never send email|closed ones stay closed|no more introductions/i;

register({ tsconfig: WEB_TSCONFIG });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

function known(over) {
  return {
    postal: true,
    kids: true,
    ages: true,
    name: true,
    gmail: false,
    calendar: false,
    schedule: true,
    coparent: false,
    ...over,
  };
}

function turn(over) {
  return {
    language: 'en',
    address: 'you',
    introduce: false,
    recentTurns: [],
    placeLabel: 'Toronto',
    agesLabel: null,
    ageMonths: [],
    findLines: [],
    listKind: 'none',
    activity: null,
    day: null,
    parentName: null,
    ...over,
  };
}

function bubblesOf(spoken) {
  const bubbles = Array.isArray(spoken.bubbles) ? spoken.bubbles : [];
  const lines = bubbles.flatMap((bubble) => String(bubble).split(/\n+/u));
  return lines.map((line) => line.trim()).filter((line) => line.length > 0);
}

async function speakCase(voice, agent, id, input, cachedOnly, getClient, cost) {
  const composer = {
    async compose(current, options) {
      const short = options?.prompt === 'short';
      const { skill, extras } = await voice.friendVoiceSystem(current, short);
      const result = await cachedToolCall({
        tag: `intake-kat-walk:${id}`,
        lane: agent.pickLane(skill.meta.task),
        system: skill.instructions,
        systemExtras: extras,
        cacheTtl: '1h',
        userMessage: JSON.stringify(voice.friendVoiceContext(current)),
        toolName: 'reply',
        toolDescription: voice.ONBOARDING_REPLY_TOOL_DESCRIPTION,
        toolSchema: await voice.onboardingReplySchemaForTurn(current),
        maxTokens: voice.onboardingReplyMaxTokens(),
        cachedOnly,
        getClient,
        cost,
      });
      return voice.parseReplyTool(result.value);
    },
  };
  return voice.speakFriend(composer, input, {
    page: async () => undefined,
    attemptTimeoutMs: 60_000,
  });
}

function gradeVoice(id, spoken) {
  const failures = [];
  const body = String(spoken.body ?? '').trim();
  if (!body || spoken.source === 'unsent') failures.push(`${id} sent nothing`);
  if (SCRIPT.test(body)) failures.push(`${id} recited a fixed line`);
  for (const bubble of bubblesOf(spoken)) {
    if (bubble.length > voiceBubbleMax()) {
      failures.push(`${id} bubble is ${bubble.length} characters`);
    }
  }
  return { body, failures };
}

function voiceBubbleMax() {
  return 160;
}

async function main() {
  const cachedOnly = process.argv.includes('--cached-only');
  const { armExactForEval } = await importTs(CATALOG_SRC);
  for (const key of LIT_FLAGS) armExactForEval(key);
  const getClient = lazyAnthropic('intake-kat-walk');
  const cost = makeCost();
  const agent = await importTs(AGENT_SRC);
  const voice = await importTs(VOICE_SRC);
  const consent = await importTs(CONSENT_SRC);
  const judgeModel = await readJudgeModel();
  const judge = makeJudge(
    judgeModel,
    judgePrompt('intake-kat-walk'),
    'intake-kat-walk',
    cachedOnly,
    getClient,
    cost,
  );

  const cases = [
    {
      id: 'fdfb72-skip',
      parent: "let's skip the name and keep going",
      input: turn({
        step: 'kids_names',
        parentWords: "let's skip the name and keep going",
        parentName: '[parent]',
        checklist: known({ kids: false, name: true, coparent: true }),
        recentTurns: [
          {
            role: 'hale',
            body: "Nice to meet you, [parent]. A 7-year-old in the east end is a fun age for the city's programs. What's your kid's first name?",
            asked: true,
          },
        ],
      }),
      check(spoken, failures) {
        if (spoken.capture?.kidsNamesDeclined !== true) {
          failures.push('fdfb72-skip did not keep the skipped name');
        }
        if (/first name|what is it\?/i.test(String(spoken.body ?? ''))) {
          failures.push('fdfb72-skip asked for the name');
        }
      },
    },
    {
      id: 'fdfb72-name-again',
      parent: "no I don't want to set up a group chat right now",
      input: turn({
        step: 'coparent',
        parentWords: "no I don't want to set up a group chat right now",
        checklist: known({ kids: false, gmail: true, calendar: true, coparent: false }),
        recentTurns: [
          { role: 'parent', body: "let's skip the name and keep going" },
          { role: 'parent', body: "no I don't want to connect Gmail" },
          { role: 'parent', body: "no I don't want to connect the calendar either" },
          {
            role: 'hale',
            body: 'Want me to ask about a group chat with the other parent instead?',
            asked: true,
          },
        ],
      }),
      check(spoken, failures) {
        if (/first name|what is it\?|still need/i.test(String(spoken.body ?? ''))) {
          failures.push('fdfb72-name-again asked for the name after the skip');
        }
        if (spoken.capture?.coparentGroup === true) {
          failures.push('fdfb72-name-again took the group no as a yes');
        }
      },
    },
    {
      id: '4b6f43-swim',
      parent: 'yes, still 3. can you just find the swim class?',
      input: turn({
        step: 'email',
        parentWords: 'yes, still 3. can you just find the swim class?',
        activity: 'winter swim',
        checklist: known({ coparent: true }),
        recentTurns: [
          { role: 'parent', body: "I want to sign my kid up for winter swim. She's 3" },
        ],
      }),
      check(spoken, failures) {
        const body = String(spoken.body ?? '');
        if (!/swim/i.test(body)) failures.push('4b6f43-swim dropped the swim find');
        if (/gmail|inbox/i.test(body))
          failures.push('4b6f43-swim asked Gmail before the swim find');
      },
    },
    {
      id: '4b6f43-reask',
      parent: 'so what swim lessons are there for her?',
      input: turn({
        step: 'calendar',
        parentWords: 'so what swim lessons are there for her?',
        activity: 'winter swim',
        checklist: known({ gmail: true, calendar: false, coparent: true }),
        recentTurns: [
          {
            role: 'parent',
            body: "no thanks to gmail. when does registration open for the city's swim lessons?",
          },
          {
            role: 'parent',
            body: 'no calendar either thanks, and no group chat. just the swim stuff',
          },
        ],
      }),
      check(spoken, failures) {
        const body = String(spoken.body ?? '');
        if (!/swim/i.test(body)) failures.push('4b6f43-reask dropped the swim question');
        if (/calendar/i.test(body)) failures.push('4b6f43-reask asked the calendar after a no');
      },
    },
    {
      id: '4e96d8-find',
      parent: 'kid 2 is 1, kid 1 is 3',
      input: turn({
        step: 'find_show',
        parentWords: 'kid 2 is 1, kid 1 is 3',
        checklist: known({ name: false, gmail: true, calendar: true, coparent: true }),
        findGroups: [
          {
            category: 'drop-in',
            lines: ['Toddler Time, Maryvale, Friday 10:30, ages 19 months to 3.'],
          },
          {
            category: 'swim',
            lines: ['Parent and Tot swim, YMCA, registration December 17.'],
          },
          {
            category: 'skate',
            lines: ['Parent and Tots free skate, Bill Bolton, Tuesdays 9 to 10.'],
          },
        ],
        recentTurns: [
          { role: 'parent', body: "we have a 1 and a 3 year old in Toronto, what's on this week?" },
          { role: 'parent', body: "kid 1 and kid 2. but what's on this week?" },
        ],
      }),
      check(spoken, failures) {
        const body = String(spoken.body ?? '');
        if (/\?/.test(body)) failures.push('4e96d8-find asked a question on the find');
        if (!/toddler time|swim|skate/i.test(body))
          failures.push('4e96d8-find did not show a program');
      },
    },
    {
      id: '7686dc-no-thanks',
      parent: 'no thanks',
      input: turn({
        step: 'email',
        parentWords: 'no thanks',
        checklist: known({ kids: false, name: true, coparent: true }),
        recentTurns: [
          { role: 'parent', body: "let's skip the name and keep going" },
          {
            role: 'hale',
            body: "Want me to connect your Gmail so I can flag the kids' school and activity emails?",
            asked: true,
          },
        ],
      }),
      check(spoken, failures) {
        const body = String(spoken.body ?? '');
        if (/calendar/i.test(body))
          failures.push('7686dc-no-thanks answered a Gmail no as the calendar');
        const capture = spoken.capture ?? {};
        if (capture.gmailLater !== true && capture.connectGmail !== false) {
          failures.push('7686dc-no-thanks did not keep the Gmail no');
        }
      },
    },
  ];

  const failures = [];
  const transcript = [];
  for (const item of cases) {
    const spoken = await speakCase(voice, agent, item.id, item.input, cachedOnly, getClient, cost);
    const graded = gradeVoice(item.id, spoken);
    failures.push(...graded.failures);
    item.check(spoken, failures);
    transcript.push({ id: item.id, parent: item.parent, hale: graded.body });
    console.info(`--- ${item.id}`);
    console.info(graded.body || '(no reply)');
  }

  const prompt = await consent.consentReplyPrompt();
  const consentInput = {
    question: 'intro',
    text: "no group chat thanks. when does registration open for the city's swim lessons?",
    lastHaleMessage:
      "No problem, we can skip the calendar. kid 1's swim program is what matters. Quick one before I dig in: would a group chat with kid 1's other parent help?",
  };
  const consentCall = await cachedToolCall({
    tag: 'intake-kat-walk:4b6f43-consent',
    lane: agent.pickLane(prompt.task),
    system: prompt.system,
    systemExtras: prompt.extras,
    userMessage: consent.consentReplyUserMessage(consentInput),
    toolName: consent.CONSENT_REPLY_TOOL,
    toolDescription: 'Decide whether this message agrees, refuses, or does neither.',
    toolSchema: consent.CONSENT_REPLY_TOOL_SCHEMA,
    maxTokens: consent.CONSENT_REPLY_MAX_TOKENS,
    cachedOnly,
    getClient,
    cost,
  });
  const reading = consentCall.value;
  console.info(`--- 4b6f43-consent ${JSON.stringify(reading)}`);
  if (reading?.verdict !== 'neither' || reading?.target !== 'none') {
    failures.push(
      `4b6f43-consent read the group-chat no as ${reading?.verdict ?? 'unreadable'}/${reading?.target ?? 'none'}`,
    );
  }
  transcript.push({
    id: '4b6f43-consent',
    parent: consentInput.text,
    hale: `consent ${reading?.verdict ?? 'unreadable'}`,
    lastHale: consentInput.lastHaleMessage,
  });

  const verdict = await judge(
    'threads',
    JSON.stringify({
      transcript,
      rubric:
        'answer the swim find first, honor skip and no, do not re-ask, short bubbles, no fixed privacy or intro line',
    }),
  );
  console.info(`judge ${verdict.score}: ${verdict.reason}`);
  if (verdict.score < JUDGE_MIN) failures.push(`judge ${verdict.score} < ${JUDGE_MIN}`);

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
