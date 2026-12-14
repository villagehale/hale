import {
  type AgentClient,
  comparableToMarked,
  pickLane,
  presentUntrusted,
  withoutMark,
} from '@hale/agent';
import { isEnabled } from '@hale/flags';
import { z } from 'zod';
import { forceToolJson } from '~/lib/pipeline/structured';
import { loadExtractChildEventSkill } from './skill';
import type { ExtractedEvent, ExtractionKind, FamilyChildRef } from './types';

/**
 * Extraction stage — typed extraction (Sonnet 5 via pickLane('extract'), tiered
 * with `classify` for the same reason: it carries a teen_content safety call —
 * rule #1) over the FULL body, fetched on-demand by the caller only for
 * triage-positives. The prompt is the extract-child-event SKILL body (rule #2:
 * never inline). Single LLM turn via forced-tool JSON, Zod-validated.
 *
 * The body is passed in as `body` and is NEVER returned or persisted by this
 * function — only the typed fields + the one `quote_evidence` sentence survive
 * (rule #1, E1 retention: the caller holds the body only for this call).
 */

const MAX_TOKENS = 1024;

const EXTRACTION_KINDS = [
  'cancellation',
  'reschedule',
  'new_event',
  'reminder_only',
  'unclear',
  'booking_confirmation',
] as const satisfies readonly ExtractionKind[];
const extractionKindSchema = z.enum(EXTRACTION_KINDS);

const extractOutputSchema = z.object({
  kind: extractionKindSchema,
  event: z.object({
    title: z.string(),
    child_ref: z.string().nullable().optional().default(null),
    original_time: z.string().nullable().optional().default(null),
    new_time: z.string().nullable().optional().default(null),
    end_time: z.string().nullable().optional().default(null),
    location: z.string().nullable().optional().default(null),
    address: z.string().nullable().optional().default(null),
    time_zone: z.string().nullable().optional().default(null),
  }),
  source_confidence: z.number().min(0).max(1),
  quote_evidence: z.string(),
  teen_content: z.boolean().optional().default(false),
});

const extractOutputJsonSchema = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: extractionKindSchema.options },
    event: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        child_ref: { type: ['string', 'null'] },
        original_time: { type: ['string', 'null'] },
        new_time: { type: ['string', 'null'] },
        end_time: { type: ['string', 'null'] },
        location: { type: ['string', 'null'] },
        address: { type: ['string', 'null'] },
        time_zone: {
          type: ['string', 'null'],
          description: 'IANA time zone this occasion was stated in, or null.',
        },
      },
      required: ['title'],
    },
    source_confidence: { type: 'number', minimum: 0, maximum: 1 },
    quote_evidence: { type: 'string' },
    teen_content: { type: 'boolean' },
  },
  required: ['kind', 'event', 'source_confidence', 'quote_evidence'],
} as const;

export interface ExtractInput {
  subject: string;
  from: string;
  body: string;
  receivedAt: string;
  familyTimezone: string;
  children: readonly FamilyChildRef[];
}

export interface ExtractResult {
  kind: ExtractionKind;
  event: ExtractedEvent;
  sourceConfidence: number;
  quoteEvidence: string;
  teenContent: boolean;
  usage: { promptTokens: number; completionTokens: number };
}

export async function extractChildEvent(
  input: ExtractInput,
  client: AgentClient,
): Promise<ExtractResult> {
  const skill = await loadExtractChildEventSkill();
  const marked = isEnabled('untrusted-field-marking');
  const userMessage = JSON.stringify({
    email: {
      subject: presentUntrusted(marked, 'email', 'subject', input.subject),
      from: presentUntrusted(marked, 'email', 'from', input.from),
      body: presentUntrusted(marked, 'email', 'body', input.body),
    },
    received_at: input.receivedAt,
    family_timezone: input.familyTimezone,
    children: input.children.map((c) => ({ id: c.id, name: c.name, ageInMonths: c.ageInMonths })),
  });

  const { value: answer, usage } = await forceToolJson({
    client,
    lane: pickLane(skill.meta.task),
    system: skill.instructions,
    userMessage,
    toolName: 'extraction',
    toolDescription: 'Return the structured child-event extraction.',
    inputJsonSchema: extractOutputJsonSchema,
    schema: extractOutputSchema,
    maxTokens: MAX_TOKENS,
  });
  const value = withoutMark(marked, answer);

  return {
    kind: value.kind,
    event: {
      title: value.event.title,
      childRef: value.event.child_ref,
      originalTime: value.event.original_time,
      newTime: value.event.new_time,
      endTime: statedEnd(value.event.new_time, value.event.end_time),
      location: value.event.location,
      address: sourcedAddress(value.event.address, `${input.subject}\n${input.body}`),
      timeZone: value.event.time_zone,
    },
    sourceConfidence: value.source_confidence,
    quoteEvidence: value.quote_evidence,
    teenContent: value.teen_content,
    usage: {
      promptTokens: usage.input_tokens + (usage.cache_creation_input_tokens ?? 0),
      completionTokens: usage.output_tokens,
    },
  };
}

/**
 * The address only when the email holds it word for word: its words, in order, as a run
 * of the email's own words (case, spacing and punctuation aside). It must carry a number
 * and a word, so a place name or a lone figure is not one. Anything else is null, so an
 * address the model completed, corrected or recalled never reaches a parent.
 */
export function sourcedAddress(address: string | null, source: string): string | null {
  const marked = isEnabled('untrusted-field-marking');
  const trimmed = withoutMark(marked, address?.trim() ?? '');
  const wanted = words(comparableToMarked(marked, trimmed));
  if (!wanted.some((w) => /\p{N}/u.test(w)) || !wanted.some((w) => /\p{L}/u.test(w))) {
    return null;
  }
  const haystack = words(comparableToMarked(marked, source));
  for (let start = 0; start + wanted.length <= haystack.length; start += 1) {
    if (wanted.every((w, i) => haystack[start + i] === w)) return trimmed;
  }
  return null;
}

function words(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * The end the email stated, kept only when it is a real instant after `new_time`. A
 * missing, unparseable or backwards end is null: nothing downstream guesses one.
 */
export function statedEnd(start: string | null, end: string | null): string | null {
  if (start === null || end === null) return null;
  const from = Date.parse(start);
  const to = Date.parse(end);
  if (Number.isNaN(from) || Number.isNaN(to) || to <= from) return null;
  return end;
}
