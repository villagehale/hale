import { type AgentClient, hasGarbledText, pickLane } from '@hale/agent';
import { z } from 'zod';
import { loadCronSkill } from '~/lib/cron/skill';
import { foreignLinks, noteLinkGate } from '~/lib/format/link-shape';
import { forceToolJson } from '~/lib/pipeline/structured';
import { tidyOutcomeText } from '../outcome-reply';

/**
 * The text a parent sees about a payment handoff. The model writes it. There is no
 * fixed line here. A missing client, skill or a draft that cannot leave returns null
 * and the caller sends nothing.
 */

export const PAYMENT_NOTICE_MOMENTS = [
  'pay_link',
  'nudge',
  'paid',
  'declined',
  'full',
  'expired_retry',
  'expired_idle',
  'not_paid_yet',
  'never_mind',
  'try_again_queued',
  'try_again_held',
] as const;

export type PaymentNoticeMoment = (typeof PAYMENT_NOTICE_MOMENTS)[number];

export interface PaymentNoticeFacts {
  moment: PaymentNoticeMoment;
  /** The Hale /l link, when this text should carry it. Never a live-view URL. */
  link: string | null;
  program: string | null;
  childFirstName: string | null;
  providerHost: string;
  priceCents: number | null;
  currency: 'cad' | 'usd' | null;
  confirmationNumber: string | null;
  amountCents: number | null;
  holdMinutes: number | null;
  /** True when a new run will start. False when it will not. */
  rerun: boolean;
  language: string | null;
}

export const PAYMENT_NOTICE_TOOL = 'payment_handoff_notice';
export const PAYMENT_NOTICE_TOOL_DESCRIPTION =
  'Write the short bubbles the parent sees about this payment, from the facts.';
export const PAYMENT_NOTICE_MAX_TOKENS = 300;

export const paymentNoticeSchema = z.object({ text: z.string() });
export const PAYMENT_NOTICE_TOOL_SCHEMA = {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
} as const;

export function paymentNoticeUserMessage(facts: PaymentNoticeFacts, violation: string | null): string {
  return JSON.stringify({ facts, violation });
}

export function paymentNoticeViolations(text: string, facts: PaymentNoticeFacts): string[] {
  const out: string[] = [];
  const tidy = text.trim();
  if (!tidy) out.push('empty');
  const links = foreignLinks(tidy, {
    handed: facts.link ? [facts.link] : [],
    email: null,
    words: [],
  });
  if (facts.link && !tidy.includes(facts.link)) out.push('missing the hand-off link');
  if (facts.moment === 'nudge' && tidy.includes('://')) out.push('a nudge carries no link');
  if (links.length > 0) {
    noteLinkGate('payment-handoff', 'redraft');
    out.push(`contains another link: ${links.join(', ')}`);
  }
  if (hasGarbledText(tidy)) out.push('garbled characters');
  return out;
}

function violationCodes(violations: readonly string[]): string {
  return violations.map((violation) => violation.split(':')[0] ?? violation).join('; ');
}

export type PaymentNoticeDraft =
  | { status: 'written'; text: string }
  | { status: 'absent'; reason: 'client_unavailable' | 'skill_unavailable' }
  | { status: 'unwritten'; reason: string };

function absent(reason: 'client_unavailable' | 'skill_unavailable'): PaymentNoticeDraft {
  console.info({ reason }, 'payment handoff: notice not sent');
  return { status: 'absent', reason };
}

function unwritten(reason: string): PaymentNoticeDraft {
  console.info({ reason }, 'payment handoff: notice not sent');
  return { status: 'unwritten', reason };
}

export function createPaymentNoticeWriter(
  client: () => AgentClient | null | Promise<AgentClient | null>,
): { write(facts: PaymentNoticeFacts): Promise<PaymentNoticeDraft> } {
  return {
    async write(facts) {
      let resolved: AgentClient | null;
      try {
        resolved = await client();
      } catch {
        return absent('client_unavailable');
      }
      if (!resolved) return absent('client_unavailable');
      let skill: Awaited<ReturnType<typeof loadCronSkill>>;
      try {
        skill = await loadCronSkill('payment-handoff-notice');
      } catch {
        return absent('skill_unavailable');
      }
      let note: string | null = null;
      let codes = '';
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const { value } = await forceToolJson({
            client: resolved,
            lane: pickLane(skill.meta.task),
            system: skill.instructions,
            userMessage: paymentNoticeUserMessage(facts, note),
            toolName: PAYMENT_NOTICE_TOOL,
            toolDescription: PAYMENT_NOTICE_TOOL_DESCRIPTION,
            inputJsonSchema: PAYMENT_NOTICE_TOOL_SCHEMA,
            schema: paymentNoticeSchema,
            maxTokens: PAYMENT_NOTICE_MAX_TOKENS,
          });
          const violations = paymentNoticeViolations(value.text, facts);
          if (violations.length === 0) {
            const tidy = tidyOutcomeText(value.text);
            return tidy ? { status: 'written', text: tidy } : unwritten('empty');
          }
          note = violations.join('; ');
          codes = violationCodes(violations);
        } catch {
          return unwritten('model_failed');
        }
      }
      return unwritten(codes || 'violations');
    },
  };
}
