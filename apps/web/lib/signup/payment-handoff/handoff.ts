import {
  type Database,
  type PaymentAttempt,
  type SignupTermsApproved,
  type SignupTermsShown,
  schema,
} from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { formatRegistrationOpen } from '~/lib/format/datetime';
import { liveViewUrl } from '../browser-use/live-view';
import { signupProviderHost } from '../consent';
import { markLoginLinkSent, mintPaymentLink } from '../login-link/store';
import { providerNoticeZone } from '../plan/open-clock';
import { loadSignupTerms } from '../terms/store';
import { paymentHandoffEnabled } from './flag';
import {
  DEFAULT_HOLD_MS,
  type DetectionOutcome,
  nextPaymentStatus,
  statedHoldMinutes,
} from './machine';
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
  city?: string | null;
  dayTime?: string | null;
  currency?: 'cad' | 'usd' | null;
  now: Date;
}

export async function beginPaymentHandoff(
  database: Database,
  input: BeginPaymentHandoffInput,
): Promise<BeginPaymentHandoff> {
  if (!paymentHandoffEnabled(input.familyId)) return { status: 'flag_off' };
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
          payUrl: minted.url,
          city: input.city ?? null,
          dayTime: input.dayTime ?? null,
          currency: input.currency ?? null,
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
      currency: input.currency ?? null,
      payUrl: minted.url,
      city: input.city ?? null,
      dayTime: input.dayTime ?? null,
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
  city?: string | null;
  dayTime?: string | null;
  currency?: 'cad' | 'usd' | null;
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
  if (!paymentHandoffEnabled(input.familyId)) return null;
  const context = await readPayLinkContext(database, input);
  const filled: PaymentStopNotice = {
    ...input,
    city: input.city ?? context.city,
    dayTime: input.dayTime ?? context.dayTime,
    currency: input.currency ?? context.currency,
  };
  let begun: BeginPaymentHandoff;
  try {
    begun = await beginPaymentHandoff(database, { ...filled, lane: 'plan' });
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
  const draft = await ports.write(payLinkFacts(filled, begun.url));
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

/** "Sat Jan 10 at 9:30 AM" in the provider's zone. Null when the zone or the instant is unusable. */
export function classDayTime(startsAt: Date, timeZone: string): string | null {
  if (Number.isNaN(startsAt.getTime())) return null;
  try {
    // Same 12-hour label signup notices already hand the writer (`formatRegistrationOpen`).
    return formatRegistrationOpen(startsAt, timeZone, timeZone);
  } catch {
    return null;
  }
}

export function currencyFromTerms(
  shown: Pick<SignupTermsShown, 'currency'> | null,
  approved: Pick<SignupTermsApproved, 'sessions'> | null,
): 'cad' | 'usd' | null {
  if (shown?.currency === 'cad' || shown?.currency === 'usd') return shown.currency;
  for (const session of approved?.sessions ?? []) {
    if (session.amount.kind !== 'exact') continue;
    if (session.amount.currency === 'cad' || session.amount.currency === 'usd') {
      return session.amount.currency;
    }
  }
  return null;
}

export function chosenSessionStart(
  offer: {
    planChoiceIds: readonly string[] | null;
    sessions: readonly { id: string; startsAt: string }[];
  } | null,
): Date | null {
  if (!offer) return null;
  const preferred = offer.planChoiceIds?.[0];
  const session = offer.sessions.find((item) => item.id === preferred) ?? offer.sessions[0] ?? null;
  if (!session) return null;
  const starts = new Date(session.startsAt);
  return Number.isNaN(starts.getTime()) ? null : starts;
}

/**
 * City from the family, class time from the plan's session, currency from the
 * terms. Nothing here is guessed: a missing fact stays null.
 */
export async function readPayLinkContext(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    offerId: string | null;
    sessionStartsAt: Date | null;
    registrationUrl?: string | null;
    providerHost?: string | null;
  },
): Promise<{ city: string | null; dayTime: string | null; currency: 'cad' | 'usd' | null }> {
  const [family] = await database
    .select({ city: schema.families.city })
    .from(schema.families)
    .where(eq(schema.families.id, input.familyId))
    .limit(1);
  const [parent] = await database
    .select({ timezone: schema.users.timezone })
    .from(schema.users)
    .where(eq(schema.users.id, input.parentUserId))
    .limit(1);
  let starts = input.sessionStartsAt;
  let registrationUrl = input.registrationUrl ?? null;
  let providerHost = input.providerHost ?? null;
  if ((!starts || !providerHost) && input.offerId) {
    const [offer] = await database
      .select({
        planChoiceIds: schema.authorizedSignupOffers.planChoiceIds,
        sessions: schema.authorizedSignupOffers.sessions,
        registrationUrl: schema.authorizedSignupOffers.registrationUrl,
        providerHost: schema.authorizedSignupOffers.providerHost,
      })
      .from(schema.authorizedSignupOffers)
      .where(
        and(
          eq(schema.authorizedSignupOffers.id, input.offerId),
          eq(schema.authorizedSignupOffers.familyId, input.familyId),
        ),
      )
      .limit(1);
    if (!starts) starts = chosenSessionStart(offer ?? null);
    registrationUrl = registrationUrl ?? offer?.registrationUrl ?? null;
    providerHost = providerHost ?? offer?.providerHost ?? null;
  }
  // Class time is the provider's local clock, the same zone signup notices already use.
  const zone = providerHost
    ? providerNoticeZone(registrationUrl, providerHost)
    : (parent?.timezone ?? null);
  const dayTime = starts && zone ? classDayTime(starts, zone) : null;
  let currency: 'cad' | 'usd' | null = null;
  if (input.offerId) {
    const terms = await loadSignupTerms(database, {
      offerId: input.offerId,
      familyId: input.familyId,
    });
    if (terms.status === 'read') {
      currency = currencyFromTerms(terms.row.shown, terms.row.approved);
    }
  }
  return { city: family?.city?.trim() || null, dayTime, currency };
}

export function payLinkFacts(input: PaymentStopNotice, url: string): PaymentNoticeFacts {
  const hold = input.holdExpiresAt ?? new Date(input.now.getTime() + DEFAULT_HOLD_MS);
  return {
    moment: 'pay_link',
    link: url,
    program: input.programLabel,
    childFirstName: input.childFirstName,
    providerHost: signupProviderHost(input.providerHost),
    city: input.city ?? null,
    dayTime: input.dayTime ?? null,
    priceCents: input.quotedCents,
    currency: input.currency ?? null,
    confirmationNumber: null,
    amountCents: null,
    firstClass: null,
    holdMinutes: statedHoldMinutes(input.now, hold),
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
  const next = nextPaymentStatus(attempt.status, input.outcome, input.now, attempt.holdExpiresAt);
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
