import { pickLane } from '@hale/agent';
import { type Database, schema } from '@hale/db';
import { isEnabled } from '@hale/flags';
import { z } from 'zod';
import { namesKeyword, noStopKeywordCopyEnabled } from '~/lib/channel/no-stop-keyword';
import { loadCronSkill } from '~/lib/cron/skill';
import { hasLinkShape, noteLinkGate } from '~/lib/format/link-shape';
import { voiceClient } from '~/lib/loop/voice/compose';
import { findInventedFacts } from '~/lib/loop/voice/facts-lint';
import { pageOps } from '~/lib/monitoring/failure-page';
import { HOT_SMS_CLIENT_OPTIONS, budgetedAnthropic, modelConfigured } from '~/lib/pipeline/client';
import { forceToolJson } from '~/lib/pipeline/structured';
import {
  type SharedGroupLine,
  type SharedGroupThreadLine,
  type SharedGroupVoiceKind,
  type SharedGroupVoiceRequest,
  factValues,
  sharedGroupFactStrings,
  sharedGroupLineInput,
} from './shared-group-line-input';

/**
 * VIL-456 — the model writes one shared-group line from facts.
 *
 * No fixed parent copy. A line the model could not write is retried once, then
 * nothing is sent: audit `group_line_unsent`, page #ops. There is no fallback
 * sentence.
 */

export type SharedGroupLineSource = 'composed' | 'retry';

export type SharedGroupLineFallback =
  | 'voice_unavailable'
  | 'skill_unavailable'
  | 'model_failed'
  | 'unusable'
  | 'declined';

export interface SpokenSharedLine {
  send: boolean;
  line?: string;
  why?: string;
}

export interface SharedGroupComposer {
  compose(
    input: SharedGroupLine,
    options?: { prompt?: 'full' | 'short' },
  ): Promise<SpokenSharedLine>;
}

const LINE_ALIASES = ['text', 'message', 'reply', 'body'] as const;

/**
 * The answer the model actually returns is wider than the skill's example.
 * A Preview group question (main 690f1994) reached this composer, the free-text
 * object failed `.strict()` / the first-brace scan, and the line was dropped.
 * Extra keys, a string boolean, a line alias, and a `}` inside a string are
 * the same sentence.
 */
function coerceSpoken(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const row = { ...(value as Record<string, unknown>) };
  if (typeof row.send === 'string') {
    const folded = row.send.trim().toLowerCase();
    if (folded === 'true') row.send = true;
    else if (folded === 'false') row.send = false;
  }
  if (Array.isArray(row.line)) {
    row.line = row.line.filter((part): part is string => typeof part === 'string').join('\n');
  }
  if (typeof row.line !== 'string' || !row.line.trim()) {
    for (const key of LINE_ALIASES) {
      const alias = row[key];
      if (typeof alias === 'string' && alias.trim()) {
        row.line = alias;
        break;
      }
    }
  }
  if (typeof row.line !== 'string' || !row.line.trim()) {
    const before = typeof row.before === 'string' ? row.before.trim() : '';
    const question = typeof row.question === 'string' ? row.question.trim() : '';
    const joined = [before, question].filter(Boolean).join(' ');
    if (joined) row.line = joined;
  }
  return row;
}

const spokenSchema = z.preprocess(
  coerceSpoken,
  z.object({
    send: z.boolean(),
    line: z.string().optional(),
    before: z.string().optional(),
    question: z.string().optional(),
    why: z.string().optional(),
  }),
);

const SHARED_GROUP_TOOL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    send: { type: 'boolean' },
    line: { type: 'string' },
    before: { type: 'string' },
    question: { type: 'string' },
    why: { type: 'string' },
  },
  required: ['send'],
} as const;

/** Every balanced `{…}` in `text`, respecting strings, so a brace in the line is not the end. */
function jsonObjectLiterals(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < text.length; j += 1) {
      const ch = text[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          out.push(text.slice(i, j + 1));
          i = j;
          break;
        }
      }
    }
  }
  return out;
}

/**
 * The model's words, whether they arrived as one JSON object, an object after
 * a preamble, or a short sentence with no object at all. A `{ "send": false }`
 * is a decline, not a parse failure.
 */
export function parseSpoken(answer: string | null, questions: 0 | 1): SpokenSharedLine | null {
  if (!answer?.trim()) return null;
  for (const raw of jsonObjectLiterals(answer)) {
    try {
      const spoken = acceptSpoken(JSON.parse(raw), questions);
      if (spoken) return spoken;
    } catch {
      // The next object may be the real one.
    }
  }
  const prose = answer.trim();
  if (!prose || prose.includes('{') || prose.includes('}') || prose.length > 400) return null;
  return acceptSpoken({ send: true, line: prose }, questions);
}

export function acceptSpoken(value: unknown, questions: 0 | 1): SpokenSharedLine | null {
  const parsed = spokenSchema.safeParse(value);
  if (!parsed.success) return null;
  const record = parsed.data;
  if (record.send === false) {
    return { send: false, why: record.why?.trim() || 'declined' };
  }
  if (questions === 1) {
    const question = record.question?.trim();
    if (!question) return null;
    const before = record.before?.trim() ?? '';
    return { send: true, line: [before, question].filter(Boolean).join(' ') };
  }
  const line = record.line?.trim();
  if (!line) return null;
  return { send: true, line };
}

const BANNED =
  /\b(unsubscribe|yes\/no|reply yes|reply no|imessage|assistant|automation|tapback)\b/i;

export function sharedLineUsable(
  line: string,
  input: SharedGroupLine,
  deny: readonly string[] = [],
): boolean {
  const text = line.trim();
  if (!text) return false;
  if (hasLinkShape(text)) {
    noteLinkGate('shared-group-voice', 'refused');
    return false;
  }
  if (/\+\d[\d\s-]{7,}/.test(text)) return false;
  const questions = (text.match(/\?/g) ?? []).length;
  if (input.questions === 1 && questions !== 1) return false;
  // An answer may end on the one open question. Every other quiet kind stays a statement.
  if (input.questions === 0 && input.kind === 'answer' && questions > 1) return false;
  if (input.questions === 0 && input.kind !== 'answer' && questions !== 0) return false;
  if (text.includes('TODO-Design')) return false;
  if (BANNED.test(text) && !input.wayOut) return false;
  // Facts only: what the person just wrote may be the keyword the draft must not repeat.
  if (input.wayOut && noStopKeywordCopyEnabled() && namesKeyword(text, factValues(input.facts))) {
    return false;
  }
  const folded = text.toLowerCase();
  for (const token of deny) {
    const needle = token.trim();
    if (needle.length >= 3 && folded.includes(needle.toLowerCase())) return false;
  }
  return true;
}

async function pageUnsent(
  database: Database,
  kind: SharedGroupVoiceKind,
  fallback: SharedGroupLineFallback,
) {
  const outcome = await pageOps(database, {
    site: 'shared_group_unwritten',
    facts: { kind, fallback },
  });
  console.warn({ kind, fallback, page: outcome }, 'linq shared group: line not sent');
}

function productionComposer(): SharedGroupComposer | undefined {
  if (!modelConfigured() || !isEnabled('voice')) return undefined;
  return {
    async compose(input, options) {
      const skill = await loadCronSkill('shared-group-voice');
      const answer = input.kind === 'answer' ? await loadCronSkill('shared-group-answer') : null;
      const client = voiceClient() ?? budgetedAnthropic(HOT_SMS_CLIENT_OPTIONS, { stage: 'group' });
      const result = await forceToolJson({
        client,
        lane: pickLane(skill.meta.task),
        system: skill.instructions,
        ...(answer ? { systemExtras: [answer.instructions] } : {}),
        userMessage: JSON.stringify({ ...input, retry: options?.prompt === 'short' }),
        toolName: 'send_shared_group_line',
        toolDescription: 'The one message Hale sends, or a decision to stay quiet.',
        inputJsonSchema: SHARED_GROUP_TOOL_SCHEMA,
        schema: spokenSchema,
        maxTokens: options?.prompt === 'short' ? 160 : 400,
      });
      const spoken = acceptSpoken(result.value, input.questions);
      if (!spoken) throw new Error('unusable');
      if (spoken.send && spoken.line) {
        const invented = findInventedFacts(spoken.line, sharedGroupFactStrings(input));
        if (invented.length > 0) throw new Error('invented');
      }
      return spoken;
    },
  };
}

export async function composeSharedGroupLine(
  database: Database,
  input: {
    familyId: string;
    request: SharedGroupVoiceRequest;
    language: string;
    parentWords?: string | null;
    threadSaid?: readonly SharedGroupThreadLine[];
    deny?: readonly string[];
    voice: SharedGroupComposer | undefined;
  },
): Promise<
  | { send: true; body: string; source: SharedGroupLineSource }
  | { send: false; fallback: SharedGroupLineFallback }
> {
  const lineInput = sharedGroupLineInput(input.request, input.language, {
    parentWords: input.parentWords,
    threadSaid: input.threadSaid,
  });
  const composer = input.voice ?? productionComposer();
  if (!composer) {
    await pageUnsent(database, input.request.kind, 'voice_unavailable');
    await auditUnsent(database, input.familyId, input.request.kind, 'voice_unavailable');
    return { send: false, fallback: 'voice_unavailable' };
  }
  let last: SharedGroupLineFallback = 'model_failed';
  for (const prompt of ['full', 'short'] as const) {
    try {
      const spoken = await composer.compose(lineInput, { prompt });
      if (!spoken.send) {
        return { send: false, fallback: 'declined' };
      }
      if (spoken.line && sharedLineUsable(spoken.line, lineInput, input.deny ?? [])) {
        return {
          send: true,
          body: spoken.line,
          source: prompt === 'full' ? 'composed' : 'retry',
        };
      }
      last = 'unusable';
    } catch {
      last = 'model_failed';
    }
  }
  await pageUnsent(database, input.request.kind, last);
  await auditUnsent(database, input.familyId, input.request.kind, last);
  return { send: false, fallback: last };
}

async function auditUnsent(
  database: Database,
  familyId: string,
  kind: SharedGroupVoiceKind,
  fallback: SharedGroupLineFallback,
): Promise<void> {
  await database.insert(schema.auditLog).values({
    familyId,
    actor: 'system',
    actionTaken: 'group_line_unsent',
    targetTable: 'channel_messages',
    targetId: familyId,
    after: { kind, fallback, door: 'shared_group' },
  });
}
