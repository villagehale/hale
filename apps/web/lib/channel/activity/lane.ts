import type Anthropic from '@anthropic-ai/sdk';
import {
  type AgentClient,
  cachedSystemBlocks,
  generationRoute,
  layoutTools,
  pickLane,
  pickModel,
} from '@hale/agent';
import { z } from 'zod';
import { plainText } from '~/lib/channel/coach/reply';
import { namesRetiredRecPortal } from '~/lib/channel/rec-morning';
import { loadCronSkill } from '~/lib/cron/skill';
import { parentFacingActivityUrl } from '~/lib/format/http-url';
import { forceToolJson } from '~/lib/pipeline/structured';
import { REGISTRATION_PLATFORM_HOST_MARKERS } from '~/lib/signup/plan/towns';
import {
  FIND_DAY,
  FIND_TIME_OF_DAY,
  type FindDay,
  type FindTimeOfDay,
  acceptCatalogKeywords,
  acceptFindDay,
  acceptFindTimeOfDay,
} from './catalog-keyword';
import type { ActivityQuery } from './deidentify';
import { type GroundingEvidence, namesAVenue, readEvidence } from './evidence';
import {
  type TorontoProgram,
  type TorontoRecClient,
  type TorontoRecRead,
  isTorontoTown,
  readTorontoRec,
} from './toronto-rec';

/**
 * THE WEB-GROUNDED ACTIVITY LANE — what a parent gets when they ask what their child can
 * do, and the radar has nothing.
 *
 * WHAT IT REPLACES. On 2026-08-20 a parent asked what there was for their toddler from
 * September to December. The only tool Hale had was `search_village`, a read over finds
 * the radar had already discovered — and every one of them was filtered out (a season
 * gate that hides fall programs from a question asked in summer, a substring match over
 * the whole query, and an offerability rule no row in production satisfies). So Hale said
 * it would come back to them. Three minutes later they asked about a specific gym by name
 * and Hale called no tool at all, then offered "want me to do a search?" — a verb that did
 * not exist. The same question in ChatGPT returned the same venues the radar had been
 * sitting on. What was missing was not data. It was a way to LOOK.
 *
 * THREE PHASES, the medical lane's shape (off-domain/medical.ts) fitted to a question
 * whose failure mode is different:
 *
 *   0. DE-IDENTIFY — deterministic, no model, in {@link deidentifyActivityQuery}. See
 *      that file for why this lane can hold a stronger line than the medical one: Hale
 *      knows the household's names, so a subject containing one is REFUSED rather than
 *      trusted to a sanitizer. Only a scrubbed subject, a coarse window, a town and a
 *      stage word cross the border.
 *
 *   1. GROUND — a `web_search` server-tool turn on the de-identified query. `tool_choice`
 *      cannot FORCE a server tool, so "always grounded" is a code invariant and not a
 *      prompt hope: zero `web_search_tool_result` items is a failure, and so is a turn
 *      that searched and wrote NOTHING DOWN — the composer standing on an empty research
 *      body is ungrounded whatever the result count says. THIS IS THE
 *      INVARIANT THE LANE EXISTS FOR. A medical answer that did not search is unsafe; an
 *      activity answer that did not search is a VENUE THAT DOES NOT EXIST — a parent
 *      putting a toddler in the car and driving to an address a model wrote down. There
 *      is no version of this lane that is allowed to answer from memory.
 *
 *   2. COMPOSE — `forceToolJson` against the BLIND `activity-finder` skill (it sees the
 *      de-identified query and the research notes; never the parent's message, never a
 *      name) → `{ picks[] }`. Structured fields, not prose: the coach writes the sentence
 *      a parent reads, and this stage's job is to turn a page of search results into
 *      facts that can be checked.
 *
 * NEVER A DIRECTORY. At most {@link MAX_PICKS} come back, and each one names a real thing
 * — what it is, who it is for, and whose page said so. A pick missing any of THOSE is
 * dropped rather than shipped with the doubt attached, which is `search_village`'s own
 * offerability rule applied to the web: a parent who wanted to chase a maybe would not
 * have texted. A pick whose SOURCE never published a time or a price is a different thing
 * entirely and is kept, with the gap named — see {@link ActivityPick}.
 *
 * HONEST SOURCING, HELD IN CODE. Every pick this lane returns carries `source: 'web'`,
 * stamped HERE and not by the model, next to the `sourceName` the fact was read off. That
 * is what makes "their site says X" checkable rather than a request in a prompt: the
 * radar's own finds come back from a different tool with a different provenance, and a
 * web pick has no field in which it could claim to have been verified by us. What the lane
 * must never do is the other failure — go quiet because a fact is unverified. "I want to
 * make sure the details hold up" is not a reason to say nothing; it is a reason to say
 * whose details they are.
 *
 * FAIL CLOSED, THROUGH ONE DOOR. Every degradation is a thrown {@link ActivityUnresolvable}
 * with a NAMED reason (rule #11), the turn is retried ONCE, and a second failure comes back
 * as a `{ found: false, reason }` the coach can be honest about — never silence, and never
 * a fabricated find.
 *
 * PRIVACY. Nothing in this module logs the subject or the window: they are the fields that
 * came off a parent's sentence, and a provider error can echo a request back, so only the
 * class and the message string survive (rule #1).
 */

/**
 * The most picks one answer may carry. THREE, and the number is the doctrine rather than
 * a layout constraint: Hale answers with a choice a person can hold in their head while
 * driving, not a list they have to work through. A fourth pick is the moment this stops
 * being a chief of staff and starts being a search results page.
 */
export const MAX_PICKS = 3;

/**
 * The web-search budget for ONE call of this lane, and with {@link MAX_ACTIVITY_CALLS_PER_TURN}
 * the hard per-turn spend bound (rule #7's discipline applied to a cost the reviewer
 * cannot see, because it is billed by the provider rather than spent on a family's behalf).
 * Three searches is enough to check a program, its schedule and its registration page; a
 * fourth has never changed an answer in the corpus.
 */
export const MAX_SEARCHES = 3;

/**
 * How many times ONE texted turn may reach the web. Two: a parent legitimately asks a
 * general question and then names a place ("what about Cartwheel Gym?"), which is the
 * 2026-08-20 transcript exactly. A third is a model looping, and the cap refuses it with a
 * sentence rather than spending the budget.
 *
 * The whole-turn ceiling is therefore {@link MAX_ACTIVITY_CALLS_PER_TURN} ×
 * {@link MAX_SEARCHES} searches, plus one retry each — bounded, and bounded in a place a
 * reader can find it.
 */
export const MAX_ACTIVITY_CALLS_PER_TURN = 2;

/**
 * How many pages ONE inline call may OPEN — and it is zero unless the parent named a
 * place.
 *
 * WHY IT EXISTS. 2026-08-21: a parent asked about a named gym and Hale answered "no dates
 * or price up yet". Their fall block — the weekdays, the class times, the term dates and
 * the fees — was on their own schedule page. A search snippet is two hundred characters a
 * search engine chose; the answer was in a table three clicks in. `web_search` alone can
 * never reach it, so a lane holding only `web_search` could only ever have said what it
 * said.
 *
 * WHY IT IS CONDITIONAL. The budget is paid in seconds a parent is watching: a live probe
 * of the same turn took 52 seconds with fetch against roughly 30 without, and the client
 * this lane runs on times out at 50 (ACTIVITY_CLIENT_OPTIONS). So it is spent only where
 * it can pay — {@link namesAVenue}, deterministically, because a question about "toddler
 * gymnastics" has no one site to open and a question about Cartwheels has exactly one.
 *
 * WHY THREE. The landing page plus the two that actually carry the answer — the schedule
 * and the registration or fees page. That is the path both benchmark defects needed, and
 * a fourth does not fit the turn.
 */
export const MAX_INLINE_FETCHES = 3;

/**
 * One streamed search-plus-notes. The searches that finished were measured at 16s,
 * 21s and 23s; an unbudgeted three-search stream was measured at ~89s, which is the
 * whole turn (VIL-936). A call that passes a budget asks for only as many searches
 * as fit inside it, and aborts when the budget runs out. A call that passes none
 * keeps {@link MAX_SEARCHES} and {@link MAX_INLINE_FETCHES}: that request is what
 * the eval corpus replays.
 */
export const INLINE_SEARCH_MS = 25_000;

export function inlineSearchUses(budgetMs: number | undefined, requested: number): number {
  if (budgetMs === undefined) return requested;
  return Math.min(requested, Math.max(1, Math.floor(budgetMs / INLINE_SEARCH_MS)));
}

export function inlineFetchUses(budgetMs: number | undefined): number {
  if (budgetMs === undefined) return MAX_INLINE_FETCHES;
  if (budgetMs < INLINE_SEARCH_MS) return 0;
  if (budgetMs < INLINE_SEARCH_MS * 2) return 1;
  return MAX_INLINE_FETCHES;
}

const GROUND_MAX_TOKENS = 4096;
/** Generous on purpose: `forceToolJson` throws on a max_tokens cutoff, and a pick cut in
 * half is a venue name a parent cannot search for. */
const COMPOSE_MAX_TOKENS = 1024;

/** Where a fact came from. Stamped by CODE, never by a model — see the module note. */
export type ActivitySource = 'web';

/**
 * One thing a parent could actually turn up to.
 *
 * WHAT IDENTIFIES A FIND IS NON-NULL; WHAT A SOURCE MAY NOT HAVE PUBLISHED IS NULLABLE.
 * `name`, `ageFit` and `sourceName` answer "what is it, who is it for, whose page says
 * so" — without all three there is nothing a parent could look up, so a pick missing one
 * is not a half-find, it is not a find. `when` and `price` are different in kind: they
 * are DETAILS THE PAGE EITHER CARRIED OR DID NOT, and a great many real programs publish
 * neither until registration opens.
 *
 * `when` was non-null until the corpus showed what that cost. A municipal Learn to Swim
 * page whose fall class times had not gone up, and a gym whose term schedule sits behind
 * its registration login, were both dropped whole — the model's own research notes said
 * "it's a genuine program, just one whose schedule isn't public yet" and then returned
 * nothing. With no field in which the gap could be NAMED, withholding the pick was the
 * only honest move left to it (rule #11). So the gap is a null and the text says it:
 * "their site lists it, the fall times aren't posted yet". A parent who knows the program
 * exists and can ring for the time has been helped; a parent told nothing has not.
 */
export interface ActivityPick {
  name: string;
  /** Who it is for, in the source's own words: "18 months - 3 years", "ages 2-4". */
  ageFit: string;
  /** When it runs, in the source's own words ("Saturdays 9:15am, fall session from
   * Sept 13"), or null where the source had not published it. Never a guess. */
  when: string | null;
  /** What it costs, in the source's own words, or null when the source did not say. */
  price: string | null;
  /** WHOSE page this came off — the organisation, not a URL. The page itself is `url`.
   * The model never types that address (coach-channel-sms.md); code places it. */
  sourceName: string;
  source: ActivitySource;
  /** The page the pick was read off, when that page is an absolute http(s) URL. */
  url?: string;
  sourceUrl?: string;
  /** The provider's own activity id, when the catalog published one. */
  providerItemId?: string;
  eventDate?: string;
  /** The catalog names this an adapted program. The map line says so for the model. */
  adapted?: boolean;
  indoorOutdoor?: 'indoor' | 'outdoor' | 'both' | null;
  access?: 'drop_in' | 'register_at_venue' | null;
  placeId?: string;
  civicVenueId?: string;
  /** Spots the catalog still had. Absent when the catalog did not say. */
  openings?: number;
  /** Venue label the catalog published. Used to rank by distance. Not a street address. */
  venue?: string;
  /** Kilometres from the family's area, when both points were placed. */
  distanceKm?: number;
  /** Neighbourhood or ranking area for the venue, when the city lists named one. */
  area?: string;
  /** Set when this row is not an exact age or day match. The find line carries this key. */
  alternative?: 'nearby_age' | 'other_session';
  /**
   * Set when this row misses a structured find constraint. A row with misses is
   * the closest catalog line, not a fit.
   */
  misses?: readonly ('day' | 'time' | 'price' | 'age')[];
  /**
   * Set when this empty-search alternative was already shown to this family.
   * The reply can name it and say it was shown before.
   */
  alreadyShown?: boolean;
}

/**
 * Why an activity search produced nothing. `no_picks` is the honest empty result and the
 * only one that is not a fault: the search ran, the page was read, and there is nothing
 * running. It is deliberately NOT folded in with the failures, because what Hale says to a
 * parent differs — "there's nothing on" is an answer, and "I couldn't look just now" is not
 * (rule #11).
 */
export type ActivityFailure =
  | 'client_unavailable'
  | 'skill_unavailable'
  | 'ground_failed'
  | 'not_grounded'
  | 'compose_failed'
  | 'no_picks'
  /**
   * The wall closed before the search came back. The search is still owed, so this
   * stays its own value rather than a `ground_failed` (rule #11): a failed search
   * means Hale could not look, and this one means the search is still running.
   */
  | 'over_budget';

/**
 * WHAT AN EMPTY SEARCH LOOKED AT. Carried on `no_picks` only, so the follow-up text that
 * reports nothing can say where Hale looked and what it did turn up (r19, 2026-10-15: the
 * judge scored an honest empty message 3 because the composer had been handed neither).
 * `notes` is the grounding turn's own research, from a de-identified query, capped.
 */
export interface EmptySearch {
  town: string | null;
  notes: string;
}

/** The research handed to an empty-result composer is bounded, like every other payload. */
export const EMPTY_SEARCH_NOTES_CAP = 4_000;

/** Structured fields the catalog search actually applied. The follow-up re-runs them. */
export interface ActivityFindConstraintsUsed {
  window?: string | null;
  day?: string | null;
  time?: string | null;
  level?: string | null;
}

export type ActivityFindResult =
  | { found: true; picks: ActivityPick[]; findConstraints?: ActivityFindConstraintsUsed }
  | {
      found: false;
      reason: ActivityFailure;
      searched?: EmptySearch;
      findConstraints?: ActivityFindConstraintsUsed;
    };

export interface ActivityFindOptions {
  /** Override {@link MAX_SEARCHES} for this call (Max entitlements). */
  maxSearches?: number;
  /** The turn deadline. Aborts the search so it does not hold a connection into the re-drive. */
  signal?: AbortSignal;
  /** Wall for this search. Absent, the call is the unbudgeted corpus request. */
  budgetMs?: number;
  /**
   * Run each search as its own streamed read and wait for the slowest, not the
   * sum. Absent keeps the one request the activity-finder eval corpus replays
   * (`max_uses` of every search on a single stream). Intake and the 1:1 find
   * pass this. The eval file is left on the serial request so its cache stays
   * valid until that corpus is re-recorded.
   */
  reads?: 'parallel';
  /**
   * Called once when `find` finishes, including on failure. Counts and the
   * served route only, for `coach_find_search_timing`. A throw here is logged
   * and does not change the find.
   */
  observe?: (observation: ActivitySearchObservation) => void;
  /**
   * Household ages in months, applied only after a catalog returns. Never copied
   * onto {@link ActivityQuery} and never sent to web search or ActiveNet.
   */
  ageMonths?: readonly number[];
  /** Coarse home area for ranking catalog picks. Never copied onto the search query. */
  near?: string | null;
  locate?: (label: string) => Promise<{ lat: number; lng: number } | null>;
  /**
   * Venue keys or page refs already offered to this parent. A later find
   * leaves them out so a too-far reply cannot repeat them.
   */
  offered?: readonly string[];
  /**
   * The model already named the Toronto catalog. Set, the lane reads that
   * catalog and does not classify again. Absent, the lane classifies as before.
   */
  toronto?: {
    catalog: 'swim' | 'skate' | 'both' | 'keyword' | 'weekend';
    keyword?: string | null;
    /** Up to three catalog words or synonyms. Searched together. */
    keywords?: readonly string[];
    days?: 'weekday' | 'weekend' | null;
    level?: string | null;
    access?: 'drop_in' | 'registered' | null;
    time?:
      | 'after_school'
      | 'morning'
      | 'midday'
      | 'afternoon'
      | 'late_afternoon'
      | 'evening'
      | null;
    avoidMidday?: boolean;
    exclude?: readonly string[];
    preferCheap?: boolean;
    shortCommitment?: boolean;
    /** The model's find window: weekend, a weekday, a month, or a season. */
    window?: string | null;
    /** Named weekday from the model's findDay field. */
    day?: 'monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday' | 'saturday' | 'sunday' | null;
    /** Max class price in dollars, from the model's findMaxPrice field. */
    maxPrice?: number | null;
  };
  /** Class names or styles the model said to leave out. Applied on the catalog read. */
  exclude?: readonly string[];
  preferCheap?: boolean;
  shortCommitment?: boolean;
  days?: 'weekday' | 'weekend' | null;
  /** Catalog level from the model's structured read. */
  level?: string | null;
  /** Named weekday from the model's findDay, including an unnamed city-and-age search. */
  day?: 'monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday' | 'saturday' | 'sunday' | null;
  /** Time of day from the model's findTimeOfDay, including an unnamed search. */
  timeOfDay?:
    | 'after_school'
    | 'morning'
    | 'midday'
    | 'afternoon'
    | 'late_afternoon'
    | 'evening'
    | null;
  /** Max class price in dollars, including an unnamed search. */
  maxPrice?: number | null;
}

/**
 * Parallel search legs still running at this mark set `search_wall_fired` on
 * `coach_find_search_timing`. The legs are not stopped. Stopping them would
 * change what the parent is offered.
 */
export const SEARCH_WALL_MS = 15_000;

/** What one `find` did. The search does not wait on whoever reads this. */
export interface ActivitySearchObservation {
  /** True once a parallel search was still running at {@link SEARCH_WALL_MS}. */
  searchWallFired: boolean;
  /** The model that served, or null when the lane never reached a stream. */
  model: string | null;
  provider: string | null;
}

export interface ActivityFinder {
  find(query: ActivityQuery, options?: ActivityFindOptions): Promise<ActivityFindResult>;
}

class ActivityUnresolvable extends Error {
  constructor(
    readonly reason: ActivityFailure,
    readonly detail?: string,
    readonly searched?: EmptySearch,
  ) {
    super(reason);
    this.name = 'ActivityUnresolvable';
  }
}

/**
 * TWO WIRE ENCODINGS OF ONE VALUE, COLLAPSED WHERE THEY ARRIVE.
 *
 * A forced tool call can come back with `picks` as the array, or with the whole
 * `{"picks": [...]}` envelope JSON-encoded a SECOND time into the field — the corpus
 * produced the latter on the incident's own fixture, carrying two whole, grounded finds off
 * the gym's own pages. An array reader sees a string, keeps nothing, and the turn is
 * `no_picks`. That is the shrug this lane exists to end, arriving as a wire shape rather
 * than a judgement, and it is the same lesson the medical lane's dual-null encoding taught:
 * collapse the variance at the PARSE boundary, once, rather than teaching every reader
 * downstream about both shapes.
 *
 * It is not a mask. A string that does not decode to picks is returned UNTOUCHED, so zod
 * still rejects it and the turn still fails NAMED as `compose_failed`.
 */
function decodePicks(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return value;
  }
  if (Array.isArray(parsed)) return parsed;
  if (
    parsed &&
    typeof parsed === 'object' &&
    Array.isArray((parsed as { picks?: unknown }).picks)
  ) {
    return (parsed as { picks: unknown }).picks;
  }
  return value;
}

/**
 * Parsed LOOSELY and not `.strict()`, for the reason the screen and the medical lane state:
 * zod puts unrecognised KEY NAMES into `ZodError.message`, which the catch below logs, so a
 * strict schema turns a stray field into a log line that can carry text back.
 */
const composeSchema = z.object({
  picks: z.preprocess(
    decodePicks,
    z.array(
      z.object({
        name: z.string().nullish(),
        age_fit: z.string().nullish(),
        source_url: z.string().nullish(),
        when: z.string().nullish(),
        price: z.string().nullish(),
        source_name: z.string().nullish(),
      }),
    ),
  ),
});

const composeJsonSchema: Anthropic.Tool.InputSchema = {
  type: 'object',
  properties: {
    picks: {
      type: 'array',
      maxItems: MAX_PICKS,
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          age_fit: { type: 'string' },
          when: { type: 'string' },
          price: { type: 'string' },
          source_name: { type: 'string' },
          source_url: { type: 'string' },
        },
        // `when` and `price` are OMITTED from required for the reason ActivityPick states:
        // a required field a page never published is a field the model can only satisfy by
        // inventing or by dropping the whole find, and it chose dropping.
        required: ['name', 'age_fit', 'source_name'],
      },
    },
  },
  required: ['picks'],
};

/**
 * The search payload — the de-identified query and nothing that could identify the child.
 * Shared with the eval, which replicates this shape.
 */
export function groundUserMessage(query: ActivityQuery): string {
  return JSON.stringify({
    subject: query.subject,
    ...(query.town ? { town: query.town } : {}),
    ...(query.stage ? { stage: query.stage } : {}),
    ...(query.stages && query.stages.length > 0 ? { stages: query.stages } : {}),
    ...(query.window ? { window: query.window } : {}),
    ...(query.date ? { date: query.date } : {}),
    ...(query.today ? { today: query.today } : {}),
  });
}

/** The compose payload: the same de-identified query plus what the search read. It never
 * carries the parent's message — this stage is blind, which is what makes it structurally
 * unable to echo a name back into a pick. */
export function composeUserMessage(query: ActivityQuery, researchNotes: string): string {
  return JSON.stringify({ ...JSON.parse(groundUserMessage(query)), research_notes: researchNotes });
}

/** The one thing any catch may keep. A provider error can echo the request, so the object
 * never survives (rule #1). */
function message(err: unknown): string {
  return err instanceof Error ? err.message : 'unknown';
}

function field(value: unknown): string {
  return typeof value === 'string' ? plainText(value) : '';
}

/**
 * The tools the grounding turn is handed.
 *
 * `web_search` always; `web_fetch` only when the subject names a place — see
 * {@link MAX_INLINE_FETCHES} for what that budget costs and why it is not spent on a
 * general question. A turn with no venue to open gets the exact request shape it always
 * had, which is also what keeps the lane's eval corpus replayable.
 *
 * The `web_fetch` entry is cast because the pinned SDK (0.41.0) predates the tool and has
 * no member for it in `ToolUnion`; the wire shape is live-probed against `claude-sonnet-5`
 * (no beta header required) and the SDK serialises the tool list as given.
 */
/**
 * THE READ PASS. A general question's grounding turn has no `web_fetch` (above), so when it
 * comes back with real search results and the extract keeps none of them, nothing was read:
 * the turn judged every place on snippets and a 200-character snippet rarely carries a day
 * or an age. 2026-10-15, r17 `travel-visit-ottawa-month-boundary`: 3 of 3 searches spent,
 * 30 results naming real museums, 0 pages read, 0 picks. Before the lane ends empty it runs
 * the grounding turn ONCE more with the page budget reserved, so the empty answer, if it
 * stands, stands on pages. Only an empty result pays for it; every other request is
 * unchanged, which keeps the corpus keys of every non-empty find where they were.
 */
export function needsReadPass(
  query: ActivityQuery,
  evidence: { searchResults: number },
  picks: readonly unknown[],
): boolean {
  return picks.length === 0 && evidence.searchResults > 0 && !namesAVenue(query.subject);
}

function groundTools(
  query: ActivityQuery,
  readPages = false,
  maxSearches = MAX_SEARCHES,
  maxFetches = MAX_INLINE_FETCHES,
): Anthropic.ToolUnion[] {
  const tools: Anthropic.ToolUnion[] = [
    { name: 'web_search', type: 'web_search_20250305', max_uses: maxSearches },
  ];
  const fetches = readPages ? Math.max(maxFetches, 1) : maxFetches;
  if ((readPages || namesAVenue(query.subject)) && fetches > 0) {
    tools.push({
      name: 'web_fetch',
      type: 'web_fetch_20260209',
      max_uses: fetches,
    } as unknown as Anthropic.ToolUnion);
  }
  return layoutTools(tools);
}

function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const live = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (live.length === 0) return undefined;
  if (live.length === 1) return live[0];
  return AbortSignal.any(live);
}

/** The search's own wall fired and the turn is still alive. */
function stoppedForBudget(budget?: AbortSignal, turn?: AbortSignal): boolean {
  return budget?.aborted === true && turn?.aborted !== true;
}

/**
 * The whole-find rule, as a filter rather than a failure.
 *
 * A pick missing its name, its age fit or its source is not a half-find to be passed on
 * with a caveat — it is a row that cannot be offered, and `search_village` has held
 * exactly this line since it shipped. Dropping it costs the parent one option; shipping it
 * costs them a drive. If the drop empties the list, the turn comes back `no_picks`, which
 * is a true thing Hale can say.
 *
 * A MISSING `when` OR `price` IS NOT A DROP — see {@link ActivityPick}. Those are facts a
 * source may simply not have published, they arrive here as null, and the answer says so.
 */
/**
 * VIL-499 · The page a pick was read off, when compose left `source_url` empty.
 *
 * Compose often names the venue and quotes its page but omits the URL (2026-10-30 Preview,
 * Danforth Art Studio: real sessions and price, no link). The URL is not the model's to
 * write, so it is taken from what THIS TURN's tools returned: first the opened https pages,
 * then the web_search results. A source matches when its text, title or host names the
 * pick (name or source, compared on letters and digits only). Exactly one matching URL is
 * stamped; zero or several stamp nothing, because a guess between two pages would be the
 * invented link this lane refuses to send.
 */
/** Title plus URL. A registration page often titles itself "Register" and puts the program in the path. */
function hitMatch(hit: { url: string; title: string }): { url: string; text: string } {
  return { url: hit.url, text: `${hit.title} ${hit.url}` };
}

function squash(value: string): string {
  return value
    .toLowerCase()
    .replace(/^the\s+/, '')
    .replace(/[^a-z0-9]/g, '');
}

function uniqueMatch(
  venue: string,
  needles: readonly string[],
  sources: ReadonlyArray<{ url: string; text: string }>,
): string | null {
  const matched: string[] = [];
  for (const source of sources) {
    const url = parentFacingActivityUrl(source.url);
    if (url === null || !url.startsWith('https://')) continue;
    let host = '';
    try {
      host = squash(new URL(url).hostname);
    } catch {}
    const text = squash(source.text);
    if (needles.some((needle) => text.includes(needle) || host.includes(needle))) {
      if (!matched.includes(url)) matched.push(url);
    }
  }
  if (matched.length === 0) return null;
  if (matched.length === 1) return matched[0]!;
  // Several matches on ONE https host are the venue's own site (Danforth Art Studio:
  // three of its pages named the class). Any of them is a real page read this turn, so
  // the first one is used. Several hosts would be a guess, so nothing is attached.
  const hosts = new Set(matched.map((url) => new URL(url).hostname.toLowerCase()));
  if (hosts.size === 1) return matched[0]!;
  // Several hosts (the venue's site plus listings that name it): prefer the one whose
  // hostname carries the venue's own name. Exactly one such host, or nothing (Design OK).
  const own = matched.filter((url) => {
    const host = squash(new URL(url).hostname);
    return venue.length >= 6 && host.includes(venue);
  });
  const ownHosts = new Set(own.map((url) => new URL(url).hostname.toLowerCase()));
  return ownHosts.size === 1 ? own[0]! : null;
}

/** True when this URL's hostname is a known registration platform. */
export function registrationPlatformUrl(url: string): boolean {
  const safe = parentFacingActivityUrl(url);
  if (!safe) return false;
  try {
    const host = new URL(safe).hostname.toLowerCase();
    return REGISTRATION_PLATFORM_HOST_MARKERS.some((marker) => host.includes(marker));
  } catch {
    return false;
  }
}

/**
 * The registration page from this turn's search hits, when compose left source_url
 * empty. Only a hit that names THIS pick (venue or program, same rule as
 * {@link stampReadPageUrl}) is attached — a first-hit stamp would give every
 * URL-less card the same PerfectMind page.
 */
export function stampRegistrationPlatformUrl(
  pick: { name: string; sourceName: string },
  searchHits: ReadonlyArray<{ url: string; title: string }>,
): string | null {
  const needles = [pick.sourceName, pick.name].map(squash).filter((value) => value.length >= 6);
  if (needles.length === 0) return null;
  return uniqueMatch(
    squash(pick.sourceName),
    needles,
    searchHits.filter((hit) => registrationPlatformUrl(hit.url)).map(hitMatch),
  );
}

export function stampReadPageUrl(
  pick: { name: string; sourceName: string },
  pages: ReadonlyArray<{ url: string; text: string }>,
  searchHits: ReadonlyArray<{ url: string; title: string }> = [],
): string | null {
  const needles = [pick.sourceName, pick.name].map(squash).filter((value) => value.length >= 6);
  if (needles.length === 0) return null;
  return (
    uniqueMatch(squash(pick.sourceName), needles, pages) ??
    uniqueMatch(squash(pick.sourceName), needles, searchHits.map(hitMatch))
  );
}

/**
 * VIL-510 · When compose cited a listing/aggregator page but this turn's tools also
 * returned the venue's OWN page (its hostname carries the venue name), the venue's
 * page wins. Otherwise compose's URL stands, then the stamped one.
 */
export function preferVenuePage(
  composed: string | null,
  stamped: string | null,
  sourceName: string,
): string | null {
  if (composed === null) return stamped;
  if (stamped === null || stamped === composed) return composed;
  const venue = squash(sourceName);
  if (venue.length < 6) return composed;
  const ownHost = (url: string): boolean => {
    try {
      return squash(new URL(url).hostname).includes(venue);
    } catch {
      return false;
    }
  };
  return !ownHost(composed) && ownHost(stamped) ? stamped : composed;
}

const WEEKDAY =
  /\b(mon(?:day)?s?|tue(?:s(?:day)?)?s?|wed(?:nesday)?s?|thu(?:rs(?:day)?)?s?|fri(?:day)?s?|sat(?:urday)?s?|sun(?:day)?s?)\b/i;
const CLOCK = /\b\d{1,2}:\d{2}\b|\b\d{1,2}\s*(?:a\.?m\.?|p\.?m\.?)\b/i;
const DATED =
  /\b20\d{2}-\d{2}-\d{2}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b/i;

/**
 * A clock with no weekday and no calendar date is not a schedule ("2:45-3:30 PM").
 * Drop it rather than text a time the parent cannot place. A weekday or a date keeps it.
 */
export function publishedWhen(raw: string): string | null {
  const when = raw.trim();
  if (when === '') return null;
  if (CLOCK.test(when) && !WEEKDAY.test(when) && !DATED.test(when)) return null;
  return when;
}

export function toPicks(
  raw: z.infer<typeof composeSchema>['picks'],
  pages: ReadonlyArray<{ url: string; text: string }> = [],
  searchHits: ReadonlyArray<{ url: string; title: string }> = [],
): ActivityPick[] {
  const picks: ActivityPick[] = [];
  for (const item of raw) {
    const name = field(item.name);
    const ageFit = field(item.age_fit);
    const sourceName = field(item.source_name);
    if (name === '' || ageFit === '' || sourceName === '') continue;
    const when = publishedWhen(field(item.when));
    const price = field(item.price);
    const url = preferVenuePage(
      parentFacingActivityUrl(field(item.source_url)),
      stampReadPageUrl({ name, sourceName }, pages, searchHits) ??
        stampRegistrationPlatformUrl({ name, sourceName }, searchHits),
      sourceName,
    );
    const pick: ActivityPick = {
      name,
      ageFit,
      when,
      price: price === '' ? null : price,
      sourceName,
      // STAMPED HERE. There is no argument through which the model could claim this find
      // was verified by us, which is what makes the two sourcing tiers a property of the
      // data rather than a request in a prompt.
      source: 'web',
      ...(url === null ? {} : { url }),
    };
    if (
      namesRetiredRecPortal(
        `${pick.name} ${pick.ageFit} ${pick.when ?? ''} ${pick.price ?? ''} ${pick.sourceName}`,
      )
    ) {
      continue;
    }
    picks.push(pick);
  }
  return picks;
}

/**
 * What the three searches of one find are for. Data on the leg's user message, the
 * same split the single stream was spending its `max_uses` on: the program, then
 * its schedule, then registration. A leg with `max_uses: 1` has to be told which
 * one it holds, or three copies of the first search come back.
 */
const SEARCH_FOCUS = ['programme', 'schedule', 'registration'] as const;

function legUserMessage(query: ActivityQuery, index: number, count: number): string {
  if (count <= 1) return groundUserMessage(query);
  const focus = SEARCH_FOCUS[index] ?? SEARCH_FOCUS[0];
  return JSON.stringify({ ...JSON.parse(groundUserMessage(query)), focus });
}

function dedupeBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const id = key(item);
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    out.push(item);
  }
  return out;
}

function mergeEvidence(parts: readonly GroundingEvidence[]): GroundingEvidence {
  return {
    searchResults: parts.reduce((total, part) => total + part.searchResults, 0),
    pagesRead: parts.reduce((total, part) => total + part.pagesRead, 0),
    pagesStale: parts.reduce((total, part) => total + part.pagesStale, 0),
    pagesRefused: parts.reduce((total, part) => total + part.pagesRefused, 0),
    urlsRead: dedupeBy(
      parts.flatMap((part) => part.urlsRead),
      (url) => url,
    ),
    pages: dedupeBy(
      parts.flatMap((part) => part.pages),
      (page) => page.url,
    ),
    searchHits: dedupeBy(
      parts.flatMap((part) => part.searchHits ?? []),
      (hit) => hit.url,
    ),
    prose: parts
      .map((part) => part.prose)
      .filter((prose) => prose !== '')
      .join('\n'),
    notes: parts
      .map((part) => part.notes)
      .filter((notes) => notes !== '')
      .join('\n'),
  };
}

/**
 * Before and after for one find's search reads. `serialMs` is what those same
 * reads would have cost one after another (the single streamed `max_uses`).
 * `parallelMs` is the wall the parent waited. Counts and milliseconds only.
 */
function logSearchReads(perReadMs: readonly number[], parallelMs: number): void {
  const serialMs = perReadMs.reduce((total, ms) => total + ms, 0);
  console.info(
    { reads: perReadMs.length, perReadMs: [...perReadMs], serialMs, parallelMs },
    'activity lane: search reads',
  );
}

type GroundLeg = { ms: number; evidence?: GroundingEvidence; error?: unknown };

/** One full attempt. Returns the picks, or throws an {@link ActivityUnresolvable} naming
 * the phase that failed. Never returns an ungrounded or half-finished find. */
async function runActivityOnce(
  client: () => AgentClient,
  query: ActivityQuery,
  attempt: {
    maxSearches: number;
    maxFetches: number;
    allowReadPass: boolean;
    reads: 'parallel' | 'serial';
    signal?: AbortSignal;
    budgetSignal?: AbortSignal;
    turnSignal?: AbortSignal;
  },
  observation: ActivitySearchObservation,
): Promise<ActivityPick[]> {
  const { maxSearches, maxFetches, allowReadPass, reads, signal, budgetSignal, turnSignal } =
    attempt;
  let resolved: AgentClient;
  try {
    resolved = client();
  } catch (err) {
    throw new ActivityUnresolvable('client_unavailable', message(err));
  }

  let skill: Awaited<ReturnType<typeof loadCronSkill>>;
  let bodies: string[];
  let extras: string[] = [];
  try {
    const [base, events] = await Promise.all([
      loadCronSkill('activity-finder'),
      loadCronSkill('activity-finder-events'),
    ]);
    // VIL-510: the dated-event / venue-name addendum rides the inline research + extract
    // only; activity-finder.md bytes (and the eval recordings keyed on them) stay put.
    bodies = [base.instructions, events.instructions];
    // VIL-435: the day check rides only when the query carries the family-local day.
    // After the cache breakpoint, so a dated query does not bust the finder prefix.
    extras = [];
    if (query.today) {
      const day = await loadCronSkill('activity-finder-day');
      extras.push(day.instructions);
    }
    skill = { ...base, instructions: [...bodies, ...extras].join('\n\n') };
  } catch (err) {
    throw new ActivityUnresolvable('skill_unavailable', message(err));
  }

  // Phase 1 + 2, as one step so the read pass (needsReadPass) can run it again.
  const streamGround = async (
    readPages: boolean,
    searches: number,
    fetches: number,
    userMessage: string,
  ): Promise<GroundingEvidence> => {
    // STREAMED. A non-streamed `messages.create` on this web_search turn dies at the
    // 50s client timeout (ACTIVITY_CLIENT_OPTIONS): the deep lane measured the same
    // shape at 50,005 ms and 50,021 ms, and the identical request streamed finished
    // in ~89s with real results (activity/deep.ts, 2026-08-22). Intake's first year
    // find is that shape — up to three searches, no named venue — and on Linq it
    // came back `ground_failed`, which the ladder then read as an empty year.
    // Streaming makes the 50s bound time-to-headers. A throw is still retried once
    // by {@link createActivityFinder}; a second failure stays `ground_failed`.
    const groundRequest = {
      model: pickModel(skill.meta.task),
      max_tokens: GROUND_MAX_TOKENS,
      system: cachedSystemBlocks(bodies, '5m', undefined, extras),
      tools: groundTools(query, readPages, searches, fetches),
      messages: [{ role: 'user' as const, content: userMessage }],
    };
    try {
      const research = await (signal
        ? resolved.messages.stream(groundRequest, { signal })
        : resolved.messages.stream(groundRequest)
      ).finalMessage();
      noteServed(observation, research, groundRequest.model);
      // `new Date()` here rather than a threaded clock: the only thing freshness feeds in
      // this lane is the count, and the inline leg makes no claim that rests on it.
      return readEvidence(new Date(), research.content);
    } catch (err) {
      noteServed(observation, err, groundRequest.model);
      if (stoppedForBudget(budgetSignal, turnSignal)) {
        throw new ActivityUnresolvable('over_budget');
      }
      throw new ActivityUnresolvable('ground_failed', message(err));
    }
  };

  const groundEvidence = async (readPages: boolean): Promise<GroundingEvidence> => {
    const count = Math.max(1, maxSearches);
    // One stream with max_uses N runs the searches one after another. The ones
    // that finished were measured at 16s, 21s and 23s, and the three-search
    // stream at ~89s (the comment on INLINE_SEARCH_MS). Parallel legs keep the
    // same number of searches and the wall is the slowest.
    const parallel = reads === 'parallel' && count > 1;
    const fetchesForLeg = readPages || namesAVenue(query.subject) ? 1 : 0;
    const started = Date.now();
    // Marks `coach_find_search_timing.search_wall_fired`. Does not stop the legs.
    const stopWall = parallel
      ? armSearchWall(() => {
          observation.searchWallFired = true;
        })
      : () => {};
    try {
      const legs: GroundLeg[] = parallel
        ? await Promise.all(
            Array.from({ length: count }, async (_, index) => {
              const at = Date.now();
              try {
                const evidence = await streamGround(
                  readPages,
                  1,
                  fetchesForLeg,
                  legUserMessage(query, index, count),
                );
                return { ms: Date.now() - at, evidence };
              } catch (error) {
                return { ms: Date.now() - at, error };
              }
            }),
          )
        : [
            await (async () => {
              const at = Date.now();
              const evidence = await streamGround(
                readPages,
                maxSearches,
                maxFetches,
                groundUserMessage(query),
              );
              return { ms: Date.now() - at, evidence };
            })(),
          ];
      logSearchReads(
        legs.map((leg) => leg.ms),
        Date.now() - started,
      );
      const grounded = legs.flatMap((leg) =>
        leg.evidence && leg.evidence.searchResults > 0 && leg.evidence.notes !== ''
          ? [leg.evidence]
          : [],
      );
      if (grounded.length > 0) return mergeEvidence(grounded);
      const failure = legs.find((leg) => leg.error !== undefined)?.error;
      if (failure instanceof ActivityUnresolvable) throw failure;
      if (failure !== undefined) {
        throw new ActivityUnresolvable('ground_failed', message(failure));
      }
      const emptyNotes = legs.some((leg) => leg.evidence && leg.evidence.searchResults > 0);
      throw new ActivityUnresolvable('not_grounded', emptyNotes ? 'empty_research' : undefined);
    } finally {
      stopWall();
    }
  };

  const groundAndCompose = async (
    readPages: boolean,
  ): Promise<{ picks: ActivityPick[]; searchResults: number; notes: string }> => {
    // Phase 1 — GROUND. Bounded at MAX_SEARCHES: the provider bills per search, and a cost
    // nobody can see is the one that runs away.
    const evidence = await groundEvidence(readPages);
    if (evidence.searchResults === 0) throw new ActivityUnresolvable('not_grounded');
    // SEARCH RESULTS ARE NOT RESEARCH. A grounding turn can spend its whole token budget on
    // the results themselves and never write the summary — 24 real results and an empty
    // notes string is a shape the corpus actually produced. The result count is satisfied by
    // that and the composer is handed "", which leaves it a choice between inventing a venue
    // and shrugging. Both are the failure this lane exists to end, so an empty research body
    // is the SAME outcome as no results at all: not grounded, retried once, then said
    // honestly. The detail is what separates the two causes in the log (rule #11).
    const researchNotes = evidence.notes;
    if (researchNotes === '') throw new ActivityUnresolvable('not_grounded', 'empty_research');
    if (evidence.pagesRefused > 0 && evidence.pagesRead === 0) {
      // The turn tried to open the venue's pages and was turned away every time, so any gap
      // in what follows is UNREAD rather than unposted. It is not a failure — the snippets
      // still carry real finds and the parent still gets them — but it is the condition the
      // sweep exists to fix, so it is logged rather than lost (rule #11).
      console.error(
        { pagesRefused: evidence.pagesRefused },
        'activity lane: named a venue and opened none of its pages - gaps here are unread',
      );
    }

    // Phase 2 — COMPOSE (blind: the de-identified query and the research, never the message).
    let composed: z.infer<typeof composeSchema>;
    try {
      ({ value: composed } = await forceToolJson({
        client: resolved,
        lane: pickLane(skill.meta.task),
        system: bodies.join('\n\n'),
        systemExtras: extras,
        userMessage: composeUserMessage(query, researchNotes),
        toolName: 'activity_picks',
        toolDescription: 'Return the concrete programs the search actually found.',
        inputJsonSchema: composeJsonSchema,
        schema: composeSchema,
        maxTokens: COMPOSE_MAX_TOKENS,
        ...(signal ? { signal } : {}),
      }));
    } catch (err) {
      if (stoppedForBudget(budgetSignal, turnSignal)) {
        throw new ActivityUnresolvable('over_budget');
      }
      throw new ActivityUnresolvable('compose_failed', message(err));
    }
    const picks = toPicks(composed.picks, evidence.pages, evidence.searchHits ?? []);
    const withUrl = picks.filter((pick) => pick.url).length;
    const searchHits = evidence.searchHits ?? [];
    // VIL-499 · counts only (no URL, no text), so a pick with no link is diagnosable.
    console.info(
      {
        picks: picks.length,
        withUrl,
        pagesWithText: evidence.pages.length,
        searchHits: searchHits.length,
      },
      'activity lane: pick urls',
    );
    if (searchHits.some((hit) => registrationPlatformUrl(hit.url)) && withUrl === 0) {
      console.error(
        { picks: picks.length, withUrl, searchHits: searchHits.length },
        'activity lane: registration page without url',
      );
    }
    return {
      picks,
      searchResults: evidence.searchResults,
      notes: researchNotes,
    };
  };

  let { picks, searchResults, notes } = await groundAndCompose(false);
  if (allowReadPass && needsReadPass(query, { searchResults }, picks)) {
    console.error({ searchResults }, 'activity lane: no picks off snippets - reading pages once');
    ({ picks, notes } = await groundAndCompose(true));
  }
  if (picks.length === 0) {
    throw new ActivityUnresolvable('no_picks', undefined, {
      town: query.town,
      notes: notes.slice(0, EMPTY_SEARCH_NOTES_CAP),
    });
  }
  // The never-a-directory ceiling, enforced after the model rather than asked of it. It
  // TRIMS rather than failing: four good finds is a model being generous, and costing the
  // parent all four over the fourth would be the wrong trade. Logged, because a schema
  // whose maxItems is being ignored is worth knowing about (rule #11 — never a silent cut).
  if (picks.length > MAX_PICKS) {
    console.error(
      { returned: picks.length, kept: MAX_PICKS },
      'activity lane: more picks than the ceiling - trimmed',
    );
    return picks.slice(0, MAX_PICKS);
  }
  return picks;
}

/** The served route, else the model the lane asked for. A label must not fail the search. */
function noteServed(
  observation: ActivitySearchObservation,
  value: unknown,
  requestedModel: string,
): void {
  if (observation.model) return;
  try {
    const served = generationRoute(value, requestedModel);
    if (!served.model) return;
    observation.model = served.model;
    observation.provider = served.provider;
  } catch (err) {
    console.warn(
      { err: err instanceof Error ? err.name : 'unknown' },
      'activity lane: served route unread',
    );
  }
}

/** Starts the 15s mark. The returned function cancels it. Does not abort the search. */
function armSearchWall(onFire: () => void): () => void {
  const timer = setTimeout(onFire, SEARCH_WALL_MS);
  const handle = timer as { unref?: () => void };
  handle.unref?.();
  return () => {
    clearTimeout(timer);
  };
}

function logActivityFailure(err: unknown, attempt: number): void {
  const reason: ActivityFailure | 'unknown' =
    err instanceof ActivityUnresolvable ? err.reason : 'unknown';
  const detail = err instanceof ActivityUnresolvable ? err.detail : message(err);
  console.error({ reason, attempt, detail }, 'activity lane: search could not be completed');
}

/**
 * The production finder.
 *
 * `client` is a RESOLVER for the reason every model stage on this path takes one: the
 * router builds its dependencies for every inbound text, including the ones a
 * deterministic handler answers with no model at all, so a missing key must be an honest
 * `client_unavailable` result rather than a throw at wiring time.
 *
 * ONE RETRY, then an honest failure — the medical lane's shape. A `no_picks` is NOT
 * retried: the search ran and found nothing, and running it again costs the parent
 * latency to be told the same true thing twice.
 *
 * Toronto swim and skate are read from the city's catalogs when the model sets
 * `toronto_program`. A keyword is any other activity the model names. Other
 * towns, and a program of `none`, stay on web search.
 */
const TORONTO_PROGRAMS = ['swim', 'skate', 'both', 'keyword', 'weekend', 'none'] as const;

const torontoProgramSchema = z.object({
  toronto_program: z.enum(TORONTO_PROGRAMS),
  keyword: z.string().nullable().optional().catch(null),
  keywords: z.array(z.string()).optional().catch(undefined),
  days: z.enum(['weekday', 'weekend']).nullable().optional().catch(null),
  level: z.string().nullable().optional().catch(null),
  access: z.enum(['drop_in', 'registered']).nullable().optional().catch(null),
  time: z.enum(FIND_TIME_OF_DAY).nullable().optional().catch(null),
  day: z.enum(FIND_DAY).nullable().optional().catch(null),
});

const torontoProgramJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    toronto_program: {
      type: 'string',
      enum: [...TORONTO_PROGRAMS],
      description:
        'swim: swimming or aquatic programs. skate: drop-in leisure skating or hockey, not a registered class. both: activities in general, not some other specific sport. keyword: a named activity, including a registered skating class or Learn to Skate (music, art, dance, soccer, gymnastics, camp). weekend: this weekend. none: not a program, or you are unsure.',
    },
    keyword: {
      type: ['string', 'null'],
      description:
        'The first ActiveNet word when toronto_program is keyword, or a sport named with a weekend. One to four words, no age and no name. Null for swim, skate, both, and none. May repeat the first of keywords. For a skating class use Learn to Skate.',
    },
    keywords: {
      type: 'array',
      items: { type: 'string' },
      maxItems: 3,
      description:
        'Up to 3 ActiveNet words or synonyms when toronto_program is keyword, or a sport named with a weekend. art, young artist, painting. music, making music. Learn to Skate, Learn to Skate Beginner. No age and no name. Empty for swim, skate, both, and none.',
    },
    days: {
      type: ['string', 'null'],
      enum: ['weekday', 'weekend', null],
      description:
        'weekday when the subject asks for a weekday. weekend when it asks for Saturday or Sunday. Null when no day was named.',
    },
    level: {
      type: ['string', 'null'],
      description:
        'The catalog level the subject named, such as beginner or advanced. Null when no level was named.',
    },
    access: {
      type: ['string', 'null'],
      enum: ['drop_in', 'registered', null],
      description:
        'registered for a class or lesson that needs a registration. drop_in for leisure skate or another drop-in. Null when the subject did not say.',
    },
    time: {
      type: ['string', 'null'],
      enum: [...FIND_TIME_OF_DAY, null],
      description:
        'morning, midday, afternoon, late_afternoon, evening, or after_school when the subject or window names that time of day. Null otherwise.',
    },
    day: {
      type: ['string', 'null'],
      enum: [...FIND_DAY, null],
      description:
        'monday through sunday when the subject or window names one weekday. Null when no single day was named.',
    },
  },
  required: ['toronto_program'],
} as const;

/**
 * The model reads the de-identified subject and names the catalog. The subject
 * is not matched here. A failed read is logged and the lane stays on web search.
 */
async function classifyTorontoProgram(
  client: () => AgentClient,
  query: ActivityQuery,
): Promise<{
  program: TorontoProgram;
  keywords: string[];
  days: 'weekday' | 'weekend' | null;
  level: string | null;
  access: 'drop_in' | 'registered' | null;
  time: FindTimeOfDay | null;
  day: FindDay | null;
}> {
  let resolved: AgentClient;
  try {
    resolved = client();
  } catch (err) {
    throw new ActivityUnresolvable('client_unavailable', message(err));
  }
  const skill = await loadCronSkill('activity-finder-toronto');
  const { value } = await forceToolJson({
    client: resolved,
    lane: pickLane(skill.meta.task),
    system: skill.instructions,
    userMessage: JSON.stringify({
      subject: query.subject,
      town: query.town,
      stage: query.stage,
      ...(query.window ? { window: query.window } : {}),
    }),
    toolName: 'report_toronto_program',
    toolDescription: 'Which City of Toronto catalog this de-identified subject is asking for.',
    inputJsonSchema: torontoProgramJsonSchema,
    schema: torontoProgramSchema,
    maxTokens: 1024,
  });
  const keywords = acceptCatalogKeywords([
    ...(typeof value.keyword === 'string' ? [value.keyword] : []),
    ...(value.keywords ?? []),
  ]);
  const constraints = {
    days: value.days === 'weekday' || value.days === 'weekend' ? value.days : null,
    level: typeof value.level === 'string' && value.level.trim() !== '' ? value.level.trim() : null,
    access: value.access === 'drop_in' || value.access === 'registered' ? value.access : null,
    time: acceptFindTimeOfDay(value.time),
    day: acceptFindDay(value.day),
  };
  if (value.toronto_program === 'keyword' && keywords.length === 0) {
    return { program: 'none', keywords: [], ...constraints };
  }
  if (value.toronto_program !== 'keyword' && value.toronto_program !== 'weekend') {
    return { program: value.toronto_program, keywords: [], ...constraints };
  }
  return { program: value.toronto_program, keywords, ...constraints };
}

export function createActivityFinder(
  client: () => AgentClient,
  deps?: {
    readToronto?: (
      query: ActivityQuery,
      options: { ageMonths?: readonly number[] },
    ) => Promise<TorontoRecRead>;
    /** Catalog transport. Absent uses the city's own endpoints. */
    torontoClient?: TorontoRecClient;
  },
): ActivityFinder {
  return {
    async find(query, options) {
      const observation: ActivitySearchObservation = {
        searchWallFired: false,
        model: null,
        provider: null,
      };
      const usedFind = (
        day?: string | null,
        time?: string | null,
        level?: string | null,
      ): ActivityFindConstraintsUsed | undefined => {
        const window = query.window?.trim() || null;
        const namedDay = options?.day ?? options?.toronto?.day ?? day ?? null;
        const namedTime = options?.timeOfDay ?? options?.toronto?.time ?? time ?? null;
        const namedLevel = options?.level ?? options?.toronto?.level ?? level ?? null;
        if (!window && !namedDay && !namedTime && !namedLevel) return undefined;
        return { window, day: namedDay, time: namedTime, level: namedLevel };
      };
      const withFind = <T extends ActivityFindResult>(
        result: T,
        day?: string | null,
        time?: string | null,
        level?: string | null,
      ): T => {
        const findConstraints = usedFind(day, time, level);
        return findConstraints ? { ...result, findConstraints } : result;
      };
      try {
        if (options?.toronto && isTorontoTown(query.town) && !deps?.readToronto) {
          const read = await readTorontoRec(query, {
            ageMonths: options.ageMonths,
            program: options.toronto.catalog,
            ...(options.toronto.keyword ? { keyword: options.toronto.keyword } : {}),
            ...(options.toronto.keywords && options.toronto.keywords.length > 0
              ? { keywords: options.toronto.keywords }
              : {}),
            ...(options.toronto.days || options.days
              ? { days: options.toronto.days ?? options.days }
              : {}),
            ...(options.toronto.level || options.level
              ? { level: options.toronto.level ?? options.level }
              : {}),
            ...(options.toronto.access ? { access: options.toronto.access } : {}),
            ...(options.toronto.time || options.timeOfDay
              ? { time: options.toronto.time ?? options.timeOfDay }
              : {}),
            ...(options.toronto.avoidMidday === true ? { avoidMidday: true } : {}),
            ...((options.toronto.exclude ?? options.exclude)?.length
              ? { exclude: options.toronto.exclude ?? options.exclude }
              : {}),
            ...(options.toronto.preferCheap === true || options.preferCheap === true
              ? { preferCheap: true }
              : {}),
            ...(options.toronto.shortCommitment === true || options.shortCommitment === true
              ? { shortCommitment: true }
              : {}),
            ...(options.toronto.window || query.window
              ? { window: options.toronto.window ?? query.window }
              : {}),
            ...(options.toronto.day || options.day
              ? { day: options.toronto.day ?? options.day }
              : {}),
            ...(typeof options.toronto.maxPrice === 'number' || typeof options.maxPrice === 'number'
              ? { maxPrice: options.toronto.maxPrice ?? options.maxPrice }
              : {}),
            ...(options.signal ? { signal: options.signal } : {}),
            ...(options.near ? { near: options.near } : {}),
            ...(options.locate ? { locate: options.locate } : {}),
            ...(options.offered && options.offered.length > 0 ? { offered: options.offered } : {}),
            client: deps?.torontoClient,
          });
          if (read.status === 'picks' && read.picks && read.picks.length > 0) {
            return withFind({ found: true, picks: read.picks });
          }
          if (read.status === 'none' || read.status === 'skip') {
            return withFind({ found: false, reason: 'no_picks' });
          }
          return withFind({ found: false, reason: 'ground_failed' });
        }
        if (isTorontoTown(query.town)) {
          let program: TorontoProgram = 'none';
          let keywords: string[] = [];
          let days: 'weekday' | 'weekend' | null = null;
          let level: string | null = null;
          let access: 'drop_in' | 'registered' | null = null;
          let time: FindTimeOfDay | null = null;
          let day: FindDay | null = null;
          if (!deps?.readToronto) {
            try {
              const choice = await classifyTorontoProgram(client, query);
              program = choice.program;
              keywords = choice.keywords;
              days = choice.days;
              level = choice.level;
              access = choice.access;
              time = choice.time;
              day = choice.day;
            } catch (err) {
              if (err instanceof ActivityUnresolvable && err.reason === 'client_unavailable') {
                return { found: false, reason: 'client_unavailable' };
              }
              console.error(
                { reason: 'toronto_program' },
                'activity lane: toronto program not read',
              );
              program = 'none';
            }
          }
          const read = await (deps?.readToronto ?? readTorontoRec)(query, {
            ageMonths: options?.ageMonths,
            ...(deps?.readToronto
              ? {}
              : {
                  program,
                  ...(keywords[0] ? { keyword: keywords[0] } : {}),
                  ...(keywords.length > 0 ? { keywords } : {}),
                  ...(options?.days || days ? { days: options?.days ?? days } : {}),
                  ...(options?.level || level ? { level: options?.level ?? level } : {}),
                  ...(access ? { access } : {}),
                  ...(options?.timeOfDay || time ? { time: options?.timeOfDay ?? time } : {}),
                  ...(options?.exclude && options.exclude.length > 0
                    ? { exclude: options.exclude }
                    : {}),
                  ...(options?.preferCheap === true ? { preferCheap: true } : {}),
                  ...(options?.shortCommitment === true ? { shortCommitment: true } : {}),
                  ...(query.window ? { window: query.window } : {}),
                  ...(options?.day || day ? { day: options?.day ?? day } : {}),
                  ...(typeof options?.maxPrice === 'number' ? { maxPrice: options.maxPrice } : {}),
                  ...(options?.signal ? { signal: options.signal } : {}),
                  ...(options?.near ? { near: options.near } : {}),
                  ...(options?.locate ? { locate: options.locate } : {}),
                  ...(options?.offered && options.offered.length > 0
                    ? { offered: options.offered }
                    : {}),
                  client: deps?.torontoClient,
                }),
          });
          if (read.status === 'picks' && read.picks && read.picks.length > 0) {
            return withFind({ found: true, picks: read.picks }, day, time, level);
          }
          if (read.status === 'none') {
            return withFind({ found: false, reason: 'no_picks' }, day, time, level);
          }
          if (read.status === 'unavailable' && (program === 'keyword' || program === 'weekend')) {
            return withFind({ found: false, reason: 'ground_failed' }, day, time, level);
          }
        }
        const requested = options?.maxSearches ?? MAX_SEARCHES;
        const budgetMs = options?.budgetMs;
        const maxSearches = inlineSearchUses(budgetMs, requested);
        const maxFetches = inlineFetchUses(budgetMs);
        const allowReadPass = budgetMs === undefined || budgetMs >= INLINE_SEARCH_MS * 2;
        const budgetSignal = budgetMs === undefined ? undefined : AbortSignal.timeout(budgetMs);
        const signal = combineSignals(options?.signal, budgetSignal);
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          try {
            return {
              found: true,
              picks: await runActivityOnce(
                client,
                query,
                {
                  maxSearches,
                  maxFetches,
                  allowReadPass,
                  reads: options?.reads === 'parallel' ? 'parallel' : 'serial',
                  signal,
                  budgetSignal,
                  turnSignal: options?.signal,
                },
                observation,
              ),
            };
          } catch (err) {
            if (err instanceof ActivityUnresolvable && err.reason === 'over_budget') {
              console.error(
                { reason: 'over_budget' },
                'activity lane: search stopped so the turn can still answer',
              );
              return { found: false, reason: 'over_budget' };
            }
            if (
              options?.signal?.aborted ||
              (err instanceof Error &&
                (err.name === 'AbortError' || err.name === 'APIUserAbortError'))
            ) {
              return { found: false, reason: 'ground_failed' };
            }
            logActivityFailure(err, attempt);
            if (err instanceof ActivityUnresolvable && err.reason === 'no_picks') {
              return {
                found: false,
                reason: 'no_picks',
                ...(err.searched ? { searched: err.searched } : {}),
              };
            }
            if (attempt === 2) {
              return {
                found: false,
                reason: err instanceof ActivityUnresolvable ? err.reason : 'ground_failed',
              };
            }
          }
        }
        /* c8 ignore next -- the loop always returns; this satisfies the type checker. */
        return { found: false, reason: 'ground_failed' };
      } finally {
        const observe = options?.observe;
        if (observe) {
          try {
            observe(observation);
          } catch (err) {
            console.warn(
              { err: err instanceof Error ? err.name : 'unknown' },
              'activity lane: search observation failed',
            );
          }
        }
      }
    },
  };
}
