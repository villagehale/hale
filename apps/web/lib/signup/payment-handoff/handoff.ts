import { type Database, type PaymentAttempt, schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { liveViewUrl } from '../browser-use/live-view';
import { signupProviderHost } from '../consent';
import { markLoginLinkSent, mintPaymentLink } from '../login-link/store';
import { paymentHandoffEnabled } from './flag';
import { DEFAULT_HOLD_MS, type DetectionOutcome, nextPaymentStatus } from './machine';
import type { PaymentNoticeDraft, PaymentNoticeFacts } from './notice';
import { auditPaymentHandoff, openAttemptForOffer, setAttemptStatus } from './store';

export type BeginPaymentHandoff =
  | { status: 'flag_off' }
  | { status: 'no_live_view' }
  | { status: 'hold_elapsed' }
  | { status: 'reused'; attemptId: string }
  | { status: 'minted'; attemptId: string; url: string; loginLinkId: string };

export interface BeginPaymentHandoffInput {
  familyId: string;
  parentUserId: string;
  offerId: string | null;
  childId: string | null;
  lane: 'dry_run' | 'plan';
  providerHost: string;
  programLabel: string | null;
  registrationUrl: string | null;
  quotedCents: number | null;
  liveViewUrl: string | null;
  browserId: string | null;
  sessionId: string | null;
  runId: string | null;
  holdExpiresAt: Date | null;
  sessionStartsAt: Date | null;
  sessionEndsAt: Date | null;
  now: Date;
}

export async function beginPaymentHandoff(
  database: Database,
  input: BeginPaymentHandoffInput,
): Promise<BeginPaymentHandoff> {
  if (!paymentHandoffEnabled()) return { status: 'flag_off' };
  const pinned = input.liveViewUrl ? liveViewUrl(input.liveViewUrl) : null;
  if (!pinned) return { status: 'no_live_view' };
  const hold = input.holdExpiresAt ?? new Date(input.now.getTime() + DEFAULT_HOLD_MS);
  if (hold.getTime() <= input.now.getTime()) return { status: 'hold_elapsed' };
  const host = signupProviderHost(input.providerHost);

  if (input.offerId) {
    const open = await openAttemptForOffer(database, input.offerId);
    if (open?.loginLinkId && (await linkWasSent(database, open.loginLinkId))) {
      return { status: 'reused', attemptId: open.id };
    }
  }

  const minted = await mintPaymentLink(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    offerId: input.offerId,
    providerHost: host,
    purpose: { kind: 'payment', sessionLabel: input.programLabel, opensAt: null, card: null },
    now: input.now,
    expiresAt: hold,
    browser: { browserId: input.browserId, liveViewUrl: pinned },
  });

  if (input.offerId) {
    const open = await openAttemptForOffer(database, input.offerId);
    if (open) {
      await database
        .update(schema.paymentAttempts)
        .set({
          loginLinkId: minted.id,
          browserId: input.browserId,
          sessionId: input.sessionId,
          runId: input.runId,
          holdExpiresAt: hold,
          updatedAt: input.now,
        })
        .where(eq(schema.paymentAttempts.id, open.id));
      return { status: 'minted', attemptId: open.id, url: minted.url, loginLinkId: minted.id };
    }
  }

  const [row] = await database
    .insert(schema.paymentAttempts)
    .values({
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      offerId: input.offerId,
      childId: input.childId,
      lane: input.lane,
      providerHost: host,
      programLabel: input.programLabel,
      registrationUrl: input.registrationUrl,
      status: 'ready',
      quotedCents: input.quotedCents,
      loginLinkId: minted.id,
      browserId: input.browserId,
      sessionId: input.sessionId,
      runId: input.runId,
      holdExpiresAt: hold,
      mailDueAt: input.now,
      mailChecks: 0,
      sessionStartsAt: input.sessionStartsAt,
      sessionEndsAt: input.sessionEndsAt,
      createdAt: input.now,
      updatedAt: input.now,
    })
    .returning({ id: schema.paymentAttempts.id });
  if (!row) throw new Error('payment attempt not stored');
  await auditPaymentHandoff(database, {
    familyId: input.familyId,
    actor: input.parentUserId,
    attemptId: row.id,
    step: 'ready',
    status: 'ready',
    host,
  });
  return { status: 'minted', attemptId: row.id, url: minted.url, loginLinkId: minted.id };
}

async function linkWasSent(database: Database, loginLinkId: string): Promise<boolean> {
  const [row] = await database
    .select({ sentAt: schema.providerLoginLinks.sentAt })
    .from(schema.providerLoginLinks)
    .where(eq(schema.providerLoginLinks.id, loginLinkId))
    .limit(1);
  return row?.sentAt != null;
}

export async function markPaymentLinkSent(
  database: Database,
  input: { loginLinkId: string; familyId: string; now: Date },
): Promise<void> {
  await markLoginLinkSent(database, {
    id: input.loginLinkId,
    familyId: input.familyId,
    now: input.now,
  });
}

export interface PaymentStopNotice {
  offerId: string;
  familyId: string;
  parentUserId: string;
  childId: string;
  providerHost: string;
  programLabel: string | null;
  registrationUrl: string;
  quotedCents: number | null;
  liveViewUrl: string | null;
  browserId: string | null;
  sessionId: string | null;
  runId: string | null;
  holdExpiresAt: Date | null;
  sessionStartsAt: Date | null;
  sessionEndsAt: Date | null;
  childFirstName: string | null;
  language: string | null;
  now: Date;
}

/**
 * The plan lane's payment stop. Returns null only when the flag is off, so the caller
 * keeps today's notice. A mint or a draft that does not leave does not fall through to
 * the raw live view.
 */
export async function notifyPaymentStop(
  database: Database,
  input: PaymentStopNotice,
  ports: {
    write(facts: PaymentNoticeFacts): Promise<PaymentNoticeDraft>;
    deliver(body: string): Promise<'sent' | 'failed' | 'withheld'>;
    page(reason: string): Promise<void>;
  },
): Promise<'sent' | 'failed' | 'withheld' | null> {
  if (!paymentHandoffEnabled()) return null;
  let begun: BeginPaymentHandoff;
  try {
    begun = await beginPaymentHandoff(database, { ...input, lane: 'plan' });
  } catch (err) {
    console.error(
      { offerId: input.offerId, error: err instanceof Error ? err.name : 'unknown' },
      'payment handoff: the link was not minted',
    );
    await ports.page('mint_failed');
    return 'failed';
  }
  if (begun.status === 'flag_off') return null;
  if (begun.status === 'reused') return 'sent';
  if (begun.status !== 'minted') {
    await ports.page(begun.status);
    return 'failed';
  }
  const draft = await ports.write(payLinkFacts(input, begun.url));
  if (draft.status !== 'written') {
    if (draft.status === 'absent') return 'failed';
    await ports.page(draft.reason);
    return 'failed';
  }
  const went = await ports.deliver(draft.text);
  if (went === 'sent') {
    await markPaymentLinkSent(database, {
      loginLinkId: begun.loginLinkId,
      familyId: input.familyId,
      now: input.now,
    });
  }
  return went;
}

export function payLinkFacts(input: PaymentStopNotice, url: string): PaymentNoticeFacts {
  const holdMinutes = input.holdExpiresAt
    ? Math.max(0, Math.ceil((input.holdExpiresAt.getTime() - input.now.getTime()) / 60_000))
    : 15;
  return {
    moment: 'pay_link',
    link: url,
    program: input.programLabel,
    childFirstName: input.childFirstName,
    providerHost: signupProviderHost(input.providerHost),
    city: null,
    dayTime: null,
    priceCents: input.quotedCents,
    currency: null,
    confirmationNumber: null,
    amountCents: null,
    firstClass: null,
    holdMinutes,
    minsLeft: null,
    calendar: null,
    charged: null,
    waitlist: null,
    rerun: false,
    language: input.language,
  };
}

export interface PaymentAttemptStatusMove {
  attempt: PaymentAttempt;
  from: PaymentAttempt['status'];
  to: PaymentAttempt['status'];
}

/** Apply one detection. Unknown does not move the row. A terminal row stays. */
export async function applyPaymentDetection(
  database: Database,
  attempt: PaymentAttempt,
  input: {
    outcome: DetectionOutcome;
    confirmationNumber: string | null;
    amountCents: number | null;
    currency: 'cad' | 'usd' | null;
    source: 'page' | 'mail';
    now: Date;
  },
): Promise<PaymentAttemptStatusMove | null> {
  const next = nextPaymentStatus(
    attempt.status,
    input.outcome,
    input.now,
    attempt.holdExpiresAt,
  );
  if (!next || next === attempt.status) {
    await database
      .update(schema.paymentAttempts)
      .set({
        detection: {
          outcome: input.outcome,
          confirmationNumber: input.confirmationNumber,
          amountCents: input.amountCents,
          currency: input.currency,
          source: input.source,
          at: input.now.toISOString(),
        },
        updatedAt: input.now,
      })
      .where(eq(schema.paymentAttempts.id, attempt.id));
    return null;
  }
  const moved = await setAttemptStatus(database, {
    id: attempt.id,
    from: [attempt.status],
    status: next,
    now: input.now,
    confirmationNumber: next === 'paid' ? input.confirmationNumber : undefined,
    amountCents: next === 'paid' ? input.amountCents : undefined,
    currency: next === 'paid' ? input.currency : undefined,
    paidAt: next === 'paid' ? input.now : undefined,
    detection: {
      outcome: input.outcome,
      confirmationNumber: input.confirmationNumber,
      amountCents: input.amountCents,
      currency: input.currency,
      source: input.source,
      at: input.now.toISOString(),
    },
  });
  if (!moved) return null;
  await auditPaymentHandoff(database, {
    familyId: moved.familyId,
    actor: 'system',
    attemptId: moved.id,
    step: input.source,
    status: moved.status,
    host: moved.providerHost,
  });
  return { attempt: moved, from: attempt.status, to: next };
}
