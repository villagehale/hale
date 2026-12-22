import { type AgentClient, pickLane } from '@hale/agent';
import { z } from 'zod';
import { loadCronSkill } from '~/lib/cron/skill';
import { forceToolJson } from '~/lib/pipeline/structured';
import { untrustedActivityLabel } from './plan/reader';

/**
 * WHETHER THE PARENT ASKED TO SAVE OR UPDATE THIS SITE'S LOGIN.
 *
 * A model reads the message beside the pending offer's host. There is no word list.
 * True only when they asked to save or update that login. A go-ahead, a no, and
 * anything else are false, so the yes/no readers keep those turns.
 *
 * A missing client, a missing skill, a model failure or an unreadable result is
 * null. The caller treats null as no save request and mints nothing.
 */

export type SignupLoginSaveReading = { save: boolean };

export interface SignupLoginSaveReadInput {
  text: string;
  host: string;
  activityLabel: string | null;
}

export interface SignupLoginSaveReader {
  read(input: SignupLoginSaveReadInput): Promise<SignupLoginSaveReading | null>;
}

const MAX_TEXT_CHARS = 1600;
export const SIGNUP_LOGIN_SAVE_MAX_TOKENS = 200;
export const SIGNUP_LOGIN_SAVE_TOOL = 'signup_login_save';
export const SIGNUP_LOGIN_SAVE_TOOL_DESCRIPTION =
  "Decide whether the parent asked to save or update the login for this offer's site.";

export const signupLoginSaveSchema = z.object({
  save: z.boolean(),
  reason: z.string().optional(),
});

export const SIGNUP_LOGIN_SAVE_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    save: { type: 'boolean' },
    reason: { type: 'string' },
  },
  required: ['save'],
} as const;

export function signupLoginSaveUserMessage(input: SignupLoginSaveReadInput): string {
  return JSON.stringify({
    host: input.host,
    untrusted_activity_label: untrustedActivityLabel(input.activityLabel),
    text: input.text.slice(0, MAX_TEXT_CHARS),
  });
}

function message(err: unknown): string {
  return err instanceof Error ? err.constructor.name : 'unknown';
}

function unreadable(reason: string, detail?: string): null {
  console.info({ reason, detail }, 'signup login save: unreadable');
  return null;
}

/** `client` is a resolver: a missing key is unreadable, never a throw. */
export function createSignupLoginSaveReader(
  client: () => AgentClient | null | Promise<AgentClient | null>,
): SignupLoginSaveReader {
  return {
    async read(input) {
      if (!input.text.trim()) return null;
      let resolved: AgentClient | null;
      try {
        resolved = await client();
      } catch (err) {
        return unreadable('client_unavailable', message(err));
      }
      if (!resolved) return unreadable('client_unavailable');
      let skill: Awaited<ReturnType<typeof loadCronSkill>>;
      try {
        skill = await loadCronSkill('signup-login-save');
      } catch (err) {
        return unreadable('skill_unavailable', message(err));
      }
      try {
        const { value } = await forceToolJson({
          client: resolved,
          lane: pickLane(skill.meta.task),
          system: skill.instructions,
          userMessage: signupLoginSaveUserMessage(input),
          toolName: SIGNUP_LOGIN_SAVE_TOOL,
          toolDescription: SIGNUP_LOGIN_SAVE_TOOL_DESCRIPTION,
          inputJsonSchema: SIGNUP_LOGIN_SAVE_TOOL_SCHEMA,
          schema: signupLoginSaveSchema,
          maxTokens: SIGNUP_LOGIN_SAVE_MAX_TOKENS,
        });
        return { save: value.save };
      } catch (err) {
        return unreadable('model_failed', message(err));
      }
    },
  };
}
