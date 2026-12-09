import type { Database } from '@hale/db';
import { outcomeBubbles } from '../outcome-reply';
import { paymentHandoffEnabled, paymentRerunMode } from './flag';
import { applyPaymentDetection } from './handoff';
import { paidCalendarFacts, type PaymentNoticeFacts } from './notice';
import type { PaymentPageFacts } from './page-read';
import { recordPaidBooking } from './paid';
import type { PaymentReading } from './read';
import type { PaymentReplyReading } from './reply-read';
import { rerunOne, noticeFacts } from './poll';
import {
  auditPaymentHandoff,
  markEngaged,
  markOpened,
  openReplyAttempt,
  setAttemptStatus,
} from './store';

/**
 * A parent text about an open handoff. The model classifies it. Unrelated returns null
 * so the rest of the signup lane can read the same text. This module does not import
 * the signup runner.
 */
export interface PaymentReplyTurn {
  claimed: true;
  outcome: string;
  reply: string | null;
  replies?: string[];
  deliverOnThread: true;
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
  write(facts: PaymentNoticeFacts): Promise<
    | { status: 'written'; text: string }
    | { status: 'absent' | 'unwritten'; reason: string }
  >;
  stopBrowser(browserId: string): Promise<void>;
  page(input: { familyId: string; ref: string; reason: string }): Promise<void>;
}

export async function answerPaymentHandoff(
  database: Database,
  input: { familyId: string; parentUserId: string; body: string; now: Date },
  ports: PaymentReplyPorts,
): Promise<PaymentReplyTurn | null> {
  if (!paymentHandoffEnabled()) return null;
  const attempt = await openReplyAttempt(database, input);
  if (!attempt) return null;
  const reading = await ports.classify({
    text: input.body,
    status: attempt.status,
    program: attempt.programLabel,
    providerHost: attempt.providerHost,
  });
  if (!reading || reading.verdict === 'unrelated') return null;
  await markEngaged(database, { id: attempt.id, now: input.now });

  if (reading.verdict === 'unclear') {
    return {
      claimed: true,
      outcome: 'payment_unclear',
      reply: reading.question,
      replies: outcomeBubbles(reading.question),
      deliverOnThread: true,
    };
  }

  if (reading.verdict === 'start') {
    await markOpened(database, { id: attempt.id, now: input.now });
    return {
      claimed: true,
      outcome: 'payment_start',
      reply: null,
      deliverOnThread: true,
    };
  }

  if (reading.verdict === 'never_mind') {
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
  const detected = page.read === 'ok' ? await ports.readDetection({
    source: 'page',
    providerHost: attempt.providerHost,
    page,
  }) : null;
  if (detected) {
    const moved = await applyPaymentDetection(database, attempt, {
      ...detected,
      source: 'page',
      now: input.now,
    });
    if (moved?.to === 'paid') {
      const booked = await recordPaidBooking(database, moved.attempt, input.now);
      const calendarUrl = 'calendarUrl' in booked ? booked.calendarUrl : null;
      const google = 'google' in booked ? booked.google : null;
      const calendar = paidCalendarFacts(google, calendarUrl);
      return sendMoment(database, moved.attempt, 'paid', input.now, ports, {
        calendarUrl: calendar.link,
        calendar: calendar.calendar,
      });
    }
  }
  return sendMoment(database, attempt, 'not_paid_yet', input.now, ports);
}

async function sendMoment(
  _database: Database,
  attempt: {
    id: string;
    familyId: string;
    status: string;
    programLabel: string | null;
    providerHost: string;
    quotedCents: number | null;
    currency: 'cad' | 'usd' | null;
    confirmationNumber: string | null;
    amountCents: number | null;
    holdExpiresAt: Date;
    childId: string | null;
  },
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
