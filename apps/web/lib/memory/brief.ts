import { type Database, schema } from '@hale/db';
import { deriveStage } from '@hale/types';
import { type FactReader, factsForContext } from '@hale/worker/memory-context';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { withoutFallenSchoolBreak } from '../care/weekday';
import { readFamilyTimezone } from '../dashboard/trail-query';
import { promptKind, readDisposition, readObservedAt } from './classify-write';
import { CONFIDENCE_FLOOR } from './facts';
import { isExpiredTemporary } from './kinds';
import { isReceiptKey, valueText } from './lexicon';
import { digestWindows } from './period';

/**
 * The memory one-pager injected at the start of an agent turn.
 *
 * It is assembled from live rows at read time, so it cannot lag a correction
 * that `writeFact` already committed. Digests are the only cached section, and
 * they carry an explicit freshness label. A failure returns `unavailable` with
 * an empty body — the turn still runs, and the model is told it does not know.
 *
 * A 1:1 brief includes medical values in full. A group brief keeps only the
 * medical count. Namespaced receipt keys and every teen-attributed fact stay
 * absent. Commitment summaries are absent too: the open-loop ledger's sentence
 * can repeat a thread, and the brief only needs the kind.
 *
 * Saved preference and routine facts are not capped at four lines, and asked
 * preferences stay in the brief even when the character budget would otherwise
 * cut the passing section. SMS has no memory-search tool, so the brief is the
 * memory that turn can use.
 *
 * The `workstreams:` line is those open commitments (kind, topic, due). It is
 * not the job list. Job titles stay off this line so a turn does not say the
 * same thread twice.
 */

export const MEMORY_BRIEF_CHAR_BUDGET = 1800;
const FACT_LINE_LIMIT = 4;
const BRIEF_FACT_LIMIT = 40;
const WORKSTREAM_LIMIT = 4;
const VALUE_CHARS = 72;
const DAY_FRESH_MS = 36 * 60 * 60 * 1000;
const WEEK_FRESH_MS = 8 * 24 * 60 * 60 * 1000;

const AUTONOMY_TOKENS = new Set([
  'autonomy',
  'communication',
  'channel',
  'tone',
  'brevity',
  'texts',
  'sms',
]);

export type MemoryBriefStatus = 'ok' | 'empty' | 'stale' | 'unavailable';
export type DigestFreshness = 'fresh' | 'stale' | 'unavailable';

/** Header the skills tell the model to read. The clock is a trailing `as_of` line, not part of this header. */
export function memoryBriefHeader(input: {
  status: MemoryBriefStatus;
  timeZone: string;
  digest: DigestFreshness;
  factsAsOf: Date | null;
}): string {
  const factsAsOf = input.factsAsOf ? input.factsAsOf.toISOString() : 'none';
  return `memory_brief status=${input.status} tz=${input.timeZone} digest=${input.digest} facts_as_of=${factsAsOf}`;
}

/** Trailing clock line. Kept last so a later turn does not rewrite the brief body. */
export function memoryBriefAsOfLine(now: Date): string {
  return `as_of=${now.toISOString()}`;
}

export interface MemoryBrief {
  status: MemoryBriefStatus;
  text: string;
  asOf: string | null;
  digestFreshness: DigestFreshness;
}

export function unavailableMemoryBrief(): MemoryBrief {
  return { status: 'unavailable', text: '', asOf: null, digestFreshness: 'unavailable' };
}

interface BriefFact {
  /** Row id. Kept off the rendered text; the coach turn audits the ids that landed. */
  id?: string;
  factType: string;
  factKey: string;
  factValue: unknown;
  confidence: number;
  validFrom: Date;
  childId: string | null;
  memoryKind?: string | null;
  memorySource?: string | null;
  expiresAt?: Date | string | null;
  sourceEventId?: string | null;
}

/** Ids of `family_memory_facts` rows whose lines survived into the brief text. */
const renderedFactIdsByBrief = new WeakMap<MemoryBrief, readonly string[]>();

export function renderedFactIdsOf(brief: MemoryBrief): readonly string[] | undefined {
  return renderedFactIdsByBrief.get(brief);
}

export function rememberRenderedFactIds(brief: MemoryBrief, factIds: readonly string[]): void {
  renderedFactIdsByBrief.set(brief, factIds);
}

function factIdsOf(facts: readonly BriefFact[]): string[] {
  return facts.flatMap((fact) => (fact.id ? [fact.id] : []));
}

interface BriefWorkstream {
  kind: string;
  topic: string | null;
  dueAt: Date;
}

interface BriefDigest {
  grain: 'day' | 'week';
  periodStart: string;
  generatedAt: Date;
  line: string;
}

export interface RenderMemoryBriefInput {
  now: Date;
  timeZone: string;
  facts: readonly BriefFact[];
  teenChildIds: ReadonlySet<string>;
  workstreams: readonly BriefWorkstream[];
  dayDigest: BriefDigest | null;
  weekDigest: BriefDigest | null;
  /** The completed local day the digest job would have written. */
  expectedDay: string;
  expectedWeek: string;
  /** 1:1 only. A group brief keeps `medical_on_file` and withholds the values. */
  includeMedicalValues?: boolean;
}

function clip(text: string, max: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1)}…`;
}

function dayLabel(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function displayValue(value: unknown): string {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const bag = value as { summary?: unknown; text?: unknown };
    if (typeof bag.summary === 'string') return bag.summary;
    if (typeof bag.text === 'string') return bag.text;
  }
  return valueText(value);
}

/**
 * Kind, disposition, source, and confidence travel with the value so the model
 * can weigh an identity fact differently from a question or a declined event.
 */
function factLine(fact: BriefFact, clipValue = true): string {
  const kind = promptKind(fact.memoryKind, fact.factValue);
  const disposition = readDisposition(fact.factValue);
  const source = fact.memorySource ?? 'legacy';
  const observed = readObservedAt(fact.factValue);
  const observedLabel = observed ? ` observed=${observed.slice(0, 10)}` : '';
  const value = displayValue(fact.factValue);
  const shown = clipValue ? clip(value, VALUE_CHARS) : value.replace(/\s+/g, ' ').trim();
  return `${fact.factType}:${fact.factKey}=${shown} (kind=${kind} disposition=${disposition} source=${source} confidence=${fact.confidence}${observedLabel} valid_from=${dayLabel(fact.validFrom)})`;
}

function briefBucket(fact: BriefFact): 'passing' | 'obligation' | 'identity' {
  const disposition = readDisposition(fact.factValue);
  if (disposition === 'declined') return 'obligation';
  if (disposition === 'asked' || promptKind(fact.memoryKind, fact.factValue) === 'curiosity') {
    return 'passing';
  }
  if (promptKind(fact.memoryKind, fact.factValue) === 'obligation') return 'obligation';
  return 'identity';
}

function isSavedPreferenceFact(fact: BriefFact): boolean {
  return fact.factType === 'preference' || fact.factType === 'routine';
}

function isAskedSavedPreference(fact: BriefFact): boolean {
  return isSavedPreferenceFact(fact) && readDisposition(fact.factValue) === 'asked';
}

/** Keep every saved preference; other facts in the bucket still stop at four. */
function takeBriefFacts(
  facts: readonly BriefFact[],
  keepAll: (fact: BriefFact) => boolean,
): BriefFact[] {
  const kept: BriefFact[] = [];
  let limited = 0;
  for (const fact of facts) {
    if (keepAll(fact)) {
      kept.push(fact);
      continue;
    }
    if (limited < FACT_LINE_LIMIT) {
      kept.push(fact);
      limited += 1;
    }
  }
  return kept;
}

function fitBriefText(
  header: string,
  sections: readonly { line: string; keep: boolean; factIds: readonly string[] }[],
  asOfLine: string,
): { text: string; kept: readonly { line: string; keep: boolean; factIds: readonly string[] }[] } {
  const budget = MEMORY_BRIEF_CHAR_BUDGET - asOfLine.length - 1;
  const assemble = (lines: readonly string[], truncated: boolean) => {
    const body = truncated ? [...lines, 'truncated=true'] : [...lines];
    return [header, ...body].join('\n');
  };

  let kept = [...sections];
  let text = assemble(
    kept.map((section) => section.line),
    false,
  );
  if (text.length <= budget) return { text: `${text}\n${asOfLine}`, kept };

  for (let i = kept.length - 1; i >= 0; i -= 1) {
    if (
      assemble(
        kept.map((section) => section.line),
        false,
      ).length <= budget
    ) {
      break;
    }
    if (!kept[i]?.keep) kept = kept.filter((_, index) => index !== i);
  }

  const lines = kept.map((section) => section.line);
  const dropped = kept.length < sections.length;
  text = assemble(lines, dropped);
  if (text.length <= budget) return { text: `${text}\n${asOfLine}`, kept };

  // The truncated marker can push a fitted body over the budget. Prefer the
  // unmarked body when that still fits.
  text = assemble(lines, false);
  if (text.length <= budget) return { text: `${text}\n${asOfLine}`, kept };

  // Saved preferences themselves exceed the budget. Keep them whole so SMS
  // recall does not lose a stored preference to the character cap.
  return { text: `${text}\n${asOfLine}`, kept };
}

function digestFreshness(
  digest: BriefDigest | null,
  expectedPeriod: string,
  maxAgeMs: number,
  now: Date,
): DigestFreshness {
  if (!digest) return 'unavailable';
  if (digest.periodStart !== expectedPeriod) return 'stale';
  if (now.getTime() - digest.generatedAt.getTime() > maxAgeMs) return 'stale';
  return 'fresh';
}

export function renderMemoryBrief(input: RenderMemoryBriefInput): MemoryBrief {
  const facts = input.facts.filter((fact) => {
    if (fact.confidence < CONFIDENCE_FLOOR) return false;
    if (fact.childId !== null && input.teenChildIds.has(fact.childId)) return false;
    if (isReceiptKey(fact.factKey) || fact.factKey.includes(':')) return false;
    // VIL-429: a fact read off an event reaches the coach only through `memoryFacts`,
    // which carries where it was seen and leaves it out for a reader who may not hear
    // that. The brief has no reader, so it does not carry the fact at all.
    if (fact.sourceEventId) return false;
    // Decay is a read-time filter. An expired obligation stays stored and leaves
    // the prompt, so a finished one-off does not keep steering.
    if (isExpiredTemporary({ memoryKind: fact.memoryKind, expiresAt: fact.expiresAt }, input.now)) {
      return false;
    }
    return true;
  });

  const passing = takeBriefFacts(
    facts.filter((fact) => briefBucket(fact) === 'passing'),
    isAskedSavedPreference,
  );
  const obligations = facts
    .filter((fact) => briefBucket(fact) === 'obligation')
    .slice(0, FACT_LINE_LIMIT);
  const identity = facts.filter((fact) => briefBucket(fact) === 'identity');

  const autonomy = takeBriefFacts(
    identity.filter((fact) => {
      if (fact.factType === 'voice') return true;
      const key = fact.factKey.toLowerCase();
      for (const token of AUTONOMY_TOKENS) if (key.includes(token)) return true;
      return false;
    }),
    isSavedPreferenceFact,
  );
  const autonomyIds = new Set(autonomy.map((fact) => `${fact.factType}:${fact.factKey}`));
  const preferences = identity
    .filter((fact) => isSavedPreferenceFact(fact))
    .filter((fact) => !autonomyIds.has(`${fact.factType}:${fact.factKey}`));
  const preferenceIds = new Set(preferences.map((fact) => `${fact.factType}:${fact.factKey}`));
  const life = identity
    .filter((fact) => fact.factType === 'logistic' || fact.factType === 'relationship')
    .filter((fact) => !autonomyIds.has(`${fact.factType}:${fact.factKey}`))
    .filter((fact) => !preferenceIds.has(`${fact.factType}:${fact.factKey}`))
    .slice(0, FACT_LINE_LIMIT);
  const medical = identity.filter((fact) => fact.factType === 'medical');
  const medicalOnFile = medical.length;

  const dayFresh = digestFreshness(input.dayDigest, input.expectedDay, DAY_FRESH_MS, input.now);
  const weekFresh = digestFreshness(input.weekDigest, input.expectedWeek, WEEK_FRESH_MS, input.now);
  const parts = [dayFresh, weekFresh];
  const digestFreshnessLabel: DigestFreshness = parts.includes('stale')
    ? 'stale'
    : parts.includes('fresh')
      ? 'fresh'
      : 'unavailable';

  const sections: { line: string; keep: boolean; factIds: readonly string[] }[] = [];
  if (autonomy.length > 0) {
    sections.push({
      line: `autonomy: ${autonomy.map((fact) => factLine(fact)).join('; ')}`,
      keep: autonomy.some(isSavedPreferenceFact),
      factIds: factIdsOf(autonomy),
    });
  }
  if (preferences.length > 0) {
    sections.push({
      line: `preferences: ${preferences.map((fact) => factLine(fact)).join('; ')}`,
      keep: true,
      factIds: factIdsOf(preferences),
    });
  }
  if (life.length > 0)
    sections.push({
      line: `life: ${life.map((fact) => factLine(fact)).join('; ')}`,
      keep: false,
      factIds: factIdsOf(life),
    });
  if (obligations.length > 0) {
    sections.push({
      line: `obligations: ${obligations.map((fact) => factLine(fact)).join('; ')}`,
      keep: false,
      factIds: factIdsOf(obligations),
    });
  }
  if (passing.length > 0) {
    sections.push({
      line: `passing: ${passing.map((fact) => factLine(fact)).join('; ')}`,
      keep: passing.some(isAskedSavedPreference),
      factIds: factIdsOf(passing),
    });
  }
  if (input.workstreams.length > 0) {
    const shown = input.workstreams.slice(0, WORKSTREAM_LIMIT);
    sections.push({
      line: `workstreams: ${shown
        .map((row) => `${row.kind}${row.topic ? `/${row.topic}` : ''} due=${dayLabel(row.dueAt)}`)
        .join('; ')}`,
      keep: false,
      factIds: [],
    });
  }
  if (input.dayDigest && dayFresh !== 'unavailable') {
    sections.push({
      line: `recency_day (${dayFresh}): ${input.dayDigest.line}`,
      keep: false,
      factIds: [],
    });
  }
  if (input.weekDigest && weekFresh !== 'unavailable') {
    sections.push({
      line: `recency_week (${weekFresh}): ${input.weekDigest.line}`,
      keep: false,
      factIds: [],
    });
  }
  if (input.includeMedicalValues === true && medical.length > 0) {
    sections.push({
      line: `medical: ${medical.map((fact) => factLine(fact, false)).join('; ')}`,
      keep: true,
      factIds: factIdsOf(medical),
    });
  } else if (medicalOnFile > 0) {
    sections.push({ line: `medical_on_file=${medicalOnFile}`, keep: false, factIds: [] });
  }

  const newest = facts.reduce<Date | null>((max, fact) => {
    if (!max || fact.validFrom > max) return fact.validFrom;
    return max;
  }, null);
  const status: MemoryBriefStatus =
    sections.length === 0 ? 'empty' : digestFreshnessLabel === 'stale' ? 'stale' : 'ok';

  const header = memoryBriefHeader({
    status,
    timeZone: input.timeZone,
    digest: digestFreshnessLabel,
    factsAsOf: newest,
  });
  const asOfLine = memoryBriefAsOfLine(input.now);
  const fitted = fitBriefText(header, sections, asOfLine);
  const brief: MemoryBrief = {
    status,
    text: fitted.text,
    asOf: input.now.toISOString(),
    digestFreshness: digestFreshnessLabel,
  };
  rememberRenderedFactIds(
    brief,
    fitted.kept.flatMap((section) => section.factIds),
  );
  return brief;
}

function digestLineOf(summary: unknown): string | null {
  if (!summary || typeof summary !== 'object') return null;
  const line = (summary as { line?: unknown }).line;
  return typeof line === 'string' ? line : null;
}

export async function assembleMemoryBrief(
  database: Database,
  familyId: string,
  reader: FactReader,
  now: Date = new Date(),
): Promise<MemoryBrief> {
  try {
    const timeZone = await readFamilyTimezone(database, familyId);
    const windows = digestWindows(now, timeZone);
    const [childRows, factRows, workstreamRows, dayRows, weekRows] = await Promise.all([
      database
        .select({ id: schema.children.id, dateOfBirth: schema.children.dateOfBirth })
        .from(schema.children)
        .where(eq(schema.children.familyId, familyId)),
      factsForContext(database, familyId, { now, reader, limit: BRIEF_FACT_LIMIT }),
      database
        .select({
          kind: schema.agentCommitments.commitmentKind,
          topic: schema.agentCommitments.topic,
          dueAt: schema.agentCommitments.dueAt,
        })
        .from(schema.agentCommitments)
        .where(
          and(
            eq(schema.agentCommitments.familyId, familyId),
            isNull(schema.agentCommitments.fulfilledAt),
            isNull(schema.agentCommitments.cancelledAt),
          ),
        )
        .orderBy(schema.agentCommitments.dueAt)
        .limit(WORKSTREAM_LIMIT),
      database
        .select({
          periodStart: schema.familyMemoryDigests.periodStart,
          generatedAt: schema.familyMemoryDigests.generatedAt,
          summary: schema.familyMemoryDigests.summary,
        })
        .from(schema.familyMemoryDigests)
        .where(
          and(
            eq(schema.familyMemoryDigests.familyId, familyId),
            eq(schema.familyMemoryDigests.grain, 'day'),
          ),
        )
        .orderBy(desc(schema.familyMemoryDigests.periodStart))
        .limit(1),
      database
        .select({
          periodStart: schema.familyMemoryDigests.periodStart,
          generatedAt: schema.familyMemoryDigests.generatedAt,
          summary: schema.familyMemoryDigests.summary,
        })
        .from(schema.familyMemoryDigests)
        .where(
          and(
            eq(schema.familyMemoryDigests.familyId, familyId),
            eq(schema.familyMemoryDigests.grain, 'week'),
          ),
        )
        .orderBy(desc(schema.familyMemoryDigests.periodStart))
        .limit(1),
    ]);

    const teenChildIds = new Set(
      childRows
        .filter((row) => deriveStage(row.dateOfBirth, now) === 'teenager')
        .map((row) => row.id),
    );

    const toDigest = (
      grain: 'day' | 'week',
      row: { periodStart: string; generatedAt: Date; summary: unknown } | undefined,
    ): BriefDigest | null => {
      if (!row) return null;
      const line = digestLineOf(row.summary);
      if (!line) return null;
      return { grain, periodStart: row.periodStart, generatedAt: row.generatedAt, line };
    };

    const brief = renderMemoryBrief({
      now,
      timeZone,
      facts: await withoutFallenSchoolBreak(database, factRows),
      teenChildIds,
      workstreams: workstreamRows.map((row) => ({
        kind: row.kind,
        topic: row.topic,
        dueAt: row.dueAt,
      })),
      dayDigest: toDigest('day', dayRows[0]),
      weekDigest: toDigest('week', weekRows[0]),
      expectedDay: windows.day.periodStart,
      expectedWeek: windows.week.periodStart,
      includeMedicalValues: reader !== 'every_adult',
    });
    return brief;
  } catch {
    const brief = unavailableMemoryBrief();
    rememberRenderedFactIds(brief, []);
    return brief;
  }
}
