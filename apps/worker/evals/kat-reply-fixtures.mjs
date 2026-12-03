/**
 * K1–K11, the Kat-style reply cases (Sloane, Dec 2). Fictional family. The judge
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
 * A find: first bubble under 30s. The p50 aims (6s / 12s) are the product bar,
 * not this gate.
 */
export const KAT_FIRST_BUBBLE_MS = {
  simple: 12_000,
  lookup: 20_000,
  find: 30_000,
};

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
];

/** Coach replies include coach-bubbles, which moved. Cached-only skips a miss on these
 * and fails if one is still cached. K2 and K5 never reach the coach. Remove an id
 * after its live re-record is committed. */
export const KAT_REPLY_NEEDS_RERECORD = Object.freeze(
  KAT_REPLY_FIXTURES.filter((fixture) => !fixture.expectRoute).map((fixture) => fixture.id),
);
