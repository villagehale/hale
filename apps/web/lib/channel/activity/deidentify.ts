import type { FamilyStage } from '@hale/types';
import { namesAChild } from '~/lib/channel/child-name-scrub';
import { scrubResidualPii } from '~/lib/channel/off-domain/medical';

/**
 * PHASE 0 OF THE ACTIVITY LANE — de-identify BEFORE the search, deterministically.
 *
 * The medical lane's phase 0 is a blind LLM sanitizer with a regex backstop under it,
 * because there the only thing that knows the child's name is the parent's raw sentence.
 * Here Hale KNOWS the names — they are rows — so the stronger check is available and the
 * model call is not. That is the whole difference, and it runs the right way: a check
 * against the household's actual names cannot be talked out of firing, costs no tokens,
 * and adds no latency to a turn a parent is waiting on.
 *
 * WHAT MAY CROSS THE BORDER (rule #1 / PIPEDA / Law 25 — `web_search` is Anthropic's US
 * server tool, so every field here is a cross-border disclosure):
 *
 *   · the ACTIVITY SUBJECT — "toddler gymnastics", "indoor swim lessons". Model-supplied
 *     free text, so it goes through {@link gateFreeText}.
 *   · the WINDOW — "this fall", "September to December". The SAME gate, the same ceiling,
 *     the same scrub, and that is the point: there are exactly two free-text fields on
 *     this payload and ONE function that produces them, so a field cannot be gated by
 *     being remembered. The window was once capped by nothing at all, and a 431-character
 *     window — a parent's whole message pasted into the second argument — crossed the
 *     border beside a subject held to 120.
 *   · the TOWN — code-supplied from the family's record via the checked-in postal
 *     tables (place.ts): a city, a province or state and a country, never a postal code
 *     and never a street. The model cannot supply it, which is what makes "coarse
 *     location only" a property rather than an instruction. A find with no town is
 *     refused as `no_place`: a search of nowhere is not a search (VIL-590).
 *   · the STAGE WORD — code-supplied from the child's date of birth via `deriveStage`.
 *     A band, never an age and never a DOB, for the reason the medical lane keeps a band:
 *     an activity that fits a two-year-old does not fit a nine-year-old, and the band is
 *     the least identifying thing that carries that.
 *   · the DATE — the one day a find is for, as a structured `YYYY-MM-DD`, never as words
 *     inside the subject or the window (see {@link findDate}).
 *
 * WHAT NEVER DOES: a name, an exact age, a date of birth, a postal code, a street address,
 * a named school, a phone number, an email. The first is REFUSED (see below) and the rest
 * are stripped by {@link scrubResidualPii}, the same deterministic backstop the medical
 * lane runs — imported rather than copied, so the two lanes cannot drift about what an
 * identifier is, and so a class added for one lane lands in both. Read that list as the
 * INTENT and the paragraph below as the guarantee: a regex holds each class up to a stated
 * precision line, and the two that do not close are named there rather than implied away.
 *
 * WHERE THAT LINE IS ACTUALLY DRAWN, because a doc block that overclaims is worse than
 * none. The scrub holds a street address ("42 Wallace St", "16 Bayview Drive"). It holds a
 * school wherever a proper NAME sits in front of the institution word — the formal register
 * ("St. Brigid Catholic School"), a lowercase head-noun ("St. Catherine of Alexandria
 * school"), the suffix-less forms ("Holy Cross Elementary", "Pineview Montessori",
 * "Georgetown Christian Academy") and a bare "École Sainte-Marie".
 *
 * What it does NOT hold, and these are the gaps rather than the design: a school named in
 * one word, and a street written with no number. It also deliberately spares a bare venue
 * name — "Cartwheel Gym" is what a parent asked about and the whole reason this lane
 * exists — which is the same rule read from the other side, since a venue is a name with
 * no institution word after it. The cost of that symmetry is a venue whose name ENDS in
 * one ("Cartwheel Academy" reads as a school and is stripped), and that is the direction
 * to err in: a lost search term against the building a child is in five days a week.
 *
 * The town crosses anyway, from the record; what the scrub stops is the STREET, which is
 * the difference between a municipality and a door.
 *
 * WHY A NAME IS A REFUSAL AND NOT A REDACTION. Everything else on that list is noise a
 * search is better off without, so removing it costs nothing. A name is different: if the
 * model put one in the subject, the subject it wrote is about a CHILD rather than about an
 * activity, and quietly deleting the word would send a search for "gymnastics for  in
 * Halton Hills" and call that a de-identified query. The refusal carries a sentence the
 * model reads mid-turn and answers by calling again with a subject that is about the
 * thing, which is the same recompose loop `offer_full_plan` runs on a bad offer sentence.
 */

/** The ceiling on EVERY free-text field, not on the subject alone. Text longer than this
 * is not a search, it is a parent's whole message pasted into an argument — which is both
 * a worse search and a rule-#1 hazard, since the raw message is precisely what must not
 * cross the border. One number, because two would be two places for a field to be
 * forgotten. */
export const MAX_QUERY_FIELD_CHARS = 120;

/** Why a query may not be sent. Each one is a different fix, so none of them is folded
 * into the others (rule #11) — including which field ran long, since "say the activity in
 * a short phrase" and "say the season in a few words" are different instructions. */
export type ActivityDeidRefusal =
  | 'empty_subject'
  | 'subject_too_long'
  | 'window_too_long'
  | 'names_a_person'
  | 'no_place';

/**
 * A query that has cleared phase 0 — the ONLY shape the search is allowed to see.
 *
 * There is no field on it that could hold a name, an age or an address, which is the
 * structural half of the promise: the search stage takes this type and nothing else, so
 * "the raw message never crosses the border" is not a discipline anybody has to keep.
 */
export interface ActivityQuery {
  subject: string;
  window: string | null;
  /**
   * The one day the find is for, `YYYY-MM-DD (Weekday)` ({@link findDate}). Absent unless
   * the caller passed one that held, so the payload other callers send does not grow a key.
   */
  date?: string;
  /** The family's town, in the words a search engine understands (place.ts). */
  town: string;
  /** The coarse band, or null when no child was named and the family has none on file. */
  stage: FamilyStage | null;
  /**
   * Every band in the household when siblings do not share one. Absent on a
   * single-band query, so the payload this lane already sends does not grow a key.
   */
  stages?: readonly FamilyStage[];
  /**
   * Today where the family lives, `YYYY-MM-DD (Weekday)`, from their own zone (VIL-435).
   * Absent when the zone is unknown, so the payload other callers send does not grow a key.
   */
  today?: string;
  /** The family's clock now, `HH:MM` (24h), beside `today`; a same-day pick that already
   * ended is dropped against it (ended.ts). Absent with `today`. */
  localTime?: string;
}

export type ActivityDeidResult =
  | { ok: true; query: ActivityQuery }
  | { ok: false; refusal: ActivityDeidRefusal };

/** True when `text` names any member of this household, by the matcher the intake
 * searches refuse through ({@link namesAChild}): a name in a script written without spaces
 * wherever it stands ("小明的游泳课"), and a name without its accent ("Zoe" for Zoé). */
export function namesAPerson(text: string, householdNames: readonly string[]): boolean {
  return namesAChild(text, householdNames);
}

/**
 * THE GATE EVERY FREE-TEXT FIELD CROSSES, and the only thing that produces one.
 *
 * The order is load-bearing: SCRUB first, then check for a name. A scrub that ran second
 * could turn "Noah is 3 years old" into "Noah is [redacted]" and then find the name in it
 * — correct, but by luck. Scrubbing first means the name check runs on exactly the string
 * that would have been sent.
 *
 * The refusals it hands back are FIELD-BLIND — the caller says which field ran long,
 * because only the caller knows. That is what keeps the gate one function rather than two
 * that can disagree about what a ceiling is.
 */
function gateFreeText(
  raw: string,
  householdNames: readonly string[],
): { ok: true; value: string } | { ok: false; refusal: 'empty' | 'too_long' | 'names_a_person' } {
  const value = scrubResidualPii(raw).replace(/\s+/g, ' ').trim();
  if (value === '') return { ok: false, refusal: 'empty' };
  if (value.length > MAX_QUERY_FIELD_CHARS) return { ok: false, refusal: 'too_long' };
  if (namesAPerson(value, householdNames)) return { ok: false, refusal: 'names_a_person' };
  return { ok: true, value };
}

/**
 * Turn what the coach asked for into what may be searched, or refuse.
 *
 * Every field on the returned {@link ActivityQuery} comes from ONE of three places and
 * there is no fourth: {@link gateFreeText}, {@link findDate}, or the family's own record.
 * That is the structural half of the promise — not "the raw message is scrubbed before it
 * is sent", which is a thing somebody has to remember, but "there is nowhere for
 * unscrubbed text to enter".
 */
export function deidentifyActivityQuery(input: {
  subject: string;
  window?: string | null;
  /** From place.ts. Null when the family has no place a search can be told. */
  town: string | null;
  stage: FamilyStage | null;
  householdNames: readonly string[];
  /** From the family's own clock, never the model (see {@link ActivityQuery.today}). */
  today?: string | null;
  /** The family's clock now, `HH:MM`, from their own zone. Kept only beside `today`. */
  localTime?: string | null;
  /** The one day the find is for, `YYYY-MM-DD`, as the coach worked it out from `localNow`. */
  date?: string | null;
}): ActivityDeidResult {
  const subject = deidentifyActivitySubject(input.subject, input.householdNames);
  if (!subject.ok) return subject;

  // An ABSENT window is legal and a REFUSED one is not — different outcomes, kept apart
  // (rule #11). A window that scrubs away to nothing is ABSENT: a search with no season is
  // a real query, unlike a subject that scrubs to nothing, which is no query at all.
  const rawWindow = input.window?.trim() ?? '';
  let window: string | null = null;
  if (rawWindow !== '') {
    const gated = gateFreeText(rawWindow, input.householdNames);
    if (!gated.ok && gated.refusal === 'too_long') return { ok: false, refusal: 'window_too_long' };
    if (!gated.ok && gated.refusal === 'names_a_person') {
      return { ok: false, refusal: 'names_a_person' };
    }
    window = gated.ok ? gated.value : null;
  }

  if (input.town === null) return { ok: false, refusal: 'no_place' };

  const date = findDate(input.date, input.today);
  return {
    ok: true,
    query: {
      subject: subject.value,
      window,
      ...(date ? { date } : {}),
      town: input.town,
      stage: input.stage,
      ...(input.today ? { today: input.today } : {}),
      ...(input.today && input.localTime && /^\d{2}:\d{2}$/.test(input.localTime)
        ? { localTime: input.localTime }
        : {}),
    },
  };
}

/** How far past today a find's `date` may be and still cross: next summer's camp is
 * under it, and a child's date of birth is never after today. */
export const FIND_DATE_MAX_DAYS_AHEAD = 400;

const DAY_MS = 86_400_000;
const WEEKDAY = new Intl.DateTimeFormat('en-CA', { weekday: 'long', timeZone: 'UTC' });

/**
 * THE ONE DATE THAT MAY CROSS, `YYYY-MM-DD (Weekday)`, or null.
 *
 * A full date in free text may be a child's date of birth, so {@link gateFreeText}
 * scrubs every one, whatever day it names. A find's day crosses only as this structured
 * field, and only when it is a real calendar day that is today on the family's clock or a
 * later day within {@link FIND_DATE_MAX_DAYS_AHEAD} of it. Anything else is dropped, and
 * with no family clock to hold it against, so is every date.
 */
function findDate(raw: string | null | undefined, today: string | null | undefined): string | null {
  const day = raw?.trim().match(/^\d{4}-\d{2}-\d{2}$/)?.[0];
  const todayDay = today?.match(/^\d{4}-\d{2}-\d{2}/)?.[0];
  if (!day || !todayDay) return null;
  const at = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== day) return null;
  const ahead = (at - Date.parse(`${todayDay}T00:00:00Z`)) / DAY_MS;
  if (ahead < 0 || ahead > FIND_DATE_MAX_DAYS_AHEAD) return null;
  return `${day} (${WEEKDAY.format(new Date(at))})`;
}

/**
 * The subject alone, through the same gate: for a subject that is STORED rather than
 * searched now (a promise, a watch label). It is searched later through
 * {@link deidentifyActivityQuery}, which attaches the place then.
 */
export function deidentifyActivitySubject(
  raw: string,
  householdNames: readonly string[],
):
  | { ok: true; value: string }
  | { ok: false; refusal: 'empty_subject' | 'subject_too_long' | 'names_a_person' } {
  const subject = gateFreeText(raw, householdNames);
  if (subject.ok) return subject;
  if (subject.refusal === 'empty') return { ok: false, refusal: 'empty_subject' };
  if (subject.refusal === 'too_long') return { ok: false, refusal: 'subject_too_long' };
  return { ok: false, refusal: 'names_a_person' };
}

/**
 * THE SAME GATE, THE SAME CEILING, THE SAME SCRUB — and the town supplied by CODE from a
 * trip row rather than by the model.
 *
 * A sibling of {@link deidentifyActivityQuery} and not a parameter on it: every existing
 * caller fills `town` from `townFor(municipality)` over the closed GTA union, which is the
 * one thing a destination cannot be. `ActivityQuery` is unchanged and already
 * city-agnostic — `town` is passed to the search payload verbatim and there is no
 * `user_location` on the `web_search` tool, so geography rides in the query text — which is
 * why the whole change is a new CALLER and `lane.ts`, `createActivityFinder` and the
 * `activity-finder` skill are untouched.
 *
 * The destination goes through the same {@link gateFreeText} as everything else, so it
 * cannot be the one field that skips the scrub and the household-name refusal. It has
 * already passed `destinationShape` at write time, so what reaches this gate is a place
 * name rather than whatever a model wrote.
 */
export type TravelQueryRefusal = Exclude<ActivityDeidRefusal, 'no_place'> | 'destination_unusable';

export type TravelQueryResult =
  | { ok: true; query: ActivityQuery }
  | { ok: false; refusal: TravelQueryRefusal };

export function travelQueryFor(input: {
  subject: string;
  /** Composed WITHOUT a year and NOT in ISO form — see lib/travel/query.ts, where the
   * reason and the test that holds it live. */
  window: string;
  /** "New York, NY" — code-composed from a family_trips row, never a model's string. */
  destination: string;
  stage: FamilyStage | null;
  householdNames: readonly string[];
}): TravelQueryResult {
  const subject = gateFreeText(input.subject, input.householdNames);
  if (!subject.ok) {
    if (subject.refusal === 'empty') return { ok: false, refusal: 'empty_subject' };
    if (subject.refusal === 'too_long') return { ok: false, refusal: 'subject_too_long' };
    return { ok: false, refusal: 'names_a_person' };
  }

  const window = gateFreeText(input.window, input.householdNames);
  if (!window.ok) {
    if (window.refusal === 'too_long') return { ok: false, refusal: 'window_too_long' };
    if (window.refusal === 'names_a_person') return { ok: false, refusal: 'names_a_person' };
    return { ok: false, refusal: 'window_too_long' };
  }

  // A DESTINATION THAT REFUSES IS A REFUSAL, never a null town — unlike the municipality
  // path, where a null town is a family whose postal code names no single municipality and
  // the search runs without one. Here the town IS the question: "things to do on a short
  // visit" with no place is a search for nothing. A child called Paris and a trip to Paris
  // lands here as `names_a_person`, which is the honest ending.
  const destination = gateFreeText(input.destination, input.householdNames);
  if (!destination.ok) {
    if (destination.refusal === 'names_a_person') return { ok: false, refusal: 'names_a_person' };
    // EMPTY OR OVER-LONG, and counted as a DESTINATION rather than folded into the
    // subject's refusal: the subject here is a constant `query.ts` composes, so a counter
    // reading `subject_too_long` would point whoever read it at the one field that cannot
    // be at fault. Unreachable through the sweep today — `destination_city` is NOT NULL and
    // `destinationShape` caps each column at 60 characters — which is why it is a named
    // outcome rather than a throw.
    return { ok: false, refusal: 'destination_unusable' };
  }

  return {
    ok: true,
    query: {
      subject: subject.value,
      window: window.value,
      town: destination.value,
      stage: input.stage,
    },
  };
}

/** The sentence the model reads when phase 0 refuses — it answers by calling again.
 * Never echoes the subject back: the refusal exists because that string held something
 * that must not be repeated (rule #1). */
export function refusalSentence(refusal: ActivityDeidRefusal): string {
  switch (refusal) {
    case 'empty_subject':
      return 'That search had no subject. Call find_activities again and say what kind of activity to look for.';
    case 'subject_too_long':
      return `That subject is longer than ${MAX_QUERY_FIELD_CHARS} characters. Call find_activities again with a short phrase for the activity itself, not the parent's whole message.`;
    case 'window_too_long':
      return `That window is longer than ${MAX_QUERY_FIELD_CHARS} characters. Call find_activities again with the season or the time of week in a few words, not the parent's whole message.`;
    case 'names_a_person':
      return 'That subject names somebody in the family, and a name never goes to a search. Call find_activities again with the activity alone - the age band travels with it already.';
    case 'no_place':
      return 'There is no town on file for this family, so there is nowhere to search.';
  }
}
