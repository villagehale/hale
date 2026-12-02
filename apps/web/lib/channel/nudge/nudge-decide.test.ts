import type { Municipality, ProgramDomain, RegistrationWindow } from '@hale/db';
import { describe, expect, it } from 'vitest';
import type { WeekdayCareFact } from '~/lib/care/weekday';
import type { RadarCandidate, RadarChild } from '~/lib/channel/intake/radar-decide';
import { type HealthChild, matchHealthCheckpoints } from '~/lib/health/match';
import type { RegistrationMatch } from '~/lib/registration/match-registration-windows';
import { emptyHouseholdFindBias } from '~/lib/reviews/household-bias';
import { FIXTURE_FSA } from '~/lib/testing/fixture-postal';
import type { DailyOutlook } from '~/lib/weather/open-meteo';
import {
  REGISTRATION_HORIZON_DAYS,
  decideNudge,
  decideWeekdayCareAsk,
  decideWeekdayDropIn,
} from './nudge-decide.js';

/**
 * VIL-239 · M4 — DECIDE: the ONE thing worth texting a family unprompted, or nothing.
 *
 * Expectations come from the M4 brief, not the implementation:
 *
 *   - a registration window a family can still act on OUTRANKS everything, because it
 *     is the only thing here with a deadline;
 *   - a weather swap may only be claimed when there IS a forecast and there IS a real
 *     village candidate to swap to — "it might rain, maybe stay in" is not a nudge;
 *   - NOTHING is a first-class answer. Every honest-absence path returns null rather
 *     than degrading into a vaguer message.
 */

// A Friday: the coming weekend is Sat 2026-08-01 / Sun 2026-08-02.
const FRIDAY = new Date('2026-07-31T15:00:00.000Z');
const TZ = 'America/Toronto';
const SATURDAY = '2026-08-01';
const SUNDAY = '2026-08-02';

function child(overrides: Partial<RadarChild> = {}): RadarChild {
  return { name: 'Maya', ageMonths: 48, dobPrecision: 'derived', ...overrides };
}

/** The same child, as M8's matcher needs her. 48 months sits in the 4-to-6-year
 * checkpoint, so a health nudge is always on the table in these cases. */
function healthChild(overrides: Partial<HealthChild> = {}): HealthChild {
  return {
    id: 'child-1',
    name: 'Maya',
    ageMonths: 48,
    dobPrecision: 'derived',
    isTeen: false,
    ...overrides,
  };
}

function candidate(overrides: Partial<RadarCandidate> = {}): RadarCandidate {
  return {
    id: 'cand-1',
    title: 'Library story time',
    venueName: 'Riverdale Library',
    ageRange: null,
    priceLevel: 'free',
    indoorOutdoor: 'indoor',
    eventDate: null,
    seasons: null,
    childId: null,
    confidence: 0.8,
    source: null,
    sourceUrl: null,
    access: null,
    whenLabel: null,
    ...overrides,
  };
}

function win(overrides: Partial<RegistrationWindow> = {}): RegistrationWindow {
  return {
    id: 'w-1',
    municipality: 'markham' as Municipality,
    programDomain: 'rec_program' as ProgramDomain,
    cycleLabel: 'Fall 2026',
    ageMinMonths: 36,
    ageMaxMonths: 72,
    openAt: new Date('2026-08-05T10:30:00.000Z'),
    residentOpenAt: null,
    closesAt: null,
    sourceUrl: null,
    notes: null,
    createdAt: FRIDAY,
    updatedAt: FRIDAY,
    ...overrides,
  } as RegistrationWindow;
}

function match(overrides: Partial<RegistrationMatch> = {}): RegistrationMatch {
  const window = overrides.window ?? win();
  return {
    window,
    cycleWindows: [window],
    matchedChildAgesMonths: [48],
    ageApproximate: false,
    isResidentWindow: false,
    opensForFamilyAt: window.openAt,
    generalOpenAt: window.openAt,
    ...overrides,
  };
}

function outlook(date: string, overrides: Partial<DailyOutlook> = {}): DailyOutlook {
  return { date, precipitationChancePct: 10, highTempC: 24, ...overrides };
}

const WET = { precipitationChancePct: 90 };
const FREEZING = { highTempC: -20 };

/** The decide's whole input, so a single LEG can be called about it as well as the
 * ladder — a reason belongs to the leg that produced it (VIL-360). */
function inputFor(
  overrides: Partial<Parameters<typeof decideNudge>[0]> = {},
): Parameters<typeof decideNudge>[0] {
  return {
    children: [child()],
    candidates: [],
    windows: [],
    weather: [],
    teenChildIds: [],
    // M8's inputs default to "no health checkpoint on the table", so these M4 cases keep
    // deciding between a registration date and a weekend.
    healthChildren: [],
    areaCoarse: null,
    // VIL-242 · no M7 sequence has claimed anything by default.
    claimedWindowIds: new Set<string>(),
    // VIL-360 · the weekday legs are off unless a case arms them, so every case
    // below decides between exactly the three classes it was written for.
    weekdayCare: 'disarmed' as const,
    // Unread: the empty-Saturday leg does not run, so the cases below keep
    // deciding between the classes they were written for.
    saturdayPlans: 'unread' as const,
    householdBias: emptyHouseholdFindBias(),
    now: FRIDAY,
    timeZone: TZ,
    ...overrides,
  };
}

/** The whole ladder, including the reasons its legs had nothing. */
function decideAll(overrides: Partial<Parameters<typeof decideNudge>[0]> = {}) {
  return decideNudge(inputFor(overrides));
}

/** Just the nudge, for the cases whose whole subject is which one wins. */
function decide(overrides: Partial<Parameters<typeof decideNudge>[0]> = {}) {
  return decideAll(overrides).nudge;
}

describe('decideNudge — priority 1: a registration window', () => {
  it('names the window, when it opens for THIS family, and the kids it fits', () => {
    const nudge = decide({ windows: [match()] });
    expect(nudge?.kind).toBe('registration');
    if (nudge?.kind !== 'registration') throw new Error('expected a registration nudge');
    expect(nudge.windowRef.municipality).toBe('markham');
    expect(nudge.windowRef.cycleLabel).toBe('Fall 2026');
    expect(nudge.kidNames).toEqual(['Maya']);
    expect(nudge.opensAtLocal).toContain('Aug 5');
  });

  it('outranks a weather swap that would otherwise fire', () => {
    const nudge = decide({
      windows: [match()],
      candidates: [candidate({ indoorOutdoor: 'outdoor' })],
      weather: [outlook(SATURDAY), outlook(SUNDAY)],
    });
    expect(nudge?.kind).toBe('registration');
  });

  it('ignores a window past the horizon — a date three weeks out is not news yet', () => {
    const far = new Date(FRIDAY.getTime() + (REGISTRATION_HORIZON_DAYS + 1) * 86_400_000);
    expect(
      decide({ windows: [match({ window: win({ openAt: far }), opensForFamilyAt: far })] }),
    ).toBeNull();
  });

  it('takes the soonest window when several are inside the horizon', () => {
    const later = new Date('2026-08-06T10:30:00.000Z');
    const nudge = decide({
      windows: [
        match(),
        match({
          window: win({ id: 'w-2', municipality: 'vaughan' as Municipality, openAt: later }),
          opensForFamilyAt: later,
        }),
      ],
    });
    if (nudge?.kind !== 'registration') throw new Error('expected a registration nudge');
    expect(nudge.windowRef.municipality).toBe('markham');
  });

  it('carries the resident head start only when the family actually has one', () => {
    const resident = decide({
      windows: [
        match({
          isResidentWindow: true,
          window: win({ residentOpenAt: new Date('2026-08-03T10:30:00.000Z') }),
        }),
      ],
    });
    if (resident?.kind !== 'registration') throw new Error('expected a registration nudge');
    expect(resident.residentNote).toBe('residents can register first');
    const general = decide({ windows: [match()] });
    if (general?.kind !== 'registration') throw new Error('expected a registration nudge');
    expect(general.residentNote).toBeNull();
  });

  it('flags an approximate age fit so the copy can hedge it', () => {
    const nudge = decide({ windows: [match({ ageApproximate: true })] });
    if (nudge?.kind !== 'registration') throw new Error('expected a registration nudge');
    expect(nudge.ageApproximate).toBe(true);
  });

  it('names every kid the window admits, in one message', () => {
    const nudge = decide({
      children: [
        child(),
        child({ name: 'Leo', ageMonths: 60 }),
        child({ name: 'Ada', ageMonths: 9 }),
      ],
      windows: [match({ matchedChildAgesMonths: [48, 60] })],
    });
    if (nudge?.kind !== 'registration') throw new Error('expected a registration nudge');
    expect(nudge.kidNames).toEqual(['Maya', 'Leo']);
  });

  it('names nobody rather than guessing when the parent named nobody', () => {
    const nudge = decide({ children: [child({ name: null })], windows: [match()] });
    if (nudge?.kind !== 'registration') throw new Error('expected a registration nudge');
    expect(nudge.kidNames).toEqual([]);
  });

  /**
   * VIL-242 · M7 takes this job over for the windows it has claimed. The sequence
   * sends its own heads-up leg, so a nudge for a claimed window would be the SAME news
   * twice from the same number on the same morning.
   */
  describe('a window an M7 sequence has claimed', () => {
    it('is skipped rather than announced twice', () => {
      const nudge = decide({
        windows: [match()],
        claimedWindowIds: new Set(['w-1']),
      });
      expect(nudge).toBeNull();
    });

    it('does not suppress an UNCLAIMED window behind it', () => {
      // The claim is per window, not per family: a family prepared for Markham's Fall
      // date is still owed Vaughan's camp date.
      const claimed = match();
      const other = match({
        window: win({ id: 'w-2', municipality: 'vaughan', cycleLabel: 'Summer 2027 Camps' }),
      });
      const nudge = decide({
        windows: [claimed, other],
        claimedWindowIds: new Set(['w-1']),
      });
      if (nudge?.kind !== 'registration') throw new Error('expected a registration nudge');
      expect(nudge.windowRef.id).toBe('w-2');
    });

    it('lets a lower-priority nudge through instead of going silent', () => {
      // The M8 lesson: a claim must DEFER the class, never mute the family.
      const nudge = decide({
        windows: [match()],
        claimedWindowIds: new Set(['w-1']),
        candidates: [candidate({ indoorOutdoor: 'indoor' })],
        weather: [outlook(SATURDAY, WET), outlook(SUNDAY, WET)],
      });
      expect(nudge?.kind).toBe('weather_swap');
    });
  });
});

describe('decideNudge — priority 2: a weather-fit weekend swap', () => {
  it('swaps to an indoor pick when the whole weekend is wet', () => {
    const nudge = decide({
      candidates: [candidate({ indoorOutdoor: 'indoor' })],
      weather: [outlook(SATURDAY, WET), outlook(SUNDAY, WET)],
    });
    if (nudge?.kind !== 'weather_swap') throw new Error('expected a weather swap');
    expect(nudge.candidateRef.title).toBe('Library story time');
    expect(nudge.day).toBe('saturday');
    expect(nudge.weatherFact).toContain('wet');
    expect(nudge.whyFacts).toContain('indoor');
  });

  it('says COLD when cold is what actually rules the day out', () => {
    const nudge = decide({
      candidates: [candidate({ indoorOutdoor: 'indoor' })],
      weather: [outlook(SATURDAY, FREEZING), outlook(SUNDAY, FREEZING)],
    });
    if (nudge?.kind !== 'weather_swap') throw new Error('expected a weather swap');
    expect(nudge.weatherFact).toContain('cold');
    expect(nudge.weatherFact).not.toContain('wet');
  });

  it('offers a FREE outdoor pick when a weekend day is genuinely good', () => {
    const nudge = decide({
      candidates: [
        candidate({ indoorOutdoor: 'outdoor', priceLevel: 'free', title: 'Splash pad' }),
      ],
      weather: [outlook(SATURDAY), outlook(SUNDAY)],
    });
    if (nudge?.kind !== 'weather_swap') throw new Error('expected a weather swap');
    expect(nudge.candidateRef.title).toBe('Splash pad');
    expect(nudge.whyFacts).toContain('free');
    expect(nudge.weatherFact).toContain('dry');
  });

  it('places the pick on the good day, not the washed-out one', () => {
    const nudge = decide({
      candidates: [candidate({ indoorOutdoor: 'outdoor' })],
      weather: [outlook(SATURDAY, WET), outlook(SUNDAY)],
    });
    if (nudge?.kind !== 'weather_swap') throw new Error('expected a weather swap');
    expect(nudge.day).toBe('sunday');
  });

  it('says nothing when a good day has only a PAID outdoor option', () => {
    expect(
      decide({
        candidates: [candidate({ indoorOutdoor: 'outdoor', priceLevel: 'paid' })],
        weather: [outlook(SATURDAY), outlook(SUNDAY)],
      }),
    ).toBeNull();
  });

  it('says nothing when the weekend is wet and there is no indoor option', () => {
    expect(
      decide({
        candidates: [candidate({ indoorOutdoor: 'outdoor' })],
        weather: [outlook(SATURDAY, WET), outlook(SUNDAY, WET)],
      }),
    ).toBeNull();
  });

  it('makes no weather claim at all when there is no forecast', () => {
    expect(decide({ candidates: [candidate()], weather: [] })).toBeNull();
  });

  it('will not call an unlabelled venue indoor', () => {
    expect(
      decide({
        candidates: [candidate({ indoorOutdoor: null })],
        weather: [outlook(SATURDAY, WET), outlook(SUNDAY, WET)],
      }),
    ).toBeNull();
  });

  it('drops a candidate whose published band excludes every child', () => {
    expect(
      decide({
        children: [child({ ageMonths: 6 })],
        candidates: [candidate({ ageRange: '8-12 years' })],
        weather: [outlook(SATURDAY, WET), outlook(SUNDAY, WET)],
      }),
    ).toBeNull();
  });

  it('never names a 13+ child’s activity to a parent (rule #1 backstop)', () => {
    expect(
      decide({
        children: [child({ ageMonths: 170 })],
        candidates: [candidate({ childId: 'teen-1' })],
        weather: [outlook(SATURDAY, WET), outlook(SUNDAY, WET)],
        teenChildIds: ['teen-1'],
      }),
    ).toBeNull();
  });

  it('keeps a dated candidate on its own date only', () => {
    const offWeekend = decide({
      candidates: [candidate({ eventDate: '2026-08-05', indoorOutdoor: 'indoor' })],
      weather: [outlook(SATURDAY, WET), outlook(SUNDAY, WET)],
    });
    expect(offWeekend).toBeNull();

    const onSunday = decide({
      candidates: [candidate({ eventDate: SUNDAY, indoorOutdoor: 'indoor' })],
      weather: [outlook(SATURDAY, WET), outlook(SUNDAY, WET)],
    });
    if (onSunday?.kind !== 'weather_swap') throw new Error('expected a weather swap');
    expect(onSunday.day).toBe('sunday');
  });

  it('prefers the pick that covers the most kids, and names them all', () => {
    const nudge = decide({
      children: [child(), child({ name: 'Leo', ageMonths: 60 })],
      candidates: [
        candidate({ id: 'c-one', title: 'Toddler gym', ageRange: '3-4 years' }),
        candidate({ id: 'c-both', title: 'Family swim', ageRange: '2-8 years' }),
      ],
      weather: [outlook(SATURDAY, WET), outlook(SUNDAY, WET)],
    });
    if (nudge?.kind !== 'weather_swap') throw new Error('expected a weather swap');
    expect(nudge.candidateRef.title).toBe('Family swim');
    expect(nudge.kidNames).toEqual(['Maya', 'Leo']);
  });

  it('drops an out-of-season candidate', () => {
    expect(
      decide({
        candidates: [candidate({ seasons: ['winter'] })],
        weather: [outlook(SATURDAY, WET), outlook(SUNDAY, WET)],
      }),
    ).toBeNull();
  });
});

describe('decideNudge — silence', () => {
  it('returns nothing when there is neither a window nor anything to swap to', () => {
    expect(decide()).toBeNull();
  });

  it('returns nothing when there is village data but no forecast to justify a swap', () => {
    expect(decide({ candidates: [candidate(), candidate({ id: 'c-2' })] })).toBeNull();
  });
});

/**
 * Hale sends no health checkpoint, vaccine or checkup reminder (Barton, 2026-10-12): it is
 * not a homepage promise. The matcher still finds the window in every case below (the
 * positive control), so each absence is the ladder's choice and not an empty table.
 */
describe('decideNudge — no health checkpoint', () => {
  const health = { healthChildren: [healthChild()], areaCoarse: 'M4C' };
  const inWindow = (children: readonly HealthChild[], areaCoarse: string) =>
    matchHealthCheckpoints({ children, areaCoarse, suppressedRefs: new Set(), now: FRIDAY }).map(
      (found) => found.checkpoint.id,
    );

  it('says nothing for a family whose only news is a checkpoint window they are inside', () => {
    expect(inWindow(health.healthChildren, health.areaCoarse)).toContain(
      'immunization_4_to_6_years',
    );
    expect(decideAll(health)).toEqual({ nudge: null, skips: {} });
  });

  it('sends nothing about an 18-month checkup, and the records can still answer when asked', () => {
    const toddler = [healthChild({ ageMonths: 18 })];
    const records = matchHealthCheckpoints({
      children: toddler,
      areaCoarse: FIXTURE_FSA,
      suppressedRefs: new Set(),
      now: FRIDAY,
    });
    expect(records.map((found) => found.checkpoint.id)).toEqual(
      expect.arrayContaining(['immunization_18_months', 'well_baby_18_months']),
    );
    for (const found of records) {
      expect(found.checkpoint.task).not.toMatch(/\b(MMR|DTaP|Pfizer|Moderna)\b/);
    }
    expect(decide({ healthChildren: toddler, areaCoarse: FIXTURE_FSA })).toBeNull();
  });

  it('says nothing to a household whose only child is 13 or older', () => {
    const teen = [healthChild({ id: 'teen-1', name: null, ageMonths: 180, isTeen: true })];
    expect(inWindow(teen, 'M4C')).toContain('immunization_14_to_16_years');
    expect(decide({ healthChildren: teen, areaCoarse: 'M4C' })).toBeNull();
  });

  it('leaves the registration window and the weekend swap to decide the week', () => {
    expect(decide({ ...health, windows: [match()] })?.kind).toBe('registration');
    expect(
      decide({
        ...health,
        candidates: [candidate()],
        weather: [outlook(SATURDAY, WET), outlook(SUNDAY, WET)],
      })?.kind,
    ).toBe('weather_swap');
  });
});

/**
 * VIL-360 · priority 4 — the WEEKDAY civic drop-in.
 *
 * Expectations come from the brief's rules, not from the code: a weekday time claim
 * may rest ONLY on a dated live web find with its page (R4); a row the weekly sweep dated to a day
 * that has already gone may never be offered (R8); and the three care states are
 * three DIFFERENT skip reasons, because "they said daycare" and "nobody told us" call
 * for opposite next moves (R9, rule #11).
 */
describe('decideNudge — priority 4: a weekday civic drop-in', () => {
  /** A Toronto-local Friday, so "today" is 2026-07-31 in the family's own zone. */
  const homeCare = {
    stated: [
      {
        factId: 'fact-1',
        childId: 'child-1',
        care: 'home' as const,
        provider: null,
        validFrom: FRIDAY,
      },
    ],
    // The ASK's own preconditions are its describe block's subject, not this one's:
    // a household that has already answered can never be asked again.
    askedBefore: true,
    weekendFindSent: true,
  };

  function civic(overrides: Partial<RadarCandidate> = {}): RadarCandidate {
    return candidate({
      id: 'civic-1',
      title: 'EarlyON drop-in',
      venueName: 'Armour Heights',
      source: 'web',
      sourceUrl: 'https://venue.example/dropin',
      // The Tuesday after FRIDAY.
      eventDate: '2026-08-04',
      ...overrides,
    });
  }

  /** THIS leg, on its own. The whole ladder's counters would also carry the ask's
   * reasons, and a reason belongs to the leg that produced it. */
  function find(overrides: Partial<Parameters<typeof decideNudge>[0]> = {}) {
    return decideWeekdayDropIn(inputFor({ weekdayCare: homeCare, ...overrides }));
  }

  it('picks the soonest upcoming Mon-Fri civic session and names the weekday', () => {
    const nudge = decide({
      weekdayCare: homeCare,
      candidates: [
        civic({ id: 'thu', title: 'Thursday storytime', eventDate: '2026-08-06' }),
        civic({ id: 'tue', title: 'Tuesday drop-in', eventDate: '2026-08-04' }),
      ],
    });
    if (nudge?.kind !== 'weekday_dropin') throw new Error('expected a weekday drop-in');
    expect(nudge.candidateRef.title).toBe('Tuesday drop-in');
    expect(nudge.eventDate).toBe('2026-08-04');
    expect(nudge.weekday).toBe('tuesday');
    expect(nudge.kidNames).toEqual(['Maya']);
  });

  it('R4 — never an LLM-discovered row, even when it is nearer and more confident', () => {
    const decision = find({
      candidates: [
        candidate({
          id: 'llm',
          title: 'Tuesday music circle',
          source: 'llm',
          eventDate: '2026-08-03',
          confidence: 1,
        }),
      ],
    });
    expect(decision.nudge).toBeNull();
    expect(decision.skips).toEqual(['no_civic_candidate']);
  });

  it('never a weekend-dated civic row — that is the weekend pick, not this', () => {
    const decision = find({
      candidates: [civic({ eventDate: SATURDAY }), civic({ id: 'sun', eventDate: SUNDAY })],
    });
    expect(decision.nudge).toBeNull();
    expect(decision.skips).toEqual(['no_weekday_date']);
  });

  it('R5 — drops a candidate whose renderable strings are not GSM-7, and COUNTS it', () => {
    const decision = decideAll({
      weekdayCare: homeCare,
      candidates: [
        // The em dash the civic sweep used to persist. It is dated sooner, so a decide
        // that did not drop it would pick it and double the bill.
        civic({ id: 'dashed', title: 'Story time — babies', eventDate: '2026-08-03' }),
        civic({ id: 'clean', title: 'Story time for babies', eventDate: '2026-08-04' }),
      ],
    });
    if (decision.nudge?.kind !== 'weekday_dropin') throw new Error('expected a drop-in');
    expect(decision.nudge.candidateRef.title).toBe('Story time for babies');
    expect(decision.skips).toEqual({ not_gsm7_printable: 1 });
  });

  it('R5 — an unprintable VENUE is dropped too, and then there is nothing to offer', () => {
    const decision = find({ candidates: [civic({ venueName: 'Café – north branch' })] });
    expect(decision.nudge).toBeNull();
    expect(decision.skips).toEqual(['not_gsm7_printable']);
  });

  describe('R8 — a Mon-Fri row the weekly sweep has not re-dated yet', () => {
    // The production shape: the civic sweep runs Mondays, dates a Tuesday session to
    // THAT Tuesday, and the row stays live and unchanged all week.
    const SATURDAY_NOW = new Date('2026-08-01T15:00:00.000Z');
    const TUESDAY_GONE = '2026-07-28';
    const TUESDAY_COMING = '2026-08-04';

    it('picks the Tuesday coming, not the Tuesday just gone', () => {
      const nudge = decide({
        now: SATURDAY_NOW,
        weekdayCare: homeCare,
        candidates: [
          civic({ id: 'gone', title: 'Last Tuesday', eventDate: TUESDAY_GONE }),
          civic({ id: 'coming', title: 'Next Tuesday', eventDate: TUESDAY_COMING }),
        ],
      });
      if (nudge?.kind !== 'weekday_dropin') throw new Error('expected a weekday drop-in');
      expect(nudge.candidateRef.title).toBe('Next Tuesday');
    });

    it('with only the stale row, refuses and says WHY', () => {
      const decision = find({
        now: SATURDAY_NOW,
        candidates: [civic({ id: 'gone', eventDate: TUESDAY_GONE })],
      });
      expect(decision.nudge).toBeNull();
      expect(decision.skips).toEqual(['weekday_date_past']);
    });

    it('holds across a DST boundary, because the comparison is on the day KEY', () => {
      // Toronto leaves DST on 2026-11-01. `now` is the Friday before; the stale row is
      // the Tuesday before that, and the live one is the Monday AFTER the clocks change.
      const BEFORE_FALL_BACK = new Date('2026-10-30T15:00:00.000Z');
      const decision = find({
        now: BEFORE_FALL_BACK,
        candidates: [
          civic({ id: 'gone', title: 'Gone Tuesday', eventDate: '2026-10-27' }),
          civic({ id: 'after', title: 'Post-DST Monday', eventDate: '2026-11-02' }),
        ],
      });
      expect(decision.nudge?.candidateRef.title).toBe('Post-DST Monday');
      expect(decision.nudge?.weekday).toBe('monday');
    });

    it('a session dated TODAY is still offerable', () => {
      const nudge = decide({
        weekdayCare: homeCare,
        // FRIDAY is 2026-07-31 in Toronto.
        candidates: [civic({ eventDate: '2026-07-31' })],
      });
      if (nudge?.kind !== 'weekday_dropin') throw new Error('expected a weekday drop-in');
      expect(nudge.weekday).toBe('friday');
    });
  });

  describe('R9 — the three care states are three different answers', () => {
    it('a starting_soon fact still produces the find', () => {
      const nudge = decide({
        weekdayCare: {
          ...homeCare,
          stated: [{ ...(homeCare.stated[0] as WeekdayCareFact), care: 'starting_soon' }],
        },
        candidates: [civic()],
      });
      expect(nudge?.kind).toBe('weekday_dropin');
    });

    it('a daycare fact skips as care_is_daycare', () => {
      const decision = find({
        weekdayCare: {
          ...homeCare,
          stated: [
            {
              factId: 'fact-1',
              childId: 'child-1',
              care: 'daycare',
              provider: 'Little Sprouts',
              validFrom: FRIDAY,
            },
          ],
        },
        candidates: [civic()],
      });
      expect(decision.nudge).toBeNull();
      expect(decision.skips).toEqual(['care_is_daycare']);
    });

    it('no fact at all skips as care_unstated — a DIFFERENT state, not a quieter no', () => {
      const decision = find({ weekdayCare: { ...homeCare, stated: [] }, candidates: [civic()] });
      expect(decision.nudge).toBeNull();
      expect(decision.skips).toEqual(['care_unstated']);
    });

    it("a 13+ child's fact never unlocks a find (rule #1)", () => {
      const decision = find({
        teenChildIds: ['teen-1'],
        weekdayCare: {
          ...homeCare,
          stated: [
            {
              factId: 'fact-teen',
              childId: 'teen-1',
              care: 'home',
              provider: null,
              validFrom: FRIDAY,
            },
          ],
        },
        candidates: [civic()],
      });
      expect(decision.nudge).toBeNull();
      expect(decision.skips).toEqual(['care_unstated']);
    });
  });

  it('the flag being off is SILENT, not a zeroed counter', () => {
    const decision = decideAll({ weekdayCare: 'disarmed', candidates: [civic()] });
    expect(decision.nudge).toBeNull();
    expect(decision.skips).toEqual({});
  });

  it('R3 — a weather swap outranks the find, and a registration window outranks both', () => {
    const wetWeekend = [outlook(SATURDAY, WET), outlook(SUNDAY, WET)];
    const both = {
      weekdayCare: homeCare,
      candidates: [civic(), candidate({ id: 'indoor', eventDate: SATURDAY })],
      weather: wetWeekend,
    };
    expect(decide(both)?.kind).toBe('weather_swap');
    expect(decide({ ...both, windows: [match()] })?.kind).toBe('registration');
  });
});

/**
 * The weekday finder. Age chooses the sentence. A weekend send is still the anchor
 * for every prompt except a verified break. No civic row is required to ask.
 */
describe('decideNudge — priority 5: the weekday finder ask', () => {
  const TODDLER: HealthChild = {
    id: 'child-1',
    name: 'Mia',
    ageMonths: 30,
    dobPrecision: 'exact',
    isTeen: false,
  };

  function civic(overrides: Partial<RadarCandidate> = {}): RadarCandidate {
    return candidate({
      id: 'civic-1',
      title: 'EarlyON drop-in',
      source: 'web',
      sourceUrl: 'https://venue.example/dropin',
      eventDate: '2026-08-04',
      ...overrides,
    });
  }

  const READY = {
    weekdayCare: { stated: [], askedBefore: false, weekendFindSent: true },
    healthChildren: [TODDLER],
    candidates: [civic()],
  };

  it('asks a toddler the fallback, and names nobody', () => {
    const nudge = decide(READY);
    if (nudge?.kind !== 'weekday_care') throw new Error('expected the ask');
    expect(nudge.ask).toEqual({ prompt: 'weekend_fallback' });
    expect(JSON.stringify(nudge.ask)).not.toContain('Mia');
    expect(JSON.stringify(nudge.ask).toLowerCase()).not.toContain('daycare');
  });

  it('R1.1 — never twice: a family already asked is skipped by name', () => {
    // The positive control is the case above: the SAME input with askedBefore false
    // does ask, so this is not passing because nothing was on the table.
    const decision = decideAll({
      ...READY,
      weekdayCare: { ...READY.weekdayCare, askedBefore: true },
    });
    expect(decision.nudge).toBeNull();
    expect(decision.skips.already_asked).toBe(1);
  });

  it('R1.2 — D23: no weekend find sent, no question about weekend finds', () => {
    const decision = decideAll({
      ...READY,
      weekdayCare: { ...READY.weekdayCare, weekendFindSent: false },
    });
    expect(decision.nudge).toBeNull();
    expect(decision.skips.no_weekend_find_sent).toBe(1);
    expect(decide(READY)?.kind).toBe('weekday_care');
  });

  it('R1.3 — somebody in this household already answered', () => {
    const decision = decideAll({
      ...READY,
      weekdayCare: {
        ...READY.weekdayCare,
        stated: [
          {
            factId: 'fact-1',
            childId: 'child-1',
            care: 'daycare',
            provider: null,
            validFrom: FRIDAY,
          },
        ],
      },
    });
    expect(decision.nudge).toBeNull();
    expect(decision.skips.already_stated).toBe(1);
  });

  describe('who the sentence is for', () => {
    const FEI: HealthChild = { ...TODDLER, id: 'fei', name: 'Maya', ageMonths: 102 };

    it('a four-year-old gets the fallback, not a daycare question and not after-school', () => {
      const nudge = decide({
        ...READY,
        healthChildren: [{ ...TODDLER, id: 'child-jk', name: 'Ada', ageMonths: 52 }],
      });
      if (nudge?.kind !== 'weekday_care') throw new Error('expected the ask');
      expect(nudge.ask.prompt).toBe('weekend_fallback');
      const body = JSON.stringify(nudge.ask);
      expect(body).not.toContain('Ada');
      expect(body.toLowerCase()).not.toContain('daycare');
      expect(body.toLowerCase()).not.toContain('after-school');
    });

    it('mixed ages get the fallback and name nobody', () => {
      const nudge = decide({
        ...READY,
        healthChildren: [
          { ...TODDLER, id: 'older', name: 'Sam', ageMonths: 96 },
          { ...TODDLER, id: 'toddler', name: 'Leo', ageMonths: 30 },
          { ...TODDLER, id: 'baby', name: 'Mia', ageMonths: 8 },
        ],
      });
      if (nudge?.kind !== 'weekday_care') throw new Error('expected the ask');
      expect(nudge.ask).toEqual({ prompt: 'weekend_fallback' });
      expect(JSON.stringify(nudge.ask)).not.toContain('Sam');
      expect(JSON.stringify(nudge.ask)).not.toContain('Leo');
      expect(JSON.stringify(nudge.ask)).not.toContain('Mia');
    });

    it('one school-age child gets the locked after-school sentence', () => {
      const nudge = decide({ ...READY, healthChildren: [FEI], candidates: [] });
      if (nudge?.kind !== 'weekday_care') throw new Error('expected the ask');
      expect(nudge.ask).toEqual({ prompt: 'after_school_named', childId: 'fei', name: 'Maya' });
    });

    it('a school-age child with a daycare fact is still asked about after school', () => {
      const nudge = decide({
        ...READY,
        healthChildren: [FEI],
        candidates: [],
        weekdayCare: {
          ...READY.weekdayCare,
          stated: [
            {
              factId: 'fact-1',
              childId: 'fei',
              care: 'daycare',
              provider: null,
              validFrom: FRIDAY,
            },
          ],
        },
      });
      if (nudge?.kind !== 'weekday_care') throw new Error('expected the ask');
      expect(nudge.ask.prompt).toBe('after_school_named');
    });

    it('names nobody when the only child is 13+', () => {
      const nudge = decide({
        ...READY,
        healthChildren: [{ ...TODDLER, id: 'teen-1', name: null, ageMonths: 170, isTeen: true }],
        teenChildIds: ['teen-1'],
        candidates: [],
      });
      if (nudge?.kind !== 'weekday_care') throw new Error('expected the ask');
      expect(nudge.ask).toEqual({ prompt: 'after_school_household' });
    });

    it('a toddler beside a teenager gets the fallback and neither name', () => {
      const nudge = decide({
        ...READY,
        healthChildren: [
          { ...TODDLER, id: 'teen-1', name: null, ageMonths: 170, isTeen: true },
          TODDLER,
        ],
        teenChildIds: ['teen-1'],
      });
      if (nudge?.kind !== 'weekday_care') throw new Error('expected the ask');
      const body = JSON.stringify(nudge.ask);
      expect(nudge.ask.prompt).toBe('weekend_fallback');
      expect(body).not.toContain('Mia');
      expect(body).not.toContain('Ava');
    });

    it('an unspellable school-age name uses the household sentence', () => {
      const decision = decideAll({
        ...READY,
        healthChildren: [{ ...FEI, name: 'Zoë' }],
        candidates: [],
      });
      if (decision.nudge?.kind !== 'weekday_care') throw new Error('expected the ask');
      expect(decision.nudge.ask.prompt).toBe('after_school_household');
      expect(decision.skips.name_not_printable).toBe(1);
      expect(JSON.stringify(decision.nudge.ask)).not.toContain('Zoë');
    });
  });

  it('does not require a cached civic offer before asking', () => {
    const decision = decideAll({ ...READY, candidates: [] });
    expect(decision.nudge?.kind).toBe('weekday_care');
    const llmOnly = decideAll({
      ...READY,
      candidates: [civic({ source: 'llm' })],
    });
    expect(llmOnly.nudge?.kind).toBe('weekday_care');
  });

  it('never claims a PA day or a local break from age or postal code alone', () => {
    const outcome = decideWeekdayCareAsk(
      inputFor({
        ...READY,
        areaCoarse: 'M5V',
        healthChildren: [{ ...TODDLER, id: 'fei', name: 'Maya', ageMonths: 102 }],
        candidates: [],
      }),
    );
    if (outcome.nudge === null) throw new Error('expected the ask');
    expect(outcome.nudge.ask).toEqual({
      prompt: 'after_school_named',
      childId: 'fei',
      name: 'Maya',
    });
    const body = JSON.stringify(outcome.nudge.ask).toLowerCase();
    expect(body).not.toContain('pa day');
    expect(body).not.toContain('coming up');
    expect(body).not.toContain('weekends are covered');
    expect(body).not.toContain("how's school");
  });

  it('a verified PA day is the only ask, and it does not need a weekend send', () => {
    const nudge = decide({
      ...READY,
      candidates: [],
      weekdayCare: {
        stated: [],
        askedBefore: false,
        weekendFindSent: false,
        verifiedBreak: {
          eventKey: 'pa-day-2026-10-09',
          label: 'PA day',
          date: '2026-10-09',
          source: 'school_calendar',
        },
      },
      healthChildren: [{ ...TODDLER, id: 'fei', name: 'Maya', ageMonths: 102 }],
    });
    if (nudge?.kind !== 'weekday_care') throw new Error('expected the ask');
    expect(nudge.ask).toEqual({
      prompt: 'verified_break',
      eventKey: 'pa-day-2026-10-09',
      label: 'PA day',
    });
    expect(JSON.stringify(nudge.ask)).not.toContain('after-school');
  });

  describe('VIL-685 · only the break question armed (breakOnly)', () => {
    const WINTER = {
      eventKey: 'winter-break-2026-12-21',
      label: 'Winter Break',
      date: '2026-12-21',
      source: 'school_calendar' as const,
    };

    it('asks the verified winter break, once per event key', () => {
      const first = decide({
        ...READY,
        weekdayCare: { ...READY.weekdayCare, verifiedBreak: WINTER, breakOnly: true },
      });
      if (first?.kind !== 'weekday_care') throw new Error('expected the break ask');
      expect(first.ask).toEqual({
        prompt: 'verified_break',
        eventKey: 'winter-break-2026-12-21',
        label: 'Winter Break',
      });
      const again = decideAll({
        ...READY,
        weekdayCare: {
          ...READY.weekdayCare,
          verifiedBreak: WINTER,
          breakOnly: true,
          askedBreakKeys: ['winter-break-2026-12-21'],
        },
      });
      expect(again.nudge).toBeNull();
    });

    it('asks about a break the parent gave no name for, naming none', () => {
      const nudge = decide({
        ...READY,
        weekdayCare: {
          ...READY.weekdayCare,
          verifiedBreak: { ...WINTER, label: null, source: 'parent_said' as const },
          breakOnly: true,
        },
      });
      if (nudge?.kind !== 'weekday_care') throw new Error('expected the break ask');
      expect(nudge.ask).toEqual({
        prompt: 'verified_break',
        eventKey: 'winter-break-2026-12-21',
        label: null,
      });
    });

    it('offers no other weekday prompt and no drop-in while weekday care itself is off', () => {
      // Positive control: the same family with weekday care armed hears the fallback.
      expect(decide(READY)?.kind).toBe('weekday_care');
      const decision = decideAll({
        ...READY,
        weekdayCare: { ...READY.weekdayCare, breakOnly: true },
      });
      expect(decision.nudge).toBeNull();
    });
  });

  it('a verified named break uses that name and not a fabricated PA day', () => {
    const nudge = decide({
      ...READY,
      candidates: [],
      weekdayCare: {
        ...READY.weekdayCare,
        verifiedBreak: {
          eventKey: 'march-break-2027-03-15',
          label: 'March break',
          date: '2027-03-15',
          source: 'connected_calendar',
        },
      },
    });
    if (nudge?.kind !== 'weekday_care') throw new Error('expected the ask');
    expect(nudge.ask).toEqual({
      prompt: 'verified_break',
      eventKey: 'march-break-2027-03-15',
      label: 'March break',
    });
  });

  /**
   * D23's inverse, and the only way to write it: there is no calendar input to remove,
   * so the mutation is a family Hale knows NOTHING about. A version of this feature
   * that inferred "they must be home, their week looks empty" would pass every other
   * case in this file and fail this one.
   */
  it('never infers a question from emptiness', () => {
    const decision = decideAll({
      weekdayCare: { stated: [], askedBefore: false, weekendFindSent: false },
      healthChildren: [TODDLER],
      candidates: [],
    });
    expect(decision.nudge).toBeNull();
  });

  it('R2 — the ask ranks last: the find spends the week first', () => {
    expect(
      decide({
        ...READY,
        weekdayCare: {
          ...READY.weekdayCare,
          stated: [
            {
              factId: 'fact-other',
              childId: 'other',
              care: 'home',
              provider: null,
              validFrom: FRIDAY,
            },
          ],
        },
      })?.kind,
    ).toBe('weekday_dropin');
  });

  it('reports every reason at once when a family qualifies for nothing', () => {
    const decision = decideAll({
      weekdayCare: { stated: [], askedBefore: true, weekendFindSent: false },
      healthChildren: [TODDLER],
      candidates: [],
    });
    expect(decision.nudge).toBeNull();
    expect(decision.skips).toEqual({ care_unstated: 1, already_asked: 1 });
  });
});

const OPEN_SATURDAY = { householdBusy: false, busyChildIds: new Set<string>() };

describe('decideNudge — an empty Saturday', () => {
  function civicSaturday(overrides: Partial<RadarCandidate> = {}): RadarCandidate {
    return candidate({
      id: 'sat-1',
      title: 'EarlyON Saturday',
      venueName: 'Armour Heights',
      source: 'web',
      sourceUrl: 'https://venue.example/saturday',
      eventDate: SATURDAY,
      confidence: 0.5,
      ...overrides,
    });
  }

  it('names the civic session that is actually running that Saturday', () => {
    const decision = decideAll({
      saturdayPlans: OPEN_SATURDAY,
      children: [child({ id: 'maya' })],
      candidates: [civicSaturday({ sourceUrl: 'https://tpl.example/earlyon' })],
    });
    expect(decision.nudge).toMatchObject({
      kind: 'empty_saturday',
      kidName: 'Maya',
      saturday: SATURDAY,
      candidateId: 'sat-1',
      title: 'EarlyON Saturday',
      venueName: 'Armour Heights',
      url: 'https://tpl.example/earlyon',
    });
  });

  it('keeps an afternoon session when the morning is already booked', () => {
    const decision = decideAll({
      children: [child({ id: 'maya' })],
      saturdayPlans: {
        householdBusy: false,
        busyChildIds: new Set(['maya']),
        commitments: [
          {
            childId: 'maya',
            startMinute: 10 * 60,
            endMinute: 12 * 60 + 30,
            allDay: false,
            transparency: null,
            status: 'confirmed',
          },
        ],
      },
      candidates: [
        civicSaturday({ whenLabel: '2:00 p.m.', sourceUrl: 'https://tpl.example/craft' }),
      ],
    });
    expect(decision.nudge).toMatchObject({
      kind: 'empty_saturday',
      title: 'EarlyON Saturday',
      whenLabel: '2:00 p.m.',
      url: 'https://tpl.example/craft',
    });
  });

  it('treats a real all-day commitment as the whole Saturday and ignores a transparent one', () => {
    const allDay = {
      childId: null,
      startMinute: 0,
      endMinute: 24 * 60,
      allDay: true,
      transparency: null,
      status: 'confirmed' as const,
    };
    expect(
      decideAll({
        children: [child({ id: 'maya' })],
        saturdayPlans: {
          householdBusy: true,
          busyChildIds: new Set<string>(),
          commitments: [allDay],
        },
        candidates: [civicSaturday({ whenLabel: '2:00 p.m.' })],
      }).skips.saturday_occupied,
    ).toBe(1);
    expect(
      decideAll({
        children: [child({ id: 'maya' })],
        saturdayPlans: {
          householdBusy: false,
          busyChildIds: new Set<string>(),
          commitments: [{ ...allDay, transparency: 'transparent' as const }],
        },
        candidates: [civicSaturday({ whenLabel: '2:00 p.m.' })],
      }).nudge?.kind,
    ).toBe('empty_saturday');
  });

  it('lets a weather swap win, and does not invent weather of its own', () => {
    const nudge = decide({
      saturdayPlans: OPEN_SATURDAY,
      weather: [outlook(SATURDAY, WET), outlook(SUNDAY, WET)],
      candidates: [civicSaturday({ indoorOutdoor: 'indoor' })],
    });
    expect(nudge?.kind).toBe('weather_swap');
  });

  it('has no coming Saturday on Sunday', () => {
    const decision = decideAll({
      now: new Date('2026-08-02T15:00:00.000Z'),
      saturdayPlans: OPEN_SATURDAY,
      candidates: [civicSaturday()],
    });
    expect(decision.nudge).toBeNull();
    expect(decision.skips.no_coming_saturday).toBe(1);
  });

  it('stays quiet when the household or that child is already busy', () => {
    expect(
      decideAll({
        saturdayPlans: { householdBusy: true, busyChildIds: new Set<string>() },
        candidates: [civicSaturday()],
      }).skips.saturday_occupied,
    ).toBe(1);
    expect(
      decideAll({
        children: [child({ id: 'maya' })],
        saturdayPlans: { householdBusy: false, busyChildIds: new Set(['maya']) },
        candidates: [civicSaturday()],
      }).skips.saturday_occupied,
    ).toBe(1);
  });

  it('does not treat an undated or non-civic row as actually running', () => {
    const decision = decideAll({
      saturdayPlans: OPEN_SATURDAY,
      candidates: [
        civicSaturday({ source: 'llm', eventDate: SATURDAY }),
        civicSaturday({ eventDate: null }),
      ],
    });
    expect(decision.nudge).toBeNull();
    expect(decision.skips.no_running_saturday).toBe(1);
  });

  it('does not run, and adds no skip, when plans were not loaded', () => {
    const decision = decideAll({
      saturdayPlans: 'unread',
      candidates: [civicSaturday()],
    });
    expect(decision.nudge).toBeNull();
    expect(decision.skips).toEqual({});
  });

  it('stays silent for a teen-only household', () => {
    const decision = decideAll({
      children: [],
      teenChildIds: ['teen-1'],
      saturdayPlans: OPEN_SATURDAY,
      candidates: [civicSaturday({ childId: 'teen-1' })],
    });
    expect(decision.nudge).toBeNull();
    expect(decision.skips.no_running_saturday).toBeUndefined();
    expect(decision.skips.saturday_occupied).toBeUndefined();
  });

  it('drops a not_worth_it session when another civic Saturday option exists, and floats worth_it', () => {
    const dropped = decide({
      saturdayPlans: OPEN_SATURDAY,
      householdBias: {
        prefer: new Set<string>(),
        avoid: new Set(['civic_venue:branch-a']),
      },
      candidates: [
        civicSaturday({
          id: 'disliked',
          title: 'Disliked storytime',
          confidence: 0.9,
          civicVenueId: 'branch-a',
        }),
        civicSaturday({
          id: 'other',
          title: 'Other storytime',
          confidence: 0.2,
          civicVenueId: 'branch-b',
        }),
      ],
    });
    expect(dropped).toMatchObject({ kind: 'empty_saturday', candidateId: 'other' });

    const floated = decide({
      saturdayPlans: OPEN_SATURDAY,
      householdBias: {
        prefer: new Set(['place:places/pool']),
        avoid: new Set<string>(),
      },
      candidates: [
        civicSaturday({ id: 'plain', title: 'Plain storytime', confidence: 0.9 }),
        civicSaturday({
          id: 'loved',
          title: 'Loved storytime',
          confidence: 0.1,
          placeId: 'places/pool',
        }),
      ],
    });
    expect(floated).toMatchObject({ kind: 'empty_saturday', candidateId: 'loved' });
  });

  it('refuses a name that is not GSM-7', () => {
    const decision = decideAll({
      saturdayPlans: OPEN_SATURDAY,
      children: [child({ name: 'Zoë' })],
      candidates: [civicSaturday()],
    });
    expect(decision.nudge).toBeNull();
    expect(decision.skips.saturday_name_unusable).toBe(1);
  });

  it('names one free sibling and does not treat a teen event as the younger child being busy', () => {
    const nudge = decide({
      children: [
        child({ id: 'maya', name: 'Maya' }),
        child({ id: 'leo', name: 'Leo', ageMonths: 24 }),
      ],
      saturdayPlans: { householdBusy: false, busyChildIds: new Set(['teen-1']) },
      candidates: [civicSaturday()],
    });
    expect(nudge).toMatchObject({ kind: 'empty_saturday', kidName: 'Maya' });
  });
});
