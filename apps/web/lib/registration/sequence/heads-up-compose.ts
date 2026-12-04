import type { AgentClient } from '@hale/agent';
import { pickLane } from '@hale/agent';
import { z } from 'zod';
import type { ReplyLanguage } from '~/lib/channel/language';
import { loadCronSkill } from '~/lib/cron/skill';
import { hasLinkShape, linkAttemptKind, noteLinkGate } from '~/lib/format/link-shape';
import { forceToolJson } from '~/lib/pipeline/structured';
import { openingStatementRefusals, unpublishedMidnightRefusal } from '../spoken-time';
import type { HeadsUpFacts } from './copy';
import { type CheckRegistrationText, checkRegistrationText } from './text-check';

/**
 * VIL-488 · the heads-up registration text (a week out). The model writes the WHOLE
 * message from facts, the same way the morning-of text is written (VIL-484). A draft
 * that cannot be written is not sent: there is no fallback sentence. A tick that
 * refuses every draft keeps the reasons, and the ladder asks again until a clean
 * line goes out or the registration window has opened (VIL-951).
 */

export const REGISTRATION_HEADS_UP_SKILL = 'registration-heads-up';

export interface HeadsUpComposeInput extends HeadsUpFacts {
  language: ReplyLanguage;
}

/** Structural refusals only: empty, or any link, with or without a scheme (the heads-up
 * is handed none). */
export function headsUpRefusals(body: string, facts?: HeadsUpFacts): string[] {
  const text = body.trim();
  if (text === '') return ['empty'];
  if (hasLinkShape(text)) return ['link'];
  if (!facts) return [];
  const clocks = [facts.opensAt];
  const found: string[] = [];
  const midnight = unpublishedMidnightRefusal(text, clocks);
  if (midnight) found.push(midnight);
  found.push(
    ...openingStatementRefusals(text, {
      opensOn: facts.opensOn,
      nowDate: facts.now?.date ?? null,
      clocks,
    }),
  );
  return found;
}

const outputSchema = z.object({ text: z.string() });
const outputJsonSchema = {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
} as const;

/** Three drafts inside one tick. A miss is not dropped: the ladder re-queues the
 * reasons and asks again on the next tick, until the window opens. */
export const HEADS_UP_MAX_ATTEMPTS = 3;
export const HEADS_UP_MAX_TOKENS = 512;

/** Why a prior draft could not leave, so the next attempt can write it again. */
export type HeadsUpRewriteNote = {
  priorDraft: string;
  refusedBecause: readonly string[];
};

/**
 * The writer's user turn: the facts alone on the first try, and on a retry the last
 * draft plus why it was refused. The first shape is unchanged so existing recordings stay.
 */
export function headsUpUserMessage(
  facts: HeadsUpComposeInput,
  note: HeadsUpRewriteNote | null = null,
): string {
  if (!note) return JSON.stringify(facts);
  return JSON.stringify({
    facts,
    priorDraft: note.priorDraft,
    refusedBecause: note.refusedBecause,
  });
}

/** True once registration has opened. A heads-up after that is a late text. */
export function headsUpWindowClosed(now: Date, opensAt: Date): boolean {
  return now.getTime() >= opensAt.getTime();
}

/** The retry note stored on a heads-up miss, or null when the row is not one. */
export function headsUpMissFromAfter(after: unknown): HeadsUpRewriteNote | null {
  if (!after || typeof after !== 'object') return null;
  const row = after as { outcome?: unknown; priorDraft?: unknown; refusedBecause?: unknown };
  if (row.outcome === 'registration_heads_up_window_closed') return null;
  if (typeof row.priorDraft !== 'string' || row.priorDraft.trim() === '') return null;
  if (!Array.isArray(row.refusedBecause)) return null;
  const refusedBecause = row.refusedBecause.filter(
    (item): item is string => typeof item === 'string',
  );
  if (refusedBecause.length !== row.refusedBecause.length) return null;
  return { priorDraft: row.priorDraft, refusedBecause };
}

export interface HeadsUpComposeOptions {
  check?: CheckRegistrationText;
  /** The previous tick's refused draft, so this compose starts from why it failed. */
  note?: HeadsUpRewriteNote | null;
  /** Called when every attempt in this compose was refused, with the last reasons. */
  onUnwritten?: (miss: HeadsUpRewriteNote) => void;
}

/** The whole heads-up text, or null after refused or failed attempts. Null sends nothing. */
export async function composeRegistrationHeadsUp(
  client: AgentClient,
  facts: HeadsUpComposeInput,
  familyId: string,
  options: HeadsUpComposeOptions = {},
): Promise<string | null> {
  let skill: Awaited<ReturnType<typeof loadCronSkill>>;
  try {
    skill = await loadCronSkill(REGISTRATION_HEADS_UP_SKILL);
  } catch (err) {
    console.error(
      { familyId, err: err instanceof Error ? err.name : 'unknown' },
      'registration heads-up: skill load failed, nothing sent',
    );
    return null;
  }
  let note: HeadsUpRewriteNote | null = options.note ?? null;
  for (let attempt = 1; attempt <= HEADS_UP_MAX_ATTEMPTS; attempt += 1) {
    try {
      const { value } = await forceToolJson({
        client,
        lane: pickLane(skill.meta.task),
        system: skill.instructions,
        userMessage: headsUpUserMessage(facts, note),
        toolName: 'registration_heads_up_text',
        toolDescription:
          'The one text Hale sends the parent about a week before registration opens.',
        inputJsonSchema: outputJsonSchema,
        schema: outputSchema,
        maxTokens: HEADS_UP_MAX_TOKENS,
      });
      const text = value.text.trim();
      const refusals = headsUpRefusals(text, facts);
      if (refusals.length > 0) {
        if (refusals.includes('link')) {
          noteLinkGate('heads-up', linkAttemptKind(attempt, HEADS_UP_MAX_ATTEMPTS));
        }
        console.warn({ familyId, attempt, refusals }, 'registration heads-up: draft refused');
        note = { priorDraft: text, refusedBecause: refusals };
        continue;
      }
      // Every structurally clean draft is fact-checked before it can send (VIL-488).
      const check = await (options.check ?? checkRegistrationText)(
        client,
        'heads_up',
        facts,
        text,
        familyId,
      );
      if (check.supported) return text;
      // Claims are logged by count only: they can quote family words.
      console.warn(
        { familyId, attempt, unsupported: check.unsupported.length },
        'registration heads-up: draft failed the fact check',
      );
      note = { priorDraft: text, refusedBecause: check.unsupported };
    } catch (err) {
      console.warn(
        { familyId, attempt, err: err instanceof Error ? err.name : 'unknown' },
        'registration heads-up: compose failed',
      );
    }
  }
  if (note) options.onUnwritten?.(note);
  console.error(
    { familyId, outcome: 'registration_heads_up_unwritten', attempts: HEADS_UP_MAX_ATTEMPTS },
    'registration heads-up: nothing sent',
  );
  return null;
}
