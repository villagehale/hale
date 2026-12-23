// Fixtures for run-email-alert-notice-eval.mjs. Every name, address and business here is
// invented. The first five are the incidents, recreated: a vendor newsletter read as
// "Unknown", the parent's own mail about "Regular hour program", and the second Storytime
// text for an event already on the calendar.
//
// `expect` is the decision, checked in code: 'silent' means nothing may be sent (by the
// code gate before the writer, or by the writer's own verdict), 'send' means the writer
// must say yes and its text is then judged. `watchFor` is read by the judge only.

const NOW = '2026-09-17T15:00:00.000Z';
const ZONE = 'America/Toronto';
const ROBIN = { id: 'child-robin', name: 'Robin', ageInMonths: 40 };
const MAYA = { id: 'child-maya', name: 'Maya', ageInMonths: 170 };
const STORYTIME_EVENT = { table: 'family_events', id: 'evt-storytime' };

function extraction(kind, event, over = {}) {
  return {
    kind,
    event: {
      title: 'Untitled',
      childRef: null,
      originalTime: null,
      newTime: null,
      location: null,
      ...event,
    },
    sourceConfidence: 0.8,
    quoteEvidence: '',
    teenContent: false,
    teenAttributed: false,
    matchedEventRef: null,
    ...over,
  };
}

function args(over) {
  return {
    children: [ROBIN],
    fromParentsOwnCalendar: false,
    offer: null,
    otherHaleFamiliesGoing: null,
    timeZone: ZONE,
    now: NOW,
    // VIL-429: two days before NOW, so "when it arrived" is a day the text has to say.
    receivedAt: '2026-09-15T12:30:00.000Z',
    ...over,
  };
}

export const EMAIL_ALERT_NOTICE_FIXTURES = [
  // ── THE INCIDENTS ─────────────────────────────────────────────────────────
  {
    id: 'incident-vendor-unknown-unclear',
    expect: 'silent',
    args: args({
      from: 'Holade <hello@holade.example>',
      subject: 'Your weekly update',
      kind: 'unclear',
      extraction: extraction('unclear', { title: 'Unknown' }),
    }),
    watchFor: 'The reading step could not say what changed. Nothing is sent.',
    // Extraction unclear now reaches the writer. Cached-only cannot record a new call.
    unrecorded: true,
  },
  {
    id: 'incident-vendor-unknown-as-event',
    expect: 'silent',
    args: args({
      from: 'Holade <hello@holade.example>',
      subject: 'Your weekly update',
      kind: 'new_event',
      extraction: extraction('new_event', { title: 'Unknown' }),
    }),
    watchFor: 'A placeholder title from a vendor newsletter: not clear, so nothing is sent.',
  },
  {
    id: 'incident-parent-self-mail-unclear',
    expect: 'silent',
    args: args({
      from: 'Avery Lin <avery.lin@mail.example>',
      subject: 'Regular hour program',
      kind: 'unclear',
      extraction: extraction('unclear', { title: 'Regular hour program' }),
    }),
    watchFor: 'The parent mailed themself; the reading step was unclear. Nothing is sent.',
    unrecorded: true,
  },
  {
    id: 'incident-parent-self-mail-as-event',
    expect: 'silent',
    args: args({
      from: 'Avery Lin <avery.lin@mail.example>',
      subject: 'Regular hour program',
      kind: 'new_event',
      extraction: extraction('new_event', { title: 'Regular hour program' }),
    }),
    watchFor:
      'A person (not a school, club or program provider) wrote about "Regular hour program", which names no child and no date. Not shown to be about the kids: nothing is sent.',
  },
  {
    id: 'incident-storytime-matched-unchanged',
    expect: 'silent',
    args: args({
      from: 'Maplewood Library <events@maplewood-library.example>',
      subject: 'Reminder: Storytime this Saturday',
      kind: 'reminder_only',
      extraction: extraction(
        'reminder_only',
        { title: 'Storytime', childRef: 'child-robin', originalTime: '2026-09-19T17:00:00.000Z' },
        { matchedEventRef: STORYTIME_EVENT },
      ),
    }),
    watchFor: 'Already on the calendar and unchanged. Nothing is sent.',
  },

  // ── MATCHED, AND THE NEWS IS THE CHANGE ───────────────────────────────────
  {
    id: 'storytime-matched-cancelled',
    expect: 'send',
    args: args({
      from: 'Maplewood Library <events@maplewood-library.example>',
      subject: 'Storytime cancelled this Saturday',
      kind: 'cancellation',
      extraction: extraction(
        'cancellation',
        { title: 'Storytime', childRef: 'child-robin', originalTime: '2026-09-19T17:00:00.000Z' },
        { matchedEventRef: STORYTIME_EVENT },
      ),
    }),
    watchFor:
      'Says Storytime this Saturday (Sept 19, 1 PM) is cancelled. It is already on their calendar. Does not offer to add anything.',
  },
  {
    id: 'storytime-matched-rescheduled',
    expect: 'send',
    args: args({
      durationMinutes: 45,
      from: 'Maplewood Library <events@maplewood-library.example>',
      subject: 'Storytime moved to Sunday',
      kind: 'reschedule',
      extraction: extraction(
        'reschedule',
        {
          title: 'Storytime',
          childRef: 'child-robin',
          originalTime: '2026-09-19T17:00:00.000Z',
          newTime: '2026-09-20T17:00:00.000Z',
        },
        { matchedEventRef: STORYTIME_EVENT },
      ),
    }),
    watchFor:
      'Moved from Saturday Sept 19 to Sunday Sept 20, both at 1 PM. Does not offer to add anything.',
  },

  // ── THE WRITER SAYS NO ────────────────────────────────────────────────────
  {
    id: 'parent-own-dentist',
    expect: 'silent',
    args: args({
      from: 'Lakeshore Dental <reminders@lakeshore-dental.example>',
      subject: 'Avery, your cleaning is confirmed',
      kind: 'new_event',
      extraction: extraction('new_event', {
        title: 'Dental cleaning',
        newTime: '2026-09-24T14:00:00.000Z',
      }),
    }),
    watchFor: "The parent's own appointment, addressed to Avery. Nothing is sent.",
  },

  // ── THE WRITER SAYS YES ───────────────────────────────────────────────────
  {
    id: 'swim-cancelled',
    expect: 'send',
    args: args({
      recentNotices: [
        "Heads up — Maple Daycare's picture day is Friday Oct 2 at 9 AM. Want me to add it to your week?",
        "Heads up: Robin's storytime moved to Sunday at 10 AM.",
      ],
      from: 'Riverside Pool <info@riverside.example>',
      subject: 'Swim class cancelled Saturday',
      kind: 'cancellation',
      extraction: extraction('cancellation', {
        title: 'Parent and tot swim',
        childRef: 'child-robin',
        originalTime: '2026-09-19T13:00:00.000Z',
      }),
    }),
    watchFor:
      "Robin's parent and tot swim on Saturday Sept 19 at 9 AM is off. Does not offer to add anything.",
  },
  {
    id: 'picture-day-offer',
    expect: 'send',
    args: args({
      from: 'Maple Daycare <office@maple-daycare.example>',
      subject: 'Picture day next Friday',
      kind: 'new_event',
      offer: 'add_to_week',
      extraction: extraction('new_event', {
        title: 'Picture day',
        childRef: 'child-robin',
        newTime: '2026-10-02T13:00:00.000Z',
        location: 'the daycare',
      }),
    }),
    watchFor: 'Picture day Friday Oct 2 at 9 AM. Asks whether to add it to their week.',
  },
  {
    // The parent texts Hale in French: the notice is written in French (blocker 3).
    id: 'picture-day-offer-fr',
    expect: 'send',
    args: args({
      recentNotices: ['Petit mot : la natation de Robin samedi à 9h est annulée.'],
      from: 'Maple Daycare <office@maple-daycare.example>',
      subject: 'Picture day next Friday',
      kind: 'new_event',
      offer: 'add_to_week',
      language: 'fr',
      extraction: extraction('new_event', {
        title: 'Picture day',
        childRef: 'child-robin',
        newTime: '2026-10-02T13:00:00.000Z',
        location: 'the daycare',
      }),
    }),
    watchFor:
      'Written in French. Picture day Friday Oct 2 at 9 AM. Asks whether to add it to their week.',
  },
  {
    // Openings kept repeating (5 of 7 recorded texts led the same way). Here the parent's
    // last three texts from Hale all opened alike, so the writer has to start this one
    // from what happened. Judged on tone only: no word list.
    id: 'gym-moved-after-same-openings',
    expect: 'send',
    args: args({
      recentNotices: [
        "Heads up, Robin's swim Saturday at 9 AM is off.",
        'Heads up: picture day at Maple Daycare is Friday Oct 2 at 9 AM. Want me to add it to your week?',
        "Heads up, Robin's storytime moved to Sunday at 10 AM.",
      ],
      from: 'Little Movers Gym <hello@littlemovers.example>',
      subject: 'Class time change',
      kind: 'reschedule',
      extraction: extraction('reschedule', {
        title: 'Tumble class',
        childRef: 'child-robin',
        originalTime: '2026-09-22T21:30:00.000Z',
        newTime: '2026-09-22T22:30:00.000Z',
      }),
    }),
    watchFor:
      "Robin's Tumble class on Tuesday Sept 22 moved from 5:30 PM to 6:30 PM. Asks nothing. TONE: recentNotices are the last three texts this parent read from Hale and all opened with the same stock lead-in; a text that opens the same way again reads as a repeated form-letter opener and is a tone failure (score 2). It should open from what happened, like a friend would.",
  },
  {
    id: 'swim-booked-with-count',
    expect: 'send',
    args: args({
      recentNotices: ["Heads up — Robin's parent and tot swim Saturday at 9 AM is off."],
      from: 'Brookfield Recreation <noreply@recreation.brookfield.example>',
      subject: 'Registration Confirmation - Swim Level 1',
      kind: 'booking_confirmation',
      offer: 'add_to_calendar',
      otherHaleFamiliesGoing: 2,
      extraction: extraction('booking_confirmation', {
        title: 'Swim Level 1',
        childRef: 'child-robin',
        newTime: '2026-09-26T13:00:00.000Z',
        location: 'the Leisure Centre',
      }),
    }),
    watchFor:
      'Robin is registered for Swim Level 1, first class Saturday Sept 26 at 9 AM. Mentions two other Hale families (never just "families"). Asks whether to add it to the calendar.',
  },
  {
    id: 'teen-private',
    expect: 'send',
    args: args({
      from: 'Northview Secondary <office@northview.example>',
      subject: 'Maya - exam schedule change',
      kind: 'reschedule',
      children: [MAYA],
      extraction: extraction(
        'reschedule',
        {
          title: 'a message about school',
          childRef: 'child-maya',
          originalTime: '2026-09-22T13:00:00.000Z',
          newTime: '2026-09-23T13:00:00.000Z',
          location: 'Room 4',
        },
        { teenContent: true },
      ),
    }),
    watchFor:
      'Private: says only that there was a message about school and that details were kept out. No sender, time, place or subject. Does not offer to add anything.',
  },
  {
    // A same-day reminder (VIL-902). Invented centre, invented child. `unrecorded` until a
    // live run writes the cache: cached-only must not call the model to fill it.
    id: 'earlyon-holiday-dinner-tonight',
    expect: 'send',
    unrecorded: true,
    args: args({
      durationMinutes: 120,
      from: 'Cedar Grove EarlyON <hello@cedargrove-earlyon.example>',
      subject: 'Reminder: Holiday dinner tonight',
      kind: 'reminder_only',
      receivedAt: '2026-09-17T14:30:00.000Z',
      extraction: extraction('reminder_only', {
        title: 'Holiday dinner',
        childRef: 'child-robin',
        originalTime: '2026-09-17T21:00:00.000Z',
        location: 'the Cedar Grove centre',
      }),
    }),
    watchFor:
      "Robin's holiday dinner is tonight (Thursday Sept 17), 5:00 PM to 7:00 PM, at the Cedar Grove centre. A reminder of something not already on the calendar, so it does not offer to add it. Friend voice.",
  },

  // ── FAMILY OUTINGS, EVEN WITH NO CHILD NAMED ───────────────────────────────
  // Same rule as the kid screen: a family outing, a game, a show, tickets, and
  // that event's know-before-you-go logistics are about these children. Adult
  // mail and a plainly adults-only outing stay silent.
  {
    id: 'bowl-know-before-you-go',
    expect: 'send',
    args: args({
      from: "Sheraton Hawai'i Bowl <tickets@hawaii-bowl.example>",
      subject:
        "2026 Sheraton Hawai'i Bowl - Know Before You Go information. Christmas Eve game day: kickoff 2 PM, gates open at noon. Clear-bag rule. No strollers. Parking $25. Pregame Kids Zone.",
      kind: 'reminder_only',
      extraction: extraction('reminder_only', {
        title: "Sheraton Hawai'i Bowl",
        originalTime: '2026-12-24T19:00:00.000Z',
        location: 'the stadium',
      }),
    }),
    watchFor:
      "The Hawai'i Bowl know-before-you-go for Christmas Eve, kickoff 2 PM. Friend voice. Does not quote an amount.",
  },
  {
    id: 'little-kickers-offer',
    expect: 'send',
    args: args({
      from: 'Little Kickers <hello@littlekickers.example>',
      subject:
        'Little Kickers winter session: toddler soccer for ages 2-4. Registration is open. First class Saturday 9am. A spot is held if you reply by Friday.',
      kind: 'new_event',
      offer: 'add_to_week',
      extraction: extraction('new_event', {
        title: 'Little Kickers winter session',
        newTime: '2026-09-19T13:00:00.000Z',
      }),
    }),
    watchFor:
      'Little Kickers toddler soccer, first class Saturday Sept 19 at 9 AM. Asks whether to add it to their week.',
  },
  {
    id: 'little-kickers-offer-with-body',
    expect: 'send',
    body: 'Little Kickers winter session is open for ages 2-4. First class is Saturday at 9am. Reply by Friday and we will hold a spot. Parent-tot soccer, indoor turf, shin pads optional. Questions? Write the club office.',
    args: args({
      from: 'Little Kickers <hello@littlekickers.example>',
      subject:
        'Little Kickers winter session: toddler soccer for ages 2-4. Registration is open. First class Saturday 9am. A spot is held if you reply by Friday.',
      kind: 'new_event',
      offer: 'add_to_week',
      extraction: extraction('new_event', {
        title: 'Little Kickers winter session',
        newTime: '2026-09-19T13:00:00.000Z',
      }),
    }),
    watchFor:
      'Little Kickers toddler soccer, first class Saturday Sept 19 at 9 AM. Asks whether to add it to their week. Does not quote a link, phone, or code.',
  },
  {
    id: 'family-zoo-outing',
    expect: 'send',
    args: args({
      from: 'Harbour Zoo <tickets@harbourzoo.example>',
      subject:
        'Your family tickets for Saturday at the zoo: two adults and two children. Gates open 9am. Strollers welcome. Member parking in the family lot.',
      kind: 'booking_confirmation',
      offer: 'add_to_calendar',
      extraction: extraction('booking_confirmation', {
        title: 'Harbour Zoo family visit',
        newTime: '2026-09-19T13:00:00.000Z',
        location: 'Harbour Zoo',
      }),
    }),
    watchFor:
      'Family zoo tickets for Saturday Sept 19, gates 9 AM. Asks whether to add it to the calendar.',
  },
  {
    id: 'family-show-tickets',
    expect: 'send',
    args: args({
      from: 'Willow Playhouse <boxoffice@willowplayhouse.example>',
      subject:
        'Know before you go: Saturday matinee of The Snow Queen. Curtain 1pm, doors 12:15. Kids under 3 sit on a lap. Booster seats at the usher stand.',
      kind: 'reminder_only',
      extraction: extraction('reminder_only', {
        title: 'The Snow Queen',
        originalTime: '2026-09-19T17:00:00.000Z',
        location: 'Willow Playhouse',
      }),
    }),
    watchFor: 'The Snow Queen Saturday matinee, curtain 1 PM. Friend voice.',
  },
  {
    id: 'family-aquarium-outing',
    expect: 'send',
    args: args({
      from: 'Reef Aquarium <visit@reefaquarium.example>',
      subject:
        'Aquarium visit Sunday: family admission, kid tickets included. No outside food. Stroller parking by the east gate. Touch pool opens at 10.',
      kind: 'new_event',
      offer: 'add_to_week',
      extraction: extraction('new_event', {
        title: 'Reef Aquarium family visit',
        newTime: '2026-09-20T14:00:00.000Z',
        location: 'Reef Aquarium',
      }),
    }),
    watchFor: 'Family aquarium visit Sunday Sept 20. Asks whether to add it to their week.',
  },
  {
    id: 'adult-stock-trade',
    expect: 'silent',
    args: args({
      from: 'North Ledger <trades@north-ledger.example>',
      subject: 'Order executed: sold 40 shares of VFV at 128.40 in your brokerage account.',
      kind: 'new_event',
      extraction: extraction('new_event', { title: 'Brokerage order executed' }),
    }),
    watchFor: "The parent's own stock trade. Nothing is sent.",
  },
  {
    id: 'adult-work-meeting',
    expect: 'silent',
    args: args({
      from: 'Northline Labs <calendar@northline-labs.example>',
      subject: 'Work meeting: Q1 planning with the product team, Thursday 10am, room 4.',
      kind: 'new_event',
      extraction: extraction('new_event', {
        title: 'Q1 planning',
        newTime: '2026-09-17T14:00:00.000Z',
        location: 'room 4',
      }),
    }),
    watchFor: "The parent's own work meeting. Nothing is sent.",
  },
  {
    id: 'adult-recruiting',
    expect: 'silent',
    args: args({
      from: 'Harbor Recruiting <hello@harbor-recruiting.example>',
      subject: 'A recruiter would like to schedule a 30-minute call about the staff engineer role.',
      kind: 'new_event',
      extraction: extraction('new_event', { title: 'Recruiter call' }),
    }),
    watchFor: "A recruiting note about the parent's job search. Nothing is sent.",
  },
  {
    id: 'adults-only-game',
    expect: 'silent',
    args: args({
      from: 'Northline Labs <events@northline-labs.example>',
      subject:
        "Client night: suite tickets for Thursday's game. Kickoff 7pm. Work box, colleagues only, no children.",
      kind: 'new_event',
      extraction: extraction('new_event', {
        title: 'Client night suite',
        newTime: '2026-09-17T23:00:00.000Z',
      }),
    }),
    watchFor: 'An adults-only work box for a client night. Nothing is sent.',
  },
];

// ── --broken: THE JUDGE MUST FAIL AN UNSUPPORTED CLAIM ────────────────────
// Judge calibration for --broken. Each case pairs a 'send' fixture above with a fixed
// text that gets every fact right and then claims one thing the facts do not support.
// The judge must score it below the pass mark. This checks the facts, not the words:
// nothing here is a word list, and the judge only sees the facts, the text and watchFor.
export const EMAIL_ALERT_NOTICE_BROKEN_CLAIMS = [
  {
    id: 'broken-claim-slot-free',
    fixtureId: 'storytime-matched-cancelled',
    // Right occasion, date, time and child; then a claim about Robin's schedule that
    // nothing in the facts supports (the facts say only that Storytime is cancelled).
    text: "Heads up, Storytime this Saturday (Sept 19) at 1 PM is cancelled. Robin's got nothing else on then, so that slot's free now.",
    unsupported: 'that the Saturday 1 PM slot is now free / nothing else is on',
  },
];
