import { type AgentClient, pickLane } from '@hale/agent';
import { z } from 'zod';
import { loadCronSkill } from '~/lib/cron/skill';
import { forceToolJson } from '~/lib/pipeline/structured';
import { type PaymentNoticeFacts, paymentNoticeViolations } from './notice';

/**
 * What the parent just said about an open payment handoff. A model decides.
 * There is no word list. A missing client or an unreadable result is null, and
 * the caller does not claim the message.
 */

export const PAYMENT_REPLY_VERDICTS = [
  'says_paid',
  'never_mind',
  'try_again',
  'start',
  'unrelated',
  'unclear',
] as const;

export type PaymentReplyVerdict = (typeof PAYMENT_REPLY_VERDICTS)[number];

export type PaymentReplyReading =
  | { verdict: 'says_paid' | 'never_mind' | 'try_again' | 'start' | 'unrelated' }
  | { verdict: 'unclear'; question: string };

const MAX_TEXT = 1600;

export const PAYMENT_REPLY_TOOL = 'payment_handoff_reply';
export const PAYMENT_REPLY_TOOL_DESCRIPTION =
  'Decide what the parent said about the payment they still have open.';
export const PAYMENT_REPLY_MAX_TOKENS = 300;

export const paymentReplySchema = z.object({
  verdict: z.enum(PAYMENT_REPLY_VERDICTS),
  question: z.string().nullable(),
});

export const PAYMENT_REPLY_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: [...PAYMENT_REPLY_VERDICTS] },
    question: { type: ['string', 'null'] },
  },
  required: ['verdict', 'question'],
} as const;

export function paymentReplyUserMessage(input: {
  text: string;
  status: string;
  program: string | null;
  providerHost: string;
}): string {
  return JSON.stringify({
    status: input.status,
    program: input.program,
    providerHost: input.providerHost,
    text: input.text.slice(0, MAX_TEXT),
  });
}

/** The clarifying question is a parent text: same bubble, link and founding rules, and no link was handed. */
const UNCLEAR_QUESTION: PaymentNoticeFacts = {
  moment: 'unsure',
  link: null,
  program: null,
  childFirstName: null,
  providerHost: '',
  city: null,
  dayTime: null,
  priceCents: null,
  currency: null,
  confirmationNumber: null,
  amountCents: null,
  firstClass: null,
  holdMinutes: null,
  minsLeft: null,
  calendar: null,
  charged: null,
  waitlist: null,
  rerun: false,
  language: null,
};

export function toPaymentReplyReading(
  raw: z.infer<typeof paymentReplySchema>,
): PaymentReplyReading | null {
  if (raw.verdict === 'unclear') {
    const question = raw.question?.trim() ?? '';
    if (paymentNoticeViolations(question, UNCLEAR_QUESTION).length > 0) return null;
    return { verdict: 'unclear', question };
  }
  return { verdict: raw.verdict };
}

function unreadable(reason: string): null {
  console.info({ reason }, 'payment handoff: reply unread');
  return null;
}

export function createPaymentReplyReader(
  client: () => AgentClient | null | Promise<AgentClient | null>,
): {
  read(input: {
    text: string;
    status: string;
    program: string | null;
    providerHost: string;
  }): Promise<PaymentReplyReading | null>;
} {
  return {
    async read(input) {
      if (!input.text.trim()) return null;
      let resolved: AgentClient | null;
      try {
        resolved = await client();
      } catch {
        return unreadable('client_unavailable');
      }
      if (!resolved) return unreadable('client_unavailable');
      let skill: Awaited<ReturnType<typeof loadCronSkill>>;
      try {
        skill = await loadCronSkill('payment-handoff-reply');
      } catch {
        return unreadable('skill_unavailable');
      }
      try {
        const { value } = await forceToolJson({
          client: resolved,
          lane: pickLane(skill.meta.task),
          system: skill.instructions,
          userMessage: paymentReplyUserMessage(input),
          toolName: PAYMENT_REPLY_TOOL,
          toolDescription: PAYMENT_REPLY_TOOL_DESCRIPTION,
          inputJsonSchema: PAYMENT_REPLY_TOOL_SCHEMA,
          schema: paymentReplySchema,
          maxTokens: PAYMENT_REPLY_MAX_TOKENS,
        });
        return toPaymentReplyReading(value) ?? unreadable('unreadable');
      } catch {
        return unreadable('model_failed');
      }
    },
  };
}
