import { type AgentClient, hasGarbledText, pickLane } from '@hale/agent';
import { z } from 'zod';
import { loadCronSkill } from '~/lib/cron/skill';
import { foreignLinks, noteLinkGate } from '~/lib/format/link-shape';
import { forceToolJson } from '~/lib/pipeline/structured';
import { outcomeBubbles, tidyOutcomeText } from '../outcome-reply';

/**
 * The text a parent sees about a payment handoff. The model writes it. There is no
 * fixed line here. A missing client, skill or a draft that cannot leave returns null
 * and the caller sends nothing.
 */

export const PAYMENT_NOTICE_MOMENTS = [
  'pay_link',
  'nudge',
  'starting',
  'paid',
  'session_dropped',
  'ready_again',
  'full',
  'gave_up',
  'declined',
  'unsure',
  'never_mind',
  'not_paid_yet',
  'try_again_queued',
  'try_again_held',
  'expired_retry',
  'expired_idle',
] as const;

export type PaymentNoticeMoment = (typeof PAYMENT_NOTICE_MOMENTS)[number];

/** Spec §4.5: the hold ending sends no parent text. A later ready page does. */
const SILENT_MOMENTS = new Set<PaymentNoticeMoment>(['expired_retry', 'expired_idle']);

export function paymentMomentSends(moment: PaymentNoticeMoment): boolean {
  return !SILENT_MOMENTS.has(moment);
}

/** What the confirmation may say about the calendar. A skip is not a Google add. */
export function paidCalendarFacts(
  google: string | null,
  calendarUrl: string | null,
): { calendar: PaymentCalendarFact; link: string | null } {
  if (google === 'written') return { calendar: 'google', link: null };
  if (google === 'failed') return { calendar: 'google_failed', link: calendarUrl };
  if (calendarUrl) return { calendar: 'hale', link: calendarUrl };
  return { calendar: 'none', link: null };
}

export type PaymentCalendarFact = 'google' | 'hale' | 'google_failed' | 'none';

export interface PaymentNoticeFacts {
  moment: PaymentNoticeMoment;
  /** The one link this text may carry. A Hale /l link, a calendar file, or the provider's own page. Never a live-view URL. */
  link: string | null;
  program: string | null;
  childFirstName: string | null;
  providerHost: string;
  /** Municipality or provider short name. Null when unknown. */
  city: string | null;
  /** Day and time already formatted for the parent. Null when unknown. */
  dayTime: string | null;
  priceCents: number | null;
  currency: 'cad' | 'usd' | null;
  confirmationNumber: string | null;
  amountCents: number | null;
  /** First class, formatted. Null when the provider did not list one. */
  firstClass: string | null;
  holdMinutes: number | null;
  /** Minutes left on the hold, already rounded. Null when it does not apply. */
  minsLeft: number | null;
  /** Where a paid session landed. Null when this text is not a confirmation. */
  calendar: PaymentCalendarFact | null;
  /** False when nothing was charged. Null when this text is not about a charge. */
  charged: boolean | null;
  /** True when the provider has a waitlist. Null when this text is not about a full class. */
  waitlist: boolean | null;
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

export function paymentNoticeUserMessage(
  facts: PaymentNoticeFacts,
  violation: string | null,
): string {
  return JSON.stringify({ facts, violation });
}

const BUBBLE_MAX = 80;

/** Shape the send path retries on. The spec sentences are not in here. */
export function paymentNoticeShape(text: string, facts: PaymentNoticeFacts): string[] {
  const problems: string[] = [];
  const bubbles = outcomeBubbles(text);
  if (bubbles.length === 0) problems.push('no bubbles');
  const lineCap = facts.moment === 'full' ? 4 : 2;
  for (const bubble of bubbles) {
    if (bubble.length > BUBBLE_MAX) problems.push('a bubble is over 80 characters');
    const lines = bubble.split('\n').filter((line) => line.trim().length > 0);
    if (lines.length > lineCap) problems.push('a bubble has too many lines');
  }
  const link = facts.link?.trim() ?? '';
  if (link) {
    if (!bubbles.includes(link)) problems.push('the link is not its own bubble');
    if (bubbles.some((bubble) => bubble !== link && bubble.includes(link))) {
      problems.push('the link sits inside another bubble');
    }
  }
  if (/\bfounding\b/i.test(text)) problems.push('founding');
  if (/browser-use\.com/i.test(text)) problems.push('browser-use.com');
  return problems;
}

export function paymentNoticeViolations(text: string, facts: PaymentNoticeFacts): string[] {
  const out: string[] = [];
  const tidy = text.trim();
  if (!facts || SILENT_MOMENTS.has(facts.moment)) {
    if (tidy) out.push('this moment sends nothing');
    return out;
  }
  if (!tidy) out.push('empty');
  const links = foreignLinks(tidy, {
    handed: facts.link ? [facts.link] : [],
    email: null,
    words: [],
  });
  if (facts.link && !tidy.includes(facts.link)) out.push('missing the hand-off link');
  if (!facts.link && tidy.includes('://')) out.push('a link was not handed');
  if (links.length > 0) {
    noteLinkGate('payment-handoff', 'redraft');
    out.push(`contains another link: ${links.join(', ')}`);
  }
  if (hasGarbledText(tidy)) out.push('garbled characters');
  out.push(...paymentNoticeShape(tidy, facts));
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
      if (!paymentMomentSends(facts.moment)) return unwritten('silent');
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
