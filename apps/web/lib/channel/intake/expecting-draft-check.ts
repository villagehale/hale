import { type AgentClient, pickLane } from '@hale/agent';
import { z } from 'zod';
import { loadCronSkill } from '~/lib/cron/skill';
import { HOT_SMS_CLIENT_OPTIONS, budgetedAnthropic } from '~/lib/pipeline/client';
import { forceToolJson } from '~/lib/pipeline/structured';

/**
 * Reads one friend-voice draft. Code does not decide from the words whether the
 * draft asks the city. A missing client, a missing skill, or a failed read is
 * null: the draft is sent and the miss is logged (rule #11). The turn is not dropped.
 */

export interface ExpectingDraftReading {
  asksDueOrNewbornBeforeCity: boolean;
}

export type ExpectingDraftReader = (draft: string) => Promise<ExpectingDraftReading | null>;

const MAX_DRAFT_CHARS = 1600;
const MAX_TOKENS = 128;
export const EXPECTING_CHECK_TOOL = 'expecting_check';
export const EXPECTING_CHECK_DESCRIPTION =
  'Read whether this draft asks the due date, or offers newborn help, before it asks the city.';

const schema = z.object({
  asksDueOrNewbornBeforeCity: z.boolean(),
});

export const EXPECTING_CHECK_SCHEMA = {
  type: 'object',
  properties: {
    asksDueOrNewbornBeforeCity: { type: 'boolean' },
  },
  required: ['asksDueOrNewbornBeforeCity'],
} as const;

function message(err: unknown): string {
  return err instanceof Error ? err.constructor.name : 'unknown';
}

function unreadable(reason: string, detail?: string): null {
  console.info({ reason, detail }, 'onboarding-friend: expecting draft check unreadable');
  return null;
}

export function toExpectingDraftReading(raw: {
  asksDueOrNewbornBeforeCity?: unknown;
}): ExpectingDraftReading | null {
  if (typeof raw.asksDueOrNewbornBeforeCity !== 'boolean') return null;
  return { asksDueOrNewbornBeforeCity: raw.asksDueOrNewbornBeforeCity };
}

export function createExpectingDraftReader(client: () => AgentClient): ExpectingDraftReader {
  return async (draft) => {
    const bounded = draft.slice(0, MAX_DRAFT_CHARS);
    if (!bounded.trim()) return null;
    let resolved: AgentClient;
    try {
      resolved = client();
    } catch (err) {
      return unreadable('client_unavailable', message(err));
    }
    let skill: Awaited<ReturnType<typeof loadCronSkill>>;
    try {
      skill = await loadCronSkill('onboarding-expecting-check');
    } catch (err) {
      return unreadable('skill_unavailable', message(err));
    }
    try {
      const { value } = await forceToolJson({
        client: resolved,
        lane: pickLane(skill.meta.task),
        system: skill.instructions,
        userMessage: JSON.stringify({ draft: bounded }),
        toolName: EXPECTING_CHECK_TOOL,
        toolDescription: EXPECTING_CHECK_DESCRIPTION,
        inputJsonSchema: EXPECTING_CHECK_SCHEMA,
        schema,
        maxTokens: MAX_TOKENS,
      });
      return toExpectingDraftReading(value);
    } catch (err) {
      return unreadable('model_failed', message(err));
    }
  };
}

let shared: ExpectingDraftReader | null = null;

/** The production reader. Same onboarding parent_reply client as the friend compose. */
export function sharedExpectingDraftReader(): ExpectingDraftReader | null {
  if (shared) return shared;
  // Unit tests and cached-only evals must not open a live call. A caller that
  // wants the check passes its own reader.
  if (process.env.VITEST || process.argv.includes('--cached-only')) return null;
  shared = createExpectingDraftReader(() =>
    budgetedAnthropic(HOT_SMS_CLIENT_OPTIONS, { stage: 'onboarding' }),
  );
  return shared;
}
