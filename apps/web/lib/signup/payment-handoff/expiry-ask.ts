import { type AgentClient, hasGarbledText, pickLane } from '@hale/agent';
import { type Database, type PaymentAttempt, schema } from '@hale/db';
import { and, eq, inArray, isNull, like, lte, or } from 'drizzle-orm';
import { z } from 'zod';
import { resolveReplyClient } from '~/lib/channel/reply-copy/client';
import { loadCronSkill } from '~/lib/cron/skill';
import { foreignLinks, noteLinkGate } from '~/lib/format/link-shape';
import { forceToolJson } from '~/lib/pipeline/structured';
import { outcomeBubbles, tidyOutcomeText } from '../outcome-reply';
import { askStamp } from '../store';
import { paymentHoldExpiryAskEnabled } from './expiry-ask-flag';
import { paymentHandoffEnabled } from './flag';
import { attemptById, auditPaymentHandoff, childName, recordRerun } from './store';

/**
 * A hold that ran out asks the parent once. It does not requeue a Browser Use run.
 * The model writes the text. A second poll does not send the ask again.
 */

export const EXPIRY_ASK_MOMENT = 'expired_ask';
export const EXPIRY_ASK_DEDUPE = (attemptId: string) => `payment-handoff:${attemptId}:expired_ask`;

const ASK_OPEN = ['ask_pending', 'ask_unsent'] as const;
const STALE_ASK_MS = 2 * 60_000;

export interface ExpiryAskFacts {
  childFirstName: string | null;
  program: string | null;
  holdExpired: true;
  askToRetry: true;
}

export type ExpiryAskDraft =
  | { status: 'written'; text: string }
  | { status: 'absent'; reason: string }
  | { status: 'unwritten'; reason: string };

export interface ExpiryAskPorts {
  writeExpiryAsk?(facts: ExpiryAskFacts): Promise<ExpiryAskDraft>;
  deliver(input: {
    familyId: string;
    parentUserId: string;
    bubbles: string[];
    dedupeKey: string;
    now: Date;
  }): Promise<'sent' | 'failed' | 'withheld'>;
  stopBrowser(browserId: string): Promise<void>;
  page(input: { familyId: string; ref: string; reason: string }): Promise<void>;
}

const BUBBLE_MAX = 80;
const TOOL = 'payment_handoff_expiry_ask';
const schemaOut = z.object({ text: z.string() });

export function expiryAskUserMessage(facts: ExpiryAskFacts, violation: string | null): string {
  return JSON.stringify({ facts, violation });
}

export function expiryAskViolations(text: string): string[] {
  const out: string[] = [];
  const tidy = text.trim();
  if (!tidy) out.push('empty');
  const links = foreignLinks(tidy, { handed: [], email: null, words: [] });
  if (tidy.includes('://')) out.push('a link was not handed');
  if (links.length > 0) {
    noteLinkGate('payment-handoff', 'redraft');
    out.push(`contains another link: ${links.join(', ')}`);
  }
  if (hasGarbledText(tidy)) out.push('garbled characters');
  if (/\bfounding\b/i.test(tidy)) out.push('founding');
  const bubbles = outcomeBubbles(tidy);
  if (bubbles.length === 0) out.push('no bubbles');
  if (bubbles.length > 2) out.push('too many bubbles');
  for (const bubble of bubbles) {
    if (bubble.length > BUBBLE_MAX) out.push('a bubble is over 80 characters');
  }
  return out;
}

export function createExpiryAskWriter(
  client: () => AgentClient | null | Promise<AgentClient | null>,
): { write(facts: ExpiryAskFacts): Promise<ExpiryAskDraft> } {
  return {
    async write(facts) {
      let resolved: AgentClient | null;
      try {
        resolved = await client();
      } catch {
        return { status: 'absent', reason: 'client_unavailable' };
      }
      if (!resolved) return { status: 'absent', reason: 'client_unavailable' };
      let skill: Awaited<ReturnType<typeof loadCronSkill>>;
      try {
        skill = await loadCronSkill('payment-handoff-expiry-ask');
      } catch {
        return { status: 'absent', reason: 'skill_unavailable' };
      }
      let note: string | null = null;
      let codes = '';
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const { value } = await forceToolJson({
            client: resolved,
            lane: pickLane(skill.meta.task),
            system: skill.instructions,
            userMessage: expiryAskUserMessage(facts, note),
            toolName: TOOL,
            toolDescription: 'Write the short ask the parent sees after a payment hold ran out.',
            inputJsonSchema: {
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
            },
            schema: schemaOut,
            maxTokens: 300,
          });
          const violations = expiryAskViolations(value.text);
          if (violations.length === 0) {
            const tidy = tidyOutcomeText(value.text);
            return tidy
              ? { status: 'written', text: tidy }
              : { status: 'unwritten', reason: 'empty' };
          }
          note = violations.join('; ');
          codes = violations.map((item) => item.split(':')[0] ?? item).join('; ');
        } catch {
          return { status: 'unwritten', reason: 'model_failed' };
        }
      }
      return { status: 'unwritten', reason: codes || 'violations' };
    },
  };
}

const productionWriter = createExpiryAskWriter(() => resolveReplyClient(undefined));

export async function askAfterHoldExpiry(
  database: Database,
  attempt: PaymentAttempt,
  now: Date,
  ports: ExpiryAskPorts,
): Promise<string> {
  if (!paymentHandoffEnabled(attempt.familyId)) return 'flag_off';
  if (!paymentHoldExpiryAskEnabled()) return 'ask_flag_off';
  const current = (await attemptById(database, attempt.id)) ?? attempt;
  if (current.status !== 'expired') return 'not_expired';
  if (current.rerunResult === 'asked' || current.rerunResult === 'charged') {
    return current.rerunResult;
  }
  if (current.amountCents !== null) {
    await recordRerun(database, { id: current.id, now, result: 'charged' });
    return 'charged';
  }
  if (current.browserId) {
    try {
      await ports.stopBrowser(current.browserId);
    } catch (err) {
      console.error(
        { attemptId: current.id, error: err instanceof Error ? err.name : 'unknown' },
        'payment handoff: the old browser did not stop',
      );
    }
  }
  if (current.offerId) {
    await reopenOfferForNewYes(database, {
      offerId: current.offerId,
      familyId: current.familyId,
      now,
    });
  }
  const claimed = await claimExpiryAsk(database, { id: current.id, now });
  if (!claimed) {
    const fresh = await attemptById(database, current.id);
    return fresh?.rerunResult ?? 'ask_pending';
  }
  const facts: ExpiryAskFacts = {
    childFirstName: current.childId
      ? await childName(database, { familyId: current.familyId, childId: current.childId })
      : null,
    program: current.programLabel,
    holdExpired: true,
    askToRetry: true,
  };
  const write = ports.writeExpiryAsk ?? ((input) => productionWriter.write(input));
  const draft = await write(facts);
  if (draft.status !== 'written') {
    await markExpiryAsk(database, { id: current.id, now, result: 'ask_unsent' });
    if (draft.status !== 'absent') {
      await ports.page({ familyId: current.familyId, ref: current.id, reason: draft.reason });
    } else {
      console.info(
        { attemptId: current.id, reason: draft.reason, absent: 'expiry_ask' },
        'payment handoff: expiry ask not sent',
      );
    }
    return 'ask_unsent';
  }
  const dedupeKey = EXPIRY_ASK_DEDUPE(current.id);
  const sent = await ports.deliver({
    familyId: current.familyId,
    parentUserId: current.parentUserId,
    bubbles: outcomeBubbles(draft.text),
    dedupeKey,
    now,
  });
  if (sent !== 'sent') {
    await markExpiryAsk(database, { id: current.id, now, result: 'ask_unsent' });
    console.info(
      { attemptId: current.id, sent, absent: 'expiry_ask' },
      'payment handoff: expiry ask not sent',
    );
    return 'ask_unsent';
  }
  if (current.offerId) {
    await stampExpiryAsk(database, {
      familyId: current.familyId,
      parentUserId: current.parentUserId,
      offerId: current.offerId,
      dedupeKey,
    });
  }
  await markExpiryAsk(database, { id: current.id, now, result: 'asked' });
  await auditPaymentHandoff(database, {
    familyId: current.familyId,
    actor: 'system',
    attemptId: current.id,
    step: 'expired_ask',
    status: 'expired',
    host: current.providerHost,
  });
  return 'asked';
}

export async function retryExpiryAsks(
  database: Database,
  now: Date,
  ports: ExpiryAskPorts,
): Promise<void> {
  if (!paymentHoldExpiryAskEnabled()) return;
  const staleBefore = new Date(now.getTime() - STALE_ASK_MS);
  const rows = await database
    .select()
    .from(schema.paymentAttempts)
    .where(
      and(
        eq(schema.paymentAttempts.status, 'expired'),
        or(
          isNull(schema.paymentAttempts.rerunAt),
          inArray(schema.paymentAttempts.rerunResult, [...ASK_OPEN]),
        ),
      ),
    );
  for (const row of rows) {
    if (!paymentHandoffEnabled(row.familyId)) continue;
    if (
      row.rerunResult === 'ask_pending' &&
      row.rerunAt &&
      row.rerunAt.getTime() > staleBefore.getTime()
    ) {
      continue;
    }
    await askAfterHoldExpiry(database, row, now, ports);
  }
}

async function reopenOfferForNewYes(
  database: Database,
  input: { offerId: string; familyId: string; now: Date },
): Promise<void> {
  const offers = schema.authorizedSignupOffers;
  await database
    .update(offers)
    .set({
      status: 'pending',
      planAlreadyOpen: true,
      planResume: null,
      planLeaseUntil: null,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(offers.id, input.offerId),
        eq(offers.familyId, input.familyId),
        eq(offers.status, 'handed_back'),
      ),
    );
}

async function claimExpiryAsk(
  database: Database,
  input: { id: string; now: Date },
): Promise<boolean> {
  const staleBefore = new Date(input.now.getTime() - STALE_ASK_MS);
  const [row] = await database
    .update(schema.paymentAttempts)
    .set({ rerunAt: input.now, rerunResult: 'ask_pending', updatedAt: input.now })
    .where(
      and(
        eq(schema.paymentAttempts.id, input.id),
        eq(schema.paymentAttempts.status, 'expired'),
        or(
          isNull(schema.paymentAttempts.rerunAt),
          eq(schema.paymentAttempts.rerunResult, 'ask_unsent'),
          and(
            eq(schema.paymentAttempts.rerunResult, 'ask_pending'),
            lte(schema.paymentAttempts.rerunAt, staleBefore),
          ),
        ),
      ),
    )
    .returning({ id: schema.paymentAttempts.id });
  return Boolean(row);
}

async function markExpiryAsk(
  database: Database,
  input: { id: string; now: Date; result: 'asked' | 'ask_unsent' },
): Promise<void> {
  await database
    .update(schema.paymentAttempts)
    .set({ rerunResult: input.result, updatedAt: input.now })
    .where(
      and(
        eq(schema.paymentAttempts.id, input.id),
        eq(schema.paymentAttempts.rerunResult, 'ask_pending'),
      ),
    );
}

async function stampExpiryAsk(
  database: Database,
  input: { familyId: string; parentUserId: string; offerId: string; dedupeKey: string },
): Promise<void> {
  const [message] = await database
    .select({ id: schema.channelMessages.id })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, input.familyId),
        eq(schema.channelMessages.parentUserId, input.parentUserId),
        like(schema.channelMessages.dedupeKey, `${input.dedupeKey}:%`),
      ),
    )
    .limit(1);
  if (!message) return;
  const keep = await askStamp(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    offerIds: [input.offerId],
  })();
  await keep(message.id);
}

/** A yes after this ask must be read by the plan lane, not the old handoff rerun. */
export function expiryAskHoldsReply(attempt: Pick<PaymentAttempt, 'status'>): boolean {
  return paymentHoldExpiryAskEnabled() && attempt.status === 'expired';
}
