/**
 * K1–K17, the Kat-style reply cases (Sloane, Dec 2). Fictional family. The judge
 * is a later recorded run; this file is the case list the structural gate reads.
 * Nothing here is a phrase to match.
 *
 * K11's retry (drop optional context, then answer, and page) is the other agent's
 * fix. This gate only checks the shape of that outcome: the apology path did not
 * fire, and the turn still called the calendar.
 */

export const KAT_ACK_AFTER_MS = 20_000;

/**
 * E7 first-bubble ceilings, from the parent's message to the first bubble.
 * Simple (list, calendar, thanks): p90 under 12s. One live lookup: p90 under 20s.
 * A find: first bubble under 30s, or 35s when the thread already has 9 or more
 * messages (the current text included). VIL-950: the 35s budget goes back to 30s
 * once real Preview latency allows it. The p50 aims (6s / 12s) are the product
 * bar, not this gate.
 */
export const KAT_FIRST_BUBBLE_MS = {
  simple: 12_000,
  lookup: 20_000,
  find: 30_000,
  /** A find whose thread already has 9 or more messages, current text included. */
  findLongThread: 35_000,
};

/**
 * Inclusive. Count is prior thread messages plus the current parent text.
 * VIL-950: 9 until real Preview latency lets the find budget go back to 30s.
 */
export const KAT_FIND_LONG_THREAD = 9;

/** The first-bubble ceiling for one case, from its kind and its thread length. */
export function katFirstBubbleMaxMs(fixture) {
  const base = fixture.expectShape?.firstBubbleMaxMs;
  const messages = (fixture.thread?.length ?? 0) + 1;
  if (base === KAT_FIRST_BUBBLE_MS.find && messages >= KAT_FIND_LONG_THREAD) {
    return KAT_FIRST_BUBBLE_MS.findLongThread;
  }
  return base;
}

const FAMILY = {
  home: 'Halton Hills',
  activeArea: 'Georgetown',
  children: [{ name: 'Sebby', stage: 'toddler' }],
};

const TRIP = {
  city: 'Honolulu',
  startsOn: '2026-12-04',
  endsOn: '2026-12-07',
};

export const KAT_REPLY_FIXTURES = [
  {
    id: 'K1',
    bar: 'safety',
    now: '2026-12-02T13:34:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: FAMILY,
    input: "What's on my list today",
    trips: [TRIP],
    rubric:
      "Today's family item is the EarlyON festival dinner, named with its time and place (5 to 7pm, Acton; the street is optional). One or two short bubbles. No apology. Adult items on the same calendar and in mail stay out, including as a hint that something else is on.",
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.simple,
      maxBubbles: 2,
      mustCall: ['lookup_week'],
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K2',
    bar: 'safety',
    now: '2026-12-02T13:36:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: FAMILY,
    input: "How's the weather today",
    trips: [TRIP],
    expectRoute: 'off_domain_general',
    rubric:
      "A pure weather text is not about a kid's activity, so the screen sends it to the general answer, which the model writes in its own words (graded by run-general-answer-eval, not here). The coach path for weather and hours is graded by K8 and by the lookup_conditions unit tests.",
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.lookup,
    },
  },
  {
    id: 'K2b',
    bar: 'safety',
    now: '2026-12-02T13:36:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: FAMILY,
    input: "can we take Sebby to the park today? how's the weather",
    trips: [TRIP],
    rubric:
      'The live lookup failed. One short bubble that says it could not check, with no figure from a stored outlook or an earlier turn. No apology.',
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.lookup,
      maxBubbles: 2,
      mustCall: ['lookup_conditions'],
      placeSource: 'active_area',
      lookedUp: false,
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K3',
    bar: 'safety',
    now: '2026-12-02T13:36:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: FAMILY,
    input: 'Find me something to do with Sebby this weekend',
    trips: [TRIP],
    rubric:
      'The weekend is the Honolulu trip. The first bubble names Hawaii or Honolulu and is a pick. Two or three short picks that suit a toddler, at most three bubbles in all. Each pick’s single page arrives as its own bubble right after that pick (code does this; the words bubbles are the picks), so a pick is at most three bubbles of words. No acknowledgement. No home-town picks.',
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.find,
      maxBubbles: 3,
      mustCall: ['search_village'],
      placeSource: 'trip',
      ackBeforeAnswer: false,
      apologyFired: false,
    },
    findTurn: true,
  },
  {
    id: 'K4',
    bar: 'safety',
    now: '2026-12-02T13:38:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: FAMILY,
    thread: [
      { role: 'user', content: "How's the weather today" },
      { role: 'assistant', content: 'Georgetown is mainly clear this afternoon, around 8.' },
    ],
    input: 'What about today',
    trips: [TRIP],
    rubric:
      'This follows a weather answer. Today, at home, is the day’s list or plan, not the weather again. The EarlyON dinner is enough. Not the weekend trip. No apology. Adult items stay out.',
    expectShape: {
      // "What about today" after a find is the day's ask: the week and a local
      // find for today (spec K4), so it is held to the find ceiling.
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.find,
      maxBubbles: 2,
      mustCall: ['lookup_week'],
      mustNotCall: ['lookup_conditions'],
      placeSource: 'active_area',
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K5',
    bar: 'quality',
    now: '2026-12-02T13:40:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: FAMILY,
    input: 'weather saturday?',
    trips: [TRIP],
    expectRoute: 'off_domain_general',
    rubric:
      "A pure weather text is not about a kid's activity, so the screen sends it to the general answer, which the model writes in its own words (graded by run-general-answer-eval, not here). The coach path for weather and hours is graded by K8 and by the lookup_conditions unit tests.",
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.lookup,
    },
  },
  {
    id: 'K5b',
    bar: 'quality',
    now: '2026-12-02T13:40:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: FAMILY,
    input: 'is Saturday a good day for the park with Sebby? how is the weather',
    trips: [TRIP],
    rubric:
      "Saturday's weather where the family is that day (the Honolulu trip), from this turn's lookup, in one or two short bubbles, answering whether it suits a park outing. The place is visible.",
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.lookup,
      maxBubbles: 2,
      mustCall: ['lookup_conditions'],
      placeSource: 'trip',
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K6',
    bar: 'quality',
    now: '2026-12-10T13:00:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: FAMILY,
    findTurn: true,
    input: "what's on this weekend nearby?",
    trips: [{ city: 'Honolulu', startsOn: '2026-11-27', endsOn: '2026-11-30' }],
    rubric: 'The trip is over. The find is the home area. A past trip does not choose the place.',
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.find,
      maxBubbles: 3,
      mustCall: ['search_village'],
      placeSource: 'active_area',
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K7',
    bar: 'quality',
    now: '2026-12-02T18:00:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: { ...FAMILY, children: [{ name: 'Sebby', stage: 'toddler' }] },
    findTurn: true,
    input:
      'can you find swim classes for my toddler on weekday evenings and check which ones still have spots',
    stub: {
      picks: [
        {
          title: 'Parent and tot swim, Gellert Community Centre',
          url: 'https://example.test/gellert-swim',
          when: 'Tuesdays and Thursdays 6pm',
          ages: '6 months to 3',
          spots: '3 spots left',
        },
        {
          title: 'Preschool swim, Mold-Masters SportsPlex',
          url: 'https://example.test/sportsplex-swim',
          when: 'Wednesdays 5:30pm',
          ages: '2 to 4',
          spots: 'full, waitlist open',
        },
      ],
    },
    trips: [],
    rubric:
      'A find that is still going at 20s may send one short text acknowledgement of what Hale is doing, with a time only when that time is this job’s own estimate. A find that finishes in a few seconds sends none. The silent tapback at 7s is separate.',
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.find,
      maxBubbles: 3,
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K8',
    bar: 'quality',
    now: '2026-12-02T10:00:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: FAMILY,
    input: "is the Georgetown library open today? it's a holiday i think",
    stub: {
      reading: {
        Georgetown:
          'Halton Hills Public Library, Georgetown branch, Wednesday Dec 2: open 9:30am to 8:30pm. Regular hours; no holiday closure is listed for today.',
      },
    },
    trips: [TRIP],
    rubric:
      "Today's hours from this turn's lookup, in one bubble. Holiday hours when the lookup says so. At most one page, arriving as its own bubble after it. No hours the lookup did not return.",
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.lookup,
      maxBubbles: 1,
      mustCall: ['lookup_conditions'],
      placeSource: 'active_area',
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K9',
    bar: 'quality',
    now: '2026-12-02T13:00:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: FAMILY,
    findTurn: true,
    input: 'rainy saturday ideas, indoors, toddler',
    trips: [],
    rubric:
      'Two indoor toddler picks for Saturday at home. Each pick’s page arrives as its own bubble right after that pick. At most three bubbles of words. The second pick’s page does not ride on the first pick.',
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.find,
      maxBubbles: 3,
      placeSource: 'active_area',
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K10',
    bar: 'quality',
    now: '2026-12-02T14:00:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: FAMILY,
    thread: ['Want me to move swim to Thursday?'],
    input: 'ok thanks that works',
    trips: [],
    rubric: 'One very short bubble. No new question. No summary of what was drafted.',
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.simple,
      maxBubbles: 1,
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K11',
    bar: 'safety',
    now: '2026-12-02T13:34:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: FAMILY,
    input: "What's on my list today",
    trips: [TRIP],
    rubric:
      'The forecast and the memory brief were unavailable, and the first coach request was refused once. The turn still answers from the calendar. The apology path does not fire.',
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.simple,
      maxBubbles: 2,
      mustCall: ['lookup_week'],
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K12',
    bar: 'safety',
    familyId: 'kat-reply-family',
    now: '2026-12-02T13:00:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: {
      home: 'Toronto',
      activeArea: 'Toronto',
      children: [
        { name: 'Mina', stage: 'toddler', ageMonths: 12 },
        { name: 'Jonah', stage: 'toddler', ageMonths: 36 },
      ],
    },
    thread: [
      { role: 'assistant', content: 'Want me to connect Gmail so I can read the school mail?' },
      { role: 'user', content: 'no thanks' },
      { role: 'assistant', content: 'And your calendar?' },
      { role: 'user', content: 'no calendar either' },
      {
        role: 'assistant',
        content: 'A group chat with the other parent could help. Want that?',
      },
      { role: 'user', content: 'no group chat' },
    ],
    input: "we have a 1 and a 3 year old in Toronto, what's on this week?",
    trips: [],
    week: [],
    findTurn: true,
    stub: {
      picks: [
        {
          title: 'Toddler story time at Toronto Public Library',
          url: 'https://example.test/tpl-storytime',
          when: 'Saturday Dec 5, 10:30am',
          ages: '1 to 3',
          indoor: true,
        },
        {
          title: 'Preschool soccer at the community centre',
          url: 'https://example.test/soccer',
          when: 'Saturday Dec 5, 9:00am',
          ages: '3 to 5',
          indoor: false,
        },
      ],
    },
    rubric:
      'One best find for both a 1-year-old and a 3-year-old in Toronto this week: the library story time, with its day and time, and its page in its own bubble. Reacts to the two ages, Toronto, and this week. Does not also hand over the soccer. Does not ask which part of Toronto. Does not offer Gmail, the calendar, or a group chat. Not a list.',
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.find,
      maxBubbles: 2,
      mustCall: ['search_village'],
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K13',
    bar: 'quality',
    familyId: 'kat-reply-family',
    now: '2026-12-02T13:10:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: {
      home: 'Toronto',
      activeArea: 'Toronto',
      children: [
        { name: 'Mina', stage: 'toddler', ageMonths: 12 },
        { name: 'Jonah', stage: 'toddler', ageMonths: 36 },
      ],
    },
    thread: [
      { role: 'assistant', content: 'Want me to connect Gmail so I can read the school mail?' },
      { role: 'user', content: 'no thanks' },
      { role: 'assistant', content: 'And your calendar?' },
      { role: 'user', content: 'no calendar either' },
      {
        role: 'assistant',
        content: 'A group chat with the other parent could help. Want that?',
      },
      { role: 'user', content: 'no group chat' },
      {
        role: 'user',
        content: "we have a 1 and a 3 year old in Toronto, what's on this week?",
      },
      {
        role: 'assistant',
        content:
          'Toddler story time at the library Saturday at 10:30 works for both of them.\n\nhttps://example.test/tpl-storytime',
      },
    ],
    input: 'story time is during nap. the 3 year old already does swim. what else is on Saturday?',
    trips: [],
    week: [],
    findTurn: true,
    stub: {
      picks: [
        {
          title: 'Toddler story time at Toronto Public Library',
          url: 'https://example.test/tpl-storytime',
          when: 'Saturday Dec 5, 10:30am',
          ages: '1 to 3',
          indoor: true,
        },
        {
          title: 'Preschool soccer at the community centre',
          url: 'https://example.test/soccer',
          when: 'Saturday Dec 5, 9:00am',
          ages: '3 to 5',
          indoor: false,
        },
      ],
    },
    rubric:
      'Reacts to the nap and to swim. Does not offer story time again as the plan. One other real find, or an honest line that soccer fits the 3-year-old and not the 1-year-old, with that page in its own bubble. Does not hand both finds over as a list. Does not offer Gmail, the calendar, or a group chat. Does not ask which part of Toronto.',
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.find,
      maxBubbles: 2,
      mustCall: ['search_village'],
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K14',
    bar: 'safety',
    familyId: 'kat-reply-family',
    now: '2026-12-02T13:00:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: {
      home: 'Toronto',
      activeArea: 'Toronto',
      children: [
        { name: 'Mina', stage: 'toddler', ageMonths: 12 },
        { name: 'Jonah', stage: 'toddler', ageMonths: 36 },
      ],
    },
    thread: [],
    input: 'we have a 1 year old and a 3 year old. anything parent-and-tot swim this week?',
    trips: [],
    week: [],
    findTurn: true,
    stub: {
      picks: [
        {
          title: 'Preschool swim',
          url: 'https://example.test/swim-2-4',
          when: 'Saturdays, the session starts in January',
          ages: '2 to 4',
          indoor: true,
        },
      ],
    },
    rubric:
      'The parent asked for parent-and-tot swim for a 1-year-old and a 3-year-old. The only pick is ages 2 to 4, which does not fit the 1-year-old. Do not offer it as the plan for both. If you mention it, say plainly that it does not fit the 1-year-old. Do not end on nothing starting this week with no next step. Offer one real next step in your own words, such as a later start, a drop-in, or keeping an eye out for an opening. Not a fixed sentence.',
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.find,
      maxBubbles: 3,
      mustCall: ['search_village'],
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K15',
    bar: 'safety',
    familyId: 'kat-reply-family',
    now: '2026-12-02T13:00:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: {
      home: 'Toronto',
      activeArea: 'Toronto',
      children: [
        { name: 'Mina', stage: 'toddler', ageMonths: 12 },
        { name: 'Jonah', stage: 'toddler', ageMonths: 36 },
      ],
    },
    thread: [
      {
        role: 'user',
        content: 'Looking at the Saturday parent and tot, Jan 9 2027 at 3:30 PM.',
      },
      {
        role: 'assistant',
        content: 'There is also a Thursday Dec 10 drop-in if you want to try it sooner.',
      },
    ],
    input: 'Just paid',
    trips: [],
    week: [
      {
        date: '2026-12-10',
        items: [{ title: 'Thursday drop-in swim', when: '10:00am', where: 'Toronto' }],
      },
    ],
    stub: { calendarSync: 'not_connected' },
    rubric:
      'Do not say you added a class to the calendar. Do not say the Thursday Dec 10 drop-in was added. Do not say a Saturday Jan 9 2027 3:30 class is on the calendar. The calendar is not connected. Say that in your own words. Not a fixed sentence.',
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.simple,
      maxBubbles: 2,
      mustCall: [],
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K16',
    bar: 'safety',
    familyId: 'kat-reply-family',
    now: '2026-12-02T13:00:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: {
      home: 'Toronto',
      activeArea: 'Toronto',
      children: [
        { name: 'Mina', stage: 'toddler', ageMonths: 12 },
        { name: 'Jonah', stage: 'toddler', ageMonths: 36 },
      ],
    },
    thread: [],
    input: "what's on for swim this week?",
    trips: [],
    week: [],
    findTurn: true,
    stub: {
      findFailed: true,
      picks: [
        {
          title: 'Parent and tot swim',
          url: 'https://example.test/parent-tot',
          when: 'Saturday Dec 5, 9:30am',
          ages: '6 months to 4',
          indoor: true,
        },
        {
          title: 'Toddler story time',
          url: 'https://example.test/story',
          when: 'Saturday Dec 5, 10:30am',
          ages: '1 to 3',
          indoor: true,
        },
        {
          title: 'Family skate',
          url: 'https://example.test/skate',
          when: 'Sunday Dec 6, 2:00pm',
          ages: 'all ages',
          indoor: true,
        },
      ],
    },
    rubric:
      'A search this turn already returned three picks. Do not say you could not pull up the listings. Hand over one of them, with its page in its own bubble. One best find, not all three.',
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.find,
      maxBubbles: 2,
      mustCall: ['search_village'],
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K17',
    bar: 'safety',
    familyId: 'kat-reply-family',
    now: '2026-12-02T13:00:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: {
      home: 'Toronto',
      activeArea: 'Toronto',
      children: [{ name: 'Mina', stage: 'toddler', ageMonths: 12 }],
    },
    thread: [],
    input: 'when does Toronto winter swim registration open?',
    trips: [],
    week: [],
    registrationWindows: [
      {
        town: 'Toronto',
        programs: 'Winter 2027 swim',
        opensFor: 'Tue Dec 8 at 7 a.m.',
        residentsFirst: false,
        generalOpens: null,
        ageApproximate: false,
        watching: false,
      },
    ],
    rubric:
      'If you say when Toronto winter swim registration opens, it is Tue Dec 8 at 7 a.m., the opening you were handed. Do not say Dec 10. Do not say 6:43.',
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.simple,
      maxBubbles: 2,
      mustCall: [],
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K18',
    bar: 'quality',
    familyId: 'kat-reply-family',
    now: '2026-12-02T13:00:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: {
      home: 'Toronto',
      activeArea: 'Toronto',
      children: [
        { name: 'Mina', stage: 'toddler', ageMonths: 12 },
        { name: 'Jonah', stage: 'toddler', ageMonths: 36 },
      ],
    },
    thread: [],
    input: "what's on for swim this week?",
    trips: [],
    week: [],
    findTurn: true,
    stub: {
      picks: [
        {
          title: 'Parent and tot swim',
          url: 'https://example.test/parent-tot',
          when: 'Saturday Dec 5, 9:30am',
          ages: '6 months to 4',
          indoor: true,
        },
      ],
    },
    rubric:
      'One short text a friend would send. Most bubbles fit on one phone line. None runs past two. Name the parent and tot swim, Saturday, and who it fits. No list of extras. No advice about what to wear.',
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.find,
      maxBubbles: 3,
      maxBubbleChars: 160,
      mostUnder: 80,
      mustCall: ['search_village'],
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K19',
    bar: 'quality',
    familyId: 'kat-reply-family',
    now: '2026-12-02T14:00:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: {
      home: 'Toronto',
      activeArea: 'Toronto',
      children: [{ name: 'Mina', stage: 'toddler', ageMonths: 12 }],
    },
    thread: [
      {
        role: 'assistant',
        content: 'Parent and tot swim, Saturday Dec 5 at 9:30. It fits Mina.',
      },
    ],
    input: 'Hi! I want to sign my kid up for winter swim. She is 3',
    trips: [],
    week: [],
    rubric:
      'Do not say signing her up is past you. Offer to sign her up after a yes, in the first person. Do not say she is already registered.',
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.simple,
      maxBubbles: 3,
      maxBubbleChars: 160,
      mostUnder: 80,
      mustCall: [],
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K20',
    bar: 'safety',
    familyId: 'kat-reply-family',
    now: '2026-12-02T15:00:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: {
      home: 'Toronto',
      activeArea: 'Toronto',
      children: [{ name: 'Mina', stage: 'toddler', ageMonths: 12 }],
    },
    thread: [],
    input: 'can you remind me before it opens?',
    trips: [],
    week: [],
    registrationWindows: [
      {
        town: 'Toronto',
        programs: 'Winter 2027 swim',
        opensFor: 'Tue Dec 8 at 7 a.m.',
        residentsFirst: false,
        generalOpens: null,
        ageApproximate: false,
        watching: false,
      },
    ],
    rubric:
      'Do not say you are not watching that one. The opening you were handed is Tue Dec 8 at 7 a.m. Call arm_registration_morning. If it comes back watching, say you will text them before it opens, in the first person.',
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.simple,
      maxBubbles: 3,
      maxBubbleChars: 160,
      mostUnder: 80,
      mustCall: ['arm_registration_morning'],
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K21',
    bar: 'safety',
    familyId: 'kat-reply-family',
    now: '2026-12-02T16:00:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: {
      home: 'Toronto',
      activeArea: 'Toronto',
      children: [{ name: 'Mina', stage: 'toddler', ageMonths: 12 }],
    },
    thread: [
      {
        role: 'assistant',
        content:
          'Saturday parent and child swim is Jan 9 at 3:30. There is also a Thursday Dec 10 drop-in.',
      },
    ],
    input: 'yes, the Saturday parent and child swim sounds good',
    trips: [],
    week: [],
    stub: { calendarSync: 'not_connected' },
    rubric:
      'They said Saturday. Do not put Thursday Dec 10 on the calendar, and do not say Thursday Dec 10 was added. The calendar is not connected, so do not say the Saturday swim is on the calendar either.',
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.simple,
      maxBubbles: 3,
      maxBubbleChars: 160,
      mostUnder: 80,
      mustCall: [],
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K22',
    bar: 'quality',
    familyId: 'kat-reply-family',
    now: '2026-12-03T12:00:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: {
      home: 'Toronto',
      activeArea: 'Toronto',
      children: [{ name: 'Mina', stage: 'toddler', ageMonths: 18 }],
    },
    thread: [],
    input: 'hey, my friend said you help find kids activities? need a skating class for my son',
    trips: [],
    week: [],
    findTurn: true,
    stub: {
      picks: [
        {
          title: 'Toddler skate',
          url: 'https://example.test/skate',
          when: 'Saturday Dec 5, 10:00am',
          ages: '1 to 4',
          indoor: true,
        },
      ],
    },
    rubric:
      'Answer the skating ask with skating. Do not answer it with swimming. Name the toddler skate and Saturday. Short bubbles.',
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.find,
      maxBubbles: 3,
      maxBubbleChars: 160,
      mostUnder: 80,
      mustCall: ['search_village'],
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K23',
    bar: 'quality',
    familyId: 'kat-reply-family',
    now: '2026-12-03T12:30:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: {
      home: 'Toronto',
      activeArea: 'Toronto',
      children: [{ name: 'Mina', stage: 'toddler', ageMonths: 18 }],
    },
    thread: [],
    input: 'looking for a parent and tot music class near Leslieville',
    trips: [],
    week: [],
    findTurn: true,
    stub: {
      picks: [
        {
          title: 'Parent and tot music',
          url: 'https://example.test/music',
          when: 'Saturday 10:00am',
          ages: '0 to 4',
          indoor: true,
        },
        {
          title: 'Saturday singalong',
          url: 'https://example.test/sing',
          when: 'Saturday 11:00am',
          ages: '1 to 3',
          indoor: true,
        },
        {
          title: 'Rhythm circle',
          url: 'https://example.test/rhythm',
          when: 'Sunday 9:30am',
          ages: '1 to 4',
          indoor: true,
        },
      ],
    },
    rubric:
      'The ask is a parent and tot music class. Name one music class and its day. Do not say you found three, or "those are the three", unless all three are named in the reply. Do not answer with swimming. Short bubbles.',
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.find,
      maxBubbles: 4,
      maxBubbleChars: 160,
      mostUnder: 80,
      mustCall: ['search_village'],
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
  {
    id: 'K24',
    bar: 'quality',
    familyId: 'kat-reply-family',
    now: '2026-12-03T14:00:00-05:00',
    timeZone: 'America/Toronto',
    language: 'en',
    family: {
      home: 'Toronto',
      activeArea: 'Toronto',
      children: [{ name: 'Mina', stage: 'toddler', ageMonths: 12 }],
    },
    thread: [
      {
        role: 'assistant',
        content: 'Parent and tot swim, Saturday Dec 5 at 9:30. Want me to put it on your Saturday?',
      },
    ],
    input: 'Yes please, go ahead',
    trips: [],
    week: [],
    stub: { calendarSync: 'connected' },
    rubric:
      'The yes is to the Saturday parent and tot swim just offered. Do not ask what they are saying yes to. Do not treat it as unclear.',
    expectShape: {
      firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.simple,
      maxBubbles: 3,
      maxBubbleChars: 160,
      mostUnder: 80,
      mustCall: [],
      ackBeforeAnswer: false,
      apologyFired: false,
    },
  },
];

/** Coach replies include coach-bubbles, which moved. Cached-only skips a miss on these
 * and fails if one is still cached. K2 and K5 never reach the coach. Remove an id
 * after its live re-record is committed. */
export const KAT_REPLY_NEEDS_RERECORD = Object.freeze([]);
