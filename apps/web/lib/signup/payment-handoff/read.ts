import { type AgentClient, pickLane } from '@hale/agent';
import { z } from 'zod';
import { loadCronSkill } from '~/lib/cron/skill';
import { forceToolJson } from '~/lib/pipeline/structured';
import { DETECTION_OUTCOMES, type DetectionOutcome } from './machine';
import type { PaymentPageFacts } from './page-read';

/**
 * Whether the provider's page or confirmation mail says the parent is paying, paid,
 * declined, sold out, or the hold expired. A model decides. A missing client or an
 * unreadable result is null, and the caller does not move the handoff.
 */

export interface PaymentMailFacts {
  fromDomain: string;
  subject: string;
  excerpt: string;
}

export interface PaymentReading {
  outcome: DetectionOutcome;
  confirmationNumber: string | null;
  amountCents: number | null;
  currency: 'cad' | 'usd' | null;
}

export type PaymentReadInput =
  | { source: 'page'; providerHost: string; page: PaymentPageFacts }
  | { source: 'mail'; providerHost: string; mail: PaymentMailFacts };

const MAX_CONFIRMATION = 64;
const MAX_EXCERPT = 1500;

export const PAYMENT_READ_TOOL = 'payment_handoff_read';
export const PAYMENT_READ_TOOL_DESCRIPTION =
  'Decide what the provider page or confirmation mail shows about this payment.';
export const PAYMENT_READ_MAX_TOKENS = 300;

export const paymentReadSchema = z.object({
  outcome: z.enum(DETECTION_OUTCOMES),
  confirmationNumber: z.string().nullable(),
  amountCents: z.number().nullable(),
  currency: z.enum(['cad', 'usd']).nullable(),
});

export const PAYMENT_READ_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    outcome: { type: 'string', enum: [...DETECTION_OUTCOMES] },
    confirmationNumber: { type: ['string', 'null'] },
    amountCents: { type: ['number', 'null'] },
    currency: { type: ['string', 'null'], enum: ['cad', 'usd', null] },
  },
  required: ['outcome', 'confirmationNumber', 'amountCents', 'currency'],
} as const;

export function paymentReadUserMessage(input: PaymentReadInput): string {
  if (input.source === 'page') {
    return JSON.stringify({
      source: 'page',
      providerHost: input.providerHost,
      page: input.page,
    });
  }
  return JSON.stringify({
    source: 'mail',
    providerHost: input.providerHost,
    fromDomain: input.mail.fromDomain,
    subject: input.mail.subject.slice(0, 180),
    excerpt: input.mail.excerpt.slice(0, MAX_EXCERPT),
  });
}

function cleanConfirmation(value: string | null): string | null {
  const text = value?.trim() ?? '';
  if (!text || text.length > MAX_CONFIRMATION) return null;
  if (text.includes('://') || text.includes(' ')) return null;
  return text;
}

/**
 * Structural checks only. A confirmation number and an amount are kept only on `paid`.
 * An amount that is not a whole number of cents is dropped. Currency is cad or usd.
 */
export function toPaymentReading(raw: z.infer<typeof paymentReadSchema>): PaymentReading {
  const paid = raw.outcome === 'paid';
  const amount =
    paid && raw.amountCents !== null && Number.isInteger(raw.amountCents) && raw.amountCents >= 0
      ? raw.amountCents
      : null;
  return {
    outcome: raw.outcome,
    confirmationNumber: paid ? cleanConfirmation(raw.confirmationNumber) : null,
    amountCents: amount,
    currency: paid && amount !== null ? raw.currency : null,
  };
}

function unreadable(reason: string): null {
  console.info({ reason }, 'payment handoff: page unread');
  return null;
}

export function createPaymentReader(
  client: () => AgentClient | null | Promise<AgentClient | null>,
): { read(input: PaymentReadInput): Promise<PaymentReading | null> } {
  return {
    async read(input) {
      let resolved: AgentClient | null;
      try {
        resolved = await client();
      } catch {
        return unreadable('client_unavailable');
      }
      if (!resolved) return unreadable('client_unavailable');
      let skill: Awaited<ReturnType<typeof loadCronSkill>>;
      try {
        skill = await loadCronSkill('payment-handoff-read');
      } catch {
        return unreadable('skill_unavailable');
      }
      try {
        const { value } = await forceToolJson({
          client: resolved,
          lane: pickLane(skill.meta.task),
          system: skill.instructions,
          userMessage: paymentReadUserMessage(input),
          toolName: PAYMENT_READ_TOOL,
          toolDescription: PAYMENT_READ_TOOL_DESCRIPTION,
          inputJsonSchema: PAYMENT_READ_TOOL_SCHEMA,
          schema: paymentReadSchema,
          maxTokens: PAYMENT_READ_MAX_TOKENS,
        });
        return toPaymentReading(value);
      } catch {
        return unreadable('model_failed');
      }
    },
  };
}
