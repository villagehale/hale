import type Anthropic from '@anthropic-ai/sdk';
import { type AgentClient, pickLane } from '@hale/agent';
import { type Database, householdFamilyEvent, schema } from '@hale/db';
import { ageInMonths, deriveStage } from '@hale/types';
import { and, desc, eq, gt, lt, or } from 'drizzle-orm';
import { z } from 'zod';
import type { ReplyLanguage } from '~/lib/channel/language';
import { loadCronSkill } from '~/lib/cron/skill';
import { DEFAULT_TIMEZONE } from '~/lib/format/datetime';
import { budgetedAnthropic } from '~/lib/pipeline/client';
import { forceToolJson } from '~/lib/pipeline/structured';
import { formatOffsetIso, resolveCheckBackAt, workstreamLanguage } from './workstream-time';
import {
  type WorkstreamApplyResult,
  type WorkstreamOp,
  applyWorkstreamOps,
  haleActionNextStep,
  listOpenWorkstreams,
  workstreamsEnabled,
} from './workstreams';

/**
 * VIL-419 — one structured extraction after a reply turn.
 *
 * The skill is loaded by name. The model returns ops. Code stores them.
 * Nothing here matches the parent's words. A failure is named and stores
 * nothing, so a bad extraction cannot invent a thread.
 *
 * The whole call, including the write, stays behind WORKSTREAMS_ENABLED.
 * Exactly `true`. Anything else returns before a read or a model call.
 *
 * The client is pinned to Gemini with failover off. A Gemini failure or
 * timeout retries Gemini once. A second miss stores nothing, logs the
 * reason, and leaves the parent turn alone. Bedrock is not a provider
 * for this extractor.
 */

/** The request shape, exported for the workstream-extract eval so it cannot drift. */
export const WORKSTREAM_TOOL_NAME = 'record_workstreams';
export const WORKSTREAM_TOOL_DESCRIPTION =
  'Open, update, close, or drop workstreams from this one turn.';
export const WORKSTREAM_MAX_TOKENS = 2048;
export const WORKSTREAM_EXTRACT_MODEL = 'gemini-4-hydrogen';
export const WORKSTREAM_EXTRACT_TIMEOUT_MS = 20_000;
const WORKSTREAM_EXTRACT_ATTEMPTS = 2;
const EVENT_WINDOW_PAST_MS = 30 * 24 * 60 * 60 * 1000;
const EVENT_WINDOW_FUTURE_MS = 90 * 24 * 60 * 60 * 1000;
const EVENT_LIMIT = 8;

/**
 * Route env for the workstream extract. Always Gemini 4 Hydrogen. A
 * process-wide `MODEL_ROUTE_*` cannot move this client onto Bedrock.
 */
export function workstreamExtractEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  return {
    ...base,
    MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: `gemini:${WORKSTREAM_EXTRACT_MODEL}`,
  };
}

/**
 * Gemini client for the extract, or null when the Gemini key is absent.
 * Failover is off, so a miss cannot continue on Bedrock (rule #11).
 */
export function workstreamExtractClient(): AgentClient | null {
  const env = workstreamExtractEnv();
  if (!env.GEMINI_API_KEY) return null;
  return budgetedAnthropic(
    { timeout: WORKSTREAM_EXTRACT_TIMEOUT_MS, maxRetries: 0 },
    {
      stage: 'memory_infer',
      taskClass: 'background_classify_extract',
      env,
      failover: false,
    },
  );
}

const STATUSES = [
  'open',
  'waiting_on_parent',
  'waiting_on_third_party',
  'scheduled',
  'done',
  'dropped',
] as const;

const opSchema = z.object({
  action: z.enum(['none', 'open', 'update', 'close', 'drop']).default('none'),
  id: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  status: z.enum(STATUSES).nullable().optional(),
  nextStep: z.string().nullable().optional(),
  checkBackAt: z.string().nullable().optional(),
  expiresAt: z.string().nullable().optional(),
  childIds: z.array(z.string()).optional().default([]),
  eventIds: z.array(z.string()).optional().default([]),
  activityRefs: z.array(z.string()).optional().default([]),
  declined: z.boolean().optional().default(false),
});

export const workstreamExtractionSchema = z.object({
  ops: z.array(opSchema).max(4).default([]),
});

export const workstreamToolJsonSchema = {
  type: 'object',
  properties: {
    ops: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['none', 'open', 'update', 'close', 'drop'] },
          id: { type: ['string', 'null'] },
          title: { type: ['string', 'null'] },
          status: { type: ['string', 'null'], enum: [...STATUSES, null] },
          nextStep: { type: ['string', 'null'] },
          checkBackAt: { type: ['string', 'null'] },
          expiresAt: { type: ['string', 'null'] },
          childIds: { type: 'array', items: { type: 'string' } },
          eventIds: { type: 'array', items: { type: 'string' } },
          activityRefs: { type: 'array', items: { type: 'string' } },
          declined: { type: 'boolean' },
        },
        required: ['action'],
      },
    },
  },
  required: ['ops'],
} as const;

export type WorkstreamExtractResult =
  | { applied: WorkstreamApplyResult[]; skipped?: undefined }
  | {
      applied: [];
      skipped: 'empty_turn' | 'flag_off' | 'extract_failed' | 'not_configured' | 'already_applied';
    };

function toOp(value: z.infer<typeof opSchema>): WorkstreamOp {
  return {
    action: value.action,
    id: value.id,
    title: value.title,
    status: value.status,
    nextStep: value.nextStep,
    checkBackAt: value.checkBackAt,
    expiresAt: value.expiresAt,
    childIds: value.childIds,
    eventIds: value.eventIds,
    activityRefs: value.activityRefs,
    declined: value.declined,
  };
}

interface ExtractChild {
  id: string;
  name: string | null;
  dateOfBirth: string;
}

interface ExtractEvent {
  id: string;
  title: string;
  startsAt: Date;
  childId: string | null;
}

interface ExtractContext {
  timeZone: string;
  language: ReplyLanguage;
  children: ExtractChild[];
  events: ExtractEvent[];
}

function firstName(name: string | null): string | null {
  if (!name) return null;
  const first = name.trim().split(/\s+/)[0] ?? '';
  return first.replace(/[\r\n]/g, '').slice(0, 40);
}

function clipLine(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length <= 80 ? collapsed : `${collapsed.slice(0, 79)}…`;
}

/** Fault class only. Parent text never belongs on this log line. */
function extractFailureReason(err: unknown): string {
  if (!err || typeof err !== 'object') return 'unknown';
  const name = 'name' in err && typeof err.name === 'string' && err.name ? err.name : 'unknown';
  if (
    name === 'TimeoutError' ||
    name === 'APIConnectionTimeoutError' ||
    name === 'AbortError' ||
    name === 'APIUserAbortError'
  ) {
    return 'timeout';
  }
  return name;
}

async function workstreamTurnAlreadyApplied(
  database: Database,
  familyId: string,
  provenance: string,
): Promise<boolean> {
  const [row] = await database
    .select({ id: schema.familyWorkstreams.id })
    .from(schema.familyWorkstreams)
    .where(
      and(
        eq(schema.familyWorkstreams.familyId, familyId),
        or(
          eq(schema.familyWorkstreams.createdFrom, provenance),
          eq(schema.familyWorkstreams.updatedFrom, provenance),
        ),
      ),
    )
    .limit(1);
  return Boolean(row);
}

/** Ids the model was shown. A name, or an id from outside this list, is dropped. */
function keepListed(values: readonly string[] | undefined, allowed: ReadonlySet<string>): string[] {
  if (!values) return [];
  const out: string[] = [];
  for (const value of values) {
    const id = value.toLowerCase();
    if (!allowed.has(id) || out.includes(id)) continue;
    out.push(id);
    if (out.length >= 6) break;
  }
  return out;
}

function asCheckBackIso(
  value: string | null | undefined,
  now: Date,
  timeZone: string,
): string | null | undefined {
  const resolved = resolveCheckBackAt(value, now, timeZone);
  if (resolved === undefined) return undefined;
  if (resolved === null) return null;
  return resolved.toISOString();
}

function normalizeOp(op: WorkstreamOp, ctx: ExtractContext, now: Date): WorkstreamOp {
  const childAllowed = new Set(ctx.children.map((child) => child.id.toLowerCase()));
  const eventById = new Map(ctx.events.map((event) => [event.id.toLowerCase(), event]));
  const childIds = keepListed(op.childIds, childAllowed);
  const eventIds = keepListed(op.eventIds, new Set(eventById.keys()));
  const teenIds = new Set(
    ctx.children
      .filter((child) => deriveStage(child.dateOfBirth, now) === 'teenager')
      .map((child) => child.id.toLowerCase()),
  );
  for (const eventId of eventIds) {
    const childId = eventById.get(eventId)?.childId?.toLowerCase();
    if (!childId || !teenIds.has(childId) || childIds.includes(childId)) continue;
    childIds.push(childId);
  }
  return withoutHalePromise({
    ...op,
    childIds,
    eventIds,
    checkBackAt: asCheckBackIso(op.checkBackAt, now, ctx.timeZone),
  });
}

/**
 * A next step Hale would perform is not a plan. Drop that step only.
 * The status stays as the model gave it: turning a parent task into a
 * third-party wait is what merged a dentist call into a pickup thread.
 */
function withoutHalePromise(op: WorkstreamOp): WorkstreamOp {
  if (op.action !== 'open' && op.action !== 'update') return op;
  if (op.declined === true) return op;
  if (!haleActionNextStep(op.nextStep, op.status)) return op;
  return { ...op, nextStep: null };
}

async function loadExtractContext(
  database: Database,
  familyId: string,
  now: Date,
): Promise<ExtractContext> {
  const [family] = await database
    .select({ primaryLanguage: schema.families.primaryLanguage })
    .from(schema.families)
    .where(eq(schema.families.id, familyId))
    .limit(1);
  const [parent] = await database
    .select({
      timezone: schema.users.timezone,
      proactiveLanguage: schema.users.proactiveLanguage,
    })
    .from(schema.familyMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.familyMembers.userId))
    .where(
      and(
        eq(schema.familyMembers.familyId, familyId),
        eq(schema.familyMembers.role, 'primary_parent'),
      ),
    )
    .limit(1);
  const children = await database
    .select({
      id: schema.children.id,
      name: schema.children.name,
      dateOfBirth: schema.children.dateOfBirth,
    })
    .from(schema.children)
    .where(eq(schema.children.familyId, familyId));
  const events = await database
    .select({
      id: schema.familyEvents.id,
      title: schema.familyEvents.title,
      startsAt: schema.familyEvents.startsAt,
      childId: schema.familyEvents.childId,
    })
    .from(schema.familyEvents)
    .where(
      and(
        eq(schema.familyEvents.familyId, familyId),
        householdFamilyEvent(),
        eq(schema.familyEvents.sensitive, false),
        gt(schema.familyEvents.startsAt, new Date(now.getTime() - EVENT_WINDOW_PAST_MS)),
        lt(schema.familyEvents.startsAt, new Date(now.getTime() + EVENT_WINDOW_FUTURE_MS)),
      ),
    )
    .orderBy(desc(schema.familyEvents.startsAt))
    .limit(EVENT_LIMIT);
  return {
    timeZone: parent?.timezone || DEFAULT_TIMEZONE,
    language: workstreamLanguage(parent?.proactiveLanguage ?? family?.primaryLanguage),
    children,
    events,
  };
}

export function renderWorkstreamExtractInput(input: {
  now: Date;
  timeZone: string;
  language: ReplyLanguage;
  children: readonly { id: string; name: string | null; ageMonths: number }[];
  events: readonly { id: string; title: string; startsAt: string }[];
  parentText: string;
  haleText: string;
  openLines: string;
}): string {
  const children =
    input.children.length === 0
      ? 'none'
      : input.children
          .map((child) => `- id=${child.id} name=${child.name} age_months=${child.ageMonths}`)
          .join('\n');
  const events =
    input.events.length === 0
      ? 'none'
      : input.events
          .map((event) => `- id=${event.id} title=${event.title} starts=${event.startsAt}`)
          .join('\n');
  return [
    `now: ${formatOffsetIso(input.now, input.timeZone)}`,
    `timezone: ${input.timeZone}`,
    `language: ${input.language}`,
    '',
    'children:',
    children,
    '',
    'events:',
    events,
    '',
    'parent:',
    input.parentText,
    '',
    'hale:',
    input.haleText,
    '',
    'open:',
    input.openLines || 'none',
  ].join('\n');
}

export async function rememberWorkstreamTurn(input: {
  database: Database;
  familyId: string;
  parentText: string;
  haleText: string;
  provenance: string;
  now: Date;
  client: AgentClient | null;
}): Promise<WorkstreamExtractResult> {
  const parentText = input.parentText.trim();
  if (!parentText) return { applied: [], skipped: 'empty_turn' };
  if (!workstreamsEnabled()) return { applied: [], skipped: 'flag_off' };
  if (!input.client) {
    console.info({ skipped: 'not_configured' }, 'workstream extract: no model client');
    return { applied: [], skipped: 'not_configured' };
  }
  const client = input.client;

  try {
    if (await workstreamTurnAlreadyApplied(input.database, input.familyId, input.provenance)) {
      return { applied: [], skipped: 'already_applied' };
    }
    const [open, ctx] = await Promise.all([
      listOpenWorkstreams(input.database, input.familyId, input.now),
      loadExtractContext(input.database, input.familyId, input.now),
    ]);
    const skill = await loadCronSkill('extract-workstream');
    const openLines = open
      .map(
        (row) =>
          `- id=${row.id} status=${row.status} title=${row.title} next=${row.nextStep ?? 'none'} children=${row.childIds.join(',') || 'none'}`,
      )
      .join('\n');
    const userMessage = renderWorkstreamExtractInput({
      now: input.now,
      timeZone: ctx.timeZone,
      language: ctx.language,
      children: ctx.children.map((child) => ({
        id: child.id,
        name: firstName(child.name),
        ageMonths: ageInMonths(child.dateOfBirth, input.now),
      })),
      events: ctx.events.map((event) => ({
        id: event.id,
        title: clipLine(event.title),
        startsAt: formatOffsetIso(event.startsAt, ctx.timeZone),
      })),
      parentText,
      haleText: input.haleText,
      openLines,
    });
    const extractOnce = () =>
      forceToolJson({
        client,
        lane: pickLane(skill.meta.task),
        system: skill.instructions,
        userMessage,
        toolName: WORKSTREAM_TOOL_NAME,
        toolDescription: WORKSTREAM_TOOL_DESCRIPTION,
        inputJsonSchema: workstreamToolJsonSchema as unknown as Anthropic.Tool.InputSchema,
        schema: workstreamExtractionSchema,
        maxTokens: WORKSTREAM_MAX_TOKENS,
        transport: 'create',
      });
    let extracted: Awaited<ReturnType<typeof extractOnce>> | undefined;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= WORKSTREAM_EXTRACT_ATTEMPTS; attempt++) {
      try {
        extracted = await extractOnce();
        lastErr = undefined;
        break;
      } catch (err) {
        lastErr = err;
        if (attempt < WORKSTREAM_EXTRACT_ATTEMPTS) {
          console.info(
            { retry: 'gemini', attempt, reason: extractFailureReason(err) },
            'workstream extract: retrying Gemini',
          );
        }
      }
    }
    if (!extracted) {
      console.error(
        {
          skipped: 'extract_failed',
          reason: extractFailureReason(lastErr),
          retried: true,
        },
        'workstream extract failed',
      );
      return { applied: [], skipped: 'extract_failed' };
    }
    const ops = extracted.value.ops.map((op) => normalizeOp(toOp(op), ctx, input.now));
    const applied = await input.database.transaction(async (tx) => {
      const database = tx as unknown as Database;
      if (await workstreamTurnAlreadyApplied(database, input.familyId, input.provenance)) {
        return [];
      }
      return applyWorkstreamOps(database, {
        familyId: input.familyId,
        provenance: input.provenance,
        now: input.now,
        ops,
      });
    });
    return { applied };
  } catch (err) {
    console.error(
      {
        skipped: 'extract_failed',
        reason: extractFailureReason(err),
        retried: false,
      },
      'workstream extract failed',
    );
    return { applied: [], skipped: 'extract_failed' };
  }
}
