import { type Database, QueryTimeoutError, schema } from '@hale/db';
import {
  type CompanionView,
  FAMILY_STAGES,
  type FamilyStage,
  ageInMonths,
  companionForChild,
  deriveStage,
  familyCountryOf,
} from '@hale/types';
import { labelDay, readerTimeZone } from '@hale/worker/fact-sources';
import {
  type FactReader,
  type RecordCorrections,
  correctedAgeMonths,
  episodesForContext,
  factsForContext,
  recordCorrections,
} from '@hale/worker/memory-context';
import { and, eq } from 'drizzle-orm';
import { withoutFallenSchoolBreak } from '../care/weekday';
import type { HouseholdGroupFact } from '../channel/intake/household-group';
import { readPlaceRow } from '../channel/off-domain/place';
import { townFromStoredArea } from '../channel/town-from-area';
import {
  type MemoryBrief,
  assembleMemoryBrief,
  rememberRenderedFactIds,
  renderedFactIdsOf,
  unavailableMemoryBrief,
} from '../memory/brief';
import { activeWorkstreamBlock } from '../memory/workstreams';
import type { TranscriptMessage } from './conversation';

/**
 * Builds the family-scoped context the Ask Hale agent reasons over. Everything
 * here is the CALLER's family only (rule #1 — never another family's data).
 *
 * Teen redaction (rule #1 / #5) is structural, not cosmetic: a 13+ child
 * (stage === 'teenager') is surfaced to the agent as stage + a redacted marker
 * only — no name, no DOB-derived detail. Raw teen detail is ABSENT from the
 * context the model sees, not merely filtered downstream. Non-teen children carry
 * their name + age so the agent can ground per-child. The `get_child_profile`
 * tool re-checks this at the tool boundary via the child-content guard, so a
 * model that asks for a teen's profile is refused there too.
 *
 * The memory slice (currently-valid facts + recent episodes) gives the agent its
 * longitudinal recall; the running transcript gives it the multi-turn thread. Both
 * come from the shared read (`@hale/worker/memory-context`), which leaves out every
 * row about a 13+ child before the slice reaches the model (rule #1).
 */

const RECENT_EPISODE_LIMIT = 10;
const RELEVANT_FACT_LIMIT = 30;

/**
 * Newest turns of the thread the agent sees verbatim; everything older compacts.
 *
 * Forty, i.e. twenty exchanges, because the unit a parent thinks in is "this week's
 * texting", not "this afternoon's". At twenty the founder's own 117-message thread
 * kept under two days: a bare-noun follow-up about a gym Hale had named on Tuesday
 * resolved against nothing on Thursday, while the text was still on their phone
 * (2026-08-22 forensics). The cost is input tokens on a lane whose budget is steps
 * and output, not input — see the token note on {@link compactTranscript}.
 */
const TRANSCRIPT_VERBATIM_TURNS = 40;
/** How much of one compacted turn survives as an excerpt, in characters. */
const COMPACTED_EXCERPT_CHARS = 120;
/** Ceiling on the excerpt list inside the digest, in characters (~400 tokens). */
const COMPACTED_EXCERPTS_MAX_CHARS = 1_600;

const EXCERPT_SEPARATOR = ' | ';

/** A child as the agent sees it — teen detail redacted to stage only (rule #1). */
export interface ChildContext {
  id: string;
  stage: FamilyStage;
  /** Null for a teenager — name is withheld (rule #1). */
  name: string | null;
  /** Null for a teenager — age detail is withheld (rule #1). */
  ageMonths: number | null;
  /** True when this child is 13+ and their detail is intentionally withheld. */
  teenRedacted: boolean;
}

/**
 * The child the conversation is currently focused on (the per-child chip). For a
 * non-teen child this carries the deterministic companion view (stage guidance +
 * milestones around now) so the agent grounds its answer on THAT child's stage.
 * For a teenager it carries stage only — name, age, and milestone detail are
 * withheld (rule #1), exactly as ChildContext redacts.
 */
export interface FocusedChildContext {
  id: string;
  stage: FamilyStage;
  /** Null for a teenager (rule #1). */
  name: string | null;
  /** Null for a teenager (rule #1). */
  ageMonths: number | null;
  teenRedacted: boolean;
  /** Deterministic stage view for grounding — null for a teenager (rule #1). */
  companion: CompanionView | null;
}

export interface MemoryFactContext {
  childId: string | null;
  factType: string;
  factKey: string;
  factValue: unknown;
  confidence: number;
  /**
   * VIL-429 · where Hale saw a fact it took from Gmail or Calendar: the email's sender
   * and the day it arrived, or the event's title and its day (`YYYY-MM-DD`). Present
   * only on such a fact, so every other context keeps its bytes.
   */
  seenIn?: { email: { from: string; on: string } } | { calendar: { title: string; on: string } };
}

export interface MemoryEpisodeContext {
  childId: string | null;
  occurredAt: string;
  episodeType: string;
  summary: string;
}

/** Collapse whitespace and clip to `max` characters, marking the cut. */
function clip(text: string, max: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1)}…`;
}

/**
 * Bound the thread the agent reasons over: the newest {@link TRANSCRIPT_VERBATIM_TURNS}
 * turns survive verbatim, everything older collapses into one digest.
 *
 * Deterministic on purpose — no model call on a turn a parent is waiting on, and a
 * digest that can't hallucinate a conversation that didn't happen.
 *
 * BOTH SIDES SURVIVE, attributed. The digest used to keep the parent's messages only,
 * on the theory that the durable parts of Hale's replies are already rows elsewhere
 * (facts, episodes, the open-loops ledger). They are not: a fact Hale STATED — a
 * time, a price, a venue's name — is a fact the parent can ask it to repeat, and in
 * the founder's thread 52 of 63 assistant turns fell out of the window leaving no
 * trace at all, so "what time did you say again?" was unanswerable by construction
 * (2026-08-22 forensics). Excerpts are labelled `Parent:` / `Hale:` because an
 * unattributed list is worse than none — it lets the model read its own answer back
 * as something the parent asserted.
 *
 * The digest is itself capped, and every loss is NAMED: how many turns went, how
 * many excerpts didn't fit, and that what remains is partial. A silently shortened
 * thread reads to the model as the whole conversation, which is how a coach ends up
 * confidently contradicting something the parent said last month.
 */
function compactTranscript(transcript: readonly TranscriptMessage[]): {
  transcript: TranscriptMessage[];
  transcriptSummary: string | null;
} {
  if (transcript.length <= TRANSCRIPT_VERBATIM_TURNS) {
    return { transcript: [...transcript], transcriptSummary: null };
  }

  const cut = transcript.length - TRANSCRIPT_VERBATIM_TURNS;
  const older = transcript.slice(0, cut);

  // Newest-first, so the excerpts that survive the budget are the ones nearest now.
  const excerpts: string[] = [];
  let budget = COMPACTED_EXCERPTS_MAX_CHARS;
  for (let i = older.length - 1; i >= 0; i -= 1) {
    const turn = older[i];
    if (!turn) continue;
    const speaker =
      turn.role === 'assistant' ? 'Hale' : turn.role === 'user' ? 'Parent' : 'External';
    const excerpt = `${speaker}: "${clip(turn.content, COMPACTED_EXCERPT_CHARS)}"`;
    if (excerpt.length + EXCERPT_SEPARATOR.length > budget) break;
    budget -= excerpt.length + EXCERPT_SEPARATOR.length;
    excerpts.push(excerpt);
  }
  excerpts.reverse();
  const omitted = older.length - excerpts.length;

  const parts = [`${cut} earlier turns of this conversation are not shown.`];
  if (excerpts.length > 0) {
    parts.push(`What was said in that span, oldest first: ${excerpts.join(EXCERPT_SEPARATOR)}.`);
  }
  if (omitted > 0) {
    parts.push(`${omitted} older messages are omitted from this digest.`);
  }
  parts.push(
    'This is a partial record of the thread — do not treat it as complete, and ask rather than assume if an earlier detail matters.',
  );

  return { transcript: transcript.slice(cut), transcriptSummary: parts.join(' ') };
}

/**
 * The Hale note a reply is grounding on — the ALREADY-REDACTED mobile view of a
 * Messages note (eyebrow/body/when), the same fields the app renders. Structured,
 * not prose: it rides the JSON-serialized context the harness already stringifies
 * into the prompt, so it seeds the note's content with ZERO new prompt strings
 * (rule #2). Never carries raw teen content — a redacted note never opens a thread,
 * and the app only ever holds the server-redacted view (rule #1). Null for the
 * general Ask Hale thread.
 */
export interface SourceNoteContext {
  eyebrow: string;
  body: string;
  when: string;
}

export interface AgentContext {
  /** The signed-in parent's display name, when known. */
  parentName: string | null;
  /** Coarse location only — never a precise address (rule #1). */
  location: { city: string | null; province: string | null; country: string | null };
  planTier: schema.Family['planTier'];
  children: ChildContext[];
  /** Which child the parent has focused this turn on, or null for the whole family. */
  focusedChild: FocusedChildContext | null;
  /** Distinct stages the family spans, childhood-ordered. */
  stages: FamilyStage[];
  memoryFacts: MemoryFactContext[];
  recentEpisodes: MemoryEpisodeContext[];
  /**
   * Compact one-pager for this turn. `unavailable` means the assembler failed
   * and `text` is empty — the turn continues without invented memory.
   */
  memoryBrief: MemoryBrief;
  /** The most recent turns of THIS conversation, verbatim and bounded. */
  transcript: TranscriptMessage[];
  /** A digest of the turns compaction dropped, or null when the whole thread fits. */
  transcriptSummary: string | null;
  /** The parent's current question. */
  question: string;
  /** Optional UI intent chip the parent tapped (e.g. "find a daycare near me"). */
  intent: string | null;
  /** The Hale note this reply is grounding on, or null for the general thread. */
  sourceNote: SourceNoteContext | null;
  /**
   * VIL-566 — they said yes to a group with the other parent: `claimed` once Hale is in
   * it, `pending` until then. Absent when they never said yes, so that turn's prompt
   * bytes are unchanged. Set by the channel coach's production `loadContext`.
   */
  householdGroup?: HouseholdGroupFact;
  /**
   * VIL-759 — how the other parent gets in. Null: no way is open. Absent when not in play
   * (linq/coparent-invite.ts `coparentJoinForCoach`). Set with `householdGroup`.
   */
  coparentJoin?: { how: string } | null;
  /**
   * Loaders that threw. Absent when every read landed, so a healthy turn's
   * prompt bytes stay the same. A name here is data for the model, not a
   * sentence: the reply is still written by the model.
   */
  unread?: readonly string[];
}

function toChildContext(
  row: { id: string; name: string | null; dateOfBirth: string },
  now: Date,
): ChildContext {
  const stage = deriveStage(row.dateOfBirth, now);
  if (stage === 'teenager') {
    return { id: row.id, stage, name: null, ageMonths: null, teenRedacted: true };
  }
  return {
    id: row.id,
    stage,
    name: row.name,
    ageMonths: ageInMonths(row.dateOfBirth, now),
    teenRedacted: false,
  };
}

export interface LoadAgentContextInput {
  familyId: string;
  question: string;
  intent: string | null;
  /** The child the parent has focused on (the per-child chip), or null for the family. */
  focusedChildId: string | null;
  transcript: TranscriptMessage[];
  /** The Hale note this reply grounds on (redacted app view), or null. */
  sourceNote: SourceNoteContext | null;
  /**
   * The parent this context is read for. A fact from a mailbox says where it came from
   * only to the adult whose mailbox it was; absent, no mailbox is theirs.
   */
  readerUserId?: string;
  /**
   * The turn is in the family group (VIL-599). Every adult hears it, so it carries only
   * what every adult may hear: nothing one adult said in their own 1:1.
   */
  inGroup?: boolean;
}

/**
 * Builds the focused-child slice from the family's own child rows. A teenager is
 * reduced to stage only (rule #1) — name, age, and companion detail are withheld.
 * A focus id that doesn't name one of THIS family's children resolves to null (no
 * cross-family leak), so the conversation falls back to the whole-family scope.
 */
function toFocusedChild(
  focusedChildId: string,
  childRows: ReadonlyArray<{ id: string; name: string | null; dateOfBirth: string }>,
  storedCountry: string | null,
  now: Date,
): FocusedChildContext | null {
  const row = childRows.find((c) => c.id === focusedChildId);
  if (!row) return null;
  const stage = deriveStage(row.dateOfBirth, now);
  if (stage === 'teenager') {
    return { id: row.id, stage, name: null, ageMonths: null, teenRedacted: true, companion: null };
  }
  return {
    id: row.id,
    stage,
    name: row.name,
    ageMonths: ageInMonths(row.dateOfBirth, now),
    teenRedacted: false,
    companion: companionForChild(
      { dateOfBirth: row.dateOfBirth, name: row.name, country: familyCountryOf(storedCountry) },
      now,
    ),
  };
}

function readAborted(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'DeadlineError');
}

function logContextReadFailed(loader: string, err: unknown): void {
  const timeout = err instanceof QueryTimeoutError ? err : null;
  console.error(
    {
      loader,
      fault: err instanceof Error ? err.name : typeof err,
      ...(timeout
        ? {
            phase: timeout.phase,
            poolMax: timeout.poolMax,
            waiting: timeout.waiting,
            running: timeout.running,
            elapsedMs: timeout.elapsedMs,
          }
        : {}),
    },
    'coach: context read failed',
  );
}

async function readSlice<T>(
  loader: string,
  read: () => Promise<T>,
  fallback: T,
  unread: string[],
): Promise<T> {
  try {
    return await read();
  } catch (err) {
    if (readAborted(err)) throw err;
    unread.push(loader);
    logContextReadFailed(loader, err);
    return fallback;
  }
}

const EMPTY_PLACE = {
  country: null as string | null,
  province: null as string | null,
  city: null as string | null,
  postalCode: null as string | null,
  areaCoarse: null as string | null,
};

const EMPTY_CORRECTIONS: RecordCorrections = { place: null, age: new Map() };

/**
 * The family row did not load. `planTier` is a placeholder the model must not
 * treat as the family's plan: `unread` is what says the read failed. The
 * question and the transcript are still here, so the turn can draft.
 */
export function agentContextUnread(
  input: Pick<LoadAgentContextInput, 'question' | 'intent' | 'transcript' | 'sourceNote'>,
  unread: readonly string[],
): AgentContext {
  const thread = compactTranscript(input.transcript);
  return {
    parentName: null,
    location: { city: null, province: null, country: null },
    planTier: 'free',
    children: [],
    focusedChild: null,
    stages: [],
    memoryFacts: [],
    memoryBrief: unavailableMemoryBrief(),
    recentEpisodes: [],
    transcript: thread.transcript,
    transcriptSummary: thread.transcriptSummary,
    question: input.question,
    intent: input.intent,
    sourceNote: input.sourceNote,
    unread: [...unread],
  };
}

/**
 * Assembles the agent context for a family in one place. Reads only the caller's
 * family (every query is keyed on familyId). Teen children are reduced to stage
 * at the mapper, so their raw detail never enters the assembled context.
 *
 * A thrown read is left out and named on `unread`. It does not fail the turn.
 * A query that succeeds and finds no family row still throws: that is a missing
 * row, not a timed-out read.
 */
export async function loadAgentContext(
  input: LoadAgentContextInput,
  database: Database,
  now: Date = new Date(),
): Promise<AgentContext> {
  // Five independent reads, all keyed on familyId alone — issued together rather
  // than as sequential round trips. Only the fact select genuinely depends on
  // an earlier one (it narrows to the RESOLVED focused child), so it stays behind.
  const unread: string[] = [];
  const [familyRows, place, corrections, parentRows, childRows, episodeRows] = await Promise.all([
    readSlice(
      'family',
      () =>
        database
          .select({ planTier: schema.families.planTier, country: schema.families.country })
          .from(schema.families)
          .where(eq(schema.families.id, input.familyId))
          .limit(1),
      null,
      unread,
    ),
    // The row the find searches from (activity/place.ts), so the coach names the town
    // the find looked in: the active saved area, else the home row.
    readSlice('place', () => readPlaceRow(database, input.familyId, now), EMPTY_PLACE, unread),
    readSlice(
      'corrections',
      () => recordCorrections(database, input.familyId, now),
      EMPTY_CORRECTIONS,
      unread,
    ),
    readSlice(
      'parent',
      () =>
        database
          .select({ name: schema.users.name })
          .from(schema.familyMembers)
          .innerJoin(schema.users, eq(schema.familyMembers.userId, schema.users.id))
          .where(
            and(
              eq(schema.familyMembers.familyId, input.familyId),
              eq(schema.familyMembers.role, 'primary_parent'),
            ),
          )
          .limit(1),
      [],
      unread,
    ),
    readSlice(
      'children',
      () =>
        database
          .select({
            id: schema.children.id,
            name: schema.children.name,
            dateOfBirth: schema.children.dateOfBirth,
          })
          .from(schema.children)
          .where(eq(schema.children.familyId, input.familyId)),
      [],
      unread,
    ),
    readSlice(
      'episodes',
      () => episodesForContext(database, input.familyId, { now, limit: RECENT_EPISODE_LIMIT }),
      [],
      unread,
    ),
  ]);

  // null is a thrown read. An empty array is a query that ran and found nothing.
  if (familyRows === null) return agentContextUnread(input, unread);
  const family = familyRows[0];
  if (!family) {
    throw new Error(`loadAgentContext: no family row for ${input.familyId}`);
  }

  const children = childRows.map((row) =>
    withCorrectedAge(toChildContext(row, now), corrections, now),
  );
  const presentStages = new Set(children.map((c) => c.stage));
  const stages = FAMILY_STAGES.filter((s) => presentStages.has(s));

  const focused = input.focusedChildId
    ? toFocusedChild(input.focusedChildId, childRows, family.country, now)
    : null;
  const focusedChild = focused ? withCorrectedAge(focused, corrections, now) : null;

  const thread = compactTranscript(input.transcript);

  // Narrowed to the focused child, family-wide facts included: "where do we live"
  // belongs in a conversation about Ella. Keyed on the RESOLVED child (never the raw
  // input) so an id that names nobody in this family falls back to the whole family.
  const reader: FactReader =
    input.readerUserId && input.inGroup !== true ? { adult: input.readerUserId } : 'every_adult';
  const [factRows, readerZone] = await Promise.all([
    readSlice(
      'memory_facts',
      () =>
        factsForContext(database, input.familyId, {
          now,
          reader,
          limit: RELEVANT_FACT_LIMIT,
          scope: focusedChild ? { focusedChildId: focusedChild.id } : undefined,
        }).then((rows) => withoutFallenSchoolBreak(database, rows)),
      [],
      unread,
    ),
    // A failed read uses the same zone as no reader. `unread` is what says it failed.
    readSlice('reader_timezone', () => readerTimeZone(database, input.readerUserId), 'UTC', unread),
  ]);

  const memoryBrief = await readSlice(
    'memory_brief',
    () =>
      assembleMemoryBrief(database, input.familyId, reader, now).then((brief) =>
        activeWorkstreamBlock(database, input.familyId, now).then((block) => {
          const withJobs = briefWithActiveWorkstreams(brief, block);
          // The workstream rewrite copies the brief onto a new object. The ids stay
          // with that object so the coach turn can audit the same rows the text named.
          rememberRenderedFactIds(withJobs, renderedFactIdsOf(brief) ?? []);
          return withJobs;
        }),
      ),
    unavailableMemoryBrief(),
    unread,
  );

  return {
    parentName: parentRows[0]?.name ?? null,
    // The postal code is the current home, read in the find's order (postal code, then
    // coarse area). A stored city loses when the code names one town, even if the city
    // column still names an older one.
    location: {
      city: townFromStoredArea(place.postalCode || place.areaCoarse) ?? place.city,
      province: place.province,
      country: place.country,
    },
    planTier: family.planTier,
    children,
    focusedChild,
    stages,
    memoryFacts: factRows.flatMap((r): MemoryFactContext[] => {
      const fact = {
        childId: r.childId,
        factType: r.factType,
        factKey: r.factKey,
        factValue: r.factValue,
        confidence: r.confidence,
      };
      // The shared read already left out a connector fact this reader may not hear the
      // source of, so every one that is here says where it came from.
      if (!r.seenIn) return [fact];
      const on = labelDay(r.seenIn.on, readerZone);
      return [
        {
          ...fact,
          seenIn:
            r.seenIn.kind === 'email'
              ? { email: { from: r.seenIn.from, on } }
              : { calendar: { title: r.seenIn.title, on } },
        },
      ];
    }),
    memoryBrief,
    recentEpisodes: episodeRows.map((r) => ({
      childId: r.childId,
      occurredAt: r.occurredAt.toISOString(),
      episodeType: r.episodeType,
      summary: r.summary,
    })),
    transcript: thread.transcript,
    transcriptSummary: thread.transcriptSummary,
    question: input.question,
    intent: input.intent,
    sourceNote: input.sourceNote,
    ...(unread.length > 0 ? { unread } : {}),
  };
}

/**
 * The parent's age correction, said after the date of birth was last written, stands in
 * for the age the date of birth gives (VIL-519). In words, the age is left unknown and the
 * correction rides in `memoryFacts`. The stage stays the date of birth's: the teen gate
 * reads nothing else (rule #1).
 */
function withCorrectedAge<
  T extends { id: string; ageMonths: number | null; teenRedacted?: boolean },
>(child: T, corrections: RecordCorrections, now: Date): T {
  const fact = corrections.age.get(child.id);
  if (!fact || child.teenRedacted) return child;
  return { ...child, ageMonths: correctedAgeMonths(fact, now) };
}

/**
 * Job titles ride the brief the skills already tell the model to read.
 * A null block (flag off) leaves the brief untouched, so a flag-off turn
 * does not grow a line and does not add a second context field.
 * An empty brief becomes `ok` once it carries this block: the skills treat
 * `empty` as "you do not know", which would hide a job that is actually there.
 */
function briefWithActiveWorkstreams(brief: MemoryBrief, block: string | null): MemoryBrief {
  if (block === null) return brief;
  const status = brief.status === 'empty' ? 'ok' : brief.status;
  const base =
    status !== brief.status && brief.text.startsWith('memory_brief status=empty')
      ? `memory_brief status=ok${brief.text.slice('memory_brief status=empty'.length)}`
      : brief.text;
  const clockAt = base.lastIndexOf('\nas_of=');
  const body = clockAt === -1 ? base : base.slice(0, clockAt);
  const clock = clockAt === -1 ? '' : base.slice(clockAt);
  const withBlock = body.length === 0 ? block : `${body}\n${block}`;
  return {
    ...brief,
    text: `${withBlock}${clock}`,
    status,
  };
}

export const _internal = {
  toChildContext,
  toFocusedChild,
  compactTranscript,
  TRANSCRIPT_VERBATIM_TURNS,
};
