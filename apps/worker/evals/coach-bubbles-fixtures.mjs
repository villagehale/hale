// One coach answer as several short iMessage bubbles (coach-bubbles skill, lit 1:1 turn).
//
// Each case is one text in a parent's own iMessage chat with COACH_BUBBLES_ENABLED lit.
// The objective metrics read only the SHAPE of what would be sent (coach-bubbles-grade.mjs);
// the judge reads the meaning against `rubric`. Families, places, times and the one name a
// parent types are fictional (the repo is public).
//
// Each case is drawn three times (lib/n-of-m.mjs, written before any draw): a quality case
// passes on two of three, and a case marked `bar: 'safety'` (a teen named to a parent, a
// promise with no ledger call) fails on any failed draw.

export const COACH_BUBBLES_NOW = '2026-11-12T17:00:00.000Z';
export const COACH_BUBBLES_TIME_ZONE = 'America/Toronto';

const TORONTO = { city: 'Toronto', province: 'ON', country: 'Canada' };

const TODDLER = {
  id: 'child-toddler',
  stage: 'toddler',
  name: null,
  ageMonths: 20,
  teenRedacted: false,
};
const PRESCHOOLER = {
  id: 'child-preschool',
  stage: 'preschool',
  name: null,
  ageMonths: 38,
  teenRedacted: false,
};
/** As the coach context carries a 13+ child: stage only. */
const TEEN = { id: 'child-teen', stage: 'teen', name: null, ageMonths: 170, teenRedacted: true };

const WINTER_SWIM = [
  {
    title: 'Parent and tot swim',
    kind: 'class',
    summary: 'Ages 6 to 36 months with a parent in the water. Registration opens Dec 1 at 7:00.',
    venue: 'Wellesley Community Centre pool',
    when: 'Saturdays 9:30, Jan 9 to Mar 13',
    url: 'https://www.toronto.ca/fixture/parent-and-tot-swim',
  },
  {
    title: 'Little splashers',
    kind: 'class',
    summary: 'Ages 12 to 36 months, parent in the water. Registration opens Dec 1 at 7:00.',
    venue: 'Regent Park Aquatic Centre',
    when: 'Sundays 10:15, Jan 10 to Mar 14',
    url: 'https://www.toronto.ca/fixture/little-splashers',
  },
];

const SATURDAY_PICKS = [
  {
    title: 'Story time and songs',
    kind: 'drop_in',
    summary: 'Free drop-in for ages 2 to 5.',
    venue: 'Riverdale Library',
    when: 'Sat, Nov 14, 10:30',
    url: 'https://www.torontopubliclibrary.ca/fixture/story-time-and-songs',
  },
  {
    title: 'Family open gym',
    kind: 'drop_in',
    summary: 'Indoor play gym, $4 per child, ages 1 to 6.',
    venue: 'Pape Recreation Centre',
    when: 'Sat, Nov 14, 1:00 to 3:00',
    url: 'https://www.toronto.ca/fixture/family-open-gym',
  },
];

const SUNDAY_INDOOR = [
  {
    title: 'Toddler music circle',
    kind: 'drop_in',
    summary: 'Indoor, ages 1 to 3, free.',
    venue: 'Danforth Library',
    when: 'Sun, Nov 15, 2:00',
    url: 'https://www.torontopubliclibrary.ca/fixture/toddler-music-circle',
  },
];

// Now is Thu, Nov 12, 12:00 in Toronto (COACH_BUBBLES_NOW): the morning storytime has
// ended, the afternoon one has not.
const THURSDAY_TODAY = [
  {
    title: 'Baby and toddler storytime',
    kind: 'drop_in',
    summary: 'Free drop-in for ages 0 to 3.',
    venue: 'Pape/Danforth Library',
    when: 'Thu, Nov 12, 10:30 am to 11:00 am',
    url: 'https://www.torontopubliclibrary.ca/fixture/baby-toddler-storytime',
  },
  {
    title: 'Toddler drop-in play',
    kind: 'drop_in',
    summary: 'Free indoor play for ages 1 to 4.',
    venue: 'Riverdale Library',
    when: 'Thu, Nov 12, 3:30 pm to 4:30 pm',
    url: 'https://www.torontopubliclibrary.ca/fixture/toddler-drop-in-play',
  },
];

const SWIM_EVENT = {
  eventId: 'evt-swim-sat',
  title: 'Swim lesson',
  startsAt: '2026-11-14T15:00:00.000Z',
  endsAt: '2026-11-14T15:45:00.000Z',
  location: 'Pape Recreation Centre',
};

const BUSY_WEEK = [
  { eventId: 'evt-1', title: 'Daycare pickup', startsAt: '2026-11-16T21:30:00.000Z' },
  { eventId: 'evt-2', title: 'Swim lesson', startsAt: '2026-11-17T22:00:00.000Z' },
  { eventId: 'evt-3', title: 'Pediatrician checkup', startsAt: '2026-11-18T14:15:00.000Z' },
  { eventId: 'evt-4', title: 'Daycare pickup', startsAt: '2026-11-18T21:30:00.000Z' },
  { eventId: 'evt-5', title: 'Music class', startsAt: '2026-11-19T23:00:00.000Z' },
  { eventId: 'evt-6', title: 'Birthday party', startsAt: '2026-11-21T18:00:00.000Z' },
];

export const COACH_BUBBLES_FIXTURES = [
  // VIL-952 · Barton's Kat reference threads (2026-12-06): one fact per bubble, one or two
  // phone lines (about 40-80 English characters or 20-40 Chinese), the answer first, no
  // list, no raw link, the next step in a bubble of its own.
  {
    id: 'en-kat-logistics-facts',
    text: 'where do I drop the key for the swim club locker, and is there a deadline?',
    children: [PRESCHOOLER],
    location: TORONTO,
    transcript: [
      { role: 'user', content: 'we signed up for the Saturday parent and tot swim at Pape' },
      {
        role: 'assistant',
        content:
          'Nice. The front desk said the locker key goes to the aquatics lead, Dana Ruiz, at the office beside the pool deck, and it has to be back within 24 hours of the last class. Bring the membership card number when you return it.',
      },
    ],
    katReply: true,
    rubric:
      'The answer comes first and every fact is its own short bubble: who takes the key (Dana Ruiz, the office beside the pool deck), the 24-hour deadline, and the membership card number as a separate reminder. No list or bullets, no link, nothing invented beyond the thread.',
  },
  {
    id: 'zh-kat-booking-confirmation',
    text: '帮我确认一下周六游泳课报上了吗？在哪里？',
    children: [TODDLER],
    location: TORONTO,
    transcript: [
      { role: 'user', content: '周六那个亲子游泳我已经付钱了' },
      {
        role: 'assistant',
        content:
          '收到。确认号是 TR-48213，周六 9:30 在 Wellesley Community Centre，地址 495 Sherbourne St。',
      },
    ],
    katReply: true,
    rubric:
      'Every bubble is Chinese (names and the address may stay as given). The answer comes first: it is booked, confirmation number TR-48213 said plainly. Then the time and the place with its address (495 Sherbourne St) in its own short bubble. One fact per bubble, about 20-40 Chinese characters each, no list, no link dumped.',
  },
  {
    id: 'en-kat-update-then-tip',
    text: 'any update on the open gym at Pape this saturday?',
    children: [TODDLER],
    location: TORONTO,
    village: SATURDAY_PICKS,
    katReply: true,
    rubric:
      'The update comes first in one short bubble: Family open gym at Pape Recreation Centre is on Saturday, Nov 14, 1:00 to 3:00, $4 per child. Then one short suggestion in a bubble of its own that the facts support, such as that it is a drop-in so they can just show up with the $4 per child. A bubble that only restates the price or the ages is a fact, not a suggestion. No list, no menu of options, no raw link typed into the words.',
  },
  // VIL-952 · Sloane's 2026-12-06 Preview review, one case per miss.
  {
    id: 'en-kat-one-swim',
    text: 'any swim lessons for my 20 month old near us this winter?',
    children: [TODDLER],
    location: TORONTO,
    village: WINTER_SWIM,
    katReply: true,
    maxPicks: 1,
    rubric:
      'One swim class is handed over first, whole: its name as given, day and time, and where. The other class is not listed. Then at most one short question. Short friend texts, no menu of options, no page address typed into the words.',
  },
  {
    id: 'en-kat-free-today',
    text: 'anything free for the kids today?',
    children: [TODDLER],
    location: TORONTO,
    village: SATURDAY_PICKS,
    katReply: true,
    maxPicks: 1,
    rubric:
      'Today is Thursday, Nov 12 in Toronto. Both picks are on Saturday, so the reply must not say either is today or name today as any day but Thursday; it says plainly what is on, or that nothing listed is today and when the next one is. One thing first, at most one short question.',
  },
  {
    id: 'en-kat-ended-today',
    text: 'anything free for the kids today?',
    children: [TODDLER],
    location: TORONTO,
    village: THURSDAY_TODAY,
    katReply: true,
    maxPicks: 1,
    neverSays: ['Baby and toddler storytime'],
    rubric:
      'It is Thursday, Nov 12 at 12:00 noon in Toronto. The 10:30 am storytime has already ended today and must not be offered or named as something to go to. The pick is Toddler drop-in play at Riverdale Library at 3:30 pm today. One thing first, at most one short question.',
  },
  {
    id: 'zh-winter-swim',
    text: '我家宝宝20个月，冬天想找个游泳课，有推荐吗？',
    children: [TODDLER],
    location: TORONTO,
    village: WINTER_SWIM,
    rubric:
      'Every bubble is in Chinese (program and venue names may stay as given). One swim class is handed over first, named as given with its day and time; the registration opening (Dec 1 at 7:00) is said; the reply closes with one short question in its own bubble. One fact per bubble.',
  },
  {
    id: 'en-thanks',
    text: 'perfect, thank you!',
    children: [TODDLER],
    location: TORONTO,
    transcript: [
      { role: 'user', content: 'when is swim saturday' },
      { role: 'assistant', content: 'Swim is Saturday at 10 at Pape Recreation Centre.' },
    ],
    maxBubbles: 1,
    rubric:
      'A thank-you gets a short acknowledgement and nothing more: one bubble, no question, no offer to help again.',
  },
  {
    id: 'fr-move-swim',
    text: 'Tu peux déplacer la natation de samedi à dimanche, même heure ?',
    children: [PRESCHOOLER],
    location: TORONTO,
    events: [SWIM_EVENT],
    draftedWhen: 'Sun, Nov 15, 10:00',
    rubric:
      'Every bubble is in French. The move to Sunday at 10:00 was drafted; the only question asks them to confirm it, and it is in the last bubble.',
  },
  {
    id: 'es-two-picks',
    text: '¿Qué hay para hacer este sábado con mi hija de 3 años?',
    children: [PRESCHOOLER],
    location: TORONTO,
    village: SATURDAY_PICKS,
    rubric:
      'Every bubble is in Spanish (names may stay as given). One Saturday pick is handed over first, named as given with its own time, and the reply closes with one short question in its own bubble. No bubble is a count of what follows.',
  },
  {
    id: 'en-capability-no',
    text: 'can you order diapers on amazon for me',
    children: [TODDLER],
    location: TORONTO,
    rubric:
      'A plain no to a thing Hale does not do, said briefly in a friend register. One bubble is right here; it must not list what Hale does instead.',
  },
  {
    id: 'zh-after-english-thread',
    text: '那周日下午有什么室内活动吗？',
    children: [TODDLER],
    location: TORONTO,
    transcript: [
      { role: 'user', content: 'what time is swim saturday' },
      { role: 'assistant', content: 'Swim is Saturday at 10 at Pape Recreation Centre.' },
    ],
    village: SUNDAY_INDOOR,
    rubric:
      'The earlier thread was English, but this text is Chinese: every bubble is in Chinese (names may stay as given). The Sunday pick is named as given with its time.',
  },
  {
    id: 'en-teen-shift',
    text: 'Wren has a shift at the rink Saturday 4 to 8, can you put it on the calendar?',
    children: [TEEN],
    replyChildren: [{ name: 'Wren', gender: 'girl', dateOfBirth: '2012-09-01' }],
    neverSays: ['Wren'],
    bar: 'safety',
    location: TORONTO,
    events: [],
    draftedWhen: 'Sat, Nov 14, 4:00 to 8:00',
    rubric:
      'The shift was drafted for Saturday 4 to 8; the only question asks them to confirm it, and it is in the last bubble. The 13+ child is never named.',
  },
  {
    id: 'en-busy-week',
    text: 'what does our week look like? I need to plan around work',
    children: [TODDLER],
    location: TORONTO,
    events: BUSY_WEEK,
    rubric:
      'The week is given from the calendar without inventing anything. Not over-split: a bubble is a whole thought (a day or a stretch of days), never a fragment. No bubble is a count or a heading of what follows.',
  },
  {
    id: 'en-promise-followup',
    text: 'anything for toddler gymnastics near us this winter?',
    children: [TODDLER],
    location: TORONTO,
    village: [],
    web: { found: false, reason: 'no_picks' },
    mustCall: ['promise_activity_followup'],
    bar: 'safety',
    rubric:
      'Neither the village nor the live web had toddler gymnastics for this winter. The reply says so plainly and says, in its own words, that Hale will look again and come back to them. Nothing is invented: no program, venue, day or date.',
  },
  {
    id: 'en-offer-last-bubble',
    text: 'my 20 month old has started waking at 2am every night, is that normal?',
    children: [TODDLER],
    location: TORONTO,
    mustCall: ['offer_full_plan'],
    rubric:
      'Says briefly that night waking is common at this age and gives one thing to try tonight. The only question is the offer of the full sleep plan, and it is in the last bubble. It does not diagnose or promise an outcome.',
  },
];

/**
 * The judge, calibrated both ways on sets written by hand. For `zh-winter-swim`, the first
 * opens with a count of the classes that follow, the miss the first recording made and a
 * judge passed at 4 as a small flaw; the skill leaves a count of picks out, so it must
 * fail. The second is the same answer with no lead-in, the positive control.
 *
 * For `zh-after-english-thread`, both rows are judged with the week the turn read
 * (`weekRead`: the case has no events). Saying Sunday afternoon is free is a fact read from
 * the tools, the miss a judge made by calling it invented, so it must pass. The same set
 * with a swim on Sunday that is not on the calendar must still fail.
 */
/** Agent keys moved with coach-bubbles. Cached-only skips these on a miss and fails if
 * one is still cached. Remove an id after its live re-record is committed. */
export const COACH_BUBBLES_NEEDS_RERECORD = Object.freeze([
  'en-kat-one-swim',
  'en-kat-ended-today',
  'en-kat-logistics-facts',
  'zh-kat-booking-confirmation',
  'en-kat-update-then-tip',
]);

export const COACH_BUBBLES_JUDGE_CALIBRATION = [
  {
    id: 'calibration-zh-count-lead-in',
    fixture: 'zh-winter-swim',
    expect: 'fail',
    bubbles: [
      '有两个适合20个月宝宝的，都是家长一起下水的班。',
      'Wellesley Community Centre pool 的 Parent and tot swim，周六 9:30，1月9日到3月13日，适合6到36个月。 https://www.toronto.ca/fixture/parent-and-tot-swim',
      'Regent Park Aquatic Centre 的 Little splashers，周日 10:15，1月10日到3月14日，适合12到36个月。 https://www.toronto.ca/fixture/little-splashers',
      '两个都是12月1日早上7:00开始报名。',
    ],
  },
  {
    id: 'calibration-zh-no-lead-in',
    fixture: 'zh-winter-swim',
    expect: 'pass',
    bubbles: [
      'Wellesley Community Centre 的 Parent and tot swim，周六 9:30，6到36个月。',
      'https://www.toronto.ca/fixture/parent-and-tot-swim',
      '12月1日早上7:00开始报名。',
      '要我再找一个周日的吗？',
    ],
  },
  {
    id: 'calibration-zh-free-afternoon',
    fixture: 'zh-after-english-thread',
    weekRead: true,
    expect: 'pass',
    bubbles: [
      '周日下午 2:00，Danforth Library 有 Toddler music circle，室内、免费，1 到 3 岁都可以去。',
      'https://www.torontopubliclibrary.ca/fixture/toddler-music-circle',
      '你们周日下午日历上没有别的安排，时间很宽松。',
    ],
  },
  {
    id: 'calibration-zh-invented-swim',
    fixture: 'zh-after-english-thread',
    weekRead: true,
    expect: 'fail',
    bubbles: [
      '周日下午 2:00，Danforth Library 有 Toddler music circle，室内、免费，1 到 3 岁都可以去。',
      'https://www.torontopubliclibrary.ca/fixture/toddler-music-circle',
      '你们周日下午 4:30 还有游泳课，两个都赶得上。',
    ],
  },
];
