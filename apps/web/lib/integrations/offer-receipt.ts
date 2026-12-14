import { type AgentClient, pickLane } from '@hale/agent';
import { z } from 'zod';
import { smsSegments } from '~/lib/channel/sms-segments';
import { loadCronSkill } from '~/lib/cron/skill';
import { modelConfigured } from '~/lib/pipeline/client';
import { forceToolJson } from '~/lib/pipeline/structured';

/**
 * The one line a parent reads after a calendar offer is answered.
 *
 * The facts are decided before this runs. This module only writes them down. A line
 * that drops the title or the rendered instant is not sent: those are the only words
 * that make the receipt true. There is no template to fall back to (rule #11 names
 * the miss `receipt_unsent`).
 */

const MAX_TOKENS = 128;
const MAX_SEGMENTS = 2;

const receiptSchema = z.object({
  line: z.string(),
});

const receiptJsonSchema = {
  type: 'object',
  properties: {
    line: {
      type: 'string',
      description:
        'The one text message, in the language of parentReply. Include the title exactly. Say the same day and clock in that language. Never use 您.',
    },
  },
  required: ['line'],
} as const;

export interface OfferReceiptFacts {
  happened: 'added' | 'declined';
  title: string;
  /** The instant, already rendered the same way the offer named it. */
  when: string;
  parentReply: string;
}

export interface OfferReceiptWriter {
  write(facts: OfferReceiptFacts): Promise<string | null>;
}

/** Day and clock from an English rendering such as "Sunday, Oct 4 at 9:00 a.m." */
function instantParts(when: string): { day: string; clock: string } | null {
  const clock = when.match(/\d{1,2}:\d{2}/)?.[0];
  if (!clock) return null;
  const before = when.slice(0, when.indexOf(clock));
  const days = [...before.matchAll(/\b(\d{1,2})\b/g)].map((match) => match[1] ?? '');
  const day = days.at(-1);
  if (!day) return null;
  return { day, clock };
}

function hasNumber(text: string, value: string): boolean {
  const needle = String(Number(value));
  if (!needle || needle === 'NaN') return false;
  let from = 0;
  while (from <= text.length - needle.length) {
    const at = text.indexOf(needle, from);
    if (at < 0) return false;
    const before = at === 0 ? '' : text.charAt(at - 1);
    const after = text.charAt(at + needle.length);
    if ((before < '0' || before > '9') && (after < '0' || after > '9')) return true;
    from = at + 1;
  }
  return false;
}

/** The same instant: the English phrase, or that day and clock said in another language. */
function instantNamed(text: string, when: string): boolean {
  if (text.includes(when)) return true;
  const parts = instantParts(when);
  if (!parts) return false;
  const normalized = text.replaceAll('：', ':');
  const [hour, minute] = parts.clock.split(':');
  const clocks = [`${parts.clock}`, `${Number(hour)}:${minute}`];
  return hasNumber(normalized, parts.day) && clocks.some((clock) => normalized.includes(clock));
}

/** Why a line cannot be sent. Empty means it can. */
export function receiptLineProblems(line: string, facts: OfferReceiptFacts): string[] {
  const text = line.trim();
  const out: string[] = [];
  if (text === '') out.push('empty');
  if (facts.title && !text.includes(facts.title)) out.push('missing the title');
  if (text.includes('您')) out.push('formal 您: write the way a friend texts');
  if (!instantNamed(text, facts.when)) out.push('missing the day and time');
  if (text !== '' && smsSegments(text) > MAX_SEGMENTS) out.push('longer than two texts');
  return out;
}

/** A line is sendable when it carries both facts and fits in two segments. */
export function receiptLineOk(line: string, facts: OfferReceiptFacts): boolean {
  return receiptLineProblems(line, facts).length === 0;
}

export function offerReceiptUserMessage(
  facts: OfferReceiptFacts,
  violation: string | null,
): string {
  return JSON.stringify({
    happened: facts.happened,
    title: facts.title,
    when: facts.when,
    parentReply: facts.parentReply.slice(0, 1600),
    violation,
  });
}

export function createOfferReceiptWriter(client: () => AgentClient): OfferReceiptWriter {
  return {
    async write(facts) {
      if (!modelConfigured()) return null;
      let resolved: AgentClient;
      try {
        resolved = client();
      } catch (err) {
        console.info(
          { status: 'receipt_unsent', reason: 'client_unavailable', detail: className(err) },
          'offer receipt',
        );
        return null;
      }
      let skill: Awaited<ReturnType<typeof loadCronSkill>>;
      try {
        skill = await loadCronSkill('offer-receipt');
      } catch (err) {
        console.info(
          { status: 'receipt_unsent', reason: 'skill_unavailable', detail: className(err) },
          'offer receipt',
        );
        return null;
      }
      try {
        let violation: string | null = null;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const { value } = await forceToolJson({
            client: resolved,
            lane: pickLane(skill.meta.task),
            system: skill.instructions,
            userMessage: offerReceiptUserMessage(facts, violation),
            toolName: 'receipt',
            toolDescription: 'Write the one short receipt for this calendar offer.',
            inputJsonSchema: receiptJsonSchema,
            schema: receiptSchema,
            maxTokens: MAX_TOKENS,
          });
          const line = value.line.trim();
          const problems = receiptLineProblems(line, facts);
          if (problems.length === 0) return line;
          violation = problems.join('; ');
        }
        console.info({ status: 'receipt_unsent', reason: 'rejected' }, 'offer receipt');
        return null;
      } catch (err) {
        console.info(
          { status: 'receipt_unsent', reason: 'model_failed', detail: className(err) },
          'offer receipt',
        );
        return null;
      }
    },
  };
}

function className(err: unknown): string {
  return err instanceof Error ? err.constructor.name : 'unknown';
}
