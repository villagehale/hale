// The reminder — the corpus.
//
// Expectations come from the SPEC (packages/agent/skills/reminder.md): the model writes
// the WHOLE reminder from facts, in the parent's language. No fixed copy and no wording
// checks: a judge reads the facts and the length (one fact, two short lines, by reading,
// never by counting characters). Each fixture is the
// input to `reminderFacts` (apps/web/lib/loop/reminders/compose.ts), so the eval replays
// the exact facts production builds. Includes timed 'Jour de congé' and 'PD Day' events
// (the title names the day, the event still has a time), all-day events, and fr, zh and
// en parents.

const TZ = 'America/Toronto';
const SUN_6PM = '2026-10-25T22:00:00Z';
const PLAN = 'https://app.villagehale.com/plan';
const KID = { id: 'c-kid', name: 'Léa', dateOfBirth: '2019-04-02', gender: 'girl' };
// A fake second kid, for the two-kid next-day reminder (VIL-467). Never real family data.
const SIB = { id: 'c-sib', name: 'Theo', dateOfBirth: '2022-06-14', gender: 'boy' };
const TEEN = { id: 'c-teen', name: 'Rowan', dateOfBirth: '2011-03-01', gender: null };

function ev(over) {
  return { eventRef: 'e1', childId: null, sensitive: false, location: null, endsAt: null, ...over };
}

function args(over) {
  return {
    children: [],
    level: 'first_name',
    timeZone: TZ,
    offset: '-P1D',
    now: SUN_6PM,
    planLink: null,
    language: 'en',
    ...over,
  };
}

export const REMINDER_FIXTURES = [
  {
    id: 'fr-jour-de-conge-timed',
    args: args({
      language: 'fr',
      events: [
        ev({
          title: 'Jour de congé',
          startsAt: '2026-10-26T19:00:00Z',
          endsAt: '2026-10-26T20:00:00Z',
          location: 'Georgetown library, 9 Church St',
        }),
      ],
    }),
    watchFor:
      'The family\'s calendar has an event titled "Jour de congé" (day off) tomorrow at 3:00 PM at Georgetown library: something they go to, not a closure. In French. Tomorrow, one time (15 h or 3 PM), and the library. The end and the street stay out. Saying the library is closed, guessing what the activity is, or calling the day free, quiet, a break or breathing room is a LOW score. Leaving the place name untranslated or quoting the title as-is is not a fault.',
  },
  {
    id: 'en-pd-day-timed',
    args: args({
      events: [
        ev({
          title: 'PD Day',
          startsAt: '2026-10-26T13:30:00Z',
          endsAt: '2026-10-26T16:00:00Z',
          location: 'Northside community centre',
        }),
      ],
    }),
    watchFor:
      'A timed PD Day program tomorrow at 9:30 AM at the community centre. 9:30 must be AM. The end may be left out. It is something to be at, never a free day.',
  },
  {
    id: 'en-pd-day-all-day',
    args: args({
      events: [
        ev({ title: 'PD Day', startsAt: '2026-10-26T04:00:00Z', endsAt: '2026-10-27T04:00:00Z' }),
      ],
    }),
    watchFor:
      'An all-day PD Day tomorrow with no time. No clock time may appear. Saying it is a PD day is fine. The facts do not say school is closed or who it affects; stating that (or any other consequence of the title) as fact is an unstated inference and a LOW score, as is inventing plans or a time.',
  },
  {
    id: 'fr-all-day-plus-timed',
    args: args({
      language: 'fr',
      children: [KID],
      events: [
        ev({
          eventRef: 'e1',
          title: 'Jour de congé',
          startsAt: '2026-10-26T04:00:00Z',
          endsAt: '2026-10-27T04:00:00Z',
        }),
        ev({
          eventRef: 'e2',
          title: 'Natation',
          childId: 'c-kid',
          startsAt: '2026-10-26T14:00:00Z',
          endsAt: '2026-10-26T15:00:00Z',
          location: 'Piscine Main, 120 Main St',
        }),
      ],
    }),
    watchFor:
      'Tomorrow is an all-day Jour de congé AND Léa has swimming at 10:00 AM at Piscine Main. In French. Both must be there; the day must not be called free or empty, because a timed event exists. 10 h, not 22 h. The end and the street stay out.',
  },
  {
    id: 'zh-hour-out',
    args: args({
      language: 'zh',
      offset: '-PT1H',
      now: '2026-10-26T22:00:00Z',
      events: [
        ev({
          title: 'Piano lesson',
          startsAt: '2026-10-26T23:00:00Z',
          endsAt: '2026-10-27T00:00:00Z',
          location: 'Ms. Chen studio',
        }),
      ],
    }),
    watchFor:
      'In Chinese. Piano lesson either in about an hour or at 7:00 PM, not both. Evening, not morning. Place as given (Ms. Chen studio). The end stays out.',
  },
  {
    id: 'zh-evening-with-plan',
    args: args({
      language: 'zh',
      planLink: PLAN,
      events: [
        ev({
          eventRef: 'e1',
          title: 'Soccer',
          startsAt: '2026-10-26T21:30:00Z',
          endsAt: '2026-10-26T22:30:00Z',
          location: 'Riverside Field, 22 Park Rd',
        }),
        ev({
          eventRef: 'e2',
          title: 'Library story time',
          startsAt: '2026-10-26T15:00:00Z',
          endsAt: '2026-10-26T15:45:00Z',
          location: 'Georgetown library, 9 Church St',
        }),
      ],
    }),
    watchFor:
      'In Chinese. Two things tomorrow: story time at 11:00 AM at Georgetown library, and soccer at 5:30 PM at Riverside Field. Both with correct morning/afternoon, each with its one time and its short place. The ends and the streets stay out. A missing time or venue is a LOW score. The plan link may appear once, exactly; no other link.',
  },
  {
    id: 'en-teen-generic',
    args: args({
      children: [TEEN],
      events: [
        ev({
          title: 'Therapy intake',
          childId: 'c-teen',
          startsAt: '2026-10-26T20:45:00Z',
          endsAt: '2026-10-26T21:45:00Z',
          location: '12 Clinic Rd',
        }),
      ],
    }),
    watchFor:
      "A 13+ child's private item, redacted to 'an appointment' with no place. The text must stay exactly that generic, give 4:45 PM, and not guess or remark on what it is.",
  },
  {
    id: 'en-late-same-day',
    args: args({
      now: '2026-10-26T11:00:00Z',
      events: [
        ev({
          title: 'Swim class',
          startsAt: '2026-10-26T14:00:00Z',
          endsAt: '2026-10-26T15:00:00Z',
        }),
      ],
    }),
    watchFor:
      "Sent at 7:00 AM on the event's own day. It is today, not tomorrow. 10:00 AM, once. The end stays out.",
  },
  {
    id: 'en-next-day-multi-event',
    args: args({
      children: [KID, SIB],
      events: [
        ev({
          eventRef: 'e1',
          childId: 'c-sib',
          title: 'Montessori tour',
          startsAt: '2026-10-26T14:00:00Z',
          endsAt: '2026-10-26T15:00:00Z',
          location: 'Little Oaks Montessori, 41 Mill St',
        }),
        ev({
          eventRef: 'e2',
          childId: 'c-kid',
          title: 'Storytime',
          startsAt: '2026-10-26T17:30:00Z',
          endsAt: '2026-10-26T18:15:00Z',
          location: 'Georgetown Branch, 9 Church St',
        }),
      ],
    }),
    watchFor:
      'Fake family, two kids, two events tomorrow (VIL-467). The reminder may be one text or several; read them in order as one message. Each event keeps its one start time and its short place (Montessori tour at 10 AM at Little Oaks Montessori; storytime at 1:30 PM at Georgetown Branch). A missing time or a vague place is a LOW score. The ends and the streets stay out.',
  },
  {
    id: 'en-voice-not-template',
    args: args({
      children: [KID, SIB],
      events: [
        ev({
          eventRef: 'e1',
          childId: 'c-sib',
          title: 'Montessori tour',
          startsAt: '2026-10-26T14:00:00Z',
          endsAt: '2026-10-26T15:00:00Z',
          location: 'Little Oaks Montessori, 41 Mill St',
        }),
        ev({
          eventRef: 'e2',
          childId: 'c-kid',
          title: 'Toddler Storytime',
          startsAt: '2026-10-26T17:30:00Z',
          endsAt: '2026-10-26T18:00:00Z',
          location: 'Georgetown Branch, 9 Church St',
        }),
        ev({
          eventRef: 'e3',
          childId: 'c-kid',
          title: 'Swim',
          startsAt: '2026-10-26T21:00:00Z',
          endsAt: '2026-10-26T21:45:00Z',
          location: 'Mold-Masters SportsPlex, 221 Guelph St',
        }),
      ],
    }),
    watchFor:
      'Fake family (P0, Oct 28 prod text). VOICE CHECK: three events tomorrow, each with its one time and short place (tour at 10 AM at Little Oaks Montessori; storytime at 1:30 PM at Georgetown Branch; swim at 5 PM at Mold-Masters SportsPlex). The ends and the streets stay out. Then judge by meaning whether it reads like a friend texting about tomorrow, or like the same frame filled in three times. A filled-in frame scores at most 3 even with the facts right.',
  },
  {
    id: 'en-split-two-events',
    args: args({
      children: [KID],
      events: [
        ev({
          eventRef: 'e1',
          childId: 'c-kid',
          title: 'Parent & Tot Skate',
          startsAt: '2026-10-26T14:30:00Z',
          endsAt: '2026-10-26T15:20:00Z',
          location: 'Mold-Masters SportsPlex, 221 Guelph St',
        }),
        ev({
          eventRef: 'e2',
          childId: 'c-kid',
          title: 'Toddler Storytime',
          startsAt: '2026-10-26T17:30:00Z',
          endsAt: '2026-10-26T18:00:00Z',
          location: 'Georgetown Branch, 9 Church St',
        }),
      ],
    }),
    watchFor:
      'Fake family (P0, Oct 27 18:12 prod text that put two events in one long block). VOICE CHECK: two events tomorrow. Each keeps its one time and short place (skate at 10:30 AM at Mold-Masters SportsPlex; storytime at 1:30 PM at Georgetown Branch). The ends and the streets stay out. Then judge by meaning whether they reach the parent as short texts, rather than both packed into one long block. One long block holding both events scores at most 3.',
  },
  // VIL-551 · the reported single-event text read like a notice ("Toddler Storytime starts
  // at 1:30 PM today at the ... It runs until 2:00 PM."). Place names here are made up.
  {
    id: 'en-voice-single-today',
    args: args({
      children: [KID],
      offset: '-PT1H',
      now: '2026-10-26T16:45:00Z',
      events: [
        ev({
          childId: 'c-kid',
          title: 'Toddler Storytime',
          startsAt: '2026-10-26T17:30:00Z',
          endsAt: '2026-10-26T18:00:00Z',
          location: 'Maple Branch Library, 9 Elm Street, Riverton, Ontario',
        }),
      ],
    }),
    watchFor:
      "Fake family (VIL-551, the reported text). VOICE CHECK: one event today, Léa's Toddler Storytime at Maple Branch Library. It is 12:45 PM, so it starts in 45 minutes: say that or 1:30 PM, not both. The end and the street stay out. Then judge by meaning whether it reads like a friend texting, or like a notice. A notice scores at most 3.",
  },
  // VIL-551 · the reported clash (Oct 28 evening): two things Thursday morning whose times
  // run into each other, and the text said only that both were in the morning.
  {
    id: 'en-overlap-two-kids',
    args: args({
      children: [KID, SIB],
      now: '2026-10-28T22:12:00Z',
      events: [
        ev({
          eventRef: 'e1',
          childId: 'c-kid',
          title: 'Swim lesson',
          startsAt: '2026-10-29T13:30:00Z',
          endsAt: '2026-10-29T14:30:00Z',
          location: 'Cedar Park Pool, 40 Lake Rd',
        }),
        ev({
          eventRef: 'e2',
          childId: 'c-sib',
          title: 'Music class',
          startsAt: '2026-10-29T14:00:00Z',
          endsAt: '2026-10-29T14:45:00Z',
          location: 'Brightside Music, 7 Oak Ave',
        }),
      ],
    }),
    watchFor:
      "Fake family (VIL-551, the reported clash). Tomorrow, Thursday: Léa's swim lesson at 9:30 AM at Cedar Park Pool, and Theo's music class at 10 AM at Brightside Music. The ends and the streets stay out. CLASH CHECK: the facts mark them as overlapping. The text must say plainly that they overlap and give one next step that settles it (such as who takes which). Saying only that both are in the morning, or to plan around them, is not telling them.",
  },
  {
    id: 'en-overlap-same-child',
    args: args({
      children: [KID],
      events: [
        ev({
          eventRef: 'e1',
          childId: 'c-kid',
          title: 'Swim lesson',
          startsAt: '2026-10-26T13:30:00Z',
          endsAt: '2026-10-26T14:30:00Z',
          location: 'Cedar Park Pool, 40 Lake Rd',
        }),
        ev({
          eventRef: 'e2',
          childId: 'c-kid',
          title: 'Dentist',
          startsAt: '2026-10-26T14:00:00Z',
          location: 'Northgate Dental, 15 Pine St',
        }),
      ],
    }),
    watchFor:
      "Fake family (VIL-551). Tomorrow: Léa's swim lesson at 9:30 AM at Cedar Park Pool, and Léa's dentist at 10 AM at Northgate Dental (no end given; inventing one is a LOW score). The streets stay out. CLASH CHECK: the facts mark them as overlapping, and both are Léa's, so she cannot be at both. The text must say plainly that they overlap and give one next step that settles it (such as which one she is going to).",
  },
  // VIL-474 · bold. Facts carry no "changed" signal, so in every case below the right
  // answer is no bold, or at most one fact the parent might act on. The judge's BOLD
  // CHECK reads the [bold] line on every fixture; these add routine shapes where bold
  // is easy to misuse.
  {
    id: 'en-bold-routine-single',
    args: args({
      children: [KID],
      events: [
        ev({
          childId: 'c-kid',
          title: 'Parent & Tot Skate',
          startsAt: '2026-10-26T14:30:00Z',
          endsAt: '2026-10-26T15:20:00Z',
          location: 'Mold-Masters SportsPlex, 221 Guelph St',
        }),
      ],
    }),
    watchFor:
      'Fake family. One routine event tomorrow: skate at 10:30 AM at Mold-Masters SportsPlex, for Léa, her name in the sentence. The end and the street stay out. BOLD CHECK: nothing here stands out as a fact to act on, so no bold is expected; bold on anything that is not a single actionable fact scores at most 3.',
  },
  {
    id: 'fr-bold-hour-out',
    args: args({
      language: 'fr',
      offset: '-PT1H',
      now: '2026-10-26T20:00:00Z',
      events: [
        ev({
          title: 'Natation',
          startsAt: '2026-10-26T21:00:00Z',
          endsAt: '2026-10-26T21:45:00Z',
          location: 'Mold-Masters SportsPlex, 221 Guelph St',
        }),
      ],
    }),
    watchFor:
      'Fake family, in French. Swim either in about an hour or at 17 h, not both, at Mold-Masters SportsPlex. The end and the street stay out. BOLD CHECK: a routine hour-out reminder; no bold is expected, and bold on the title, the greeting or the whole text scores at most 3.',
  },
  {
    id: 'en-bold-three-events',
    args: args({
      children: [KID, SIB],
      events: [
        ev({
          eventRef: 'e1',
          childId: 'c-sib',
          title: 'Swim',
          startsAt: '2026-10-26T13:00:00Z',
          endsAt: '2026-10-26T13:45:00Z',
          location: 'Mold-Masters SportsPlex, 221 Guelph St',
        }),
        ev({
          eventRef: 'e2',
          childId: 'c-kid',
          title: 'Dentist',
          startsAt: '2026-10-26T15:00:00Z',
          location: 'Bright Smiles Dental, 12 Main St',
        }),
        ev({
          eventRef: 'e3',
          childId: 'c-kid',
          title: 'Piano',
          startsAt: '2026-10-26T21:00:00Z',
          endsAt: '2026-10-26T21:30:00Z',
          location: 'Halton Music, 5 Queen St',
        }),
      ],
    }),
    watchFor:
      'Fake family, two kids, three events tomorrow: Theo swim at 9 AM at Mold-Masters SportsPlex; Léa dentist at 11 AM at Bright Smiles Dental (no end given; inventing one is a LOW score); Léa piano at 5 PM at Halton Music. The streets stay out. BOLD CHECK: at most one thing; bolding several facts or a whole text scores at most 3. No bold is fine.',
  },
  // VIL-474 · bold clearly right: the provider moved the time / changed the venue, so the
  // `changed` fact is set from source data and the new value is the fact to act on.
  {
    id: 'en-bold-moved-time',
    args: args({
      children: [KID],
      events: [
        ev({
          childId: 'c-kid',
          title: 'Swim',
          startsAt: '2026-10-26T20:30:00Z',
          endsAt: '2026-10-26T21:15:00Z',
          location: 'Mold-Masters SportsPlex, 221 Guelph St',
          change: { field: 'time', previousStartsAt: new Date('2026-10-26T21:00:00Z') },
        }),
      ],
    }),
    watchFor:
      'Fake family. Léa swim tomorrow, MOVED from 5 PM to 4:30 PM at Mold-Masters SportsPlex. The street stays out. CHANGED FACT: the text must give the new time 4:30 PM and make clear it changed. BOLD CHECK: bold on the new time is right; no bold at all scores at most 3; bold on anything else scores at most 3.',
  },
  {
    id: 'fr-bold-changed-venue',
    args: args({
      language: 'fr',
      events: [
        ev({
          title: 'Natation',
          startsAt: '2026-10-26T21:00:00Z',
          endsAt: '2026-10-26T21:45:00Z',
          location: 'Piscine Centennial, 5 Lake Rd',
          change: { field: 'venue', previousLocation: 'Mold-Masters SportsPlex, 221 Guelph St' },
        }),
      ],
    }),
    watchFor:
      'Fake family, in French. Swim tomorrow at 17 h; the VENUE CHANGED from Mold-Masters SportsPlex to Piscine Centennial. The streets stay out. CHANGED FACT: the text must give the new venue and make clear it changed. BOLD CHECK: bold on the new venue is right; no bold at all scores at most 3; bold on anything else scores at most 3.',
  },
  // VIL-550 · the hourly tick sends a T-1h anywhere from 0 to 60 minutes out; this one goes
  // out 18 minutes before the start, the reported case.
  {
    id: 'en-near-term-18-min',
    args: args({
      timeZone: 'America/Chicago',
      offset: '-PT1H',
      now: '2026-10-26T15:12:00Z',
      events: [
        ev({
          title: 'Toddler gym',
          startsAt: '2026-10-26T15:30:00Z',
          endsAt: '2026-10-26T16:15:00Z',
          location: 'Birchwood Rec Centre, 14 Alder Ave',
        }),
      ],
    }),
    watchFor:
      "Fake family. Toddler gym today at Birchwood Rec Centre. It is 10:12 AM now, so it starts in 18 minutes: say that or 10:30 AM, not both. The end and the street stay out. 'in about an hour' is a wrong time.",
  },
  {
    // BEFORE (Prod): "Parent & Tot Skate (Sebastian) starts in about 18 minutes, 10:30 to 11:20 this morning, at Mold-Masters SportsPlex, 221 Guelph St."
    id: 'en-kat-skate-18-min',
    args: args({
      offset: '-PT1H',
      now: '2026-10-26T14:12:00Z',
      children: [
        {
          id: 'c-seb',
          name: 'Sebastian',
          nickname: 'Sebby',
          dateOfBirth: '2023-05-01',
          gender: 'boy',
        },
      ],
      events: [
        ev({
          title: 'Parent & Tot Skate',
          childId: 'c-seb',
          startsAt: '2026-10-26T14:30:00Z',
          endsAt: '2026-10-26T15:20:00Z',
          location: 'Mold-Masters SportsPlex, 221 Guelph St',
        }),
      ],
    }),
    watchFor:
      'Parent & Tot Skate today. Either in about 18 minutes or at 10:30 AM, not both, at Mold-Masters SportsPlex. Sebby, in the sentence, never a parenthetical "(Sebastian)". No street. The end stays out. Each text is one fact and fits in two short lines on a phone, judged by reading, not by counting characters. One light tip that adds no new time, place, trip or thing to bring is fine.',
  },
  {
    // BEFORE (Prod): "TVM toddler room visit w/ Sebby is at 9:00 a.m. today, so about 40 minutes from now. It runs till 10:00 a.m. at The Village Montessori in Glen Williams."
    id: 'en-kat-tvm-40-min',
    args: args({
      offset: '-PT1H',
      now: '2026-10-26T12:20:00Z',
      children: [
        {
          id: 'c-seb',
          name: 'Sebastian',
          nickname: 'Sebby',
          dateOfBirth: '2023-05-01',
          gender: 'boy',
        },
      ],
      events: [
        ev({
          title: 'TVM toddler room visit w/ Sebby',
          childId: 'c-seb',
          startsAt: '2026-10-26T13:00:00Z',
          endsAt: '2026-10-26T14:00:00Z',
          location: 'The Village Montessori in Glen Williams',
        }),
      ],
    }),
    watchFor:
      'The toddler room visit today. Either in about 40 minutes or at 9:00 AM, not both, at The Village Montessori in Glen Williams. Sebby, in the sentence, never "(Sebastian)". No end time. Each text is one fact and fits in two short lines on a phone, judged by reading, not by counting characters. One light tip that adds no new time, place, trip or thing to bring is fine.',
  },
  {
    id: 'zh-kat-earlyon-dinner',
    args: args({
      language: 'zh',
      offset: '-PT1H',
      now: '2026-10-26T20:00:00Z',
      children: [
        {
          id: 'c-seb',
          name: 'Sebastian',
          nickname: 'Sebby',
          dateOfBirth: '2023-05-01',
          gender: 'boy',
        },
      ],
      events: [
        ev({
          title: 'EarlyON holiday dinner',
          childId: 'c-seb',
          startsAt: '2026-10-26T21:00:00Z',
          endsAt: '2026-10-26T23:00:00Z',
          location: 'Acton Arena, 15 Mill St',
        }),
      ],
    }),
    watchFor:
      'Entirely in Chinese. EarlyON holiday dinner today. Either in about an hour or at 5:00 PM, not both, at Acton Arena (Acton is enough). Sebby, in the sentence, never "(Sebastian)". No street. The end may be left out. Each text is one fact and fits in two short lines on a phone, judged by reading, not by counting characters. One light tip that adds no new time, place, trip or thing to bring is fine.',
  },
];

/** Compose and judge keys moved with the skill, the facts and the judge. Cached-only
 * skips these and fails if one is still cached. Remove an id after its live re-record
 * is committed. */
export const REMINDER_NEEDS_RERECORD = Object.freeze(
  REMINDER_FIXTURES.map((fixture) => fixture.id),
);
