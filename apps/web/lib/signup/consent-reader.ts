import { type AgentClient, pickLane } from '@hale/agent';
import { z } from 'zod';
import { loadCronSkill } from '~/lib/cron/skill';
import { hasLinkShape, noteLinkGate } from '~/lib/format/link-shape';
import { forceToolJson } from '~/lib/pipeline/structured';
import { untrustedActivityLabel } from './plan/reader';
import type { SignupOffer } from './types';

/**
 * WHETHER THE PARENT SAID TO SIGN UP (T8 / VIL-453).
 *
 * A model reads the message beside the pending offer and its sessions. There
 * is no word list. Only an explicit go-ahead is consent; a hedge or a question
 * about the offer comes back as `unclear` with one clarifying question.
 *
 * The model is told which program and site the offer is for, so a yes to another
 * program is not read as this one's. The program's name came from a page or the
 * parent, so it is untrusted: it reaches the model marked as such, cleaned and cut
 * short ({@link untrustedActivityLabel}), as the plan read's does.
 *
 * A missing client, a missing skill, a model failure or an unreadable result
 * is null, and the log names which. The caller treats null as no consent: it
 * does not claim the message and opens no browser.
 */

export type SignupConsentReading =
  | { verdict: 'consent'; sessionId: string | null }
  | { verdict: 'decline' }
  | { verdict: 'unclear'; question: string }
  | { verdict: 'unrelated' };

/** The offer the parent is answering, with the public facts that tell it from their others. */
export type ConsentReadOffer = SignupOffer & { activityLabel: string | null; providerHost: string };

export type SignupPriceCurrency = 'usd' | 'cad';

export interface SignupConsentReadInput {
  text: string;
  offer: ConsentReadOffer;
  /** The child this offer is for. Null when the name is not on the family row. */
  childFirstName?: string | null;
  /** Stated only when Hale knows it. Null means do not guess usd or cad. */
  priceCurrency?: SignupPriceCurrency | null;
}

export interface SignupConsentReader {
  read(input: SignupConsentReadInput): Promise<SignupConsentReading | null>;
}

const MAX_TEXT_CHARS = 1600;
const MAX_QUESTION_CHARS = 320;
export const SIGNUP_CONSENT_MAX_TOKENS = 300;
export const SIGNUP_CONSENT_TOOL = 'signup_consent';
export const SIGNUP_CONSENT_TOOL_DESCRIPTION =
  'Decide whether the parent explicitly said to sign up for this offer.';

const VERDICTS = ['consent', 'decline', 'unclear', 'unrelated'] as const;

export const signupConsentSchema = z.object({
  verdict: z.enum(VERDICTS),
  sessionId: z.string().nullable(),
  question: z.string().nullable(),
  reason: z.string().optional(),
});

export const SIGNUP_CONSENT_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: [...VERDICTS] },
    sessionId: { type: ['string', 'null'] },
    question: { type: ['string', 'null'] },
    reason: { type: 'string' },
  },
  required: ['verdict', 'sessionId', 'question'],
} as const;

/** The user turn: which child and price the offer is, then the parent's words. No child id. */
export function signupConsentUserMessage(input: SignupConsentReadInput): string {
  return JSON.stringify({
    childFirstName: input.childFirstName ?? null,
    priceCurrency: input.priceCurrency ?? null,
    offer: {
      activityKey: input.offer.activityKey,
      untrusted_activity_label: untrustedActivityLabel(input.offer.activityLabel),
      host: input.offer.providerHost,
      registrationUrl: input.offer.registrationUrl,
      approvedPriceCents: input.offer.approvedPriceCents,
      sessions: input.offer.sessions.map((session) => ({
        id: session.id,
        label: session.label,
        startsAt: session.startsAt,
        endsAt: session.endsAt,
        full: session.full,
        priceCents: session.priceCents,
      })),
    },
    text: input.text.slice(0, MAX_TEXT_CHARS),
  });
}

/**
 * Structural checks only. A consent naming a session outside the offer is not
 * consent to anything, so it becomes `unclear` and is never booked.
 */
export function toSignupConsentReading(
  raw: z.infer<typeof signupConsentSchema>,
  offer: SignupOffer,
): SignupConsentReading | null {
  if (raw.verdict === 'consent') {
    if (raw.sessionId === null) return { verdict: 'consent', sessionId: null };
    if (offer.sessions.some((session) => session.id === raw.sessionId)) {
      return { verdict: 'consent', sessionId: raw.sessionId };
    }
    const question = cleanQuestion(raw.question);
    return question ? { verdict: 'unclear', question } : null;
  }
  if (raw.verdict === 'unclear') {
    const question = cleanQuestion(raw.question);
    return question ? { verdict: 'unclear', question } : null;
  }
  return { verdict: raw.verdict };
}

function cleanQuestion(value: string | null): string | null {
  const text = value?.replace(/\s+/g, ' ').trim() ?? '';
  if (text && hasLinkShape(text)) noteLinkGate('consent-reader', 'refused');
  if (!text || text.length > MAX_QUESTION_CHARS || hasLinkShape(text)) return null;
  return text;
}

function message(err: unknown): string {
  return err instanceof Error ? err.constructor.name : 'unknown';
}

function unreadable(reason: string, detail?: string): null {
  console.info({ reason, detail }, 'signup consent: unreadable');
  return null;
}

/** `client` is a resolver: a missing key is unreadable, never a throw. */
export function createSignupConsentReader(
  client: () => AgentClient | null | Promise<AgentClient | null>,
): SignupConsentReader {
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
        skill = await loadCronSkill('signup-consent');
      } catch (err) {
        return unreadable('skill_unavailable', message(err));
      }
      try {
        const { value } = await forceToolJson({
          client: resolved,
          lane: pickLane(skill.meta.task),
          system: skill.instructions,
          userMessage: signupConsentUserMessage(input),
          toolName: SIGNUP_CONSENT_TOOL,
          toolDescription: SIGNUP_CONSENT_TOOL_DESCRIPTION,
          inputJsonSchema: SIGNUP_CONSENT_TOOL_SCHEMA,
          schema: signupConsentSchema,
          maxTokens: SIGNUP_CONSENT_MAX_TOKENS,
        });
        return toSignupConsentReading(value, input.offer) ?? unreadable('unreadable');
      } catch (err) {
        return unreadable('model_failed', message(err));
      }
    },
  };
}
