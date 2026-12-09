import type { Database, PaymentAttempt } from '@hale/db';
import { outcomeBubbles } from '../outcome-reply';
import { paymentRerunMode, rerunAllowed } from './flag';
import { applyPaymentDetection } from './handoff';
import type { PaymentMailFetch } from './mail';
import { nextMailDue } from './machine';
import {
  paidCalendarFacts,
  paymentMomentSends,
  type PaymentCalendarFact,
  type PaymentNoticeFacts,
  type PaymentNoticeMoment,
} from './notice';
import type { PaymentPageFacts } from './page-read';
import { recordPaidBooking } from './paid';
import type { PaymentReadInput, PaymentReading } from './read';
import {
  attemptById,
  auditPaymentHandoff,
  childName,
  claimMailCheck,
  claimNudge,
  claimPageRead,
  openPastHold,
  recordMailOutcome,
  recordRerun,
  releaseNudge,
  requeuePlanOffer,
  setAttemptStatus,
} from './store';

export interface PaymentPollPorts {
  readPage(input: { browserId: string | null; providerHost: string }): Promise<PaymentPageFacts>;
  readMail(input: {
    familyId: string;
    parentUserId: string;
    providerHost: string;
    since: Date;
  }): Promise<PaymentMailFetch>;
  classify(input: PaymentReadInput): Promise<PaymentReading | null>;
  write(facts: PaymentNoticeFacts): Promise<
    | { status: 'written'; text: string }
    | { status: 'absent'; reason: string }
    | { status: 'unwritten'; reason: string }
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

export interface PaymentPollReport {
  page: string;
  mail: string;
  expired: number;
  nudge: string;
  reruns: number;
}

export async function pollPaymentHandoffs(
  database: Database,
  now: Date,
  ports: PaymentPollPorts,
): Promise<PaymentPollReport> {
  const report: PaymentPollReport = {
    page: 'none',
    mail: 'none',
    expired: 0,
    nudge: 'none',
    reruns: 0,
  };

  const page = await claimPageRead(database, now).catch(() => null);
  if (page) report.page = await readOnePage(database, page, now, ports);

  const mail = await claimMailCheck(database, now).catch(() => null);
  if (mail) report.mail = await readOneMail(database, mail, now, ports);

  const due = await openPastHold(database, now);
  for (const attempt of due) {
    const current = (await attemptById(database, attempt.id)) ?? attempt;
    if (current.status !== 'ready' && current.status !== 'paying') continue;
    const moved = await setAttemptStatus(database, {
      id: current.id,
      from: ['ready', 'paying'],
      status: 'expired',
      now,
    });
    if (!moved) continue;
    report.expired += 1;
    await auditPaymentHandoff(database, {
      familyId: moved.familyId,
      actor: 'system',
      attemptId: moved.id,
      step: 'expired',
      status: 'expired',
      host: moved.providerHost,
    });
    await rerunOne(database, moved, now, ports);
    report.reruns += 1;
  }

  report.nudge = await nudgeOne(database, now, ports);
  return report;
}

async function readOnePage(
  database: Database,
  attempt: PaymentAttempt,
  now: Date,
  ports: PaymentPollPorts,
): Promise<string> {
  const facts = await ports.readPage({
    browserId: attempt.browserId,
    providerHost: attempt.providerHost,
  });
  if (facts.read !== 'ok') return facts.read;
  const reading = await ports.classify({
    source: 'page',
    providerHost: attempt.providerHost,
    page: facts,
  });
  if (!reading) return 'unread';
  await onReading(database, attempt, reading, 'page', now, ports);
  return reading.outcome;
}

async function readOneMail(
  database: Database,
  attempt: PaymentAttempt,
  now: Date,
  ports: PaymentPollPorts,
): Promise<string> {
  const nextDue = nextMailDue(attempt.createdAt, attempt.mailChecks);
  let fetched: Awaited<ReturnType<PaymentPollPorts['readMail']>>;
  try {
    fetched = await ports.readMail({
      familyId: attempt.familyId,
      parentUserId: attempt.parentUserId,
      providerHost: attempt.providerHost,
      since: attempt.createdAt,
    });
  } catch (err) {
    await recordMailOutcome(database, {
      id: attempt.id,
      now,
      messageId: null,
      outcome: 'unreadable',
      nextDue,
    });
    console.error(
      { attemptId: attempt.id, error: err instanceof Error ? err.name : 'unknown' },
      'payment handoff: mail',
    );
    return 'unreadable';
  }
  if (fetched.status !== 'message') {
    const outcome = fetched.status === 'other_sender' ? 'other_sender' : fetched.status;
    await recordMailOutcome(database, {
      id: attempt.id,
      now,
      messageId: fetched.status === 'other_sender' ? fetched.messageId : null,
      outcome,
      nextDue,
    });
    console.info({ attemptId: attempt.id, outcome }, 'payment handoff: mail');
    return outcome;
  }
  const reading = await ports.classify({
    source: 'mail',
    providerHost: attempt.providerHost,
    mail: {
      fromDomain: fetched.fromDomain,
      subject: fetched.subject,
      excerpt: fetched.excerpt,
    },
  });
  await recordMailOutcome(database, {
    id: attempt.id,
    now,
    messageId: fetched.messageId,
    outcome: reading?.outcome ?? 'unread',
    nextDue,
  });
  console.info(
    { attemptId: attempt.id, messageId: fetched.messageId, outcome: reading?.outcome ?? 'unread' },
    'payment handoff: mail',
  );
  if (reading) await onReading(database, attempt, reading, 'mail', now, ports);
  return reading?.outcome ?? 'unread';
}

async function onReading(
  database: Database,
  attempt: PaymentAttempt,
  reading: PaymentReading,
  source: 'page' | 'mail',
  now: Date,
  ports: PaymentPollPorts,
): Promise<void> {
  const moved = await applyPaymentDetection(database, attempt, { ...reading, source, now });
  if (!moved) return;
  if (moved.to === 'paid') {
    const booked = await recordPaidBooking(database, moved.attempt, now);
    const calendarUrl = 'calendarUrl' in booked ? booked.calendarUrl : null;
    const google = 'google' in booked ? booked.google : null;
    const calendar = paidCalendarFacts(google, calendarUrl);
    await tell(database, moved.attempt, 'paid', now, ports, {
      calendarUrl: calendar.link,
      calendar: calendar.calendar,
    });
    return;
  }
  if (moved.to === 'failed') await tell(database, moved.attempt, 'declined', now, ports);
  if (moved.to === 'full') await tell(database, moved.attempt, 'full', now, ports);
  if (moved.to === 'expired') {
    await rerunOne(database, moved.attempt, now, ports);
  }
}

async function nudgeOne(
  database: Database,
  now: Date,
  ports: PaymentPollPorts,
): Promise<string> {
  const claimed = await claimNudge(database, now);
  if (!claimed) return 'none';
  const draft = await ports.write(noticeFacts(claimed, 'nudge', now, { rerun: false }));
  if (draft.status === 'absent') {
    await releaseNudge(database, claimed.id, now);
    return 'absent';
  }
  if (draft.status !== 'written') {
    await ports.page({ familyId: claimed.familyId, ref: claimed.id, reason: draft.reason });
    return 'unwritten';
  }
  const sent = await ports.deliver({
    familyId: claimed.familyId,
    parentUserId: claimed.parentUserId,
    bubbles: outcomeBubbles(draft.text),
    dedupeKey: `payment-handoff:${claimed.id}:nudge`,
    now,
  });
  return sent;
}

export async function rerunOne(
  database: Database,
  attempt: PaymentAttempt,
  now: Date,
  ports: Pick<PaymentPollPorts, 'stopBrowser' | 'write' | 'deliver' | 'page'>,
): Promise<string> {
  if (attempt.amountCents !== null) {
    await recordRerun(database, { id: attempt.id, now, result: 'charged' });
    return 'charged';
  }
  const engaged = attempt.openedAt !== null || attempt.engagedAt !== null;
  const mode = paymentRerunMode();
  if (!rerunAllowed(mode, engaged)) {
    const result = mode === 'never' ? 'skipped_mode' : 'skipped_idle';
    const fresh = await recordRerun(database, { id: attempt.id, now, result });
    if (fresh && paymentMomentSends('expired_idle')) {
      await tell(database, attempt, 'expired_idle', now, ports, { rerun: false });
    }
    return result;
  }
  if (attempt.browserId) {
    try {
      await ports.stopBrowser(attempt.browserId);
    } catch (err) {
      console.error(
        { attemptId: attempt.id, error: err instanceof Error ? err.name : 'unknown' },
        'payment handoff: the old browser did not stop',
      );
    }
  }
  let result: string;
  if (!attempt.offerId) result = 'no_offer';
  else result = await requeuePlanOffer(database, {
    offerId: attempt.offerId,
    familyId: attempt.familyId,
    now,
  });
  const recorded = await recordRerun(database, { id: attempt.id, now, result });
  const lapse = result === 'queued' ? 'expired_retry' : 'expired_idle';
  if (recorded && (result === 'queued' || result === 'no_offer') && paymentMomentSends(lapse)) {
    await tell(database, attempt, lapse, now, ports, { rerun: result === 'queued' });
  }
  return result;
}

async function tell(
  database: Database,
  attempt: PaymentAttempt,
  moment: PaymentNoticeMoment,
  now: Date,
  ports: Pick<PaymentPollPorts, 'write' | 'deliver' | 'page'>,
  extra: { rerun?: boolean; calendarUrl?: string | null; calendar?: PaymentCalendarFact | null } = {},
): Promise<void> {
  const facts = noticeFacts(attempt, moment, now, extra);
  if (attempt.childId) {
    facts.childFirstName = await childName(database, {
      familyId: attempt.familyId,
      childId: attempt.childId,
    });
  }
  if (extra.calendar) facts.calendar = extra.calendar;
  if (extra.calendarUrl) facts.link = extra.calendarUrl;
  const draft = await ports.write(facts);
  if (draft.status === 'absent') return;
  if (draft.status !== 'written') {
    await ports.page({ familyId: attempt.familyId, ref: attempt.id, reason: draft.reason });
    return;
  }
  await ports.deliver({
    familyId: attempt.familyId,
    parentUserId: attempt.parentUserId,
    bubbles: outcomeBubbles(draft.text),
    dedupeKey: `payment-handoff:${attempt.id}:${moment}`,
    now,
  });
}

export function noticeFacts(
  attempt: Pick<
    PaymentAttempt,
    | 'holdExpiresAt'
    | 'programLabel'
    | 'providerHost'
    | 'quotedCents'
    | 'currency'
    | 'confirmationNumber'
    | 'amountCents'
  >,
  moment: PaymentNoticeMoment,
  now: Date,
  extra: { rerun?: boolean } = {},
): PaymentNoticeFacts {
  const holdMinutes = Math.max(
    0,
    Math.ceil((attempt.holdExpiresAt.getTime() - now.getTime()) / 60_000),
  );
  return {
    moment,
    link: null,
    program: attempt.programLabel,
    childFirstName: null,
    providerHost: attempt.providerHost,
    city: null,
    dayTime: null,
    priceCents: attempt.quotedCents,
    currency: attempt.currency,
    confirmationNumber: attempt.confirmationNumber,
    amountCents: attempt.amountCents,
    firstClass: null,
    holdMinutes,
    minsLeft: holdMinutes > 0 ? holdMinutes : null,
    calendar: null,
    charged: moment === 'full' || moment === 'declined' ? false : null,
    waitlist: null,
    rerun: extra.rerun === true,
    language: null,
  };
}
