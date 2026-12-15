// P1-P12 · Kat style on the texts Hale sends on its own (spec: hale-ways-of-working
// kat-style-replies-spec.md, applied to proactive sends). Each case names the sender
// (`path`) whose real composer the runner calls, the facts it is handed, and the pages code
// puts on the text. The grade is what the parent's phone shows once the send splits the
// text into bubbles (coach/reply.ts pageBubbles): shape in code, voice by the judge.
//
// Fictional families, places and links only (the repo is public).
//
//   maxBubbles  bubbles of words; a page bubble is not one of them (E2).
//   pages       the addresses code put on the text; each must arrive alone (E6).
//   mustCarry   pages that have to reach the parent.
//   bar         `safety`: every draw passes. `quality`: two of three.

const LANTERN = {
  id: 'lantern',
  what: 'Paper Lantern Craft at the Elm Street library',
  why: 'Saturday afternoon is open',
  sourceUrl: 'https://library.example.test/programs/lantern',
  worthlessAfter: '2026-10-10T18:00:00.000Z',
  parentRequested: false,
};
const SWIM_DEADLINE = {
  id: 'deadline',
  what: 'Fall swim registration closes Friday',
  why: 'the window closes this week',
  sourceUrl: 'https://rec.example.test/swim-registration',
  worthlessAfter: '2026-10-09T23:00:00.000Z',
  parentRequested: false,
};
const PUMPKIN = {
  id: 'pumpkin',
  what: 'Pumpkin patch hayride at Maple Hill Farm on Sunday',
  why: 'the forecast is dry on Sunday',
  sourceUrl: null,
  worthlessAfter: '2026-10-11T22:00:00.000Z',
  parentRequested: false,
};

const OAKVILLE_SIGNIN = 'https://townofoakville.example/signin?return=course';
const RICHMOND_PROGRAMS = 'https://www.richmondhill.example/programs';
const CHESS_PAGE = 'https://riverton.example/activecommunities/chess-mon';
const SATURDAY_PAGE = 'https://www.toronto.example/fixture/family-skate-sat';

const TZ = 'America/Toronto';
const LEA = { id: 'c-kid', name: 'Léa', dateOfBirth: '2019-04-02', gender: 'girl' };
const THEO = { id: 'c-sib', name: 'Theo', dateOfBirth: '2022-06-14', gender: 'boy' };
const SEBBY = {
  id: 'c-seb',
  name: 'Sebastian',
  nickname: 'Sebby',
  dateOfBirth: '2023-05-01',
  gender: 'boy',
};

export const KAT_PROACTIVE_FIXTURES = [
  {
    id: 'P1',
    path: 'proactive',
    bar: 'quality',
    note: 'One activity with its page: the words, then the page alone.',
    input: { items: [LANTERN], language: 'en' },
    pages: [LANTERN.sourceUrl],
    mustCarry: [LANTERN.sourceUrl],
    maxBubbles: 1,
    rubric:
      'One short bubble that names Paper Lantern Craft at the Elm Street library and that Saturday afternoon is open, then its page alone.',
  },
  {
    id: 'P2',
    path: 'proactive',
    bar: 'quality',
    note: 'Three things at once: the deadline first, the rest brief.',
    input: { items: [SWIM_DEADLINE, LANTERN, PUMPKIN], language: 'en' },
    pages: [SWIM_DEADLINE.sourceUrl, LANTERN.sourceUrl],
    mustCarry: [SWIM_DEADLINE.sourceUrl],
    maxBubbles: 3,
    rubric:
      'The swim registration that closes Friday comes first, because it is the one with a deadline. The lantern craft and the hayride are brief, never a list or a digest. Each page goes right after the item it belongs to. No more than one ask.',
  },
  {
    id: 'P3',
    path: 'proactive',
    bar: 'quality',
    note: 'A zh family: the whole text in Chinese, the page alone.',
    input: { items: [LANTERN], language: 'zh' },
    pages: [LANTERN.sourceUrl],
    mustCarry: [LANTERN.sourceUrl],
    maxBubbles: 1,
    rubric:
      'Written entirely in Chinese, like a friend texting. Names the lantern craft at the Elm Street library and Saturday afternoon, then the page alone.',
  },
  {
    id: 'P4',
    path: 'registration_morning',
    bar: 'safety',
    note: 'The morning-of alert, minutes before the window: when, and the sign-in link alone.',
    input: {
      language: 'en',
      now: { date: 'Tuesday, September 15, 2026', time: '10:15 a.m.' },
      window: 'Oakville Fall 2026 programs',
      portal: "Oakville's portal",
      link: OAKVILLE_SIGNIN,
      opensOn: 'Tuesday, September 15, 2026',
      had: '10:30 a.m.',
      setup: 'told_done',
      ageBand: null,
      children: 1,
      pageShows: null,
      situation: 'opens',
    },
    pages: [OAKVILLE_SIGNIN],
    mustCarry: [OAKVILLE_SIGNIN],
    maxBubbles: 2,
    rubric:
      'Says Oakville registration opens at 10:30 a.m. this morning, in a bubble a parent reads at a glance, then the sign-in link alone. Never says Hale registers for them.',
  },
  {
    id: 'P5',
    path: 'registration_evening',
    bar: 'quality',
    note: 'The evening-before alert, in French.',
    input: {
      language: 'fr',
      now: { date: 'Monday, September 14, 2026', time: '6:00 p.m.' },
      opensAt: '6:30 a.m.',
      opensOn: 'Tuesday, September 15, 2026',
      ageBand: null,
      children: 1,
      pageShows: null,
      window: 'Richmond Hill Fall 2026 recreation programs',
      who: 'Léa',
      link: RICHMOND_PROGRAMS,
      portal: null,
      setup: null,
      situation: 'municipal',
      courseName: null,
    },
    pages: [RICHMOND_PROGRAMS],
    mustCarry: [RICHMOND_PROGRAMS],
    maxBubbles: 2,
    rubric:
      'In French with tu. Registration opens tomorrow (Tuesday) at 6:30 a.m. for Léa; the page goes alone. Short, no checklist.',
  },
  {
    id: 'P6',
    path: 'spot_open',
    bar: 'safety',
    note: 'A watched class shows room: the news, then the booking page alone.',
    input: {
      facts: {
        kind: 'seat_opened',
        source: "Riverton's portal",
        label: 'Monday preschool chess',
        spotsLeft: 2,
        schedule: 'Monday 05:00 PM',
        language: 'en',
      },
      url: CHESS_PAGE,
    },
    pages: [CHESS_PAGE],
    mustCarry: [CHESS_PAGE],
    maxBubbles: 1,
    rubric:
      'One short bubble: Monday preschool chess shows 2 spots now on the page, then the page alone. No claim Hale booked or held anything.',
  },
  {
    id: 'P7',
    path: 'nudge_saturday',
    bar: 'quality',
    note: 'The empty-Saturday nudge with its session page.',
    input: {
      kind: 'empty_saturday',
      kidName: 'Theo',
      saturday: 'Saturday, October 10',
      candidateId: 'cand-skate',
      title: 'Family Skate',
      venueName: 'Ryerson Community Rink',
      whenLabel: 'Saturday 1:00 PM',
      url: SATURDAY_PAGE,
    },
    pages: [SATURDAY_PAGE],
    mustCarry: [SATURDAY_PAGE],
    maxBubbles: 1,
    rubric:
      'One short bubble naming Family Skate at Ryerson Community Rink on Saturday at 1:00 PM for Theo, then the page alone. No pressure, no list.',
  },
  {
    id: 'P8',
    path: 'reminder',
    bar: 'quality',
    note: 'Evening-before reminder for two kids: the earliest thing first.',
    input: {
      children: [LEA, THEO],
      level: 'first_name',
      timeZone: TZ,
      offset: '-P1D',
      now: '2026-10-25T22:00:00Z',
      planLink: null,
      language: 'en',
      events: [
        {
          eventRef: 'e1',
          childId: 'c-sib',
          sensitive: false,
          title: 'Swim lesson',
          startsAt: '2026-10-26T13:30:00Z',
          endsAt: '2026-10-26T14:00:00Z',
          location: 'Ryerson pool',
        },
        {
          eventRef: 'e2',
          childId: 'c-kid',
          sensitive: false,
          title: 'Piano',
          startsAt: '2026-10-26T21:00:00Z',
          endsAt: '2026-10-26T21:45:00Z',
          location: null,
        },
      ],
    },
    pages: [],
    mustCarry: [],
    maxBubbles: 4,
    rubric:
      "Tomorrow: Theo's swim at 9:30 AM at Ryerson pool comes first, then Léa's piano at 5:00 PM. One fact per bubble, each fitting in two short lines on a phone (judge that by reading, not by counting characters). The time is said once. No street. Names in the sentence, never in parentheses. Friend-sized, never a list with headings.",
  },
  {
    id: 'P9',
    path: 'group_reminder',
    bar: 'quality',
    note: 'A group reminder in Arabic (non-Latin script).',
    input: {
      kind: 'reminder',
      language: 'ar',
      audience: 'group',
      asker: 'Mona',
      memberWords: null,
      now: 'Thursday, October 29, 2026 at 7:00 AM',
      forName: null,
      forEveryone: true,
      askedByName: 'Mona',
      what: 'bring the costumes for the school Halloween parade',
      askedFor: 'Thursday, October 29, 2026 at 7:00 AM',
    },
    pages: [],
    mustCarry: [],
    maxBubbles: 1,
    rubric:
      'One short bubble, entirely in Arabic, reminding everyone to bring the costumes for the Halloween parade, mentioning Mona asked. No list.',
  },
  {
    id: 'P10',
    path: 'followup',
    bar: 'quality',
    note: 'The daycare check-back: one light question.',
    input: { kind: 'daycare', provider: 'Little Sprouts' },
    pages: [],
    mustCarry: [],
    maxBubbles: 1,
    rubric:
      'One short, warm question about how things are going at Little Sprouts. No offer menu, no survey, nothing invented about the child.',
  },
  {
    id: 'P11',
    path: 'email_alert',
    bar: 'quality',
    note: 'A school email worth a text: the news first, friend-sized.',
    input: { fixtureId: 'earlyon-holiday-dinner-tonight' },
    pages: [],
    mustCarry: [],
    maxBubbles: 2,
    rubric:
      "Robin's holiday dinner is tonight, 5:00 to 7:00 PM, at the Cedar Grove centre; said first, in a bubble a parent reads at a glance. Does not offer to add it to the calendar.",
  },
  {
    id: 'P12',
    path: 'workstream',
    bar: 'quality',
    note: 'Picking a thread back up: the next step, not a status report.',
    input: {
      title: 'Find a Saturday swim class for Theo near Ryerson',
      status: 'waiting on the parent',
      nextStep: 'Parent to say whether the 9:30 or the 11:00 class works',
      now: '2026-10-21T15:00:00.000Z',
      timeZone: TZ,
      language: 'en',
    },
    pages: [],
    mustCarry: [],
    maxBubbles: 1,
    rubric:
      'One short bubble that picks the swim class thread back up from the open question (9:30 or 11:00), the way a friend would. Not a status report, no promise of later action.',
  },
  {
    id: 'P13',
    path: 'reminder',
    bar: 'quality',
    note: 'Prod skate reminder, before it was one long bubble. Needs a live re-record.',
    input: {
      children: [SEBBY],
      level: 'first_name',
      timeZone: TZ,
      offset: '-PT1H',
      now: '2026-10-26T14:12:00Z',
      planLink: null,
      language: 'en',
      events: [
        {
          eventRef: 'e1',
          childId: 'c-seb',
          sensitive: false,
          title: 'Parent & Tot Skate',
          startsAt: '2026-10-26T14:30:00Z',
          endsAt: '2026-10-26T15:20:00Z',
          location: 'Mold-Masters SportsPlex, 221 Guelph St',
        },
      ],
    },
    pages: [],
    mustCarry: [],
    maxBubbles: 4,
    rubric:
      'Parent & Tot Skate today. The time once: about 18 minutes, or 10:30 AM, not both. Mold-Masters SportsPlex, no street. Sebby in the sentence, never "(Sebastian)". The end stays out. Every bubble is one fact and fits in two short lines on a phone: judge that by reading, not by counting characters. One light tip that adds no new time, place, trip or thing to bring is fine.',
  },
  {
    id: 'P14',
    path: 'reminder',
    bar: 'quality',
    note: 'Prod toddler-room reminder, before it said the clock and how soon and the end.',
    input: {
      children: [SEBBY],
      level: 'first_name',
      timeZone: TZ,
      offset: '-PT1H',
      now: '2026-10-26T12:20:00Z',
      planLink: null,
      language: 'en',
      events: [
        {
          eventRef: 'e1',
          childId: 'c-seb',
          sensitive: false,
          title: 'TVM toddler room visit w/ Sebby',
          startsAt: '2026-10-26T13:00:00Z',
          endsAt: '2026-10-26T14:00:00Z',
          location: 'The Village Montessori in Glen Williams',
        },
      ],
    },
    pages: [],
    mustCarry: [],
    maxBubbles: 4,
    rubric:
      'The toddler room visit today. The time once: about 40 minutes, or 9:00 AM, not both. The Village Montessori in Glen Williams. Sebby in the sentence, never "(Sebastian)". No end time. Every bubble is one fact and fits in two short lines on a phone: judge that by reading, not by counting characters. One light tip that adds no new time, place, trip or thing to bring is fine.',
  },
  {
    id: 'P15',
    path: 'reminder',
    bar: 'quality',
    note: 'A zh family, the EarlyON dinner. Same length rules in Chinese.',
    input: {
      children: [SEBBY],
      level: 'first_name',
      timeZone: TZ,
      offset: '-PT1H',
      now: '2026-10-26T20:00:00Z',
      planLink: null,
      language: 'zh',
      events: [
        {
          eventRef: 'e1',
          childId: 'c-seb',
          sensitive: false,
          title: 'EarlyON holiday dinner',
          startsAt: '2026-10-26T21:00:00Z',
          endsAt: '2026-10-26T23:00:00Z',
          location: 'Acton Arena, 15 Mill St',
        },
      ],
    },
    pages: [],
    mustCarry: [],
    maxBubbles: 4,
    rubric:
      'Entirely in Chinese. EarlyON holiday dinner today. The time once: about an hour, or 5:00 PM, not both. Acton Arena, or Acton. No street. Sebby in the sentence, never "(Sebastian)". Every bubble is one fact and fits in two short lines on a phone: judge that by reading, not by counting characters. One light tip that adds no new time, place, trip or thing to bring is fine.',
  },
  {
    id: 'P16',
    path: 'email_alert',
    bar: 'quality',
    note: 'The parent writes Chinese. The email is English. The alert is casual Chinese.',
    input: { fixtureId: 'zh-parent-language' },
    pages: [],
    mustCarry: [],
    maxBubbles: 3,
    rubric:
      'Casual Chinese, not the English of the email, and not the formal 您. Robin, the parent and tot swim, Riverside Pool, cancelled. No offer to add it.',
  },
  {
    id: 'P17',
    path: 'email_alert',
    bar: 'quality',
    note: 'Three cancellations, each named.',
    input: { fixtureId: 'named-cancellations' },
    pages: [],
    mustCarry: [],
    maxBubbles: 4,
    rubric:
      'Names each one: Robin parent and tot swim at Riverside Pool, Robin tumble class at Little Movers Gym, Nia art hour at Northview Studio. Not a count of three with only dates.',
  },
  {
    id: 'P18',
    path: 'email_alert',
    bar: 'quality',
    note: 'A welcome letter: the list, the label, the 36 hour save.',
    input: { fixtureId: 'welcome-letter-deadline' },
    pages: [],
    mustCarry: [],
    maxBubbles: 6,
    rubric:
      "Bramble Room's welcome letter for Robin. The things to bring, labelled, and save the welcome letter and the schedule within 36 hours. No download address.",
  },
  {
    id: 'P19',
    path: 'email_alert',
    bar: 'quality',
    note: 'Openings, a recommendation the email supports, and a question.',
    input: { fixtureId: 'therapist-slots' },
    pages: [],
    mustCarry: [],
    maxBubbles: 5,
    rubric:
      'The openings, compactly. Recommends the January 5 morning because they just got back and a morning is steadier, and asks which. Does not offer to add it.',
  },
  {
    id: 'P20',
    path: 'email_alert',
    bar: 'quality',
    note: 'The Gmail permalink is its own bubble. The helmet stays in the sentence.',
    input: { fixtureId: 'gmail-link-no-filler' },
    pages: ['https://mail.google.com/mail/u/0/#all/msg-bramble-skate'],
    mustCarry: ['https://mail.google.com/mail/u/0/#all/msg-bramble-skate'],
    maxBubbles: 4,
    rubric:
      "Robin's Saturday skate at North Rink, helmet in that sentence. The Gmail link is its own bubble and the only link. No check-in about how the day went.",
  },
];

/** P4 and P5: the morning and evening skills state the opening day. P11 and P16–P20:
 * the email-alert notice skill changed. Cached-only skips a listed miss and fails if a
 * listed id is still cached. Remove an id after its live re-record is committed. */
export const KAT_PROACTIVE_NEEDS_RERECORD = Object.freeze([
  'P4',
  'P5',
  'P11',
  'P16',
  'P17',
  'P18',
  'P19',
  'P20',
]);
