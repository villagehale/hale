import type { CandidateAccess } from '@hale/db';
import { formatWhenPhrase } from '~/lib/format/datetime';
import { priceBandLabel } from '~/lib/format/labels';
import { type HealthChild, matchHealthCheckpoints } from '~/lib/health/match';
import { nextWatchedCycle } from '~/lib/registration/discovery-targets';
import type {
  PastRegistrationCycle,
  RegistrationMatch,
} from '~/lib/registration/match-registration-windows';
import { AGE_TOLERANCE_MONTHS, inBand } from '~/lib/registration/match-registration-windows';
import { spokenOpeningWhen } from '~/lib/registration/spoken-time';
import { type Season, seasonOf } from '~/lib/village/visibility';
import { type DailyOutlook, isOutdoorFriendly } from '~/lib/weather/open-meteo';

/**
 * VIL-238 · M3 — DECIDE: what Hale has actually spotted for this family, as a
 * structured object. No model runs in this file, deliberately.
 *
 * The split matters. A ranking a model invents is a ranking nobody can test, and the
 * first message a stranger gets from Hale is exactly where a plausible-sounding
 * fabrication would do the most damage — it would be indistinguishable from the real
 * thing. So every judgement that can be made deterministically is made HERE, in pure
 * code with a unit test behind it, and the model downstream (COMPOSE) only writes the
 * words around the facts this file emits.
 *
 * The cascade, in order:
 *
 *   1. FILTER — hard, cheap, deterministic: teen attribution (rule #1), age fit, the
 *      coming weekend, season, weather.
 *   2. RANK — free-first as a HARD ordering rule; a pick covering both kids beats two
 *      that each cover one; a paid pick may only win when it is CLEARLY better, and
 *      then only because it carries a price label.
 *   3. EMIT — a decision object whose every string is a fact, with the honest absences
 *      (no pick, no window) represented as nulls rather than papered over.
 *
 * Multi-kid discipline: ONE message per family, ONE pick inside it. A three-kid family
 * does not get three age-band paragraphs — Hale tracks all of them and speaks about the
 * one that matters most. A day that would split the siblings between two activities is
 * not suggested at all.
 */

export type WeekendDay = 'saturday' | 'sunday';

/** How much better a PAID pick must score before it may outrank a free one. Two points
 * is exactly the both-kids bonus: a paid option wins only by fitting the whole family
 * where the free one fits half of it — never by being marginally nicer. */
export const CLEARLY_BETTER_MARGIN = 2;

/** How many facts ride with a pick. The payload is billed per SMS segment and read on a
 * phone; a fourth clause is cost without comprehension. */
const MAX_WHY_FACTS = 3;

export interface RadarChild {
  /** Set by the nudge roster so Saturday occupancy can tell siblings apart. Absent on
   * the intake radar, which does not read occupancy. */
  id?: string;
  /** The name the parent gave, or null when they described a child without naming one. */
  name: string | null;
  ageMonths: number | null;
  /** 'derived' — the parent gave an age, not a date — widens every age fit by ±6 months
   * (the same tolerance the registration matcher applies, and for the same reason). */
  dobPrecision: 'exact' | 'derived';
}

/** The live activity fields a decision can rest on. Titles and venues are PUBLIC
 * places; nothing here is a family's own location. */
export interface RadarCandidate {
  id: string;
  title: string;
  venueName: string | null;
  ageRange: string | null;
  priceLevel: string | null;
  indoorOutdoor: string | null;
  eventDate: string | null;
  seasons: string[] | null;
  childId: string | null;
  confidence: number;
  /**
   * Where the find came from. Every find is a live web search now (`'web'`, #876
   * retired the stored civic catalog). A day or time claim rests only on a web find
   * that carries both its page (`sourceUrl`) and its date (`eventDate`).
   */
  source: string | null;
  /** The page the live search read this off, or null. Rendered only on a web find
   * that also carries its date — see {@link WeekendPick.verifiedUrl}. */
  sourceUrl: string | null;
  /** What a parent DOES about this one (access, a
   * {@link CandidateAccess}), or null on a row whose source was never asked. */
  access: string | null;
  /** When it runs, in the source's own words, already ASCII-folded. Null on every
   * model-discovered row. */
  whenLabel: string | null;
  /** Venue identity for this household's own review bias (VIL-366). Optional so a
   * fixture that never ranks on reviews stays valid. */
  placeId?: string | null;
  civicVenueId?: string | null;
}

export interface WeekendPick {
  /** What this pick IS. The id is for us; the title/venue are the only renderable parts. */
  candidateRef: { id: string; title: string; venueName: string | null };
  day: WeekendDay;
  /** The kids it fits, by the names the parent gave. Empty when they named nobody. */
  kidNames: string[];
  /** EVERY fact the composer may state about this pick. If it is not here, it is not
   * true — the composer has nothing else to work from. */
  whyFacts: string[];
  /** The parent's next move, from the row's own `access`. 'unknown' is the honest
   * answer for every model-discovered candidate and for any civic row written before
   * the column existed — and it renders as NO action line at all, never as a guess. */
  access: CandidateAccess | 'unknown';
  /** The session's own time, in the source's words, ASCII-folded. Null when the row
   * carries none (every model-discovered row). NEVER handed to the composer: the fact
   * lint rejects a clock time the model was not given, and this one is deliberately not
   * given (R3). */
  when: string | null;
  /** The live find's `sourceUrl`, kept whenever the find is a dated web result
   * (live/readCandidates already drop picks with no page or no date). */
  verifiedUrl: string | null;
}

export interface RegistrationLine {
  windowRef: { municipality: string; programDomain: string; cycleLabel: string };
  /** When THIS family can first register, in their own zone. */
  opensAtLocal: string;
  kidNames: string[];
  /** Set only when the family's FSA resolves to one town that publishes a head start. */
  residentNote: string | null;
  /** True when the match rests on the ±6-month tolerance — the copy should hedge. */
  ageApproximate: boolean;
  /** The municipal page, from the matched window's `source_url` (NOT NULL alongside a
   * NOT NULL `verified_at`, so a row can never be a guess). */
  registerUrl: string;
  /** Whether the listings are up. `registration_windows.preview_at` is "when programs
   * become browsable", so this is the difference between a page worth opening today and
   * a date to set an alarm for. Most rows publish no preview, so false is the common
   * path — never a guess that they are up. */
  previewUp: boolean;
}

/**
 * A registration silence with a REASON in it: this town has opened registration before,
 * its last cycle has gone, and the next dates are not posted yet.
 *
 * The primitive the 2026-09-16 defect was missing. `registrationLine: null` meant two
 * unrelated things at once — a town outside the covered set, and a town between cycles —
 * and the composer, handed the same null for both, could not tell them apart or even
 * name the town. Typed separately so the difference is decided here, deterministically,
 * rather than guessed downstream in words.
 */
export interface RegistrationAbsence {
  /** The town, domain and the cycle that has ALREADY opened — the same ref shape the
   * registration line carries, so both are labelled by the one `townLabel`. */
  cycleRef: { municipality: string; programDomain: string; cycleLabel: string };
  /** When that cycle opened, in the family's own zone. */
  lastOpenedAtLocal: string;
  /** The cycle the weekly verify sweep is watching for, or null when none is
   * registered — and then nothing names a season Hale has not been told about. */
  nextCycleLabel: string | null;
  /**
   * The SAME cycle read as news rather than as history: it opened inside
   * OPEN_NOW_MAX_AGE_DAYS and a child of this family is inside its published band, so
   * the municipal page is still where a parent should be sent.
   *
   * A FIELD and not a sibling rung, deliberately. The 2026-09-16 defect was one null
   * meaning two things and the fix for it was a second type; the fix for THIS is the
   * opposite shape. An open-now fact that could exist without its absence row could
   * delete the town sentence Hale sends correctly today, in every state where the
   * appended line is held. As a field it cannot.
   *
   * It carries the URL because DECIDE is where the one URL is chosen (R2), and
   * `radarVoiceContext` forwards only a boolean from it — the model never sees a link.
   * `kidNames` is the R6 band check made readable at the boundary rather than
   * re-derived: it is never rendered, and no branch of the action line names a child.
   */
  stillOpen: { registerUrl: string; kidNames: string[] } | null;
}

/**
 * The age block: the nearest Ontario health-ADMIN window the family's youngest child is
 * inside. Administrative, never clinical — see lib/health/checkpoints.ts, whose reviewed
 * rows are the only wording this line may ever carry.
 */
export interface CheckpointLine {
  /** Which reviewed row this is. For us and for tests; never for the parent. */
  checkpointRef: { id: string };
  /** This checkpoint's identity for this family — the matcher's own ref, carried so the
   * SEND can mark it told for every surface at once (lib/health/told.ts). */
  ref: string;
  /** The administrative fact in the table's own words, already resolved to the generic
   * wording when the child it belongs to is 13+ (rule #1). */
  task: string;
  /** Whose it is. Empty when the parent named nobody, and always for a 13+ child. */
  kidNames: string[];
}

export interface RadarDecision {
  weekendPick: WeekendPick | null;
  registrationLine: RegistrationLine | null;
  /** Set only when `registrationLine` is null AND this town has opened a cycle before:
   * the difference between "never on the radar" and "between cycles". */
  registrationAbsence: RegistrationAbsence | null;
  /** The age block, or null when no reviewed window applies to this family right now. */
  checkpoint: CheckpointLine | null;
  /** Always true: the state machine appends the watch offer itself, so the composer
   * must not write a question of its own (that would ask twice). */
  offerQuestion: true;
  /** Hale could not name a pick yet — discovery may still be running. The caller may
   * act on this later; nothing in this stage sends anything. */
  followUpNeeded: boolean;
}

export interface DecideRadarInput {
  children: readonly RadarChild[];
  candidates: readonly RadarCandidate[];
  /** Already matched by the M1 matcher, soonest-first. */
  windows: readonly RegistrationMatch[];
  /** The last cycle this family's town already opened, from the same rows `windows`
   * was matched over (lib/registration latestPastCycle). Null for a town that has
   * published nothing — and then the silence really is a silence. */
  pastCycle: PastRegistrationCycle | null;
  /** The most recent cycle this family's town opened that a child of theirs could still
   * act on (lib/registration stillOpenCycle), or null. Read over the SAME rows
   * `pastCycle` was, and used to choose WHICH row the one absence is built from — never
   * to add a second rung. */
  stillOpenCycle: PastRegistrationCycle | null;
  /** Empty when the outlook is unavailable — then no weather claim is made at all. */
  weather: readonly DailyOutlook[];
  /** Candidates attributed to these children never leave the building (rule #1). */
  teenChildIds: readonly string[];
  /**
   * EVERY child, 13+ included, with the ids a checkpoint keys on — the same roster M4
   * builds (lib/channel/nudge/run.ts). Separate from `children` for the same reason it
   * is there: a weekend suggestion is for under-13s, while an administrative window is
   * the parent's obligation whatever the child's age, and only the WORDING changes.
   */
  healthChildren: readonly HealthChild[];
  /** The family's FSA. Checkpoints are region-gated; null means none apply. */
  areaCoarse: string | null;
  /** Checkpoints this family must not be raised about again (already told, or told to
   * us as done). Empty for a family provisioned seconds ago — read for real anyway, so
   * the radar can never become the one surface that re-raises settled paperwork. */
  suppressedCheckpointRefs: ReadonlySet<string>;
  now: Date;
  timeZone: string;
}

// ── calendar ─────────────────────────────────────────────────────────────────

function dateKey(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone,
  }).format(date);
}

/** Day arithmetic on the KEY, not the instant: adding 24h across a DST boundary can
 * land on the same local day, adding a day to `YYYY-MM-DD` never does. */
function addDays(key: string, days: number): string {
  return new Date(Date.parse(`${key}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** The day of the week a `YYYY-MM-DD` key falls on, 0 = Sunday. Read as UTC on
 * purpose, like the arithmetic above: the key already carries the family's own
 * calendar day, and re-deriving it through a zone is how a Wednesday becomes a
 * Tuesday. Exported so the weekday drop-in asks this question the same way the
 * weekend does rather than writing a second answer to it. */
export function weekdayOf(key: string): number {
  return new Date(`${key}T00:00:00Z`).getUTCDay();
}

/**
 * The weekend this family is walking into, in THEIR zone: Saturday and Sunday from any
 * weekday, both from Saturday itself, and — on Sunday, when Saturday has already gone —
 * Sunday alone. Never next week's: a pick a parent can act on tomorrow is the point.
 */
export function upcomingWeekend(
  now: Date,
  timeZone: string,
): Array<{ day: WeekendDay; date: string }> {
  const today = dateKey(now, timeZone);
  const dow = weekdayOf(today);
  if (dow === 0) return [{ day: 'sunday', date: today }];
  const saturday = addDays(today, (6 - dow + 7) % 7);
  return [
    { day: 'saturday', date: saturday },
    { day: 'sunday', date: addDays(saturday, 1) },
  ];
}

// ── age bands ────────────────────────────────────────────────────────────────

const MONTHS_PER_YEAR = 12;
const ALL_AGES = /\b(all[\s-]?ages|any age|every ?age)\b/i;
const MONTH_UNIT = /\b(months?|mos?)\b/i;
const RANGE = /(\d+(?:\.\d+)?)\s*(?:[-–—]|to)\s*(\d+(?:\.\d+)?)/;
const OPEN_MIN =
  /(\d+(?:\.\d+)?)\s*(?:months?|mos?|years?|yrs?)?\s*(?:\+|and up|and older|or older|and over)/i;
const OPEN_MAX = /(?:under|up to|below|younger than|less than)\s*(\d+(?:\.\d+)?)/i;
const AGE_AMOUNT = String.raw`(\d+(?:\.\d+)?)\s*(months?|mos?|m|years?|yrs?|y)\b(?:\s*(\d+(?:\.\d+)?)\s*(?:months?|mos?|m)\b)?`;
const AT_LEAST_LESS = new RegExp(
  String.raw`at least\s+${AGE_AMOUNT}\s+but\s+less\s+than\s+${AGE_AMOUNT}`,
  'i',
);
const TO_UNDER =
  /(\d+(?:\.\d+)?)\s*(months?|mos?|years?|yrs?)?\s*(?:[-–—]|to)\s*(under|less than|below|younger than|up to)\s*(\d+(?:\.\d+)?)\s*(months?|mos?|years?|yrs?)?/i;
const EXCLUSIVE_MAX = /^(?:under|below|younger than|less than)\b/i;

export interface AgeBand {
  minMonths: number | null;
  maxMonths: number | null;
  /**
   * The max is exclusive ("under 6", "less than 17 yrs"). Absent means the
   * max month still fits, which is what "3-5 years" and "up to 5" mean.
   */
  maxExclusive?: boolean;
}

function toMonths(value: number, inMonths: boolean): number {
  return Math.round(inMonths ? value : value * MONTHS_PER_YEAR);
}

/** A unit token is months when it starts with m ("m", "mo", "months"). Years do not. */
function unitIsMonths(token: string | undefined): boolean | null {
  if (!token) return null;
  return /^m/i.test(token);
}

/** Years plus leftover months, as in the city's "1y 6m". Months on a month amount are ignored. */
function monthsFromAmount(value: string, unit: string, extraMonths: string | undefined): number {
  const months = toMonths(Number(value), unitIsMonths(unit) === true);
  if (!extraMonths || unitIsMonths(unit) === true) return months;
  return months + Math.round(Number(extraMonths));
}

function exclusiveMax(word: string): boolean {
  return EXCLUSIVE_MAX.test(word);
}

/**
 * Read a discovery-emitted age label ("3–5 years", "6-18 months", "all ages") into a
 * band. Returns null for a label we cannot read — UNKNOWN, which is not the same as
 * unbounded: an unknown band never disqualifies a candidate (we have no fact to
 * disqualify it with) but it never lets Hale CLAIM an age fit either.
 */
export function parseAgeRange(text: string | null): AgeBand | null {
  const label = text?.trim();
  if (!label) return null;
  if (ALL_AGES.test(label)) return { minMonths: null, maxMonths: null };

  const inMonths = MONTH_UNIT.test(label);

  // "Age at least 6m but less than 6 yrs" — each side keeps its own unit, and
  // "less than" does not include a child who has reached the max.
  const atLeast = AT_LEAST_LESS.exec(label);
  if (atLeast) {
    return {
      minMonths: monthsFromAmount(atLeast[1] as string, atLeast[2] as string, atLeast[3]),
      maxMonths: monthsFromAmount(atLeast[4] as string, atLeast[5] as string, atLeast[6]),
      maxExclusive: true,
    };
  }

  // "6 months to under 6", "ages 5 to under 17". A missing unit on an
  // "under" max, after a months min, is years: "under 6" is not "under 6 months"
  // when the min already said months.
  const toUnder = TO_UNDER.exec(label);
  if (toUnder) {
    const leftMonths = unitIsMonths(toUnder[2]);
    let rightMonths = unitIsMonths(toUnder[5]);
    if (rightMonths === null) {
      rightMonths = leftMonths === true && exclusiveMax(toUnder[3] as string) ? false : leftMonths;
    }
    const minIsMonths = leftMonths ?? rightMonths ?? false;
    const maxIsMonths = rightMonths ?? leftMonths ?? false;
    return {
      minMonths: toMonths(Number(toUnder[1]), minIsMonths),
      maxMonths: toMonths(Number(toUnder[4]), maxIsMonths),
      ...(exclusiveMax(toUnder[3] as string) ? { maxExclusive: true } : {}),
    };
  }

  const range = RANGE.exec(label);
  if (range) {
    return {
      minMonths: toMonths(Number(range[1]), inMonths),
      maxMonths: toMonths(Number(range[2]), inMonths),
    };
  }

  const openMin = OPEN_MIN.exec(label);
  if (openMin) return { minMonths: toMonths(Number(openMin[1]), inMonths), maxMonths: null };

  const openMax = OPEN_MAX.exec(label);
  if (openMax) {
    return {
      minMonths: null,
      maxMonths: toMonths(Number(openMax[1]), inMonths),
      ...(exclusiveMax(openMax[0]) ? { maxExclusive: true } : {}),
    };
  }

  return null;
}

/**
 * Whether a child's age sits in the band. A derived DOB earns slack on an inclusive
 * bound. An exclusive upper bound is not widened.
 */
function fitsBand(child: RadarChild, band: AgeBand, slack: number): boolean {
  if (child.ageMonths === null) return false;
  if (band.minMonths !== null && child.ageMonths < band.minMonths - slack) return false;
  if (band.maxMonths !== null) {
    const limit = band.maxExclusive ? band.maxMonths : band.maxMonths + slack;
    if (band.maxExclusive ? child.ageMonths >= limit : child.ageMonths > limit) return false;
  }
  return true;
}

function slackFor(child: RadarChild): number {
  return child.dobPrecision === 'derived' ? AGE_TOLERANCE_MONTHS : 0;
}

// ── the cascade ──────────────────────────────────────────────────────────────

interface Placed {
  candidate: RadarCandidate;
  band: AgeBand | null;
  /** Indexes into `children` this pick fits. */
  coverage: number[];
  /** True when every covered child is squarely in band, no tolerance needed. */
  exactFit: boolean;
  day: WeekendDay;
  date: string;
  /** The forecast for the placed day, when there is one. */
  outlook: DailyOutlook | null;
  score: number;
  priceRank: number;
}

function priceRankOf(priceLevel: string | null): number {
  if (priceLevel === 'free') return 0;
  // An unlabelled price is UNKNOWN, not free — it may never be described as free, and
  // it sits behind a genuinely free option.
  if (priceLevel === null) return 1;
  return 2;
}

/** Who a candidate is for. An unreadable age label covers everyone (we have no fact
 * that excludes anybody), but `band === null` is remembered so no age claim is made. */
export function coverageOf(children: readonly RadarChild[], band: AgeBand | null): number[] {
  if (band === null) return children.map((_, index) => index);
  return children
    .map((child, index) => (fitsBand(child, band, slackFor(child)) ? index : -1))
    .filter((index) => index >= 0);
}

function isOutdoor(candidate: RadarCandidate): boolean {
  return candidate.indoorOutdoor === 'outdoor';
}

function inSeason(candidate: RadarCandidate, season: Season): boolean {
  if (!candidate.seasons || candidate.seasons.length === 0) return true;
  return candidate.seasons.includes(season);
}

/**
 * Every way this candidate could land on the coming weekend. A DATED candidate can only
 * be its own date (and only if that date is this weekend — a Wednesday event is not a
 * weekend pick); an undated one can be either day. An OUTDOOR candidate is placeable
 * only on a day the forecast does not rule out; with no forecast at all, no day is
 * ruled out and no weather claim will be made.
 */
function placements(
  candidate: RadarCandidate,
  weekend: ReadonlyArray<{ day: WeekendDay; date: string }>,
  weather: readonly DailyOutlook[],
): Array<{ day: WeekendDay; date: string; outlook: DailyOutlook | null }> {
  const days = candidate.eventDate
    ? weekend.filter((slot) => slot.date === candidate.eventDate)
    : weekend;
  return days
    .map((slot) => ({
      ...slot,
      outlook: weather.find((entry) => entry.date === slot.date) ?? null,
    }))
    .filter((slot) => {
      if (!isOutdoor(candidate)) return true;
      return slot.outlook === null || isOutdoorFriendly(slot.outlook);
    });
}

function scoreOf(coverage: number[], exactFit: boolean, candidate: RadarCandidate): number {
  let score = 0;
  // The multi-kid rule, made numeric: one pick for both kids beats two singles.
  if (coverage.length >= 2) score += CLEARLY_BETTER_MARGIN;
  if (exactFit) score += 1;
  // A dated event is a real thing happening at a real time — it beats an evergreen
  // option a parent could take up any weekend.
  if (candidate.eventDate) score += 1;
  return score + candidate.confidence;
}

/** Best of a list by score, then title, so the choice is stable run to run. */
function bestOf(placed: readonly Placed[]): Placed | null {
  return (
    [...placed].sort(
      (a, b) => b.score - a.score || a.candidate.title.localeCompare(b.candidate.title),
    )[0] ?? null
  );
}

/**
 * The days that would split the family: a day carrying two DATED options for DISJOINT
 * sets of siblings, neither of which covers everybody. Suggesting either means
 * suggesting that one child's Saturday wins — so Hale suggests neither and looks at the
 * other day.
 *
 * Only DATED options count. An evergreen drop-in is not a time conflict — a parent
 * chooses when to go — and treating two ongoing options as one would silence a
 * three-kid family's radar entirely (each ongoing option covering a different band).
 */
function splittingDays(placed: readonly Placed[], childCount: number): Set<string> {
  const dated = placed.filter((entry) => entry.candidate.eventDate !== null);
  const split = new Set<string>();
  for (const a of dated) {
    for (const b of dated) {
      if (a === b || a.date !== b.date) continue;
      if (a.coverage.length === 0 || b.coverage.length === 0) continue;
      if (a.coverage.length === childCount || b.coverage.length === childCount) continue;
      if (a.coverage.some((index) => b.coverage.includes(index))) continue;
      split.add(a.date);
    }
  }
  return split;
}

function whyFactsFor(placed: Placed): string[] {
  const facts: string[] = [];
  const price = priceBandLabel(placed.candidate.priceLevel);
  if (placed.candidate.priceLevel === 'free') facts.push('free');
  else if (price) facts.push(`paid (${price})`);

  if (placed.candidate.indoorOutdoor === 'indoor' || placed.candidate.indoorOutdoor === 'outdoor') {
    facts.push(placed.candidate.indoorOutdoor);
  }
  // A weather claim is made ONLY when there is a forecast for that day saying so.
  if (isOutdoor(placed.candidate) && placed.outlook && isOutdoorFriendly(placed.outlook)) {
    facts.push('the forecast looks dry');
  }
  if (placed.band !== null && placed.candidate.ageRange) {
    facts.push(`for ${placed.candidate.ageRange.trim()}`);
  }
  return facts.slice(0, MAX_WHY_FACTS);
}

function namesOf(children: readonly RadarChild[], indexes: readonly number[]): string[] {
  return indexes
    .map((index) => children[index]?.name)
    .filter((name): name is string => typeof name === 'string' && name.trim().length > 0);
}

/** Intl can emit a narrow no-break space around "a.m." depending on the ICU build, and
 * one non-ASCII character doubles the cost of the whole SMS (see sms-segments.ts). */
export function asciiSpaces(text: string): string {
  return text.replace(/[   ]/g, ' ');
}

/**
 * The same defence, for text a TOWN wrote rather than Intl: registration-windows-data.ts
 * carries an em dash inside a cycle label, and a label leads the line it appears in. One
 * character outside plain ASCII bills the whole message as UCS-2, which halves the
 * segment budget and makes the payload unsendable ({@link MAX_PAYLOAD_SEGMENTS}) — so a
 * label is folded where the fact is minted, not audited in the seed a parent never reads.
 */
export function asciiCopy(text: string): string {
  return asciiSpaces(text)
    .replace(/[\u2010-\u2015]/g, '-')
    .replace(/[\u2018\u2019\u201b]/g, "'")
    .replace(/[\u201c\u201d\u201f]/g, '"')
    .replace(/\u2026/g, '...');
}

function decideRegistration(input: DecideRadarInput): RegistrationLine | null {
  // The matcher already ordered by when THIS family must act; the soonest is the one
  // worth a stranger's first text.
  const match = input.windows[0];
  if (!match) return null;

  const matchedAges = new Set(match.matchedChildAgesMonths);
  const kidNames = input.children
    .filter((child) => child.ageMonths !== null && matchedAges.has(child.ageMonths))
    .map((child) => child.name)
    .filter((name): name is string => typeof name === 'string' && name.trim().length > 0);

  return {
    windowRef: {
      municipality: match.window.municipality,
      programDomain: match.window.programDomain,
      cycleLabel: asciiCopy(match.window.cycleLabel),
    },
    opensAtLocal: spokenOpeningWhen(match.opensForFamilyAt, input.timeZone, input.now),
    kidNames,
    residentNote:
      match.isResidentWindow && match.window.residentOpenAt !== null
        ? 'residents can register first'
        : null,
    ageApproximate: match.ageApproximate,
    registerUrl: match.window.sourceUrl,
    previewUp:
      match.window.previewAt !== null && match.window.previewAt.getTime() <= input.now.getTime(),
  };
}

/**
 * Only when there is nothing coming up. A town with an upcoming date has no absence to
 * explain, and saying both would tell a parent their registration is open and gone in
 * the same breath.
 */
function decideRegistrationAbsence(
  input: DecideRadarInput,
  registration: RegistrationLine | null,
): RegistrationAbsence | null {
  if (registration !== null) return null;
  // ONE rung, built from whichever row is the more useful true fact about this town:
  // the cycle their child could still enter if there is one, otherwise the most recent
  // cycle the town opened at all. Never two cycles in a stranger's first text.
  const stillOpen = input.stillOpenCycle;
  const past = stillOpen ?? input.pastCycle;
  if (past === null) return null;
  const next = nextWatchedCycle(
    past.window.municipality,
    past.window.programDomain,
    past.knownCycleLabels,
  );

  return {
    cycleRef: {
      municipality: past.window.municipality,
      programDomain: past.window.programDomain,
      cycleLabel: asciiCopy(past.window.cycleLabel),
    },
    lastOpenedAtLocal: asciiSpaces(
      formatWhenPhrase(past.openedForFamilyAt, input.timeZone, input.now),
    ),
    nextCycleLabel: next === null ? null : asciiCopy(next),
    stillOpen:
      stillOpen === null
        ? null
        : {
            registerUrl: stillOpen.window.sourceUrl,
            // The matcher's OWN band predicate, on its own tolerance — not a second
            // copy of the rule that could come to disagree with the scan that admitted
            // this cycle in the first place (R6).
            kidNames: input.children
              .filter(
                (child) =>
                  child.ageMonths !== null &&
                  inBand(
                    child.ageMonths,
                    stillOpen.window.ageMinMonths,
                    stillOpen.window.ageMaxMonths,
                    AGE_TOLERANCE_MONTHS,
                  ),
              )
              .map((child) => child.name)
              .filter((name): name is string => typeof name === 'string' && name.trim().length > 0),
          },
  };
}

function eligibleWeekend(input: DecideRadarInput): Placed[] {
  const weekend = upcomingWeekend(input.now, input.timeZone);
  const season = seasonOf(input.now, input.timeZone);
  const teen = new Set(input.teenChildIds);

  const placed: Placed[] = [];
  for (const candidate of input.candidates) {
    // Rule #1: a 13+ child's activity is never named to a parent over SMS. Discovery
    // already excludes teens at the source; this is the surface-side backstop.
    if (candidate.childId !== null && teen.has(candidate.childId)) continue;
    if (!inSeason(candidate, season)) continue;

    const band = parseAgeRange(candidate.ageRange);
    const coverage = coverageOf(input.children, band);
    if (input.children.length > 0 && coverage.length === 0) continue;
    const exactFit =
      band !== null &&
      coverage.every((index) => fitsBand(input.children[index] as RadarChild, band, 0));

    for (const slot of placements(candidate, weekend, input.weather)) {
      placed.push({
        candidate,
        band,
        coverage,
        exactFit,
        day: slot.day,
        date: slot.date,
        outlook: slot.outlook,
        score: scoreOf(coverage, exactFit, candidate),
        priceRank: priceRankOf(candidate.priceLevel),
      });
    }
  }

  const split = splittingDays(placed, input.children.length);
  return placed.filter(
    (entry) => !split.has(entry.date) || entry.coverage.length === input.children.length,
  );
}

function toWeekendPick(placed: Placed, children: readonly RadarChild[]): WeekendPick {
  return {
    candidateRef: {
      id: placed.candidate.id,
      title: placed.candidate.title,
      venueName: placed.candidate.venueName,
    },
    day: placed.day,
    kidNames: namesOf(children, placed.coverage),
    whyFacts: whyFactsFor(placed),
    ...accessFor(placed.candidate),
  };
}

function decideWeekendPick(input: DecideRadarInput): WeekendPick | null {
  const eligible = eligibleWeekend(input);
  if (eligible.length === 0) return null;

  // Free-first is a HARD ordering rule: work up the price ranks and take the first rank
  // that has anything in it…
  let chosen: Placed | null = null;
  for (const rank of [0, 1, 2]) {
    chosen = bestOf(eligible.filter((entry) => entry.priceRank === rank));
    if (chosen) break;
  }
  if (!chosen) return null;

  // …then let a PAID option overturn that only when it is clearly the better fit. It
  // can only ever be surfaced with its price label attached (whyFactsFor).
  if (chosen.priceRank < 2) {
    const paid = bestOf(eligible.filter((entry) => entry.priceRank === 2));
    if (paid && paid.score >= chosen.score + CLEARLY_BETTER_MARGIN) chosen = paid;
  }

  return toWeekendPick(chosen, input.children);
}

/** How many age-fit things the first reply may name. Three is the whole list a parent
 * can hold; a fourth is a directory. */
export const YEAR_FIND_CAP = 3;

/**
 * Up to three age-fit things for the coming weekend, free first, one line per
 * candidate. The single {@link decideWeekendPick} stays the one-pick ranking the
 * rest of the radar uses; the first reply wants the short list, not only the winner.
 */
export function decideYearFinds(input: DecideRadarInput): WeekendPick[] {
  const ranked = [...eligibleWeekend(input)].sort((a, b) => {
    if (a.priceRank !== b.priceRank) return a.priceRank - b.priceRank;
    if (b.score !== a.score) return b.score - a.score;
    return a.candidate.title.localeCompare(b.candidate.title);
  });
  const seen = new Set<string>();
  const picks: WeekendPick[] = [];
  for (const placed of ranked) {
    if (seen.has(placed.candidate.id)) continue;
    seen.add(placed.candidate.id);
    picks.push(toWeekendPick(placed, input.children));
    if (picks.length === YEAR_FIND_CAP) break;
  }
  return picks;
}

/**
 * What a parent DOES about this candidate, and where — mapped HERE rather than in the
 * reader, so a row whose source was never asked the question lands on 'unknown' at the
 * one boundary that decides what may be said out loud.
 *
 * Three rows arrive with nothing to say: an LLM-discovered one (the model is never
 * asked, because a guess here sends a family to a door that turns them away), a civic
 * one projected before the columns existed, and any row a future adapter writes without
 * them. All three are 'unknown', which renders as no action line at all (R4).
 *
 * The URL and time ride only on a dated web find with its page; anything else has
 * neither here (R1).
 */
function accessFor(
  candidate: RadarCandidate,
): Pick<WeekendPick, 'access' | 'when' | 'verifiedUrl'> {
  const civic = candidate.source === 'web' && !!candidate.sourceUrl && !!candidate.eventDate;
  return {
    access:
      candidate.access === 'drop_in' || candidate.access === 'register_at_venue'
        ? candidate.access
        : 'unknown',
    when: civic ? candidate.whenLabel : null,
    verifiedUrl: civic ? candidate.sourceUrl : null,
  };
}

/** The youngest child on file. Ties keep the first, which is how the health matcher's
 * own first-wins reduce breaks them — so the two can never disagree about who that is. */
function youngestOf(children: readonly HealthChild[]): HealthChild | null {
  return children.reduce<HealthChild | null>(
    (best, child) => (best === null || child.ageMonths < best.ageMonths ? child : best),
    null,
  );
}

/**
 * The age block, and the reason no family's first message is a shrug.
 *
 * Geography can be empty: an FSA no civic adapter covers, a town publishing no
 * registration windows, a family four milliseconds old with no discovered candidates.
 * An age never is, and Ontario publishes an administrative calendar against it.
 *
 * The YOUNGEST child, and only them, expressed by running the shared matcher over a
 * one-child roster. That is the same multi-kid discipline the weekend pick follows (one
 * message, one thing) — and it keeps the region gate, the teen wording, the clamped
 * tolerance and the suppression set in the ONE module that owns them (lib/health/match),
 * so this stage cannot hold a different opinion than the 48h nudge about what applies to
 * a child.
 */
function decideCheckpoint(input: DecideRadarInput): CheckpointLine | null {
  const youngest = youngestOf(input.healthChildren);
  if (youngest === null) return null;

  const [match] = matchHealthCheckpoints({
    children: [youngest],
    areaCoarse: input.areaCoarse,
    suppressedRefs: input.suppressedCheckpointRefs,
    now: input.now,
  });
  if (!match) return null;

  const task = match.teenOnly ? match.checkpoint.teenSafeTask : match.checkpoint.task;
  // The matcher never admits a 13+ child to a row with no generic wording, so this is
  // its invariant restated for the type. Silence is the fail-closed answer either way.
  if (task === null) return null;

  return {
    checkpointRef: { id: match.checkpoint.id },
    ref: match.ref,
    task,
    kidNames: match.kidNames,
  };
}

export function decideRadar(input: DecideRadarInput): RadarDecision {
  const weekendPick = decideWeekendPick(input);
  const registrationLine = decideRegistration(input);
  // THE CEILING IS DECIDED HERE, and only here. Two blocks reach a parent, never three
  // (radar-voice.ts MAX_BLOCKS, and the same rule in the skill), and the checkpoint is
  // the rung that yields — a registration date closes and a weekend passes, while an
  // administrative window stays open for months.
  //
  // It yields at DECIDE rather than at render because the decision is what marks the
  // checkpoint told (lib/health/told.ts): a checkpoint that survives into the decision
  // is one the message says out loud, so a family can never be silenced about a
  // checkpoint the render dropped on its way out of the door.
  const checkpoint = weekendPick && registrationLine ? null : decideCheckpoint(input);
  return {
    weekendPick,
    registrationLine,
    registrationAbsence: decideRegistrationAbsence(input, registrationLine),
    checkpoint,
    offerQuestion: true,
    // Nothing to point at this weekend: discovery may still be running, so Hale owes
    // this family a pick later. Flag only — this stage sends nothing.
    followUpNeeded: weekendPick === null,
  };
}
