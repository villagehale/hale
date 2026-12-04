// VIL-951 · real-model proof for a Toronto Winter 2027 date-only window (Dec 8).
//
// Drives the real heads-up, evening, and morning composers, including the fact
// check and the refusal rewrite. Not named run-*.mjs, and not in CI. There is
// no key on the agent that wrote this: run it where ANTHROPIC_API_KEY is set.
//
//   cd apps/worker
//   HALE_SPEND_LEDGER=$PWD/.spend-ledger \
//     node evals/vil951-heads-up-proof.mjs --max-usd 2 --tries 3
//
// --tries is how many fresh composes of each reminder. A heads-up that refuses
// all three drafts inside one compose is asked once more with those reasons,
// which is the re-queue. Exit 1 when a reminder is unwritten, a bubble is over
// 160 characters, or fewer than 80% of bubbles are at 80 characters or under.

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import { REPO_ROOT, installEvalSpendCap, lazyAnthropic } from './lib/harness.mjs';

const WEB_TSCONFIG = join(REPO_ROOT, 'apps', 'web', 'tsconfig.json');
register({ tsconfig: WEB_TSCONFIG });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

const PAGE = 'https://www.toronto.ca/explore-enjoy/recreation/registration/';
const HEADS_UP = {
  language: 'en',
  now: { date: 'Thursday, December 3, 2026', time: '10:00 a.m.' },
  window: 'Toronto Winter 2027 recreation programs',
  who: 'Max',
  opensOn: 'Tuesday, December 8, 2026',
  opensAt: null,
  residentsFirst: false,
  ageApproximate: false,
  next: 'plan_promised',
};
const EVENING = {
  language: 'en',
  now: { date: 'Monday, December 7, 2026', time: '7:00 p.m.' },
  window: HEADS_UP.window,
  who: 'Max',
  opensAt: null,
  opensOn: HEADS_UP.opensOn,
  link: PAGE,
  portal: null,
  setup: null,
  situation: 'municipal',
  courseName: null,
  ageBand: null,
  children: 1,
  pageShows: null,
};
const MORNING = {
  language: 'en',
  now: { date: 'Tuesday, December 8, 2026', time: '8:00 a.m.' },
  window: HEADS_UP.window,
  portal: null,
  link: PAGE,
  situation: 'opens',
  opensOn: HEADS_UP.opensOn,
  had: null,
  setup: null,
  ageBand: null,
  children: 1,
  pageShows: null,
};

function triesFromArgv(argv) {
  const index = argv.indexOf('--tries');
  const raw = index >= 0 ? argv[index + 1] : '3';
  const tries = Number(raw);
  if (!Number.isInteger(tries) || tries < 1) {
    throw new Error('--tries wants a positive integer');
  }
  return tries;
}

function report(label, text, bubbles) {
  if (!text) {
    console.info(`MISS ${label}`);
    return;
  }
  const lengths = bubbles.map((bubble) => bubble.length);
  console.info(`SENT ${label} | bubbles ${lengths.join(',')} | ${JSON.stringify(text)}`);
}

const headsUp = await importTs(
  join(REPO_ROOT, 'apps/web/lib/registration/sequence/heads-up-compose.ts'),
);
const evening = await importTs(
  join(REPO_ROOT, 'apps/web/lib/registration/sequence/evening-compose.ts'),
);
const morning = await importTs(
  join(REPO_ROOT, 'apps/web/lib/registration/sequence/morning-compose.ts'),
);
const bubblesOf = await importTs(
  join(REPO_ROOT, 'apps/web/lib/registration/sequence/reminder-bubbles.ts'),
);

installEvalSpendCap();
const client = lazyAnthropic('vil951')();
const tries = triesFromArgv(process.argv);
const sent = [];
let missed = 0;

async function oneHeadsUp(index) {
  let note = null;
  let text = await headsUp.composeRegistrationHeadsUp(client, HEADS_UP, 'vil951', {
    onUnwritten: (miss) => {
      note = miss;
    },
  });
  if (!text && note) {
    console.info(`heads-up ${index} refused ${note.refusedBecause.length} claim(s); asking again`);
    text = await headsUp.composeRegistrationHeadsUp(client, HEADS_UP, 'vil951', { note });
  }
  const bubbles = text ? bubblesOf.reminderBubbles(text, 'en') : [];
  report(`heads-up ${index}`, text, bubbles);
  if (!text) missed += 1;
  else sent.push(...bubbles);
}

for (let index = 1; index <= tries; index += 1) {
  await oneHeadsUp(index);
  const eveningText = await evening.composeRegistrationEvening(client, EVENING, 'vil951');
  const eveningBubbles = eveningText ? bubblesOf.reminderBubbles(eveningText, 'en') : [];
  report(`evening ${index}`, eveningText, eveningBubbles);
  if (!eveningText) missed += 1;
  else sent.push(...eveningBubbles);

  const morningText = await morning.composeRegistrationMorning(client, MORNING, 'vil951');
  const morningBubbles = morningText ? bubblesOf.reminderBubbles(morningText, 'en') : [];
  report(`morning ${index}`, morningText, morningBubbles);
  if (!morningText) missed += 1;
  else sent.push(...morningBubbles);
}

const over = sent.filter((bubble) => bubble.length > 160);
const short = sent.filter((bubble) => bubble.length <= 80).length;
const share = sent.length === 0 ? 0 : short / sent.length;
console.info(
  `vil951 | sent ${sent.length} bubbles | ${Math.round(share * 100)}% at or under 80 | over 160: ${over.length} | missed reminders: ${missed}`,
);
if (missed > 0 || over.length > 0 || share < 0.8) process.exit(1);
