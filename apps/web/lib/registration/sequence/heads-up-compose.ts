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
 * that cannot be written is NOTHING SENT: there is no fallback sentence.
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

export const HEADS_UP_MAX_ATTEMPTS = 2;
export const HEADS_UP_MAX_TOKENS = 512;

/** The whole heads-up text, or null after refused or failed attempts. Null sends nothing. */
export async function composeRegistrationHeadsUp(
  client: AgentClient,
  facts: HeadsUpComposeInput,
  familyId: string,
  options: { check?: CheckRegistrationText } = {},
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
  for (let attempt = 1; attempt <= HEADS_UP_MAX_ATTEMPTS; attempt += 1) {
    try {
      const { value } = await forceToolJson({
        client,
        lane: pickLane(skill.meta.task),
        system: skill.instructions,
        userMessage: JSON.stringify(facts),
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
    } catch (err) {
      console.warn(
        { familyId, attempt, err: err instanceof Error ? err.name : 'unknown' },
        'registration heads-up: compose failed',
      );
    }
  }
  console.error(
    { familyId, outcome: 'registration_heads_up_unwritten' },
    'registration heads-up: nothing sent',
  );
  return null;
}
