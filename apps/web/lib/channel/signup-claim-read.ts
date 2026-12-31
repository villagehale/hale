import { type AgentClient, HAIKU_MODEL, type LaneConfig, pickLane } from '@hale/agent';
import { z } from 'zod';
import { loadCronSkill } from '~/lib/cron/skill';
import { CLAIM_READ_CLIENT_OPTIONS, budgetedAnthropic } from '~/lib/pipeline/client';
import { forceToolJson } from '~/lib/pipeline/structured';

/**
 * VIL-977 · a model reads whether Hale's outbound text claims a signup was made
 * or started. Code does not match words. A failed read invents no claim.
 */

export interface SignupClaimReading {
  made: boolean;
  started: boolean;
}

export interface SignupClaimReader {
  read(body: string): Promise<SignupClaimReading | null>;
}

const outputSchema = z.object({
  reason: z.string(),
  made: z.boolean(),
  started: z.boolean(),
});

const outputJsonSchema = {
  type: 'object',
  properties: {
    reason: { type: 'string' },
    made: { type: 'boolean' },
    started: { type: 'boolean' },
  },
  required: ['reason', 'made', 'started'],
} as const;

let sharedReader: SignupClaimReader | undefined;
let overrideReader: SignupClaimReader | null | undefined;

/** Tests install a scripted reader. Production leaves this unset. */
export function setSharedSignupClaimReader(reader: SignupClaimReader | null): void {
  overrideReader = reader;
}

function readerForSignupClaim(): SignupClaimReader {
  if (overrideReader) return overrideReader;
  sharedReader ??= createSignupClaimReader(() =>
    budgetedAnthropic(CLAIM_READ_CLIENT_OPTIONS, { stage: 'claim_read' }),
  );
  return sharedReader;
}

export function createSignupClaimReader(
  clientOrResolver: AgentClient | (() => AgentClient),
): SignupClaimReader {
  return {
    async read(body) {
      if (body.trim() === '') return { made: false, started: false };
      try {
        const client = typeof clientOrResolver === 'function' ? clientOrResolver() : clientOrResolver;
        const skill = await loadCronSkill('signup-claim-read');
        const lane = pickLane(skill.meta.task);
        const lookup: LaneConfig =
          lane.model === HAIKU_MODEL
            ? { model: HAIKU_MODEL, thinking: 'disabled', effort: 'low' }
            : lane;
        const { value } = await forceToolJson({
          client,
          lane: lookup,
          system: skill.instructions,
          userMessage: JSON.stringify({ body, languageHint: null }),
          toolName: 'signup_claim_read',
          toolDescription: 'Return whether the text claims a signup was made or started.',
          inputJsonSchema: outputJsonSchema,
          schema: outputSchema,
          maxTokens: 200,
        });
        return { made: value.made, started: value.started };
      } catch (err) {
        console.error(
          {
            event: 'signup_claim_read_failed',
            err: err instanceof Error ? err.constructor.name : 'unknown',
          },
          'signup claim: the model read failed - no claim invented',
        );
        return null;
      }
    },
  };
}

export async function readSignupClaim(body: string): Promise<SignupClaimReading | null> {
  return readerForSignupClaim().read(body);
}
