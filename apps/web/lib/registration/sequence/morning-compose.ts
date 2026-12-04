import type { AgentClient } from '@hale/agent';
import { pickLane } from '@hale/agent';
import { z } from 'zod';
import type { ReplyLanguage } from '~/lib/channel/language';
import { loadCronSkill } from '~/lib/cron/skill';
import { hasLinkBeyond, linkAttemptKind, noteLinkGate } from '~/lib/format/link-shape';
import { forceToolJson } from '~/lib/pipeline/structured';
import { openingStatementRefusals, unpublishedMidnightRefusal } from '../spoken-time';
import type { MorningFacts } from './copy';
import { type CheckRegistrationText, checkRegistrationText } from './text-check';

/**
 * VIL-484 · EVERY morning-of (go leg) registration text. The model writes the
 * WHOLE message from facts, whatever this morning's read found. A draft that cannot be
 * written is NOTHING SENT: there is no fallback sentence.
 */

export const REGISTRATION_MORNING_SKILL = 'registration-morning';

export interface MorningComposeInput extends MorningFacts {
  language: ReplyLanguage;
}

/** Structural refusals only: empty, the handed link missing, or another link. */
export function morningRefusals(body: string, facts: MorningComposeInput): string[] {
  const text = body.trim();
  if (text === '') return ['empty'];
  const found: string[] = [];
  if (hasLinkBeyond(text, [facts.link])) found.push('other_link');
  if (!text.includes(facts.link)) found.push('link_missing');
  const clocks = [facts.had, facts.pageShows?.time ?? null];
  const midnight = unpublishedMidnightRefusal(text, clocks);
  if (midnight) found.push(midnight);
  found.push(
    ...openingStatementRefusals(text, {
      opensOn: facts.opensOn,
      alsoOn: facts.pageShows?.date ?? null,
      nowDate: facts.now.date,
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

/** A refused draft is written again, and a second refusal is written again.
 * Nothing goes out, and the miss is logged, only once every try has failed. */
export const MORNING_MAX_ATTEMPTS = 3;
export const MORNING_MAX_TOKENS = 512;

/** Why a prior draft could not leave, so the next attempt can write it again. */
export type MorningRewriteNote = {
  priorDraft: string;
  refusedBecause: readonly string[];
};

/**
 * The writer's user turn: the facts alone on the first try, and on a retry the last
 * draft plus why it was refused. The first shape is unchanged so existing recordings stay.
 */
export function morningUserMessage(
  facts: MorningComposeInput,
  note: MorningRewriteNote | null = null,
): string {
  if (!note) return JSON.stringify(facts);
  return JSON.stringify({
    facts,
    priorDraft: note.priorDraft,
    refusedBecause: note.refusedBecause,
  });
}

/** The whole morning text, or null after refused or failed attempts. Null sends nothing. */
export async function composeRegistrationMorning(
  client: AgentClient,
  facts: MorningComposeInput,
  familyId: string,
  options: { check?: CheckRegistrationText } = {},
): Promise<string | null> {
  let skill: Awaited<ReturnType<typeof loadCronSkill>>;
  try {
    skill = await loadCronSkill(REGISTRATION_MORNING_SKILL);
  } catch (err) {
    console.error(
      { familyId, err: err instanceof Error ? err.name : 'unknown' },
      'registration morning: skill load failed, nothing sent',
    );
    return null;
  }
  let note: MorningRewriteNote | null = null;
  for (let attempt = 1; attempt <= MORNING_MAX_ATTEMPTS; attempt += 1) {
    try {
      const { value }: { value: { text: string } } = await forceToolJson({
        client,
        lane: pickLane(skill.meta.task),
        system: skill.instructions,
        userMessage: morningUserMessage(facts, note),
        toolName: 'registration_morning_text',
        toolDescription: 'The one text Hale sends the parent just before registration opens.',
        inputJsonSchema: outputJsonSchema,
        schema: outputSchema,
        maxTokens: MORNING_MAX_TOKENS,
      });
      const text: string = value.text.trim();
      const refusals = morningRefusals(text, facts);
      if (refusals.length > 0) {
        if (refusals.includes('other_link')) {
          noteLinkGate('morning-compose', linkAttemptKind(attempt, MORNING_MAX_ATTEMPTS));
        }
        console.warn({ familyId, attempt, refusals }, 'registration morning: draft refused');
        note = { priorDraft: text, refusedBecause: refusals };
        continue;
      }
      // Every structurally clean draft is fact-checked before it can send (VIL-488).
      const check = await (options.check ?? checkRegistrationText)(
        client,
        'morning',
        facts,
        text,
        familyId,
      );
      if (check.supported) return text;
      // Claims are logged by count only: they can quote family words.
      console.warn(
        { familyId, attempt, unsupported: check.unsupported.length },
        'registration morning: draft failed the fact check',
      );
      note = { priorDraft: text, refusedBecause: check.unsupported };
    } catch (err) {
      console.warn(
        { familyId, attempt, err: err instanceof Error ? err.name : 'unknown' },
        'registration morning: compose failed',
      );
    }
  }
  console.error(
    { familyId, outcome: 'registration_morning_unwritten' },
    'registration morning: nothing sent',
  );
  return null;
}
