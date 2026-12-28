import { type AgentClient, pickLane } from '@hale/agent';
import { z } from 'zod';
import { loadCronSkill } from '~/lib/cron/skill';
import { hasLinkShape, noteLinkGate } from '~/lib/format/link-shape';
import { forceToolJson } from '~/lib/pipeline/structured';
import { foldWords, quotesParentWords } from './parent-quote';

/**
 * VIL-976 · WHETHER THE PARENT IS CHANGING THE CHILD OR THE SESSION OF A SIGNUP
 * ALREADY UNDERWAY.
 *
 * A model reads the message beside the signup Hale is already carrying. There is no
 * word list. Code then checks the child is one of this family's, the session is one
 * the offer saw, and the quoted words are the parent's. Anything else fails closed.
 *
 * A missing client, a missing skill, a model failure or an unreadable result is null,
 * and the log names which. The caller treats null as no change: it claims nothing.
 */

export interface SignupChangeOffer {
  status: 'planned' | 'running';
  childFirstName: string | null;
  children: readonly string[];
  sessions: readonly { id: string; label: string; priceCents: number | null }[];
  chosenSessionIds: readonly string[];
  approvedPriceCents: number | null;
}

export type SignupChangeReading =
  | {
      verdict: 'change';
      childFirstName: string | null;
      sessionId: string | null;
      said: string;
    }
  | { verdict: 'unclear'; question: string }
  | { verdict: 'unrelated' };

export interface SignupChangeReader {
  read(input: { text: string; signup: SignupChangeOffer }): Promise<SignupChangeReading | null>;
}

let sharedSignupChangeReader: SignupChangeReader | null = null;

/** Tests install a scripted reader. Production leaves this unset and uses the model. */
export function setSharedSignupChangeReader(reader: SignupChangeReader | null): void {
  sharedSignupChangeReader = reader;
}

export function sharedChangeReader(): SignupChangeReader | null {
  return sharedSignupChangeReader;
}

const MAX_TEXT_CHARS = 1600;
const MAX_QUESTION_CHARS = 320;
const VERDICTS = ['change', 'unclear', 'unrelated'] as const;

export const SIGNUP_CHANGE_READ_SKILL = 'signup-change-read';
export const SIGNUP_CHANGE_READ_TOOL = 'signup_change_read';
export const SIGNUP_CHANGE_READ_TOOL_DESCRIPTION =
  'Decide whether the parent is changing the child or the session of a signup already underway.';
export const SIGNUP_CHANGE_READ_MAX_TOKENS = 1024;

export const signupChangeReadSchema = z
  .object({
    reason: z.string(),
    verdict: z.enum(VERDICTS),
    childFirstName: z.string().nullable(),
    sessionId: z.string().nullable(),
    said: z.string().nullable(),
    question: z.string().nullable(),
  })
  .strict();

export const SIGNUP_CHANGE_READ_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    reason: { type: 'string' },
    verdict: { type: 'string', enum: [...VERDICTS] },
    childFirstName: { type: ['string', 'null'] },
    sessionId: { type: ['string', 'null'] },
    said: { type: ['string', 'null'] },
    question: { type: ['string', 'null'] },
  },
  required: ['reason', 'verdict', 'childFirstName', 'sessionId', 'said', 'question'],
  additionalProperties: false,
} as const;

export function signupChangeReadUserMessage(input: {
  text: string;
  signup: SignupChangeOffer;
}): string {
  return JSON.stringify({
    signup: input.signup,
    text: input.text.slice(0, MAX_TEXT_CHARS),
  });
}

function cleanQuestion(value: string | null): string | null {
  const text = value?.replace(/\s+/g, ' ').trim() ?? '';
  if (text && hasLinkShape(text)) noteLinkGate('signup-change-reader', 'refused');
  if (!text || text.length > MAX_QUESTION_CHARS || hasLinkShape(text)) return null;
  return text;
}

function namedChild(offer: SignupChangeOffer, name: string | null): string | null {
  if (name === null) return null;
  const wanted = foldWords(name);
  const matches = offer.children.filter((child) => foldWords(child) === wanted);
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

/**
 * Structural checks. A change holds only on the parent's own words, a child this
 * family has, and a session the offer saw. A change that keeps both the current
 * child and the current session is not a change.
 */
export function toChangeReading(
  raw: z.infer<typeof signupChangeReadSchema>,
  offer: SignupChangeOffer,
  text: string,
): SignupChangeReading | null {
  if (raw.verdict === 'unrelated') return { verdict: 'unrelated' };
  if (raw.verdict === 'unclear') {
    const question = cleanQuestion(raw.question);
    return question ? { verdict: 'unclear', question } : null;
  }
  if (raw.said === null || !quotesParentWords(text, raw.said)) return null;
  const childFirstName = namedChild(offer, raw.childFirstName);
  if (raw.childFirstName !== null && childFirstName === null) return null;
  const sessionId = raw.sessionId;
  if (sessionId !== null && !offer.sessions.some((session) => session.id === sessionId)) {
    return null;
  }
  const childChanged =
    childFirstName !== null &&
    (offer.childFirstName === null ||
      foldWords(childFirstName) !== foldWords(offer.childFirstName));
  const sessionChanged =
    sessionId !== null &&
    (offer.chosenSessionIds.length !== 1 || offer.chosenSessionIds[0] !== sessionId);
  if (!childChanged && !sessionChanged) return { verdict: 'unrelated' };
  return {
    verdict: 'change',
    childFirstName: childChanged ? childFirstName : null,
    sessionId: sessionChanged ? sessionId : null,
    said: raw.said,
  };
}

function className(err: unknown): string {
  return err instanceof Error ? err.constructor.name : 'unknown';
}

function unreadable(reason: string, detail?: string): null {
  console.info({ reason, detail }, 'signup change read: unreadable');
  return null;
}

/** `client` is a resolver: a missing key is unreadable, never a throw. */
export function createSignupChangeReader(
  client: () => AgentClient | null | Promise<AgentClient | null>,
): SignupChangeReader {
  return {
    async read(input) {
      if (!input.text.trim()) return unreadable('no_text');
      let resolved: AgentClient | null;
      try {
        resolved = await client();
      } catch (err) {
        return unreadable('client_unavailable', className(err));
      }
      if (!resolved) return unreadable('client_unavailable');
      let skill: Awaited<ReturnType<typeof loadCronSkill>>;
      try {
        skill = await loadCronSkill(SIGNUP_CHANGE_READ_SKILL);
      } catch (err) {
        return unreadable('skill_unavailable', className(err));
      }
      try {
        const { value } = await forceToolJson({
          client: resolved,
          lane: pickLane(skill.meta.task),
          system: skill.instructions,
          userMessage: signupChangeReadUserMessage(input),
          toolName: SIGNUP_CHANGE_READ_TOOL,
          toolDescription: SIGNUP_CHANGE_READ_TOOL_DESCRIPTION,
          inputJsonSchema: SIGNUP_CHANGE_READ_TOOL_SCHEMA,
          schema: signupChangeReadSchema,
          maxTokens: SIGNUP_CHANGE_READ_MAX_TOKENS,
        });
        return toChangeReading(value, input.signup, input.text) ?? unreadable('unreadable');
      } catch (err) {
        return unreadable('model_failed', className(err));
      }
    },
  };
}
