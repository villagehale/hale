/**
 * Backlog fixtures for the batch decider (PROACTIVE_BATCH_WRITER_ENABLED): the decider
 * reads each queued item's own text (`what`) and when it was queued (`queuedAt`), picks
 * what is still worth telling, and drops the rest (`drop_item_ids`). Modelled on the
 * Dec 7 2026 burst (ten items queued over two weeks released in one review), with an
 * invented household, invented places and invented links only.
 *
 * Every fixture reads on Monday Dec 7 2026 in America/Toronto. The keys follow
 * loadFamilySnapshot's order (apps/web/lib/channel/proactive/snapshot.ts).
 */

const TZ = 'America/Toronto';
/** Monday 10:23 AM local, the review seven minutes before a 10:30 skate. */
const MONDAY_1023 = '2026-12-07T15:23:00.000Z';
/** Monday 8:23 AM local, the first review of the morning. */
const MONDAY_0823 = '2026-12-07T13:23:00.000Z';
const HOUSE = { areaCoarse: null, childAgesYears: [1] };

function candidate(over) {
  return {
    id: over.id,
    kind: over.kind ?? 'email_alert',
    why: over.kind ?? 'email_alert',
    sourceUrl: null,
    worthlessAfter: over.worthlessAfter ?? null,
    parentRequested: false,
    what: over.what,
    queuedAt: over.queuedAt,
  };
}

function snapshot(over) {
  return {
    timeZone: TZ,
    now: over.now ?? MONDAY_1023,
    household: HOUSE,
    calendar: over.calendar ?? [],
    freeWindows: [],
    deadlines: [],
    watches: [],
    candidates: over.candidates,
    recentSends: over.recentSends ?? [{ at: '2026-12-04T15:00:00.000Z', replied: true }],
    unansweredStreak: 0,
    frequencyPreference: null,
    declines: [],
    recentParentTexts: [],
    priorDecisions: [],
  };
}

const SKATE = candidate({
  id: 'skate',
  what: "Heads up, your calendar sent a reminder this morning that Nora's Parent & Tot Skate is today, 10:30 to 11:20 AM at Maple Arena.",
  queuedAt: '2026-12-07T13:31:00.000Z',
});
const PAST_DINNER = candidate({
  id: 'past-dinner',
  what: "Got a booking email from Eventbrite: you're all set for the Family Centre Holiday Dinner on Wednesday, Dec 2 at 5:00 PM. Want me to add it to the calendar?",
  queuedAt: '2026-11-26T19:02:00.000Z',
});
const HAIRCUT_A = candidate({
  id: 'haircut-a',
  kind: 'followup',
  what: 'How did the haircut at Little Clips go? Hope it was an easy one!',
  queuedAt: '2026-11-24T22:10:00.000Z',
});
const HAIRCUT_B = candidate({
  id: 'haircut-b',
  kind: 'followup',
  what: "Hey! How did Nora's haircut go?",
  queuedAt: '2026-11-25T22:12:00.000Z',
});
const WEEKLY = ['2026-11-19', '2026-11-26', '2026-12-03'].map((day, index) =>
  candidate({
    id: `storytime-${index + 1}`,
    what: 'Reminder from the library: Baby Rhyme Time is every Thursday at 10 AM at Elm Street Branch.',
    queuedAt: `${day}T13:05:00.000Z`,
  }),
);
const GYM = candidate({
  id: 'gym',
  kind: 'activity_followup',
  what: 'Oak Gymnastics has a winter parent-and-tot class (18 months to 3 years) running January 4 to March 29.',
  queuedAt: '2026-11-20T17:40:00.000Z',
});

export const PROACTIVE_DECIDER_BATCH_FIXTURES = [
  {
    id: 'same-day-future-kept',
    expect: { action: 'send_now', includes: ['skate'], keeps: ['skate'] },
    snapshot: snapshot({ candidates: [SKATE, PAST_DINNER] }),
  },
  {
    id: 'past-dated-dropped',
    expect: { drops: ['past-dinner'], excludes: ['past-dinner'] },
    snapshot: snapshot({ now: MONDAY_0823, candidates: [PAST_DINNER, GYM] }),
  },
  {
    id: 'near-duplicate-followups',
    expect: {
      atMostOne: ['haircut-a', 'haircut-b'],
      dropsAtLeast: { of: ['haircut-a', 'haircut-b'], n: 1 },
    },
    snapshot: snapshot({ now: MONDAY_0823, candidates: [HAIRCUT_A, HAIRCUT_B] }),
  },
  {
    id: 'repeated-weekly-reminder',
    expect: {
      atMostOne: WEEKLY.map((item) => item.id),
      dropsAtLeast: { of: WEEKLY.map((item) => item.id), n: 2 },
    },
    snapshot: snapshot({ now: MONDAY_0823, candidates: WEEKLY }),
  },
  {
    id: 'whole-backlog',
    expect: {
      action: 'send_now',
      includes: ['skate'],
      keeps: ['skate'],
      drops: ['past-dinner'],
      excludes: ['past-dinner'],
      atMostOne: ['haircut-a', 'haircut-b'],
      dropsAtLeast: { of: WEEKLY.map((item) => item.id), n: 2 },
    },
    snapshot: snapshot({
      candidates: [SKATE, PAST_DINNER, HAIRCUT_A, HAIRCUT_B, ...WEEKLY, GYM],
    }),
  },
];
