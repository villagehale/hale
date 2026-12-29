import {
  type FindDay,
  type FindTimeOfDay,
  acceptCatalogKeywords,
  acceptCatalogWindow,
  acceptFindDay,
  acceptFindExcludes,
  acceptFindMaxPrice,
  acceptFindTimeOfDay,
} from '~/lib/channel/activity/catalog-keyword';
import {
  type ParentRoleGuess,
  acceptParentRole,
  preferParentRole,
} from '~/lib/channel/identity/parent-role';
import { type ReplyLanguage, acceptReplyLanguage } from '~/lib/channel/language';
import { acceptCalendarDate } from './calendar-date';
import type { ExtractedChild } from './extract';
import { type FirstTouchPlace, placeFromGivenFields } from './first-touch-place';
import { type IntakeSession, placeSettled } from './session';
import { acceptStatedCountry } from './stated-place';
import { threadOnboardingV2Enabled } from './thread-onboarding-v2';
import { type WalkHandOff, acceptWalkHandOff } from './walk-hand-off';

/**
 * VIL-721. One thing a kid already does, as the model read it from the parent's own
 * words. Code checks the shape and keeps it; it never reads the parent's message to
 * find one.
 */
export interface KidActivity {
  /** The kid it is for, as the model named them. Null when the parent did not say. */
  child: string | null;
  /** What they do, in the parent's words ("swim lessons", "soccer"). */
  activity: string;
  /** When, as the parent said it ("Tuesdays after school"). Null when they did not say. */
  when: string | null;
  /** The model read this as health or care for the kid: it stays with the parent who said it. */
  health?: true;
}

/**
 * One activity the parent agreed to put on the calendar. The model settles
 * the day and cadence in conversation; code checks the shape and creates the
 * event. Adding is a reminder, never a registration.
 */
export interface ScheduleAdd {
  /** 1-based index into the real activity lines Hale showed. */
  line: number;
  cadence: 'once' | 'weekly';
  /** First occurrence, YYYY-MM-DD in the family's time zone. */
  date: string;
  /** HH:MM, or null when no start time was settled. */
  time: string | null;
  /** Weekly only. How many weeks to write. Null takes the default. */
  weeks: number | null;
  /** The kid it is for, as the model named them. Checked against the line's age fit. */
  child?: string | null;
}

/**
 * What the onboarding model may hand back with its reply.
 *
 * The model decides which of these the parent just gave. Code checks the shape
 * of each field and stores what passes. It does not read the parent's words to
 * decide which fields are present.
 */
export type CoparentGroupMode = 'existing' | 'new' | 'link';

export interface OnboardingCapture {
  postalCode: string | null;
  city: string | null;
  children: {
    name: string | null;
    ageMonths: number | null;
    agePrecision: 'years' | 'months' | null;
    dateOfBirth?: string | null;
    /** Civil due date YYYY-MM-DD. Not a birth date. Absent when they named no day. */
    dueDate?: string | null;
    /**
     * The stored name this child corrects. The model sets it only when this
     * message corrects that child's name. Absent otherwise.
     */
    corrects?: string | null;
    /**
     * True when the model read this child as one of this parent's own children.
     * A new named child is stored only when this is true.
     */
    theirs?: boolean;
  }[];
  parentName: string | null;
  /**
   * VIL-417. The model's soft read of whether this parent is the mother or the
   * father, from their name or from what they said ("my wife", "I'm his dad").
   * `unknown` for an ambiguous name. Code validates the enum and stores it.
   */
  parentRole: ParentRoleGuess | null;
  /** Their answer when asked whether a held name is the right one to use. */
  nameConfirmed: boolean | null;
  connectCalendar: boolean | null;
  connectGmail: boolean | null;
  /** Activities they agreed to put on the calendar, with the settled schedule. */
  scheduleAdds: ScheduleAdd[];
  /** Nothing more to add to the calendar: declined, or every wanted activity is on. */
  scheduleDone: boolean;
  /** Whether to set up the group chat with the co-parent. Null until they answer. */
  coparentGroup: boolean | null;
  /**
   * Which group a yes means: the family group they already have (`existing`), or a
   * new one with the other parent (`new`). Code holds it to the parent's words. While the
   * step offers only the join link (coparent-ways.ts), `link` is the one choice.
   */
  coparentGroupMode: CoparentGroupMode | null;
  /** They do not want to give a parent name. Do not ask it again. */
  nameDeclined: boolean;
  /**
   * This message retracts the name. Not a lasting no: the name stays open,
   * and a later turn does not inherit it.
   */
  nameTakenBack: boolean;
  /** They do not want to give the kids' names. Do not ask that again. */
  kidsNamesDeclined: boolean;
  /** They will not give a place, not even the coarse code. Do not ask it again. */
  placeDeclined: boolean;
  /** Not now for the calendar. Do not ask it again in this onboarding. */
  calendarLater: boolean;
  /** Not now for email. Do not ask it again in this onboarding. */
  gmailLater: boolean;
  stopAsking: boolean;
  /** BCP-47 tag of the language this parent is writing in. Null when the model omitted it. */
  language: ReplyLanguage | null;
  /** CA, US, or other, only when the stated-place flag is on and the model said. */
  country?: 'CA' | 'US' | 'other' | null;
  /** Province or state they named. The table accepts it; a sentence does not match. */
  region?: string | null;
  /**
   * VIL-721, THREAD_ONBOARDING_V2_ENABLED only (absent while dark, so a dark capture
   * keeps its shape). What the kids already do, from this message.
   */
  activities?: KidActivity[];
  /** VIL-721, lit only. The kids do nothing yet, or the parent would rather not say. */
  activitiesNone?: boolean;
  /** VIL-721, lit only. Their answer to the one Google link: Gmail and Calendar together. */
  connectGoogle?: boolean | null;
  /** VIL-721, lit only. Not now for the Google link. Not asked again in this onboarding. */
  googleLater?: boolean;
  /** VIL-721, lit only. This text is not an answer to the walk: see walk-hand-off.ts. */
  handOff?: WalkHandOff | null;
  /** Lit only. The catalog word when they asked for a class. Absent when they did not. */
  findAsk?: string;
  /** Lit only. Up to three catalog words or synonyms for that search. */
  findKeywords?: string[];
  /** Lit only. Weekend, a weekday, a month, or a season they named. */
  findWindow?: string;
  /** Lit only. The ref of a full class this reply said Hale would watch. */
  watchRef?: string;
  /** Lit only. The neighbourhood or part of the city to rank a find from. */
  findArea?: string;
  /** Lit only. Catalog words to leave out of a find, such as a style they already tried. */
  findExclude?: string[];
  /** Lit only. They asked for a cheaper option. */
  findPreferCheap?: boolean;
  /** Lit only. They do not want a long commitment. */
  findShortCommitment?: boolean;
  /** Lit only. They asked for a place they can get to by transit. */
  findPreferTransit?: boolean;
  /** Lit only. The time of day they asked for. */
  findTimeOfDay?: FindTimeOfDay;
  /** Lit only. The weekday they asked for. */
  findDay?: FindDay;
  /** Lit only. The most they want to pay for a class, in dollars. */
  findMaxPrice?: number;
  /** Lit only. They said a middle-of-the-day time does not work. */
  findAvoidMidday?: boolean;
  /** Lit only. This turn, they said the offered class is too far. Not kept as a later constraint. */
  findTooFar?: boolean;
  /**
   * The baby has not arrived. The model sets this. Ages are not asked again,
   * and no age is invented.
   */
  expecting?: boolean;
  /** Civil due date when the model named a day. Not written as a birth date. */
  dueDate?: string | null;
  /** The model says this message answered ages, even with no number. */
  ageGiven?: boolean;
}

export const EMPTY_ONBOARDING_CAPTURE: OnboardingCapture = {
  postalCode: null,
  city: null,
  children: [],
  parentName: null,
  parentRole: null,
  nameConfirmed: null,
  connectCalendar: null,
  connectGmail: null,
  scheduleAdds: [],
  scheduleDone: false,
  coparentGroup: null,
  coparentGroupMode: null,
  nameDeclined: false,
  nameTakenBack: false,
  kidsNamesDeclined: false,
  placeDeclined: false,
  calendarLater: false,
  gmailLater: false,
  stopAsking: false,
  language: null,
};

/**
 * The order Hale walks. Guidance for the model, and the order code uses once
 * fields are stored. The activity map (step 4) is not an item: it is shown
 * between ages and the parent's name and asks nothing. The two wow moments
 * ride the connected receipts, not this list.
 */
export const ONBOARDING_ORDER = [
  'postal',
  'kids',
  'ages',
  'name',
  'gmail',
  'calendar',
  'schedule',
  'coparent',
] as const;

/**
 * VIL-721. The walk while THREAD_ONBOARDING_V2_ENABLED is on: the kids' activities
 * right after their ages. That reply confirms the kids and asks what they do; it
 * does not list programs. One Google item stands in place of Gmail and the
 * calendar, because one link connects both.
 */
export const THREAD_V2_ORDER = [
  'postal',
  'kids',
  'ages',
  'activities',
  'name',
  'google',
  'schedule',
  'coparent',
] as const;

type BaseItem = (typeof ONBOARDING_ORDER)[number];
type ThreadV2Item = 'activities' | 'google';

export type OnboardingItem = BaseItem | ThreadV2Item;

/**
 * What is stored, item by item. The two VIL-721 items are optional: a dark checklist
 * never carries them, so the `known` the model reads keeps its bytes.
 */
export type OnboardingChecklist = Record<BaseItem, boolean> &
  Partial<Record<ThreadV2Item, boolean>>;

/** The walk's order for this deployment: today's, or VIL-721's when the flag is on. */
export function onboardingOrder(): readonly OnboardingItem[] {
  return threadOnboardingV2Enabled() ? THREAD_V2_ORDER : ONBOARDING_ORDER;
}

export const EMPTY_CHECKLIST: OnboardingChecklist = {
  postal: false,
  kids: false,
  ages: false,
  name: false,
  gmail: false,
  calendar: false,
  schedule: false,
  coparent: false,
};

/** A find still waiting on a pick, older than this, is not what the next text answers. */
export const COLD_START_FRESH_MS = 6 * 60 * 60 * 1000;

/**
 * True when the last thing on the thread is at least {@link COLD_START_FRESH_MS} old.
 * A missing stamp is not stale: there is no old question to retire.
 */
export function coldStartIsStale(lastActivityAt: string | null | undefined, now: Date): boolean {
  if (!lastActivityAt) return false;
  const at = Date.parse(lastActivityAt);
  if (Number.isNaN(at)) return false;
  return now.getTime() - at >= COLD_START_FRESH_MS;
}

/**
 * Only the legacy unanswered pick goes stale. Every item on the current
 * order is answered whenever it arrives, including the next day.
 */
export function coldStartQuestionIsStale(
  step: string | null | undefined,
  lastActivityAt: string | null | undefined,
  now: Date,
): boolean {
  return step === 'pick' && coldStartIsStale(lastActivityAt, now);
}

export function lastTranscriptAt(transcript: readonly { at: string }[]): string | null {
  for (let i = transcript.length - 1; i >= 0; i--) {
    const at = transcript[i]?.at;
    if (at) return at;
  }
  return null;
}

/** Every child we are keeping has an age, or a birth date we can work the age out from. */
export function agesAreComplete(
  children: readonly { ageMonths: number | null; dateOfBirth?: string | null }[],
): boolean {
  return (
    children.length > 0 &&
    children.every((child) => child.ageMonths != null || Boolean(child.dateOfBirth))
  );
}

/** Every child we are keeping has a first name. */
export function kidsAreNamed(children: readonly { name: string | null }[]): boolean {
  return (
    children.length > 0 &&
    children.every((child) => child.name != null && child.name.trim().length > 0)
  );
}

const MAX_AGE_MONTHS = 216;
/** The most weekly occurrences one schedule add may write. */
export const MAX_SCHEDULE_WEEKS = 12;
export const DEFAULT_SCHEDULE_WEEKS = 8;
/** A first occurrence more than a year out is not this year's plan. */
const MAX_SCHEDULE_DAYS_AHEAD = 366;

export function onboardingMissing(list: OnboardingChecklist): OnboardingItem[] {
  return onboardingOrder().filter((item) => !list[item]);
}

/** The most activities one message may add. A pasted schedule is not an answer. */
const MAX_ACTIVITIES = 12;

function acceptActivityText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/\s+/gu, ' ');
  return /\p{L}/u.test(trimmed) ? trimmed : null;
}

/**
 * VIL-721. Keep an activity only when it is the shape of one: words with a letter in
 * them, an optional kid name, an optional "when". Code does not decide whether the
 * words ARE an activity, or how long one may be; the model did.
 */
export function acceptKidActivity(raw: unknown): KidActivity | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const activity = acceptActivityText(row.activity);
  if (!activity) return null;
  return {
    child: acceptName(row.child),
    activity,
    // A time can be all digits ("18:00"): only an activity has to carry a letter.
    when: typeof row.when === 'string' ? row.when.trim().replace(/\s+/gu, ' ') || null : null,
    ...(row.health === true ? { health: true as const } : {}),
  };
}

/** One activity per kid and phrase: the same thing said twice is one fact. */
export function activityKey(item: Pick<KidActivity, 'child' | 'activity'>): string {
  return `${(item.child ?? '').toLowerCase()}\u0000${item.activity.toLowerCase()}`;
}

/** The activities in `next` that are not already in `prior`, by kid and phrase. */
export function newActivities(
  prior: readonly KidActivity[],
  next: readonly KidActivity[],
): KidActivity[] {
  const seen = new Set(prior.map(activityKey));
  const fresh: KidActivity[] = [];
  for (const item of next) {
    const key = activityKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    fresh.push(item);
  }
  return fresh;
}

/** VIL-721. The activities item is answered: something was kept, they said none, or they already asked to find a class. */
export function activitiesAnswered(
  given:
    | {
        activities?: readonly KidActivity[];
        activitiesNone?: boolean;
        findAsk?: string;
      }
    | null
    | undefined,
): boolean {
  return (
    (given?.activities?.length ?? 0) > 0 ||
    given?.activitiesNone === true ||
    Boolean(given?.findAsk?.trim())
  );
}

/**
 * This turn's catalog words replace the ones already stored. A later piano ask
 * does not keep drum or music from an earlier search. When this turn named
 * none, the stored words stay.
 */
export function findKeywordsThisTurnOrKept(
  next: { findAsk?: string; findKeywords?: readonly string[] },
  prior?: { findAsk?: string; findKeywords?: readonly string[] } | null,
): string[] {
  const named = acceptCatalogKeywords([
    ...(next.findAsk ? [next.findAsk] : []),
    ...(next.findKeywords ?? []),
  ]);
  if (named.length > 0) return named;
  return acceptCatalogKeywords([
    ...(prior?.findAsk ? [prior.findAsk] : []),
    ...(prior?.findKeywords ?? []),
  ]);
}

/** VIL-721. The Google item is answered: a yes, a no, or a not-now to the one link. */
export function googleAnswered(
  given: { connectGoogle?: boolean | null; googleLater?: boolean } | null | undefined,
): boolean {
  return given?.connectGoogle != null || given?.googleLater === true;
}

function acceptName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > 40) return null;
  if (/[?\d]/u.test(trimmed)) return null;
  if (trimmed.split(/\s+/u).length > 3) return null;
  if (!/\p{L}/u.test(trimmed)) return null;
  return trimmed;
}

/** One message or name, folded for an equality check: quotes, end marks, accents, case, spaces. */
export function foldMessage(value: string): string {
  return value
    .trim()
    .replace(/^["“«']+\s*|\s*["”»']+$/gu, '')
    .replace(/[.!]+$/u, '')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/\s+/gu, ' ');
}

/**
 * The model says this message takes the name back or refuses one. If it also
 * copied that whole message into `parentName`, the copy is not a display name.
 * A held name turned down (`nameConfirmed` false) is not such a read: "Robin"
 * in reply to "can I call you Bea?" is the name they gave instead.
 * This does not set `nameDeclined`: a take-back is not a lasting no.
 */
export function dropTakeBackName(body: string, capture: OnboardingCapture): OnboardingCapture {
  const tookBack = capture.nameTakenBack || capture.nameDeclined;
  if (!tookBack || !capture.parentName) return capture;
  if (foldMessage(capture.parentName) !== foldMessage(body)) return capture;
  return { ...capture, parentName: null };
}

function acceptBool(value: unknown): boolean | null {
  if (value === true || value === false) return value;
  return null;
}

function acceptGroupMode(value: unknown): CoparentGroupMode | null {
  return value === 'existing' || value === 'new' || value === 'link' ? value : null;
}

function validDayKey(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const at = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === value;
}

export interface ScheduleLimits {
  findLineCount: number;
  /** YYYY-MM-DD of today in the family's zone. A date before it is dropped. */
  today?: string | null;
  /** The real map lines, so an add can be checked against the line's day, time and age fit. */
  lines?: readonly string[];
  /** The kids as stored, for the age-fit check. */
  children?: readonly { name: string | null; ageMonths: number | null }[];
  /** Lines already on the calendar from this onboarding. A repeat is dropped, not refused. */
  scheduledLines?: readonly number[];
}

const WEEKDAY_INDEX: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

/** The weekdays a line runs on ("Tuesdays 9:30", "Tuesdays and Thursdays"), as 0-6. */
export function lineWeekdays(line: string): number[] {
  const found =
    line.match(/\b(sun|mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?)(?:days?)?\b/giu) ?? [];
  const days = new Set<number>();
  for (const token of found) {
    const index = WEEKDAY_INDEX[token.slice(0, 3).toLowerCase()];
    if (index != null) days.add(index);
  }
  return [...days].sort((a, b) => a - b);
}

/** The one start time a line names ("Saturdays 11:00", "Wednesdays 18:30"), as HH:MM. */
export function lineStartTime(line: string): string | null {
  const times = line.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/gu) ?? [];
  if (times.length !== 1) return null;
  const [hour, minute] = (times[0] ?? '').split(':');
  return `${String(Number(hour)).padStart(2, '0')}:${minute}`;
}

/**
 * The age fit a line states, in months, inclusive: "(6-36 months)", "(0-6 yrs)",
 * "(ages 6-8)". Null when the line does not say ("all ages", nothing in brackets).
 */
export function lineAgeFitMonths(line: string): { min: number; max: number } | null {
  const match =
    /\((?:ages?\s*)?(\d{1,2})\s*[-\u2013]\s*(\d{1,2})\s*(months?|mos?|yrs?|years?)?\)/iu.exec(line);
  if (!match) return null;
  const low = Number(match[1]);
  const high = Number(match[2]);
  if (/^mo/iu.test(match[3] ?? '')) return { min: low, max: high };
  return { min: low * 12, max: high * 12 + 11 };
}

function weekdayOf(dayKey: string): number {
  return new Date(`${dayKey}T12:00:00Z`).getUTCDay();
}

function shiftDayKey(dayKey: string, days: number): string {
  const at = new Date(`${dayKey}T12:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

/** The first day on or after `dayKey` that the line runs on. The line's day is the fact. */
function snapToLineDay(dayKey: string, weekdays: readonly number[]): string {
  if (weekdays.length === 0 || weekdays.includes(weekdayOf(dayKey))) return dayKey;
  for (let offset = 1; offset < 7; offset += 1) {
    const next = shiftDayKey(dayKey, offset);
    if (weekdays.includes(weekdayOf(next))) return next;
  }
  return dayKey;
}

/** The stored kid an add names: the same first name, or a nickname it starts ("Seb"). */
function childNamed(
  name: string,
  children: readonly { name: string | null; ageMonths: number | null }[],
): { name: string | null; ageMonths: number | null } | undefined {
  const given = name.trim().toLowerCase();
  if (given.length < 2) return undefined;
  return children.find((child) => {
    const kid = (child.name ?? '').trim().toLowerCase();
    if (kid.length < 2) return false;
    return kid === given || (given.length >= 3 && kid.startsWith(given));
  });
}

/**
 * Keep an add only when it points at a real line and names a real day.
 * Code never fills a missing date: a proposal the parent has not settled is
 * not an event.
 */
export function acceptScheduleAdd(raw: unknown, limits: ScheduleLimits): ScheduleAdd | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const line = row.line;
  if (
    typeof line !== 'number' ||
    !Number.isInteger(line) ||
    line < 1 ||
    line > limits.findLineCount
  ) {
    return null;
  }
  const cadence = row.cadence === 'weekly' ? 'weekly' : row.cadence === 'once' ? 'once' : null;
  if (!cadence) return null;
  const text = limits.lines?.[line - 1] ?? '';
  const child = typeof row.child === 'string' && row.child.trim() ? row.child.trim() : null;
  // A line for a baby is not the six-year-old's: the age fit the line states is the check.
  if (child && limits.children) {
    const kid = childNamed(child, limits.children);
    const fit = lineAgeFitMonths(text);
    if (kid?.ageMonths != null && fit && (kid.ageMonths < fit.min || kid.ageMonths > fit.max)) {
      return null;
    }
  }
  const proposed = typeof row.date === 'string' ? row.date.trim() : '';
  if (!validDayKey(proposed)) return null;
  // The day the line runs on wins over the day the model counted to.
  const date = snapToLineDay(proposed, lineWeekdays(text));
  if (limits.today) {
    if (date < limits.today) return null;
    const ahead =
      (Date.parse(`${date}T12:00:00Z`) - Date.parse(`${limits.today}T12:00:00Z`)) / 86_400_000;
    if (ahead > MAX_SCHEDULE_DAYS_AHEAD) return null;
  }
  const given =
    typeof row.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/u.test(row.time.trim())
      ? row.time.trim()
      : null;
  const time = lineStartTime(text) ?? given;
  const weeks =
    cadence === 'weekly' &&
    typeof row.weeks === 'number' &&
    Number.isInteger(row.weeks) &&
    row.weeks >= 1 &&
    row.weeks <= MAX_SCHEDULE_WEEKS
      ? row.weeks
      : null;
  return { line, cadence, date, time, weeks, child };
}

/** An add for a line that is already on the calendar: dropped quietly, it is already there. */
function alreadyScheduled(raw: unknown, limits: ScheduleLimits): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const line = (raw as Record<string, unknown>).line;
  return typeof line === 'number' && (limits.scheduledLines ?? []).includes(line);
}

/**
 * How many adds the model wrote that code refused: a line off the map, a day
 * that is not a real upcoming date. The same line twice is one add, not a
 * refusal. A reply that came with a refused add may confirm something that
 * was never written, so the caller treats it as unusable.
 */
export function countRejectedScheduleAdds(raw: unknown, limits: ScheduleLimits): number {
  if (!raw || typeof raw !== 'object') return 0;
  const addsIn = (raw as Record<string, unknown>).scheduleAdds;
  if (!Array.isArray(addsIn)) return 0;
  return addsIn.filter(
    (add) => !alreadyScheduled(add, limits) && acceptScheduleAdd(add, limits) === null,
  ).length;
}

function statedPlaceFields(row: Record<string, unknown>): {
  country?: 'CA' | 'US' | 'other';
  region?: string;
} {
  const country = acceptStatedCountry(row.country);
  const region = typeof row.region === 'string' ? row.region.trim() : '';
  return {
    ...(country ? { country } : {}),
    ...(region.length > 0 ? { region } : {}),
  };
}

/**
 * Keep a field only when it is the shape of that fact.
 */
export function acceptOnboardingCapture(
  raw: unknown,
  limits: ScheduleLimits = { findLineCount: 0 },
): OnboardingCapture {
  if (!raw || typeof raw !== 'object') return { ...EMPTY_ONBOARDING_CAPTURE, scheduleAdds: [] };
  const row = raw as Record<string, unknown>;
  const postalCode = typeof row.postalCode === 'string' ? row.postalCode.trim() : null;
  const city = typeof row.city === 'string' ? row.city.trim() : null;
  const childrenIn = Array.isArray(row.children) ? row.children : [];
  const children = childrenIn.flatMap((child) => {
    if (!child || typeof child !== 'object') return [];
    const item = child as Record<string, unknown>;
    const ageMonths =
      typeof item.ageMonths === 'number' &&
      Number.isInteger(item.ageMonths) &&
      item.ageMonths >= 0 &&
      item.ageMonths <= MAX_AGE_MONTHS
        ? item.ageMonths
        : null;
    const name = acceptName(item.name);
    const dateOfBirth = acceptCalendarDate(item.dateOfBirth);
    const dueDate = acceptCalendarDate(item.dueDate);
    const corrects = acceptName(item.corrects);
    const theirs = item.theirs === true ? true : item.theirs === false ? false : undefined;
    if (ageMonths === null && !name && !dateOfBirth && !dueDate) return [];
    const agePrecision: 'years' | 'months' | null =
      ageMonths === null
        ? null
        : item.agePrecision === 'years' || item.agePrecision === 'months'
          ? item.agePrecision
          : 'months';
    return [
      {
        name,
        ageMonths,
        agePrecision,
        ...(dateOfBirth ? { dateOfBirth } : {}),
        ...(dueDate ? { dueDate } : {}),
        ...(corrects ? { corrects } : {}),
        ...(theirs === undefined ? {} : { theirs }),
      },
    ];
  });
  const addsIn = Array.isArray(row.scheduleAdds) ? row.scheduleAdds : [];
  const scheduleAdds: ScheduleAdd[] = [];
  for (const add of addsIn) {
    if (alreadyScheduled(add, limits)) continue;
    const accepted = acceptScheduleAdd(add, limits);
    // One add per line: the same activity settled twice in one message is one reminder.
    if (accepted && !scheduleAdds.some((seen) => seen.line === accepted.line)) {
      scheduleAdds.push(accepted);
    }
  }
  return {
    postalCode: postalCode && postalCode.length > 0 ? postalCode : null,
    city: city && city.length > 0 ? city : null,
    children,
    parentName: acceptName(row.parentName),
    parentRole: acceptParentRole(row.parentRole, row.parentRoleBasis),
    nameConfirmed: acceptBool(row.nameConfirmed),
    connectCalendar: acceptBool(row.connectCalendar),
    connectGmail: acceptBool(row.connectGmail),
    scheduleAdds,
    scheduleDone: row.scheduleDone === true,
    coparentGroup: acceptBool(row.coparentGroup),
    coparentGroupMode: acceptGroupMode(row.coparentGroupMode),
    nameDeclined: row.nameDeclined === true,
    nameTakenBack: row.nameTakenBack === true,
    kidsNamesDeclined: row.kidsNamesDeclined === true,
    placeDeclined: row.placeDeclined === true,
    ...statedPlaceFields(row),
    calendarLater: row.calendarLater === true,
    gmailLater: row.gmailLater === true,
    stopAsking: row.stopAsking === true,
    language: acceptReplyLanguage(typeof row.language === 'string' ? row.language : null),
    ...threadV2CaptureFields(row),
    ...modelAnswerFields(row),
  };
}

/** The model's name, due date, and ages answer. Shape only: a bad day is dropped. */
function modelAnswerFields(row: Record<string, unknown>): Partial<OnboardingCapture> {
  const dueDate = acceptCalendarDate(row.dueDate);
  const expecting = row.expecting === true || Boolean(dueDate);
  const ageGiven = row.ageGiven === true;
  return {
    ...(expecting ? { expecting: true } : {}),
    ...(dueDate ? { dueDate } : {}),
    ...(ageGiven ? { ageGiven: true } : {}),
  };
}

/**
 * VIL-721. The lit fields, shape-checked. Dark returns nothing, so a dark capture is
 * the object it was before this flag existed.
 */
function threadV2CaptureFields(row: Record<string, unknown>): Partial<OnboardingCapture> {
  if (!threadOnboardingV2Enabled()) return {};
  const raw = Array.isArray(row.activities) ? row.activities.slice(0, MAX_ACTIVITIES) : [];
  const activities = newActivities(
    [],
    raw.flatMap((item) => {
      const accepted = acceptKidActivity(item);
      return accepted ? [accepted] : [];
    }),
  );
  const findKeywords = acceptCatalogKeywords([
    ...(typeof row.findAsk === 'string' ? [row.findAsk] : []),
    ...(Array.isArray(row.findKeywords) ? row.findKeywords : []),
  ]);
  const findAsk = findKeywords[0];
  const findWindow = acceptCatalogWindow(row.findWindow);
  const watchRef = acceptWatchRef(row.watchRef);
  const findArea = acceptFindArea(row.findArea);
  const findExclude = acceptFindExcludes(row.findExclude);
  const findTimeOfDay = acceptFindTimeOfDay(row.findTimeOfDay);
  const findDay = acceptFindDay(row.findDay);
  const findMaxPrice = acceptFindMaxPrice(row.findMaxPrice);
  return {
    activities,
    activitiesNone: row.activitiesNone === true && activities.length === 0,
    connectGoogle: acceptBool(row.connectGoogle),
    googleLater: row.googleLater === true,
    handOff: acceptWalkHandOff(row.handOff),
    ...(findAsk ? { findAsk, findKeywords } : {}),
    ...(findWindow ? { findWindow } : {}),
    ...(watchRef ? { watchRef } : {}),
    ...(findArea ? { findArea } : {}),
    ...(findExclude.length > 0 ? { findExclude } : {}),
    ...(row.findPreferCheap === true ? { findPreferCheap: true } : {}),
    ...(row.findShortCommitment === true ? { findShortCommitment: true } : {}),
    ...(row.findPreferTransit === true ? { findPreferTransit: true } : {}),
    ...(findTimeOfDay ? { findTimeOfDay } : {}),
    ...(findDay ? { findDay } : {}),
    ...(findMaxPrice != null ? { findMaxPrice } : {}),
    ...(row.findAvoidMidday === true ? { findAvoidMidday: true } : {}),
    ...(row.findTooFar === true ? { findTooFar: true } : {}),
  };
}

/** A find ref, and nothing else. The page is looked up from this turn's finds. */
function acceptWatchRef(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^link-[0-9a-f]{6}$/.test(trimmed) ? trimmed : null;
}

function acceptFindArea(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.replace(/\s+/g, ' ').trim();
  return value.length > 0 ? value : undefined;
}

/** The numbered lines of a find, without their numbers. */
export function linesOfFind(message: string): string[] {
  const rows = message
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const numbered = rows
    .filter((line) => /^\d+\.\s+/.test(line))
    .map((line) => line.replace(/^\d+\.\s+/, ''));
  if (numbered.length > 0) return numbered;
  // Named-find lines are JSON fields, one class per line, with no leading number.
  return rows.filter((line) => line.startsWith('{'));
}

/**
 * What an onboarding session has stored, as the in-turn asks see it (machine.ts).
 * A connector that just landed counts as answered before it is written down.
 */
export function storedChecklist(
  session: IntakeSession,
  /** The connector that just landed. `google` is VIL-721's one link: both at once. */
  connected: 'gmail' | 'gcal' | 'google' | null,
  nameStored: boolean,
): OnboardingChecklist {
  const given = session.firstTouch?.given ?? null;
  const children = session.collected.children;
  const lines = session.firstTouch?.coldStart
    ? linesOfFind(session.firstTouch.coldStart.findBody)
    : [];
  const gmailIn = connected === 'gmail' || connected === 'google';
  const calendarIn = connected === 'gcal' || connected === 'google';
  return {
    postal: placeSettled(session.firstTouch),
    kids: given?.kidsNamesDeclined === true || kidsAreNamed(children),
    ages:
      agesAreComplete(children) ||
      given?.expecting === true ||
      Boolean(given?.dueDate) ||
      given?.ageGiven === true ||
      children.some((child) => Boolean(child.dueDate)),
    name: nameStored || Boolean(given?.parentName) || given?.nameDeclined === true,
    gmail: gmailIn || given?.connectGmail != null || given?.gmailLater === true,
    calendar: calendarIn || given?.connectCalendar != null || given?.calendarLater === true,
    schedule: lines.length === 0 || given?.scheduleDone === true,
    coparent: given?.coparentGroup != null,
    ...threadV2Checklist({
      activities: activitiesAnswered(given),
      google: connected != null || googleAnswered(given),
    }),
  };
}

/**
 * VIL-721. The two lit items, or nothing while dark: a dark checklist never carries
 * them, so the `known` the model reads keeps its bytes.
 */
export function threadV2Checklist(items: {
  activities: boolean;
  google: boolean;
}): Partial<Record<ThreadV2Item, boolean>> {
  return threadOnboardingV2Enabled() ? { activities: items.activities, google: items.google } : {};
}

export function checklistAfter(
  prior: OnboardingChecklist,
  capture: OnboardingCapture,
): OnboardingChecklist {
  return {
    postal:
      prior.postal ||
      capture.placeDeclined ||
      placeFromGivenFields({ postalCode: capture.postalCode, city: capture.city }) != null,
    kids: prior.kids || capture.kidsNamesDeclined || kidsAreNamed(capture.children),
    ages:
      prior.ages ||
      agesAreComplete(capture.children) ||
      capture.expecting === true ||
      Boolean(capture.dueDate) ||
      capture.ageGiven === true ||
      capture.children.some((child) => Boolean(child.dueDate)),
    name: prior.name || capture.parentName != null || capture.nameDeclined,
    gmail: prior.gmail || capture.connectGmail != null || capture.gmailLater,
    calendar: prior.calendar || capture.connectCalendar != null || capture.calendarLater,
    schedule: prior.schedule || capture.scheduleDone,
    coparent: prior.coparent || capture.coparentGroup != null,
    ...threadV2Checklist({
      activities: prior.activities === true || activitiesAnswered(capture),
      google: prior.google === true || googleAnswered(capture),
    }),
  };
}

function sameAdd(a: ScheduleAdd, b: ScheduleAdd): boolean {
  return a.line === b.line && a.date === b.date && a.cadence === b.cadence;
}

function sameCaptureName(left: string | null | undefined, right: string | null | undefined): boolean {
  return Boolean(left && right && left.toLowerCase() === right.toLowerCase());
}

/** The later speak may repeat a child and omit the correction or family mark. */
function carryChildReadings(
  prior: OnboardingCapture['children'],
  next: OnboardingCapture['children'],
): OnboardingCapture['children'] {
  const used = new Set<number>();
  const matched: (number | undefined)[] = next.map(() => undefined);
  next.forEach((child, n) => {
    const index = prior.findIndex((row, i) => {
      if (used.has(i)) return false;
      if (child.name && row.name) return sameCaptureName(child.name, row.name);
      return !child.name && !row.name && child.ageMonths === row.ageMonths;
    });
    if (index < 0) return;
    used.add(index);
    matched[n] = index;
  });
  next.forEach((child, n) => {
    if (matched[n] != null) return;
    const index = prior.findIndex(
      (row, i) =>
        !used.has(i) &&
        Boolean(row.corrects) &&
        (sameCaptureName(child.name, row.corrects) || sameCaptureName(child.corrects, row.name)),
    );
    if (index < 0) return;
    used.add(index);
    matched[n] = index;
  });
  const carried = next.map((child, n) => {
    const matchIndex = matched[n];
    const match = matchIndex != null ? prior[matchIndex] : undefined;
    const keptCorrection =
      match?.corrects && sameCaptureName(child.name, match.corrects) ? match : undefined;
    const corrects = child.corrects ?? match?.corrects;
    const theirs = child.theirs ?? match?.theirs;
    return {
      ...child,
      ...(keptCorrection ? { name: keptCorrection.name } : {}),
      ...(corrects ? { corrects } : {}),
      ...(theirs === undefined ? {} : { theirs }),
    };
  });
  const omitted = prior.filter((row, i) => !used.has(i) && Boolean(row.corrects));
  return [...carried, ...omitted];
}

/** Prefer the later capture, and keep a prior fact when the new one is empty. */
export function mergeCaptures(
  prior: OnboardingCapture,
  next: OnboardingCapture,
): OnboardingCapture {
  const scheduleAdds = [
    ...prior.scheduleAdds,
    ...next.scheduleAdds.filter((add) => !prior.scheduleAdds.some((seen) => sameAdd(seen, add))),
  ];
  return {
    postalCode: next.postalCode ?? prior.postalCode,
    city: next.city ?? prior.city,
    children:
      next.children.length > 0 ? carryChildReadings(prior.children, next.children) : prior.children,
    parentName: next.parentName ?? prior.parentName,
    parentRole: preferParentRole(prior.parentRole, next.parentRole),
    nameConfirmed: next.nameConfirmed ?? prior.nameConfirmed,
    connectCalendar: next.connectCalendar ?? prior.connectCalendar,
    connectGmail: next.connectGmail ?? prior.connectGmail,
    scheduleAdds,
    scheduleDone: next.scheduleDone || prior.scheduleDone,
    coparentGroup: next.coparentGroup ?? prior.coparentGroup,
    coparentGroupMode: next.coparentGroupMode ?? prior.coparentGroupMode,
    nameDeclined: next.nameDeclined || prior.nameDeclined,
    nameTakenBack: next.nameTakenBack === true,
    kidsNamesDeclined: next.kidsNamesDeclined || prior.kidsNamesDeclined,
    placeDeclined: next.placeDeclined || prior.placeDeclined,
    calendarLater: next.calendarLater || prior.calendarLater,
    gmailLater: next.gmailLater || prior.gmailLater,
    stopAsking: next.stopAsking || prior.stopAsking,
    language: next.language ?? prior.language,
    ...mergeThreadV2(prior, next),
    ...(prior.expecting === true || next.expecting === true ? { expecting: true } : {}),
    ...(next.dueDate || prior.dueDate ? { dueDate: next.dueDate ?? prior.dueDate } : {}),
    ...(prior.ageGiven === true || next.ageGiven === true ? { ageGiven: true } : {}),
  };
}

/** VIL-721. The lit fields, merged only when either capture carries them. */
function mergeThreadV2(
  prior: OnboardingCapture,
  next: OnboardingCapture,
): Partial<OnboardingCapture> {
  const carries = (capture: OnboardingCapture) =>
    capture.activities !== undefined ||
    capture.activitiesNone !== undefined ||
    capture.connectGoogle !== undefined ||
    capture.googleLater !== undefined ||
    capture.findAsk !== undefined ||
    capture.findKeywords !== undefined ||
    capture.findWindow !== undefined ||
    capture.watchRef !== undefined ||
    capture.findArea !== undefined ||
    capture.findExclude !== undefined ||
    capture.findPreferCheap !== undefined ||
    capture.findShortCommitment !== undefined ||
    capture.findPreferTransit !== undefined ||
    capture.findTimeOfDay !== undefined ||
    capture.findDay !== undefined ||
    capture.findMaxPrice !== undefined ||
    capture.findAvoidMidday !== undefined ||
    capture.findTooFar !== undefined;
  if (!carries(prior) && !carries(next)) return {};
  const priorActivities = prior.activities ?? [];
  const activities = [...priorActivities, ...newActivities(priorActivities, next.activities ?? [])];
  const findKeywords = findKeywordsThisTurnOrKept(next, prior);
  const findExclude = acceptFindExcludes([
    ...(next.findExclude ?? []),
    ...(prior.findExclude ?? []),
  ]);
  return {
    activities,
    activitiesNone:
      activities.length === 0 && (next.activitiesNone || prior.activitiesNone) === true,
    connectGoogle: next.connectGoogle ?? prior.connectGoogle ?? null,
    handOff: next.handOff ?? null,
    googleLater: next.googleLater === true || prior.googleLater === true,
    ...(findKeywords[0] ? { findAsk: findKeywords[0], findKeywords } : {}),
    ...(next.findWindow || prior.findWindow
      ? { findWindow: next.findWindow ?? prior.findWindow }
      : {}),
    // This turn's watch only. A ref from an earlier reply is not armed again.
    ...(next.watchRef ? { watchRef: next.watchRef } : {}),
    ...(next.findArea || prior.findArea ? { findArea: next.findArea ?? prior.findArea } : {}),
    ...(findExclude.length > 0 ? { findExclude } : {}),
    ...(next.findPreferCheap === true || prior.findPreferCheap === true
      ? { findPreferCheap: true }
      : {}),
    ...(next.findShortCommitment === true || prior.findShortCommitment === true
      ? { findShortCommitment: true }
      : {}),
    ...(next.findPreferTransit === true || prior.findPreferTransit === true
      ? { findPreferTransit: true }
      : {}),
    ...(next.findTimeOfDay || prior.findTimeOfDay
      ? { findTimeOfDay: next.findTimeOfDay ?? prior.findTimeOfDay }
      : {}),
    ...(next.findDay || prior.findDay ? { findDay: next.findDay ?? prior.findDay } : {}),
    ...(next.findMaxPrice != null || prior.findMaxPrice != null
      ? { findMaxPrice: next.findMaxPrice ?? prior.findMaxPrice }
      : {}),
    ...(next.findAvoidMidday === true || prior.findAvoidMidday === true
      ? { findAvoidMidday: true }
      : {}),
    // This turn only. A later nearby-option ask is not still too far.
    ...(next.findTooFar === true ? { findTooFar: true } : {}),
  };
}

export interface StoredOnboarding {
  collectedChildren: ExtractedChild[];
  postalCode: string | null;
  place: FirstTouchPlace | null;
  parentName: string | null;
  parentRole: ParentRoleGuess | null;
  connectCalendar: boolean | null;
  connectGmail: boolean | null;
}

/**
 * Fold a model's children into the ones already stored.
 * A named child updates that child. One unnamed age updates the only child,
 * which is how "actually 5" lands. A name with no age is kept so the age
 * question can come back for that child.
 * A stored name changes only when the model set `corrects` to that stored name.
 * A new name at the same age is another child, a nickname, or someone else's
 * child, and it does not replace the child already stored.
 * A new named child is kept only when the model set `theirs` true.
 */
export function mergeChildFacts(
  prior: readonly ExtractedChild[],
  incoming: readonly {
    name: string | null;
    ageMonths: number | null;
    agePrecision: 'years' | 'months' | null;
    dateOfBirth?: string | null;
    dueDate?: string | null;
    corrects?: string | null;
    theirs?: boolean;
  }[],
): ExtractedChild[] {
  if (incoming.length === 0) return prior.map((child) => ({ ...child }));
  if (prior.length === 0) {
    return incoming
      .filter((child) => child.theirs !== false)
      .map((child) => ({
        name: child.name,
        ageMonths: child.ageMonths,
        agePrecision: child.ageMonths == null ? null : (child.agePrecision ?? 'months'),
        ...(child.dateOfBirth ? { dateOfBirth: child.dateOfBirth } : {}),
        ...(child.dueDate ? { dueDate: child.dueDate } : {}),
        ...(child.theirs === true ? { theirs: true } : {}),
      }));
  }
  const next = prior.map((child) => ({ ...child }));
  const used = new Set<number>();
  for (const child of incoming) {
    let index = -1;
    // A rename is the model's reading of a correction, named by the stored
    // child it corrects. Age alone does not say which child a new name is.
    const corrects = child.corrects?.trim() ?? '';
    if (corrects && child.name) {
      index = next.findIndex(
        (row, i) => !used.has(i) && row.name?.toLowerCase() === corrects.toLowerCase(),
      );
    }
    if (index < 0 && child.name) {
      index = next.findIndex(
        (row, i) => !used.has(i) && row.name?.toLowerCase() === child.name?.toLowerCase(),
      );
    }
    if (index < 0 && !child.name && incoming.length === 1 && next.length === 1) index = 0;
    if (index < 0 && child.name && incoming.length === 1 && next.length === 1 && !next[0]?.name) {
      index = 0;
    }
    if (index < 0 && !child.name && child.ageMonths != null) {
      index = next.findIndex((row, i) => !used.has(i) && row.ageMonths == null);
    }
    // An unnamed age that is already stored is the same kid said again. The
    // cold-start read and the model both return "kids 6 and 10" unnamed, and
    // appending them made 4 child rows for 2 kids, so the kids' names stayed
    // open and were asked again.
    if (index < 0 && !child.name && child.ageMonths != null) {
      index = next.findIndex((row, i) => !used.has(i) && row.ageMonths === child.ageMonths);
    }
    if (index < 0 && child.name && child.ageMonths == null) {
      index = next.findIndex((row, i) => !used.has(i) && !row.name);
    }
    // A name that comes with the kid's age belongs to the unnamed kid of that
    // age already stored. Without this, "Maya and Noah" after "kids 5 and 8"
    // was appended as two more kids, and the kids' names stayed open.
    if (index < 0 && child.name && child.ageMonths != null) {
      index = next.findIndex(
        (row, i) => !used.has(i) && !row.name && row.ageMonths === child.ageMonths,
      );
    }
    if (index < 0 && child.name && child.ageMonths != null) {
      const unnamed = next.filter((row, i) => !used.has(i) && !row.name);
      if (unnamed.length > 0 && unnamed.every((row) => row.ageMonths == null)) {
        index = next.findIndex((row, i) => !used.has(i) && !row.name);
      }
    }
    const row = index >= 0 ? next[index] : undefined;
    if (row) {
      used.add(index);
      if (child.name) row.name = child.name;
      if (child.ageMonths != null) {
        row.ageMonths = child.ageMonths;
        row.agePrecision = child.agePrecision ?? row.agePrecision ?? 'months';
      }
      if (child.dateOfBirth) row.dateOfBirth = child.dateOfBirth;
      if (child.dueDate) row.dueDate = child.dueDate;
    } else if (child.name || child.ageMonths != null || child.dateOfBirth || child.dueDate) {
      // Lit, a new named child is this family's only when the model said so.
      // Dark keeps the earlier append: the shared schema does not ask for theirs.
      if (threadOnboardingV2Enabled() && child.name && child.theirs !== true) continue;
      next.push({
        name: child.name,
        ageMonths: child.ageMonths,
        agePrecision: child.ageMonths == null ? null : (child.agePrecision ?? 'months'),
        ...(child.dateOfBirth ? { dateOfBirth: child.dateOfBirth } : {}),
        ...(child.dueDate ? { dueDate: child.dueDate } : {}),
        ...(child.theirs === true ? { theirs: true } : {}),
      });
    }
  }
  return next;
}

/**
 * Ages the text itself stated stay, even when the model returned only some of
 * them. A stored age that the text did not state is left alone, and nothing is
 * appended unless every stored age matches one the text stated.
 */
export function addAgesTheTextStated(
  stored: readonly ExtractedChild[],
  stated: readonly ExtractedChild[],
): ExtractedChild[] {
  if (stated.length <= stored.length) return stored.map((child) => ({ ...child }));
  const unused = stated.map((child) => ({ ...child }));
  for (const row of stored) {
    const index = unused.findIndex((child) => child.ageMonths === row.ageMonths);
    if (index < 0) return stored.map((child) => ({ ...child }));
    unused.splice(index, 1);
  }
  return [...stored.map((child) => ({ ...child })), ...unused];
}

function foldName(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .trim();
}

/**
 * The parent's name is never one of the kids' names, or a kid's nickname
 * ("Seb" for Sebastian). A model that read the kids' names as the parent's
 * stored the one-year-old as the account holder once; code does not let it.
 */
export function namesAChild(name: string, children: readonly { name: string | null }[]): boolean {
  const given = foldName(name);
  if (given.length < 2) return false;
  return children.some((child) => {
    const kid = foldName(child.name ?? '');
    if (kid.length < 2) return false;
    if (kid === given) return true;
    const shorter = kid.length < given.length ? kid : given;
    const longer = shorter === kid ? given : kid;
    return shorter.length >= 3 && longer.startsWith(shorter);
  });
}

/**
 * Turn a model capture into facts code can store.
 * A postal or city is kept only when the field itself is one we can place.
 * A stated role replaces a guess; a later guess replaces an earlier guess.
 * A parent name that is one of the kids' names is dropped.
 */
export function storedFromCapture(
  prior: {
    children: readonly ExtractedChild[];
    postalCode: string | null;
    place: FirstTouchPlace | null;
    parentName: string | null;
    parentRole?: ParentRoleGuess | null;
    connectCalendar: boolean | null;
    connectGmail: boolean | null;
  },
  capture: OnboardingCapture,
): StoredOnboarding {
  const placed = placeFromGivenFields({
    postalCode: capture.postalCode,
    city: capture.city,
  });
  const place = placed ?? prior.place;
  const children = mergeChildFacts(prior.children, capture.children);
  const parentName =
    capture.parentName && !namesAChild(capture.parentName, children) ? capture.parentName : null;
  return {
    collectedChildren: children,
    postalCode: place?.postalCode ?? prior.postalCode,
    place,
    parentName: parentName ?? prior.parentName,
    parentRole: preferParentRole(prior.parentRole ?? null, capture.parentRole),
    connectCalendar: capture.connectCalendar ?? prior.connectCalendar,
    connectGmail: capture.connectGmail ?? prior.connectGmail,
  };
}

/** Title and day off a line Hale fetched. The parent's message is not an input. */
export function activityFromFindLine(line: string): { activity: string; day: string | null } {
  const trimmed = line.trim();
  const match = /^(.+?)(?:\s+\([^)]*\))?(?:\s+-\s+(.+))?$/u.exec(trimmed);
  const activity = match?.[1]?.trim() || trimmed;
  const day = match?.[2]?.trim();
  return { activity, day: day && day.length > 0 ? day : null };
}
