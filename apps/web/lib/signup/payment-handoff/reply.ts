import type { Database, PaymentAttempt } from '@hale/db';
import { outcomeBubbles } from '../outcome-reply';
import { laterClassAfterHandoff } from './asked-after';
import { expiryAskHoldsReply } from './expiry-ask';
import { paymentHandoffEnabled, paymentRerunMode } from './flag';
import { applyPaymentDetection } from './handoff';
import type { PaymentNoticeFacts } from './notice';
import type { PaymentPageFacts } from './page-read';
import type { PaidBooking } from './paid';
import { finishPaidAttempt, noticeFacts, rerunOne } from './poll';
import type { PaymentReading } from './read';
import type { PaymentReplyReading } from './reply-read';
import {
  auditPaymentHandoff,
  childName,
  markEngaged,
  markOpened,
  openReplyAttempt,
  setAttemptStatus,
} from './store';

/**
 * A parent text about an open handoff. The model classifies it. Unrelated returns null
 * so the rest of the signup lane can read the same text. Unclear does not mark the
 * handoff engaged. When `yieldUnclear` is set, unclear also returns null so a live
 * signup offer can read the same text. Only a clear handoff verdict engages or
 * reruns. This module does not import the signup runner.
 */
export interface PaymentReplyTurn {
  claimed: true;
  outcome: string;
  reply: string | null;
  replies?: string[];
  /** False when this turn already sent the text, so the inbound handler must not send it again. */
  deliverOnThread: boolean;
  unsent?: 'reply_unwritten';
}

export interface PaymentReplyPorts {
  classify(input: {
    text: string;
    status: string;
    program: string | null;
    providerHost: string;
  }): Promise<PaymentReplyReading | null>;
  readPage(input: { browserId: string | null; providerHost: string }): Promise<PaymentPageFacts>;
  readDetection(input: {
    source: 'page';
    providerHost: string;
    page: PaymentPageFacts;
  }): Promise<PaymentReading | null>;
  recordBooking(attempt: PaymentAttempt, now: Date): Promise<PaidBooking>;
  write(
    facts: PaymentNoticeFacts,
  ): Promise<
    { status: 'written'; text: string } | { status: 'absent' | 'unwritten'; reason: string }
  >;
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

export async function answerPaymentHandoff(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    body: string;
    now: Date;
    /**
     * A live signup ask or parked offer is waiting on this parent. An unclear
     * handoff reading then leaves the text for that offer, and does not claim it.
     */
    yieldUnclear?: boolean;
  },
  ports: PaymentReplyPorts,
): Promise<PaymentReplyTurn | null> {
  if (!paymentHandoffEnabled(input.familyId)) return null;
  const attempt = await openReplyAttempt(database, input);
  if (!attempt) return null;
  // A later class is a different page. This handoff must not answer with its own.
  if (await laterClassAfterHandoff(database, { attempt, body: input.body, now: input.now })) {
    return null;
  }
  const reading = await ports.classify({
    text: input.body,
    status: attempt.status,
    program: attempt.programLabel,
    providerHost: attempt.providerHost,
  });
  if (!reading || reading.verdict === 'unrelated') return null;

  if (reading.verdict === 'unclear') {
    // Unclear is not a reply about this handoff. Engaging it would let a later
    // expiry requeue the old signup (VIL-993).
    if (input.yieldUnclear) return null;
    return {
      claimed: true,
      outcome: 'payment_unclear',
      reply: reading.question,
      replies: outcomeBubbles(reading.question),
      deliverOnThread: true,
    };
  }

  await markEngaged(database, { id: attempt.id, now: input.now });

  if (reading.verdict === 'start') {
    await markOpened(database, { id: attempt.id, now: input.now });
    return sendMoment(database, attempt, 'starting', input.now, ports);
  }

  if (reading.verdict === 'never_mind') {
    if (attempt.browserId) {
      try {
        await ports.stopBrowser(attempt.browserId);
      } catch (err) {
        console.error(
          { attemptId: attempt.id, error: err instanceof Error ? err.name : 'unknown' },
          'payment handoff: the browser did not stop',
        );
      }
    }
    await setAttemptStatus(database, {
      id: attempt.id,
      from: ['ready', 'paying', 'expired', 'failed'],
      status: 'failed',
      now: input.now,
    });
    await auditPaymentHandoff(database, {
      familyId: attempt.familyId,
      actor: attempt.parentUserId,
      attemptId: attempt.id,
      step: 'never_mind',
      status: 'failed',
      host: attempt.providerHost,
    });
    return sendMoment(database, attempt, 'never_mind', input.now, ports);
  }

  if (reading.verdict === 'try_again') {
    if (attempt.status === 'ready' || attempt.status === 'paying') {
      return sendMoment(database, attempt, 'try_again_held', input.now, ports);
    }
    // A hold that already asked waits for a yes on that offer. Requeueing here
    // would start a Browser Use run on the old consent.
    if (expiryAskHoldsReply(attempt)) return null;
    if (paymentRerunMode() === 'never') {
      return sendMoment(database, attempt, 'expired_idle', input.now, ports, { rerun: false });
    }
    const bubbles: string[] = [];
    const result = await rerunOne(
      database,
      { ...attempt, engagedAt: attempt.engagedAt ?? input.now },
      input.now,
      {
        stopBrowser: ports.stopBrowser,
        write: ports.write,
        deliver: async (sent) => {
          bubbles.push(...sent.bubbles);
          return 'sent';
        },
        page: ports.page,
      },
    );
    if (bubbles.length > 0) {
      return {
        claimed: true,
        outcome: 'payment_try_again',
        reply: bubbles[0] ?? null,
        replies: bubbles,
        deliverOnThread: true,
      };
    }
    if (result === 'queued') {
      return sendMoment(database, attempt, 'try_again_queued', input.now, ports, { rerun: true });
    }
    return sendMoment(database, attempt, 'try_again_held', input.now, ports);
  }

  const page = await ports.readPage({
    browserId: attempt.browserId,
    providerHost: attempt.providerHost,
  });
  const detected =
    page.read === 'ok'
      ? await ports.readDetection({
          source: 'page',
          providerHost: attempt.providerHost,
          page,
        })
      : null;
  if (detected) {
    const moved = await applyPaymentDetection(database, attempt, {
      ...detected,
      source: 'page',
      now: input.now,
    });
    if (moved?.to === 'paid') {
      try {
        const finished = await finishPaidAttempt(database, moved.attempt, input.now, ports);
        if (finished.told) {
          return {
            claimed: true,
            outcome: 'payment_paid',
            reply: finished.bubbles[0] ?? null,
            replies: finished.bubbles,
            deliverOnThread: false,
          };
        }
      } catch (err) {
        console.error(
          { attemptId: attempt.id, error: err instanceof Error ? err.name : 'unknown' },
          'payment handoff: paid follow-up',
        );
      }
      return {
        claimed: true,
        outcome: 'payment_unwritten',
        reply: null,
        deliverOnThread: false,
        unsent: 'reply_unwritten',
      };
    }
  }
  return sendMoment(database, attempt, 'not_paid_yet', input.now, ports);
}

async function sendMoment(
  database: Database,
  attempt: PaymentAttempt,
  moment: PaymentNoticeFacts['moment'],
  now: Date,
  ports: PaymentReplyPorts,
  extra: {
    rerun?: boolean;
    calendarUrl?: string | null;
    calendar?: PaymentNoticeFacts['calendar'];
  } = {},
): Promise<PaymentReplyTurn> {
  const facts = noticeFacts(attempt, moment, now, extra);
  if (attempt.childId) {
    facts.childFirstName = await childName(database, {
      familyId: attempt.familyId,
      childId: attempt.childId,
    });
  }
  if (moment === 'starting') {
    // A live hold's /l/ page is where the parent pays. After the hold ends that
    // page is stale, so the class registration page goes instead.
    const holdOpen =
      (attempt.status === 'ready' || attempt.status === 'paying') &&
      attempt.holdExpiresAt.getTime() > now.getTime();
    if (holdOpen && attempt.payUrl) facts.link = attempt.payUrl;
    else if (attempt.registrationUrl) facts.link = attempt.registrationUrl;
  }
  if (extra.calendar) facts.calendar = extra.calendar;
  if (extra.calendarUrl) facts.link = extra.calendarUrl;
  const draft = await ports.write(facts);
  if (draft.status !== 'written') {
    await ports.page({ familyId: attempt.familyId, ref: attempt.id, reason: draft.reason });
    return {
      claimed: true,
      outcome: 'payment_unwritten',
      reply: null,
      deliverOnThread: true,
      unsent: 'reply_unwritten',
    };
  }
  const replies = outcomeBubbles(draft.text);
  return {
    claimed: true,
    outcome: `payment_${moment}`,
    reply: replies[0] ?? null,
    replies,
    deliverOnThread: true,
  };
}
