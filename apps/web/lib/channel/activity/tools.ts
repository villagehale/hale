import { type RegisteredTool, defineTool } from '@hale/agent';
import type { PlanTier } from '@hale/types';
import { z } from 'zod';
import { entitlementsForFamily } from '~/lib/billing/max-entitlements';
import { linkRef } from '~/lib/channel/coach/activity-links';
import { coachKnownFindSignupEnabled } from '~/lib/channel/coach/known-find-signup-flag';
import { providerItemIdFromUrl } from '~/lib/channel/coach/known-finds';
import { datesForAsk } from '~/lib/channel/coach/place-for-dates';
import { fitsHouseholdAges } from '~/lib/channel/intake/pick-fit';
import {
  type AreaRefusal,
  type NamedAreaReader,
  resolveNamedArea,
  sharedNamedAreaReader,
} from '~/lib/channel/named-area';
import {
  currentTurnSignal,
  holdTurnForTail,
  turnQuerySignal,
  turnRemainingMs,
} from '~/lib/channel/router/deadline';
import { optionalArea } from '~/lib/coach/optional-area';
import { EXAMPLE_CHILD_ID } from '~/lib/coach/tools';
import { geocodeArea, geocodeVenue } from '~/lib/village/geocode';
import { acceptFindExcludes } from './catalog-keyword';
import type { ActivityPromise } from './commitment';
import { deidentifyActivityQuery, deidentifyActivitySubject, refusalSentence } from './deidentify';
import type { ActivityFinder, ActivityPick } from './lane';
import { type BoundActivityReader, type FamilyFit, householdAgeMonthsFromFit } from './reader';
import { locateTorontoPlace } from './toronto-place';
import { isTorontoTown } from './toronto-rec';

/** Exact months from the family record. Empty when no child has an age, so nothing is filtered. */
function householdAgeMonths(family: FamilyFit | null, childId: string | null): number[] {
  return householdAgeMonthsFromFit(family, childId);
}

function promiseFindFields(input: {
  window?: string | null;
  day?: string | null;
  time?: string | null;
  level?: string | null;
}): Pick<ActivityPromise, 'window' | 'day' | 'time' | 'level'> {
  const window = input.window?.trim() || null;
  const day = input.day?.trim() || null;
  const time = input.time?.trim() || null;
  const level = input.level?.trim() || null;
  return {
    ...(window ? { window } : {}),
    ...(day ? { day } : {}),
    ...(time ? { time } : {}),
    ...(level ? { level } : {}),
  };
}

/** Exact months stay on the catalog cut. The slice the coach reads keeps whole years. */
function familySliceForModel(family: FamilyFit): Omit<FamilyFit, 'homeNear'> {
  const { homeNear: _homeNear, ...rest } = family;
  return {
    ...rest,
    children: rest.children.map(({ ageMonths: _ageMonths, ...child }) => child),
  };
}

function picksForHousehold(
  picks: readonly ActivityPick[],
  ageMonths: readonly number[],
): ActivityPick[] {
  if (ageMonths.length === 0) return [...picks];
  const children = ageMonths.map((months) => ({
    ageMonths: months,
    dobPrecision: 'exact' as const,
  }));
  return picks.filter((pick) => fitsHouseholdAges(pick, children));
}

/** Time kept for the coach to write the text after a live search returns. */
export const COACH_REPLY_RESERVE_MS = 15_000;
/** A search that cannot finish inside this is not started. */
export const MIN_INLINE_SEARCH_MS = 12_000;
/**
 * What a live search must leave inside the deadline: the coach's reply.
 *
 * Claim read and send already ride the tail after the deadline
 * (`holdTurnForTail`, `readClaimOnFreshBudget`). Reserving them here as well
 * skipped a Gemini find that still had about 50s left (prod 2026-12-21): the
 * skip was so the turn could still answer, and the no-picks reply was then
 * withheld. VIL-936 still holds — a search that cannot leave the reply reserve
 * is not started.
 */
export const LIVE_SEARCH_TAIL_MS = COACH_REPLY_RESERVE_MS;

/** The wall for one inline search, or 'skip' when starting one would starve the reply.
 * Undefined outside a turn: the request stays the unbudgeted one. */
export function liveSearchBudget(remainingMs: number | undefined): number | 'skip' | undefined {
  if (remainingMs === undefined) return undefined;
  const budget = remainingMs - LIVE_SEARCH_TAIL_MS;
  if (budget < MIN_INLINE_SEARCH_MS) return 'skip';
  return budget;
}

/**
 * THE TWO VERBS THE 2026-08-20 TRANSCRIPT NEEDED AND DID NOT HAVE.
 *
 * `find_activities` — look on the web, right now, for something a child can actually do.
 * The turn that produced the incident had exactly one activity verb, `search_village`, and
 * it reads finds the radar has ALREADY discovered. When that read comes back empty the
 * coach has nothing left, which is how a parent asking what there is for their toddler in
 * the fall got a sentence about coming back to them. This is the second source, and it is
 * the one that can answer a question nobody has answered before.
 *
 * `promise_activity_followup` — say "I'll come back to you" in a way that is TRUE. The
 * same turn ended with a promise nothing was holding. This verb registers it on the
 * open-loops ledger, and the sweep owes the family the answer within the day.
 *
 * WHY THE COACH REACHES THE LANE THROUGH A TOOL rather than the lane intercepting the turn
 * in front of the coach (the shape the medical answer takes). An activity question is
 * HALE'S OWN JOB, not an off-domain one, and it arrives mixed in with everything else a
 * text can carry — "cancel Thursday swim and find something for the fall" is one message
 * and two verbs. A lane in front would have to re-decide the whole turn to answer half of
 * it. As a tool it composes: the coach still drafts the cancellation, still holds the two
 * draft cap, and still writes ONE message in its own voice with the find in it.
 *
 * SOURCING IS STRUCTURAL, NOT ASKED FOR. Everything `find_activities` returns carries
 * `source: 'web'`, stamped in the lane. There is no argument or field through which a web
 * find could present as one of ours. What the skill then owes the parent is the phrasing —
 * "their site says" — and what it must NOT do is go quiet because a fact is unverified.
 *
 * THE PER-TURN CEILING is a closure, the way the draft cap is: a fresh tool set is built
 * per turn (runtime.ts), so this text's budget can never be spent by the last one's.
 */

export interface ActivityToolArgs {
  /** The home town and the age band phase 0 needs, read from the DATABASE and never
   * from the model — see reader.ts. A place the parent named is the `area` argument,
   * read and gated by named-area.ts before it may be searched. */
  reader: BoundActivityReader;
  finder: ActivityFinder;
  /** Reads a parent-named `area`. Defaults to the shared screen-lane reader. */
  areaReader?: NamedAreaReader;
  /**
   * Told when the turn PROMISES to come back. The mirror of `onOffer` in the coach's own
   * tools and for the same reason: `agent_commitments.created_from` is NOT NULL against
   * the outbound row that carried the promise, and at tool-call time nothing has been
   * sent. So the tool registers an intent and the router writes the row once the transport
   * has taken the reply — a turn that fails in between promised nobody anything.
   */
  onPromise(promise: ActivityPromise): void;
  /**
   * The structured find this search actually used. The promise verb reads it so a
   * follow-up can re-run the same day, time, and level after the model only names
   * the subject.
   */
  onFindConstraints?(constraints: Pick<ActivityPromise, 'window' | 'day' | 'time' | 'level'>): void;
  /** Pages the turn may append after the reply names the pick. */
  onLinks?(links: readonly { title: string; url: string }[]): void;
  /** Every pick handed over, including one whose page was not read. */
  onFinds?(finds: readonly { title: string; url: string | null }[]): void;
  /** Keep a find Hale just handed over, so the next coach turn still holds its page. */
  persistFinds?(finds: readonly { title: string; url: string }[]): Promise<void>;
  /**
   * True for the duration of `finder.find`, false when it returns. The runtime
   * holds cutover while this is latched: the search is the answer.
   */
  onSearch?(active: boolean): void;
  /** The family row's plan. Absent treats the household as Plus (today's budgets). */
  planTier?: PlanTier;
}

/** The sentence the model reads when a named place cannot be searched. Never echoes the
 * place back, for the reason {@link refusalSentence} never echoes a subject. */
function areaRefusalSentence(refusal: Exclude<AreaRefusal, 'area_unread'>): string {
  switch (refusal) {
    case 'area_unusable':
      return 'That area is not a town, city, or area name. Call find_activities again with only the place (no street, no postal code), or omit area to search around the family home.';
    case 'area_names_a_person':
      return 'That area names somebody in the family, and a name never goes to a search. Call find_activities again with the place alone, or omit area to search around home.';
  }
}

/** What a search came back with, in the shape the model reads. `found: false` carries the
 * REASON, because "there is nothing running" and "I could not look just now" are two
 * different true sentences and the skill says a different one for each (rule #11). */
export function findActivitiesTool(args: ActivityToolArgs): RegisteredTool {
  let callsThisTurn = 0;

  return defineTool({
    name: 'find_activities',
    description:
      "Look on the LIVE WEB, right now, for real programs, classes, camps or drop-ins a child could actually do — the second source alongside `search_village`, and the one to use when the radar has nothing or the parent names a place you have no find for. `subject` is the activity in a short phrase and NOTHING ELSE: no name, no address, no postal code. The child's age band and the family's home town are attached from their record. When the parent names a different town, city, or area, pass that place alone as `area` (no street, no postal code) and the search uses it instead of home. Omit `area` to search around home. Age and that place are the only location and age that leave the building. Returns at most three picks, each with a name, an age fit and `sourceName` — whose page the facts were read off — plus `when` and `price` WHERE THAT PAGE PUBLISHED THEM. A null `when` or `price` means it had not (fall times not up yet, schedule behind a registration login); the program is still real, so hand it over and say what the site did not say, and never fill the gap with a day or a figure of your own. Every pick is `source: 'web'`: these are things their own site says, NOT finds we have verified, and saying so is the honest way to hand them over. Never claim a web find is confirmed, and never withhold one because it is not. Never hand over a pick that does not fit the children's ages. A found result carries `family`: the children (age and stage; a teen is a stage only), the home area (where they live; the search used `area` when you passed one), and the family's durable preferences (indoor/outdoor, not scary, stroller, language and the like). Rank by it and let it shape who you say a pick is for, in your own words — never recite it back as a profile, and treat an empty field as unknown, not as something to guess. `family` is the record and it is current: where the children's ages or the home area in it differ from an earlier message in this thread (an older town, a younger age), the record wins — rank, choose the town, and say who a pick suits from `family`, not from the old mention, unless the parent asks in THIS message about somewhere else. Never tell the parent about a record, profile, memory or mismatch, and never say what you hold on file: just use the right place and age, as a friend who knows them would. Each preference says where it came from (`source`: the parent said it, a calendar or receipt, or `inferred` — your own guess) and when (`seenOn`); lean on what the parent said over what was inferred. `family.preferences` are the only remembered interests in this result. A stale guess is not included, so it must not choose the subject you search, the town, or the pick you hand over, and you must not state an interest or a town you were not given. `recheck` is empty. There is no set sentence. Rank by fit only; free and paid are equal. If none fit, call this once more with the age band and the interest in `subject`, then stop. Quote each pick's name as given, and use only that pick's own `when`. `found: false` with `reason: 'no_picks'` means the search ran and there is genuinely nothing — say so plainly. `reason: 'over_budget'` means the search is still running and you ran out of time to wait (a CALL only): it is NOT nothing, so never say there is nothing — say you are still looking and will text them what you find. Any other reason means the search itself could not run. When the parent asked you to find activities, or what is going on or who is around, call `search_village` first. Call this in the same turn only when that returned nothing you can hand over — do not stop to ask which child, which day, or what kind before you have looked, and do not call this beside a checked find. When they asked about a day or a place, call `lookup_week` in that same turn: their own week comes first, and a checked find follows it. The age band and the home town are attached from their record; a different place is the `area` you pass.",
    inputSchema: z.object({
      subject: z.string().min(1),
      /** The season or window the parent asked about, in their own general terms. */
      window: z.string().optional(),
      childId: z.string().min(1).optional(),
      /** A town, city, or area the parent named. Omit to search around home. */
      area: optionalArea,
      /** weekend or weekday when they named those days. */
      days: z.enum(['weekend', 'weekday']).optional(),
      /** A class or style they declined, as the model named it. */
      exclude: z.array(z.string()).max(3).optional(),
      preferCheap: z.boolean().optional(),
    }),
    // Invented placeholder only — examples are compiled into a cached tool grammar that
    // sits outside the protections message content gets (rule #1; see EXAMPLE_CHILD_ID).
    inputExamples: [
      { subject: 'toddler gymnastics', window: 'this fall' },
      { subject: 'indoor swim lessons', childId: EXAMPLE_CHILD_ID },
      { subject: 'trick or treat', window: 'this weekend', area: 'Kingston' },
    ],
    // E7: a pure read; beside other reads in one step it runs at once.
    readOnly: true,
    monetary: false,
    // A child-scoped search names a child, so the guarded invoker's teen check runs BEFORE
    // this handler — a 13+ child's activities are not a thing Hale searches the web about
    // on a parent's behalf (rule #1/#5). A household-wide search names nobody and passes.
    touchesChildContent: true,
    handler: async (input, ctx) => {
      const limits = entitlementsForFamily(args.planTier ?? 'plus', undefined, ctx.familyId);
      // The per-turn ceiling, refused as a sentence the model reads mid-turn rather than
      // as a silent empty result: a model that has looked twice and wants a third go is
      // told to answer with what it has (rule #11 — never a no-op dressed as an outcome).
      if (callsThisTurn >= limits.activityCallsPerTurn) {
        throw new Error(
          `You have already searched the web ${limits.activityCallsPerTurn} times this turn. Answer with what those searches found.`,
        );
      }
      callsThisTurn += 1;

      const childId = input.childId ?? null;
      const [place, stage, householdNames, today, family] = await Promise.all([
        args.reader.place(ctx.familyId),
        args.reader.stage(ctx.familyId, childId),
        args.reader.householdNames(ctx.familyId),
        args.reader.today ? args.reader.today(ctx.familyId) : null,
        args.reader.familyFit
          ? args.reader.familyFit(ctx.familyId).catch(() => null)
          : Promise.resolve(null),
      ]);

      let town = place.status === 'known' ? place.town : null;
      if (input.area !== undefined) {
        const named = await resolveNamedArea({
          reader: args.areaReader ?? sharedNamedAreaReader(),
          text: input.area,
          householdNames,
        });
        // A place the parent named that cannot be searched is never a search of home:
        // that would answer a question about another town with this one.
        if (!named.ok) {
          if (named.refusal === 'area_unread') {
            return { found: false as const, reason: 'area_unread' as const };
          }
          throw new Error(areaRefusalSentence(named.refusal));
        }
        town = named.label;
      }

      // A trip or a calendar city covering the dates wins over home, including when
      // the model passed home as `area`. A named place that is away already won above.
      let searchedPlace: { town: string; source: 'trip' | 'calendar' } | null = null;
      if (args.reader.whereOn) {
        try {
          const placed = await args.reader.whereOn(ctx.familyId, {
            named: input.area ?? null,
            dates: datesForAsk({ window: input.window, today }),
          });
          if (placed && (placed.source === 'trip' || placed.source === 'calendar')) {
            town = placed.town;
            searchedPlace = { town: placed.town, source: placed.source };
          }
        } catch (err) {
          console.warn(
            { err: err instanceof Error ? err.name : 'unknown' },
            'find: place for the dates unavailable',
          );
        }
      }

      const deidentified = deidentifyActivityQuery({
        subject: input.subject,
        window: input.window ?? null,
        town,
        stage,
        householdNames,
        today,
      });
      // No place is an outcome, not a subject to recompose: nothing was searched.
      if (!deidentified.ok && deidentified.refusal === 'no_place') {
        return { found: false as const, reason: 'no_place' as const, searched: false as const };
      }
      if (!deidentified.ok) {
        // The recompose loop, exactly as `offer_full_plan` runs it: the refusal is a
        // sentence the model answers by calling again with a subject that is about the
        // activity. Nothing has been searched, so nothing has been spent.
        throw new Error(refusalSentence(deidentified.refusal));
      }

      const allowance = liveSearchBudget(turnRemainingMs());
      if (allowance === 'skip') {
        console.error(
          { reason: 'over_budget' },
          'find: live search skipped so the turn can still answer',
        );
        const skipped = promiseFindFields({ window: deidentified.query.window });
        args.onFindConstraints?.(skipped);
        args.onPromise({
          subject: deidentified.query.subject,
          childId,
          ...skipped,
        });
        return { found: false as const, reason: 'over_budget' as const };
      }
      const ageMonths = householdAgeMonths(family, childId);
      // Latch before the await so a cutover that fires during the search sees it.
      // The tail is held here, not in the budget: the reply, the claim read and
      // the send finish after the deadline on the turn's own tail.
      args.onSearch?.(true);
      holdTurnForTail();
      const rawSignal = currentTurnSignal();
      const signal = rawSignal ? turnQuerySignal(rawSignal) : undefined;
      let result: Awaited<ReturnType<ActivityFinder['find']>>;
      try {
        result = await args.finder.find(deidentified.query, {
          maxSearches: limits.activitySearchesPerCall,
          reads: 'parallel',
          ...(ageMonths.length > 0 ? { ageMonths } : {}),
          ...(input.area?.trim() || family?.homeNear || town
            ? {
                // The neighbourhood they named ranks the picks. The search itself
                // still uses the town: a neighbourhood name does not leave.
                near: input.area?.trim() || family?.homeNear || town,
                locate: async (label: string) => {
                  const biasTown = town ?? family?.homeNear ?? label;
                  if (town && isTorontoTown(town)) {
                    const city = await locateTorontoPlace(label);
                    if (city) return city;
                  }
                  const venue = await geocodeVenue(label, biasTown);
                  if (venue) return { lat: venue.lat, lng: venue.lng };
                  const area = await geocodeArea(label);
                  if (area) return area;
                  return null;
                },
              }
            : {}),
          ...(signal ? { signal } : {}),
          ...(typeof allowance === 'number' ? { budgetMs: allowance } : {}),
          ...(acceptFindExcludes(input.exclude).length > 0
            ? { exclude: acceptFindExcludes(input.exclude) }
            : {}),
          ...(input.preferCheap === true ? { preferCheap: true } : {}),
          ...(input.days ? { days: input.days } : {}),
        });
      } finally {
        args.onSearch?.(false);
      }
      const used = promiseFindFields({
        window: deidentified.query.window,
        day: result.findConstraints?.day,
        time: result.findConstraints?.time,
        level: result.findConstraints?.level,
      });
      args.onFindConstraints?.(used);
      if (!result.found) {
        // A SEARCH THAT RAN OUT OF THE CALLER'S TIME REGISTERS ITS OWN FOLLOW-UP.
        //
        // The search stopped so this turn could still answer. Hale is coming back either
        // way, so the debt is a fact about the tool's own outcome rather than about
        // whether the model remembered to call the promise verb beside it. Same move,
        // same reason, as the hole-in-a-find case below: the gap is the trigger.
        //
        // Every other failure is left alone. "I could not look" is not a promise, and
        // registering one would put a family in Hale's debt for a search nothing is
        // holding.
        if (result.reason === 'over_budget') {
          args.onPromise({
            subject: deidentified.query.subject,
            childId,
            ...used,
          });
        }
        return { found: false as const, reason: result.reason };
      }
      // A REAL FIND WITH A HOLE IN IT REGISTERS ITS OWN FOLLOW-UP.
      //
      // The inline search keeps a tail for the reply, so it reads what a
      // search engine chose to show it — and a great many finds come back with the day or
      // the money missing because the snippet never carried them. Before this, the only
      // way that gap ever closed was the model deciding to say "I'll come back to you"
      // and remembering to call the promise verb beside it. Now the gap is the trigger:
      // the sweep's deep pass goes and opens the pages this turn could not afford to, and
      // the parent gets the rest without having had to ask.
      //
      // It is not a new consent surface. This is a reply inside a conversation the parent
      // started, the follow-up rides the same channel they are already enrolled on, and
      // STOP answers above the whole router (rule #1 / CASL). What it removes is the
      // requirement that a parent notice the gap and chase it.
      //
      // `recordActivityPromise` supersedes, so a turn that ALSO says the sentence and
      // calls the verb writes one row rather than two — the newest promise is the promise.
      const fitting = picksForHousehold(result.picks, ageMonths);
      args.onFinds?.(fitting.map((pick) => ({ title: pick.name, url: pick.url ?? null })));
      if (fitting.length === 0) {
        console.info({ dropped: result.picks.length }, 'find: picks outside household ages');
        return { found: false as const, reason: 'no_picks' as const };
      }
      if (fitting.some((pick) => pick.when === null || pick.price === null || !pick.url)) {
        args.onPromise({
          subject: deidentified.query.subject,
          childId,
          ...used,
        });
      }
      const linked = fitting.flatMap((pick) =>
        pick.url ? [{ title: pick.name, url: pick.url }] : [],
      );
      if (linked.length > 0) args.onLinks?.(linked);
      if (linked.length > 0 && args.persistFinds) {
        try {
          await args.persistFinds(linked);
        } catch (err) {
          console.warn(
            { fault: err instanceof Error ? err.name : 'unknown' },
            'find: known find pages not stored',
          );
        }
      }
      // The model sees a page's REF, never its URL: a reply cites the ref and code
      // attaches the page (coach/activity-links.ts), so a typed URL can never reach a parent.
      const knownFindSignup = coachKnownFindSignupEnabled(ctx.familyId);
      const picks = fitting.map(({ url, providerItemId, ...pick }) => {
        const itemId = providerItemId ?? (url ? providerItemIdFromUrl(url) : null);
        const shown = url
          ? {
              ...pick,
              ref: linkRef(url),
              ...(knownFindSignup && itemId ? { providerItemId: itemId } : {}),
            }
          : pick;
        // openings 0 is a full class. The model reads that fact on the pick.
        return pick.openings === 0 ? { ...shown, full: true as const } : shown;
      });
      // A full pick's ref is the page for this turn. The coach skill still says a
      // watch needs a parent link; this result is the link the find already returned.
      const watch = picks.some(
        (pick) => 'full' in pick && pick.full === true && 'ref' in pick && pick.ref,
      )
        ? 'A pick marked full can be watched with watch_for_opening. Pass that pick ref as url. Say you are watching only after the tool returns that it is watching.'
        : undefined;
      // VIL-518. The family slice the picks are ranked and opened on, read off the record
      // (never the model's arguments) and handed back beside them — so "fits Zephyrina at
      // 4, near home, indoors" is a fact the model holds at composition, not a hope in a
      // skill. The age in months is applied to the picks here; it never reaches web search.
      // Absent reader or a failed read: the find still lands, without a slice, and nothing
      // is invented to fill it.
      const where = searchedPlace ? { place: searchedPlace } : {};
      // homeNear ranks the picks. It stays off the slice the model reads: a later
      // place fact can name a town the search did not use (VIL-519).
      const slice = family ? familySliceForModel(family) : null;
      const availability = picks.some((pick) => 'full' in pick && pick.full === true)
        ? 'A pick marked full has openings of 0. Say that class is full. Do not offer it as though a spot were open.'
        : undefined;
      const noted = availability ? { availability } : {};
      const watched = watch ? { watch } : {};
      return slice
        ? { found: true as const, picks, family: slice, ...where, ...noted, ...watched }
        : { found: true as const, picks, ...where, ...noted, ...watched };
    },
  });
}

/**
 * `promise_activity_followup` — register that Hale is coming back about this.
 *
 * IT DOES NOT WRITE THE ROW, for the reason `offer_full_plan` does not: nothing has been
 * sent at tool-call time, and a promise minted against a message that never reached a
 * transport is a debt for a sentence nobody read.
 *
 * IT WRITES NO COPY EITHER. The model says the coming-back sentence in its own voice, in
 * the message it is already composing — this verb only makes the sentence true. A tool
 * that handed back finished copy would put two authors on one message, which the offer
 * tool learned the hard way.
 */
export function promiseActivityFollowUpTool(args: {
  reader: Pick<BoundActivityReader, 'householdNames' | 'place'>;
  onPromise(promise: ActivityPromise): void;
}): RegisteredTool {
  return defineTool({
    name: 'promise_activity_followup',
    description:
      "Register that you are telling this parent you will COME BACK to them about an activity search - because the web search could not run, because what you found needs checking, or because what they want is not out yet. Call it in the same turn you say so, and only when you actually say so. `subject` is the short, de-identified phrase you will search again on ('toddler gymnastics this fall'): no name, no age, no address. A sweep owes this family an answer within a day - the finds, or an honest account of not finding them - so a promise registered here is one Hale is on the hook for. Do NOT call it when you have already answered: a find you just handed over needs no follow-up. Say the coming-back sentence yourself, in your own words, in this message.",
    inputSchema: z.object({
      subject: z.string().min(1),
      childId: z.string().min(1).optional(),
    }),
    inputExamples: [
      { subject: 'toddler gymnastics this fall' },
      { subject: 'weekend swim lessons', childId: EXAMPLE_CHILD_ID },
    ],
    monetary: false,
    // `{promised:true}` and nothing else, so the message the model writes beside this
    // call is the finished one — the loop ends on it rather than asking for it again
    // (tool.ts registersOnly; this tool is why the flag exists).
    registersOnly: true,
    // A child-scoped promise names a child, so the teen gate runs before the handler —
    // the same refusal `offer_full_plan` takes (rule #1/#5).
    touchesChildContent: true,
    handler: async (input, ctx) => {
      // PHASE 0 ON THE WAY IN, not on the way out. The subject is stored and then handed
      // to `web_search` by the sweep a day later, with no model between it and the border
      // — so it has to clear the same de-identification the live search does, HERE, where
      // there is still a model to hand the refusal back to (rule #1).
      const householdNames = await args.reader.householdNames(ctx.familyId);
      const subject = deidentifyActivitySubject(input.subject, householdNames);
      if (!subject.ok) throw new Error(refusalSentence(subject.refusal));

      // The sweep searches the family's place a day later. A promise with no place
      // cannot be kept, so it is not accepted (rule #11). Throw, the same way a
      // de-identification refusal does: this tool is registersOnly, and a successful
      // `{promised:false}` would still end the turn on the coming-back sentence.
      const place = await args.reader.place(ctx.familyId);
      if (place.status !== 'known') {
        throw new Error(refusalSentence('no_place'));
      }

      args.onPromise({ subject: subject.value, childId: input.childId ?? null });
      return { promised: true as const };
    },
  });
}
