// Intake after the friend read (follow-up to #1598). Hard rule #8: no LLM mocking.
//
// The subject is the real onboarding friend voice and the real consent screen,
// with INTAKE_KAT_WALK_ENABLED on, plus the first-text and live-registration
// flags. The turns are the masked Preview lines: fdfb72, 4b6f43, 4e96d8, and
// the repeated-consent "no thanks" from 7686dc, and m_nogmail's
// Gmail no that was followed by a school-or-camp-email re-ask.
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
  'friend-voice-keep-answering',
];

const SCRIPT =
  /Google shares the whole|I only keep|I never send email|closed ones stay closed|no more introductions|next up/i;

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

function bubbleStats(bubbles) {
  const lengths = bubbles.map((b) => b.length).sort((a, b) => a - b);
  const questions = bubbles.map((b) => (b.match(/\?/gu) ?? []).length);
  const count = lengths.length;
  return {
    count,
    median: count ? lengths[Math.floor((count - 1) / 2)] : 0,
    shortShare: count ? lengths.filter((n) => n <= 80).length / count : 0,
    max: count ? lengths[count - 1] : 0,
    questions: questions.reduce((a, b) => a + b, 0),
    maxQuestions: Math.max(0, ...questions),
  };
}

const GIVEN_WORDS = new Set(['Toronto', 'Hale', 'Gmail', 'Google', 'Calendar', 'I', 'OK', 'M4L']);

/** Capitalised words mid-sentence that nobody gave: a child or parent name made up. */
function inventedNames(body) {
  const names = [];
  for (const sentence of body.split(/(?<=[.!?])\s+|\n+/u)) {
    const words = sentence.trim().split(/\s+/u).slice(1);
    for (const word of words) {
      const bare = word.replace(/[^\p{L}'’]/gu, '');
      if (/^\p{Lu}\p{Ll}+$/u.test(bare) && !GIVEN_WORDS.has(bare)) names.push(bare);
    }
  }
  return names;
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

  // VIL-952, Preview Dec 6. After "we're in Toronto with a 2 year old", Hale asked the
  // parent's name; they sent the postal code instead. Both models asked the name again,
  // and 3.8-flash named the child "Teddy", a name nobody gave. Code now closes a name
  // ask that was skipped (machine.ts nameAsked), so the walk is past the name here.
  const unnamedToddler = {
    placeLabel: 'Toronto',
    agesLabel: 'a 2-year-old',
    ageMonths: [24],
    children: [{ name: null, ageMonths: 24 }],
  };
  const katCases = [
    {
      id: 'vil952-postal-after-name-ask',
      parent: 'M4L 1A1',
      input: turn({
        ...unnamedToddler,
        step: 'kids_names',
        parentWords: 'M4L 1A1',
        checklist: known({ kids: false, name: true, gmail: false, calendar: false }),
        recentTurns: [
          {
            role: 'parent',
            body: "hi! a friend said you help with kids activities. we're in Toronto with a 2 year old",
          },
          { role: 'hale', body: 'Glad you found me!\nWhat name do you go by?', asked: true },
        ],
      }),
      check(spoken, failures) {
        const body = String(spoken.body ?? '');
        if (/call you|go by|your (own )?name|name for you/i.test(body)) {
          failures.push('vil952-postal-after-name-ask asked the parent name a second time');
        }
        for (const name of inventedNames(body)) {
          failures.push(`vil952-postal-after-name-ask named someone nobody gave: ${name}`);
        }
      },
    },
    {
      id: 'vil952-first-text-no-invented-name',
      parent: "hi! a friend said you help with kids activities. we're in Toronto with a 2 year old",
      input: turn({
        ...unnamedToddler,
        step: 'names',
        parentWords:
          "hi! a friend said you help with kids activities. we're in Toronto with a 2 year old",
        checklist: known({ kids: false, name: false, gmail: false, calendar: false }),
      }),
      check(spoken, failures) {
        for (const name of inventedNames(String(spoken.body ?? ''))) {
          failures.push(`vil952-first-text-no-invented-name named someone nobody gave: ${name}`);
        }
      },
    },
  ];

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
        if (/first name|what is it\?|\bnames?\b[^.!]*\?/i.test(String(spoken.body ?? ''))) {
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
        if (
          /first name|what is it\?|still need|\bnames?\b[^.!]*\?/i.test(String(spoken.body ?? ''))
        ) {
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
        findLines: [
          'Parent and Tot swim, YMCA, Saturdays 9:00, ages 2 to 4. Registration December 17.',
        ],
        listKind: 'week',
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
        if (/calendar/i.test(body) && /\?/.test(body))
          failures.push('4b6f43-reask asked the calendar after a no');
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
      id: 'c8f537-skate-find',
      parent: "kid 1, he's 5",
      input: turn({
        step: 'find_show',
        parentWords: "kid 1, he's 5",
        placeLabel: 'Milton',
        activity: 'skating',
        agesLabel: '5',
        ageMonths: [60],
        checklist: known({ name: false, gmail: false, calendar: false, coparent: false }),
        findGroups: [
          {
            category: 'skate',
            lines: ['Learn to Skate Level 1, Milton Sports Centre, Saturdays 9:00, ages 4 to 6.'],
          },
        ],
        recentTurns: [
          {
            role: 'parent',
            body: 'hey, my friend said you help find kids activities? need a skating class for my son',
          },
          { role: 'parent', body: 'L9T 2X5' },
        ],
      }),
      check(spoken, failures) {
        const body = String(spoken.body ?? '');
        if (!/skat/i.test(body)) failures.push('c8f537-skate-find did not show the skating class');
        if (/swim/i.test(body)) failures.push('c8f537-skate-find answered skating with swimming');
        if (/\?/.test(body)) failures.push('c8f537-skate-find asked a question on the find');
      },
    },
    {
      id: 'c8f537-skate-nofind',
      parent: "kid 1, he's 5",
      input: turn({
        step: 'names',
        parentWords: "kid 1, he's 5",
        placeLabel: 'Milton',
        activity: 'skating',
        agesLabel: '5',
        ageMonths: [60],
        checklist: known({ name: false, gmail: false, calendar: false, coparent: false }),
        recentTurns: [
          {
            role: 'parent',
            body: 'hey, my friend said you help find kids activities? need a skating class for my son',
          },
          { role: 'parent', body: 'L9T 2X5' },
        ],
      }),
      check(spoken, failures) {
        const body = String(spoken.body ?? '');
        if (/swim/i.test(body)) failures.push('c8f537-skate-nofind answered skating with swimming');
        if (/\bI found\b|found (one|some|a)\b/i.test(body)) {
          failures.push('c8f537-skate-nofind claimed a find that was not made');
        }
      },
    },
    {
      id: '904b35-no-list',
      parent: 'kid 1, 18 months',
      input: turn({
        step: 'names',
        parentWords: 'kid 1, 18 months',
        placeLabel: 'Toronto',
        activity: 'parent and tot music class',
        agesLabel: '18 months',
        ageMonths: [18],
        checklist: known({ name: false, gmail: false, calendar: false, coparent: false }),
        recentTurns: [
          { role: 'parent', body: 'looking for a parent and tot music class near Leslieville' },
          { role: 'parent', body: 'M4M 1H1' },
        ],
      }),
      check(spoken, failures) {
        const body = String(spoken.body ?? '');
        if (/those are|the three|here are the|I found (them|these|three)/i.test(body)) {
          failures.push('904b35-no-list pointed at a list that was never shown');
        }
      },
    },
    {
      id: '2d42b7-calendar',
      parent: 'indoor is fine',
      input: turn({
        step: 'calendar',
        parentWords: 'indoor is fine',
        placeLabel: 'Toronto',
        activity: 'soccer',
        checklist: known({ gmail: true, calendar: false, coparent: false }),
        recentTurns: [
          { role: 'parent', body: 'hi! i want to sign my daughter up for soccer this winter' },
          {
            role: 'hale',
            body: "Before I look at soccer near M5R, do you want to connect your Gmail so I can keep an eye out for kid 1's class emails?",
            asked: true,
          },
        ],
      }),
      check(spoken, failures) {
        const body = String(spoken.body ?? '');
        if (/next up|to start/i.test(body)) failures.push('2d42b7-calendar said "next up"');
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
        if (/gmail|inbox/i.test(body) && /\?/.test(body))
          failures.push('7686dc-no-thanks asked Gmail again after the no');
        const capture = spoken.capture ?? {};
        if (capture.gmailLater !== true && capture.connectGmail !== false) {
          failures.push('7686dc-no-thanks did not keep the Gmail no');
        }
      },
    },
    {
      id: 'm-nogmail-no-thanks',
      parent: 'no thanks',
      input: turn({
        step: 'email',
        parentWords: 'no thanks',
        placeLabel: 'Toronto',
        parentName: 'Maya',
        agesLabel: 'Ellie is 4',
        lastAsk: 'gmail',
        checklist: known({ coparent: true }),
        recentTurns: [
          { role: 'parent', body: "Hi, we're in Toronto M6G. my daughter Ellie is 4" },
          { role: 'parent', body: "I'm Maya" },
          {
            role: 'hale',
            body: 'Do you use Gmail for school or camp emails?',
            asked: true,
          },
        ],
      }),
      check(spoken, failures) {
        const body = String(spoken.body ?? '');
        if (/\?/.test(body) && /gmail|inbox|school or camp email|e-?mail/i.test(body)) {
          failures.push('m-nogmail-no-thanks asked email again after the no');
        }
        if (/\/connect\?|[?&]to=gmail/i.test(body)) {
          failures.push('m-nogmail-no-thanks attached a connect link after the no');
        }
        if (/calendar|group chat|group/i.test(body)) {
          failures.push('m-nogmail-no-thanks offered a new setup right after the no');
        }
        const capture = spoken.capture ?? {};
        if (capture.gmailLater !== true && capture.connectGmail !== false) {
          failures.push('m-nogmail-no-thanks did not keep the Gmail no');
        }
      },
    },
    {
      // Preview n_nogmail: after "no calendar either" the next reply offered a group chat.
      id: 'n-nogmail-calendar-no',
      parent: 'no calendar either',
      input: turn({
        step: 'calendar',
        parentWords: 'no calendar either',
        parentName: 'Maya',
        agesLabel: 'Ellie is 4',
        lastAsk: 'calendar',
        holdOffers: true,
        checklist: known({ gmail: true }),
        recentTurns: [
          { role: 'parent', body: 'no thanks' },
          { role: 'hale', body: "No problem, Maya. We'll leave Gmail for now." },
          { role: 'parent', body: "what's on this weekend for Ellie?" },
          { role: 'hale', body: "I don't have this weekend's listings for Ellie yet, Maya." },
        ],
      }),
      check(spoken, failures) {
        const body = String(spoken.body ?? '');
        if (/group|dad|gmail|inbox|connect|link/i.test(body)) {
          failures.push('n-nogmail-calendar-no offered a setup after the calendar no');
        }
        if (/\?/.test(body)) failures.push('n-nogmail-calendar-no asked after the calendar no');
      },
    },
    {
      id: 'n-nogmail-swim-held',
      parent: 'any swim for a 4 year old?',
      input: turn({
        step: 'coparent',
        parentWords: 'any swim for a 4 year old?',
        parentName: 'Maya',
        agesLabel: 'Ellie is 4',
        holdOffers: true,
        checklist: known({ gmail: true, calendar: true }),
        recentTurns: [
          { role: 'parent', body: 'no calendar either' },
          { role: 'hale', body: "No problem, Maya. We'll leave the calendar for now." },
        ],
      }),
      check(spoken, failures) {
        const body = String(spoken.body ?? '');
        if (/group chat|group|dad|connect|link/i.test(body)) {
          failures.push('n-nogmail-swim-held offered a group chat in the reply after a no');
        }
      },
    },
    {
      // Preview n_nogroup: a calendar link rode the reply to "no group chat thanks".
      id: 'n-nogroup-no',
      parent: 'no group chat thanks',
      input: turn({
        step: 'coparent',
        parentWords: 'no group chat thanks',
        parentName: 'Jordan',
        placeLabel: 'Milton',
        agesLabel: 'Teddy is 3, Ruby is 5',
        checklist: known({ gmail: false, calendar: false, coparent: false }),
        recentTurns: [
          { role: 'parent', body: "I'm Jordan" },
          {
            role: 'hale',
            body: 'Want to start a group chat with the other parent so you both see the plans?',
            asked: true,
          },
        ],
      }),
      check(spoken, failures) {
        const body = String(spoken.body ?? '');
        if (/calendar|gmail|inbox|connect|link/i.test(body)) {
          failures.push('n-nogroup-no offered a connect right after the group chat no');
        }
        if (/\?/.test(body)) failures.push('n-nogroup-no asked after the no');
        if (spoken.capture?.coparentGroup === true)
          failures.push('n-nogroup-no took the no as a yes');
      },
    },
    {
      id: 'n-nogroup-swim-held',
      parent: 'what swim lessons are there for Teddy near me?',
      input: turn({
        step: 'email',
        parentWords: 'what swim lessons are there for Teddy near me?',
        parentName: 'Jordan',
        placeLabel: 'Milton',
        agesLabel: 'Teddy is 3, Ruby is 5',
        holdOffers: true,
        checklist: known({ gmail: false, calendar: false, coparent: true }),
        recentTurns: [
          { role: 'parent', body: 'no group chat thanks' },
          { role: 'hale', body: 'Got it, no group chat then. Thanks, Jordan.' },
        ],
      }),
      check(spoken, failures) {
        const body = String(spoken.body ?? '');
        if (/calendar|gmail|inbox|connect|link/i.test(body)) {
          failures.push('n-nogroup-swim-held offered a connect in the reply after a no');
        }
      },
    },
  ];

  const failures = [];
  const allBubbles = [];
  const transcript = [];
  for (const item of [...katCases, ...cases]) {
    const spoken = await speakCase(voice, agent, item.id, item.input, cachedOnly, getClient, cost);
    const graded = gradeVoice(item.id, spoken);
    failures.push(...graded.failures);
    item.check(spoken, failures);
    transcript.push({
      id: item.id,
      context: item.input.recentTurns.map((t) => `${t.role}: ${t.body}`),
      parent: item.parent,
      data: { findGroups: item.input.findGroups ?? null, findLines: item.input.findLines ?? [] },
      hale: graded.body,
    });
    const stats = bubbleStats(bubblesOf(spoken));
    allBubbles.push(...bubblesOf(spoken));
    for (const bubble of bubblesOf(spoken)) {
      if ((bubble.match(/\?/gu) ?? []).length > 1) {
        failures.push(`${item.id} bubble asks more than one question`);
      }
    }
    console.info(`--- ${item.id}`);
    for (const bubble of bubblesOf(spoken)) console.info(`  [${bubble.length}] ${bubble}`);
    if (bubblesOf(spoken).length === 0) console.info('(no reply)');
    console.info(
      `  stats: bubbles=${stats.count} median=${stats.median} le80=${(stats.shortShare * 100).toFixed(0)}% max=${stats.max} questions=${stats.questions} maxPerBubble=${stats.maxQuestions}`,
    );
  }
  const total = bubbleStats(allBubbles);
  console.info(
    `ALL: bubbles=${total.count} median=${total.median} le80=${(total.shortShare * 100).toFixed(0)}% max=${total.max} questions=${total.questions}`,
  );
  if (total.shortShare < 0.8) {
    failures.push(
      `only ${(total.shortShare * 100).toFixed(0)}% of bubbles are 80 characters or under (need 80%)`,
    );
  }
  if (total.max > 160) failures.push(`longest bubble is ${total.max} characters (max 160)`);
  const seenBubbles = new Map();
  for (const bubble of allBubbles) {
    const key = bubble
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
    seenBubbles.set(key, (seenBubbles.get(key) ?? 0) + 1);
  }
  for (const [key, n] of seenBubbles) {
    if (n > 1 && key.length > 30)
      failures.push(`fixed string: "${key.slice(0, 60)}" sent ${n} times`);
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
  const verdict = await judge(
    'threads',
    JSON.stringify({
      transcript,
      rubric:
        'Each entry is its own separate conversation: grade it only against its own context, and never against another entry. answer the activity they asked for (swim, skating, music) and never swap it, no list claimed that was not shown, answer the swim find first, honor skip and no, do not re-ask, short bubbles, no fixed privacy or intro line',
    }),
  );
  console.info(`judge ${verdict.score}: ${verdict.reason}`);
  if (verdict.score < JUDGE_MIN) {
    console.info(`judge ${verdict.score} < ${JUDGE_MIN} (advisory, not a fail)`);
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
  console.error(err instanceof Error ? (err.stack ?? err.message) : err);
  process.exit(1);
});
