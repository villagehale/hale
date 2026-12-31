import type Anthropic from '@anthropic-ai/sdk';
import { type AgentClient, GuardrailError, invokeTool, pickLane } from '@hale/agent';
import { type Database, schema } from '@hale/db';
import { isEnabled } from '@hale/flags';
import { ageInMonths, deriveStage } from '@hale/types';
import { factsForContext, namesAnyIn, teenRoster } from '@hale/worker/memory-context';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { buildCronGuardDeps } from '~/lib/cron/guards';
import { buildDistillTools } from '~/lib/cron/inference-tools';
import { loadCronSkill } from '~/lib/cron/skill';
import type { FactHeard } from '~/lib/memory/facts';
import { budgetedAnthropic } from '~/lib/pipeline/client';
import { forceToolJson } from '~/lib/pipeline/structured';
import { modelClassificationShape } from './classify-write';

/**
 * After a Linq reply has gone out, Gemini reads that one turn and the same
 * `save_child_fact` checks the nightly distiller uses store what the parent said.
 * The parent is not waiting on this call. The nightly distiller stays the backstop.
 *
 * The client is pinned to Gemini with failover off, so a miss cannot fall over to
 * Claude or Bedrock. The flag is exact `true` and default off.
 *
 * Health, allergy, and medical facts are saved first. A turn that states more
 * than four facts is kept; the old four-fact schema cap failed the whole extract
 * and saved nothing.
 */

export const MEMORY_EXTRACT_MODEL = 'gemini-4-hydrogen';
export const MEMORY_EXTRACT_TOOL_NAME = 'record_family_facts';
export const MEMORY_EXTRACT_TOOL_DESCRIPTION =
  'Durable family facts this one turn stated or confirmed.';
export const MEMORY_EXTRACT_MAX_TOKENS = 2048;
const CURRENT_FACT_LIMIT = 40;
const TEEN_PLACEHOLDER = '[teen content — category only, raw text withheld (rule #1)]';

const distillCategory = z.enum(['health', 'development', 'routines', 'preferences', 'concerns']);

const extractedFactSchema = z.object({
  childId: z.string().uuid().nullable(),
  category: distillCategory,
  factKey: z.string().min(1),
  summary: z.string().min(1),
  confidence: z.number().min(0).max(1),
  observedAt: z.string().optional(),
  ...modelClassificationShape,
});

export const familyFactExtractionSchema = z.object({
  facts: z.array(extractedFactSchema).default([]),
});

/** Health, allergy, and medical facts save before any other preference. */
function healthFirst<T extends { category: string }>(facts: readonly T[]): T[] {
  return [...facts].sort((left, right) => {
    const leftHealth = left.category === 'health' ? 0 : 1;
    const rightHealth = right.category === 'health' ? 0 : 1;
    return leftHealth - rightHealth;
  });
}

export const familyFactToolJsonSchema = {
  type: 'object',
  properties: {
    facts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          childId: { type: ['string', 'null'] },
          category: {
            type: 'string',
            enum: ['health', 'development', 'routines', 'preferences', 'concerns'],
          },
          factKey: { type: 'string' },
          summary: { type: 'string' },
          confidence: { type: 'number' },
          observedAt: { type: 'string' },
          memoryClass: { type: 'string', enum: ['enduring', 'obligation', 'curiosity'] },
          disposition: { type: 'string', enum: ['confirmed', 'declined', 'asked'] },
          expiresAt: { type: 'string' },
          correctsKey: { type: 'string' },
          record: { type: 'string', enum: ['age', 'place'] },
        },
        required: [
          'childId',
          'category',
          'factKey',
          'summary',
          'confidence',
          'memoryClass',
          'disposition',
        ],
      },
    },
  },
  required: ['facts'],
} as const;

export type FamilyFactExtractResult =
  | { saved: number; skipped?: undefined }
  | {
      saved: 0;
      skipped: 'empty_turn' | 'flag_off' | 'extract_failed' | 'not_configured';
    };

export function postReplyMemoryExtractEnabled(familyId?: string): boolean {
  return isEnabled('post-reply-memory-extract', familyId);
}

/**
 * Route env for the post-reply extract. Always Gemini 4 Hydrogen. A process-wide
 * `MODEL_ROUTE_*` cannot move this client, and failover is off.
 */
export function memoryExtractEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  return {
    ...base,
    MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: `gemini:${MEMORY_EXTRACT_MODEL}`,
  };
}

/** Gemini client for the extract, or null when the Gemini key is absent. */
export function memoryExtractClient(): AgentClient | null {
  const env = memoryExtractEnv();
  if (!env.GEMINI_API_KEY) return null;
  return budgetedAnthropic(
    { timeout: 20_000, maxRetries: 0 },
    {
      stage: 'memory_infer',
      taskClass: 'background_classify_extract',
      env,
      failover: false,
    },
  );
}

function heardForTurn(audience: 'direct' | 'group', parentUserId: string): FactHeard {
  if (audience === 'group') return { in: 'family', userId: parentUserId };
  return { in: 'one_to_one', userId: parentUserId };
}

function withholdTeen(text: string, teenNames: readonly string[]): string {
  return namesAnyIn(text, teenNames) ? TEEN_PLACEHOLDER : text;
}

export function renderFamilyFactExtractInput(input: {
  children: readonly {
    id: string;
    name: string | null;
    ageMonths: number;
    teenager: boolean;
  }[];
  facts: readonly { factKey: string; summary: string; childId: string | null }[];
  parentText: string;
  haleText: string;
}): string {
  const children =
    input.children.length === 0
      ? 'none'
      : input.children
          .map(
            (child) =>
              `- id=${child.id} name=${child.name ?? 'unnamed'} age_months=${child.ageMonths}${
                child.teenager ? ' teenager' : ''
              }`,
          )
          .join('\n');
  const facts =
    input.facts.length === 0
      ? 'none'
      : input.facts
          .map(
            (fact) =>
              `- key=${fact.factKey} child=${fact.childId ?? 'family'} summary=${fact.summary}`,
          )
          .join('\n');
  return [
    'children:',
    children,
    '',
    'facts:',
    facts,
    '',
    'parent:',
    input.parentText,
    '',
    'hale:',
    input.haleText,
  ].join('\n');
}

function factSummary(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && 'summary' in value) {
    const summary = (value as { summary?: unknown }).summary;
    if (typeof summary === 'string') return summary;
  }
  return JSON.stringify(value) ?? '';
}

export async function rememberFamilyFactsTurn(input: {
  database: Database;
  familyId: string;
  parentUserId: string;
  parentText: string;
  haleText: string;
  audience: 'direct' | 'group';
  now: Date;
  client: AgentClient | null;
}): Promise<FamilyFactExtractResult> {
  const parentText = input.parentText.trim();
  if (!parentText) return { saved: 0, skipped: 'empty_turn' };
  if (!postReplyMemoryExtractEnabled(input.familyId)) return { saved: 0, skipped: 'flag_off' };
  if (!input.client) {
    console.info({ skipped: 'not_configured' }, 'family fact extract: no model client');
    return { saved: 0, skipped: 'not_configured' };
  }

  try {
    const [teens, children, current] = await Promise.all([
      teenRoster(input.database, input.familyId, input.now),
      input.database
        .select({
          id: schema.children.id,
          name: schema.children.name,
          dateOfBirth: schema.children.dateOfBirth,
        })
        .from(schema.children)
        .where(eq(schema.children.familyId, input.familyId)),
      factsForContext(input.database, input.familyId, {
        now: input.now,
        reader: input.audience === 'group' ? 'every_adult' : { adult: input.parentUserId },
        limit: CURRENT_FACT_LIMIT,
      }),
    ]);
    const skill = await loadCronSkill('extract-family-facts');
    const userMessage = renderFamilyFactExtractInput({
      children: children.map((child) => ({
        id: child.id,
        name: child.name,
        ageMonths: ageInMonths(child.dateOfBirth, input.now),
        teenager: deriveStage(child.dateOfBirth, input.now) === 'teenager',
      })),
      facts: current.map((fact) => ({
        factKey: fact.factKey,
        summary: factSummary(fact.factValue),
        childId: fact.childId,
      })),
      parentText: withholdTeen(parentText, teens.names),
      haleText: withholdTeen(input.haleText, teens.names),
    });
    const { value } = await forceToolJson({
      client: input.client,
      lane: pickLane(skill.meta.task),
      system: skill.instructions,
      userMessage,
      toolName: MEMORY_EXTRACT_TOOL_NAME,
      toolDescription: MEMORY_EXTRACT_TOOL_DESCRIPTION,
      inputJsonSchema: familyFactToolJsonSchema as unknown as Anthropic.Tool.InputSchema,
      schema: familyFactExtractionSchema,
      maxTokens: MEMORY_EXTRACT_MAX_TOKENS,
      transport: 'create',
    });

    const heard = heardForTurn(input.audience, input.parentUserId);
    const save = buildDistillTools(input.database, input.now, {
      heard,
      extraTurns: [
        { role: 'user', content: withholdTeen(parentText, teens.names) },
        { role: 'assistant', content: withholdTeen(input.haleText, teens.names) },
      ],
    }).find((tool) => tool.name === 'save_child_fact');
    if (!save) {
      console.error({ skipped: 'extract_failed' }, 'family fact extract: save tool missing');
      return { saved: 0, skipped: 'extract_failed' };
    }

    const allowed = new Set(children.map((child) => child.id));
    const guardDeps = buildCronGuardDeps(input.database);
    let saved = 0;
    for (const fact of healthFirst(value.facts)) {
      if (fact.childId !== null && !allowed.has(fact.childId)) continue;
      try {
        const result = (await invokeTool(
          save,
          fact,
          { familyId: input.familyId, actor: 'system' },
          guardDeps,
        )) as { saved?: boolean };
        if (result.saved) saved += 1;
      } catch (err) {
        if (err instanceof GuardrailError) continue;
        throw err;
      }
    }
    return { saved };
  } catch (err) {
    console.error(
      { skipped: 'extract_failed', err: err instanceof Error ? err.name : 'unknown' },
      'family fact extract failed',
    );
    return { saved: 0, skipped: 'extract_failed' };
  }
}
