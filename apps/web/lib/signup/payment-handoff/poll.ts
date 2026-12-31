import type { Database, PaymentAttempt } from '@hale/db';
import { outcomeBubbles } from '../outcome-reply';
import { askAfterHoldExpiry, retryExpiryAsks } from './expiry-ask';
import { paymentHoldExpiryAskEnabled } from './expiry-ask-flag';
import {
  paymentHandoffEnabled,
  paymentRerunMode,
  paymentSessionKeepAliveEnabled,
  rerunAllowed,
} from './flag';
import { applyPaymentDetection } from './handoff';
import { PAID_FINISH_LIMIT, nextMailDue, statedHoldMinutes, statedMinutesLeft } from './machine';
import type { PaymentMailFetch } from './mail';
import {
  type PaymentCalendarFact,
  type PaymentNoticeFacts,
  type PaymentNoticeMoment,
  paidCalendarFacts,
  paymentMomentSends,
} from './notice';
import type { PaymentPageFacts } from './page-read';
import type { PaidBooking } from './paid';
import type { PaymentReadInput, PaymentReading } from './read';
import {
  attemptById,
  auditPaymentHandoff,
  bookingSettled,
  childName,
  claimMailCheck,
  claimNudge,
  claimPageRead,
  claimPaidFinish,
  markPaidBookingSkip,
  markPaidPaged,
  markPaidTold,
  openAttemptsForKeepAlive,
  openPastHold,
  paidFollowupDone,
  recordMailOutcome,
  recordRerun,
  releaseNudge,
  requeuePlanOffer,
  setAttemptStatus,
} from './store';

export interface PaymentPollPorts {
  readPage(input: { browserId: string | null; providerHost: string }): Promise<PaymentPageFacts>;
  /** Present when the minute pass can attach to the remote browser. Absence is named. */
  keepAlive?(input: { browserId: string | null; providerHost: string }): Promise<string>;
  readMail(input: {
    familyId: string;
    parentUserId: string;
    providerHost: string;
    since: Date;
  }): Promise<PaymentMailFetch>;
  classify(input: PaymentReadInput): Promise<PaymentReading | null>;
  recordBooking(attempt: PaymentAttempt, now: Date): Promise<PaidBooking>;
  write(
    facts: PaymentNoticeFacts,
  ): Promise<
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
  /** The hold-expiry ask. Absent uses the expiry-ask skill. Tests inject the text. */
  writeExpiryAsk?(facts: {
    childFirstName: string | null;
    program: string | null;
    holdExpired: true;
    askToRetry: true;
  }): Promise<
    | { status: 'written'; text: string }
    | { status: 'absent'; reason: string }
    | { status: 'unwritten'; reason: string }
  >;
  stopBrowser(browserId: string): Promise<void>;
  page(input: { familyId: string; ref: string; reason: string }): Promise<void>;
}

export interface PaymentPollReport {
  page: string;
  mail: string;
  paid: string;
  expired: number;
  nudge: string;
  reruns: number;
  keepAlive: string;
}

export async function pollPaymentHandoffs(
  database: Database,
  now: Date,
  ports: PaymentPollPorts,
): Promise<PaymentPollReport> {
  const report: PaymentPollReport = {
    page: 'none',
    mail: 'none',
    paid: 'none',
    expired: 0,
    nudge: 'none',
    reruns: 0,
    keepAlive: 'flag_off',
  };

  report.keepAlive = await keepOpenSessions(database, ports);

  const page = await claimPageRead(database, now).catch(() => null);
  if (page) report.page = await readOnePage(database, page, now, ports);

  const mail = await claimMailCheck(database, now).catch(() => null);
  if (mail) report.mail = await readOneMail(database, mail, now, ports);

  report.paid = await retryPaid(database, now, ports);

  const due = await openPastHold(database, now);
  for (const attempt of due) {
    if (!paymentHandoffEnabled(attempt.familyId)) continue;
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
    if (paymentHoldExpiryAskEnabled()) {
      await askAfterHoldExpiry(database, moved, now, ports);
    } else {
      await rerunOne(database, moved, now, ports);
      report.reruns += 1;
    }
  }

  await retryExpiryAsks(database, now, ports);
  report.nudge = await nudgeOne(database, now, ports);
  return report;
}

async function keepOpenSessions(database: Database, ports: PaymentPollPorts): Promise<string> {
  if (!paymentSessionKeepAliveEnabled(undefined)) {
    logKeepAliveResult('flag_off');
    return 'flag_off';
  }
  let open: Awaited<ReturnType<typeof openAttemptsForKeepAlive>>;
  try {
    open = await openAttemptsForKeepAlive(database);
  } catch (err) {
    const error = err instanceof Error ? err.name : 'unknown';
    console.error({ error }, 'payment handoff: session keep-alive list');
    const result = paymentSessionKeepAliveEnabled(undefined) ? 'failed' : 'flag_off';
    logKeepAliveResult(result, { error });
    return result;
  }
  const due = open.filter(
    (attempt) =>
      paymentHandoffEnabled(attempt.familyId) && paymentSessionKeepAliveEnabled(attempt.familyId),
  );
  if (due.length === 0) {
    const result = paymentSessionKeepAliveEnabled(undefined) ? 'none' : 'flag_off';
    logKeepAliveResult(result);
    return result;
  }
  if (!ports.keepAlive) {
    console.error('payment handoff: session keep-alive is not configured');
    for (const attempt of due) {
      logKeepAliveResult('not_configured', { attemptId: attempt.id, familyId: attempt.familyId });
    }
    return 'not_configured';
  }
  const results: string[] = [];
  for (const attempt of due) {
    try {
      const result = await ports.keepAlive({
        browserId: attempt.browserId,
        providerHost: attempt.providerHost,
      });
      logKeepAliveResult(result, { attemptId: attempt.id, familyId: attempt.familyId });
      results.push(result);
    } catch (err) {
      const error = err instanceof Error ? err.name : 'unknown';
      console.error({ attemptId: attempt.id, error }, 'payment handoff: session keep-alive');
      logKeepAliveResult('failed', {
        attemptId: attempt.id,
        familyId: attempt.familyId,
        error,
      });
      results.push('failed');
    }
  }
  return results.join(',');
}

/** One structured line per keep-alive outcome. Ids only: no cookies, tokens, or URLs. */
function logKeepAliveResult(
  result: string,
  ids: { attemptId?: string; familyId?: string; error?: string } = {},
): void {
  console.info(
    {
      result,
      ...(ids.attemptId ? { attemptId: ids.attemptId } : {}),
      ...(ids.familyId ? { familyId: ids.familyId } : {}),
      ...(ids.error ? { error: ids.error } : {}),
    },
    'payment handoff: session keep-alive',
  );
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
  // Paid is finished by retryPaid, which runs again until the booking and the text exist.
  if (moved.to === 'paid') return;
  if (moved.to === 'failed') await tell(database, moved.attempt, 'declined', now, ports);
  if (moved.to === 'full') await tell(database, moved.attempt, 'full', now, ports);
  if (moved.to === 'expired') {
    if (paymentHoldExpiryAskEnabled()) {
      await askAfterHoldExpiry(database, moved.attempt, now, ports);
    } else {
      await rerunOne(database, moved.attempt, now, ports);
    }
  }
}

async function nudgeOne(database: Database, now: Date, ports: PaymentPollPorts): Promise<string> {
  const claimed = await claimNudge(database, now);
  if (!claimed) return 'none';
  if (!paymentHandoffEnabled(claimed.familyId)) {
    await releaseNudge(database, claimed.id, now);
    return 'skipped';
  }
  const facts = noticeFacts(claimed, 'nudge', now, { rerun: false });
  facts.link = claimed.payUrl;
  if (claimed.childId) {
    facts.childFirstName = await childName(database, {
      familyId: claimed.familyId,
      childId: claimed.childId,
    });
  }
  const draft = await ports.write(facts);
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
  if (!paymentHandoffEnabled(attempt.familyId)) return 'flag_off';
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
  else
    result = await requeuePlanOffer(database, {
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

/**
 * One try at the booking and the confirmation. Idempotent: a booking already
 * stored is not written again, and a text already sent is not sent again.
 * The poller calls this until both exist, and pages after {@link PAID_FINISH_LIMIT} tries.
 */
export async function finishPaidAttempt(
  database: Database,
  attempt: PaymentAttempt,
  now: Date,
  ports: Pick<PaymentPollPorts, 'recordBooking' | 'write' | 'deliver' | 'page'>,
): Promise<{ told: boolean; bubbles: string[] }> {
  let current = (await attemptById(database, attempt.id)) ?? attempt;
  if (current.status !== 'paid') return { told: false, bubbles: [] };
  let booked: PaidBooking | null = null;
  if (!bookingSettled(current)) {
    booked = await ports.recordBooking(current, now);
    if (booked.booking === 'teen_redacted') {
      await markPaidBookingSkip(database, { id: current.id, kind: 'teen', now });
    } else if (booked.booking === 'no_session') {
      await markPaidBookingSkip(database, { id: current.id, kind: 'no_session', now });
    }
    current = (await attemptById(database, current.id)) ?? current;
  }
  if (!bookingSettled(current) || current.paidToldAt) {
    return { told: current.paidToldAt != null, bubbles: [] };
  }
  const calendarUrl = booked && 'calendarUrl' in booked ? booked.calendarUrl : current.calendarUrl;
  const google = booked && booked.booking === 'written' ? booked.google : null;
  const calendar = paidCalendarFacts(google, calendarUrl);
  const sent = await tell(database, current, 'paid', now, ports, {
    calendarUrl: calendar.link,
    calendar: calendar.calendar,
    pageOnMiss: false,
  });
  if (sent.status !== 'sent') return { told: false, bubbles: [] };
  await markPaidTold(database, { id: current.id, now });
  return { told: true, bubbles: sent.bubbles };
}

async function retryPaid(database: Database, now: Date, ports: PaymentPollPorts): Promise<string> {
  const claimed = await claimPaidFinish(database, now);
  if (!claimed) return 'none';
  try {
    await finishPaidAttempt(database, claimed, now, ports);
  } catch (err) {
    console.error(
      { attemptId: claimed.id, error: err instanceof Error ? err.name : 'unknown' },
      'payment handoff: paid follow-up',
    );
  }
  const fresh = await attemptById(database, claimed.id);
  if (
    fresh &&
    !paidFollowupDone(fresh) &&
    fresh.paidFinishTries >= PAID_FINISH_LIMIT &&
    !fresh.paidPagedAt
  ) {
    await ports.page({ familyId: fresh.familyId, ref: fresh.id, reason: 'paid_unfinished' });
    await markPaidPaged(database, { id: fresh.id, now });
    return 'paged';
  }
  return fresh && paidFollowupDone(fresh) ? 'done' : 'retry';
}

async function tell(
  database: Database,
  attempt: PaymentAttempt,
  moment: PaymentNoticeMoment,
  now: Date,
  ports: Pick<PaymentPollPorts, 'write' | 'deliver' | 'page'>,
  extra: {
    rerun?: boolean;
    calendarUrl?: string | null;
    calendar?: PaymentCalendarFact | null;
    pageOnMiss?: boolean;
  } = {},
): Promise<{ status: 'sent'; bubbles: string[] } | { status: 'missed' }> {
  if (!paymentHandoffEnabled(attempt.familyId)) return { status: 'missed' };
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
  if (draft.status !== 'written') {
    if (extra.pageOnMiss !== false && draft.status !== 'absent') {
      await ports.page({ familyId: attempt.familyId, ref: attempt.id, reason: draft.reason });
    }
    return { status: 'missed' };
  }
  const bubbles = outcomeBubbles(draft.text);
  const sent = await ports.deliver({
    familyId: attempt.familyId,
    parentUserId: attempt.parentUserId,
    bubbles,
    dedupeKey: `payment-handoff:${attempt.id}:${moment}`,
    now,
  });
  return sent === 'sent' ? { status: 'sent', bubbles } : { status: 'missed' };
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
    | 'city'
    | 'dayTime'
  >,
  moment: PaymentNoticeMoment,
  now: Date,
  extra: { rerun?: boolean } = {},
): PaymentNoticeFacts {
  return {
    moment,
    link: null,
    program: attempt.programLabel,
    childFirstName: null,
    providerHost: attempt.providerHost,
    city: attempt.city,
    dayTime: attempt.dayTime,
    priceCents: attempt.quotedCents,
    currency: attempt.currency,
    confirmationNumber: attempt.confirmationNumber,
    amountCents: attempt.amountCents,
    firstClass: null,
    holdMinutes: statedHoldMinutes(now, attempt.holdExpiresAt),
    minsLeft: statedMinutesLeft(now, attempt.holdExpiresAt),
    calendar: null,
    charged: moment === 'full' || moment === 'declined' ? false : null,
    waitlist: null,
    rerun: extra.rerun === true,
    language: null,
  };
}
