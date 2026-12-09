import type { Database, PaymentAttempt } from '@hale/db';
import { lookupPaymentLink, cardLiveView } from '../login-link/store';
import { paymentHandoffEnabled, phoneViewportEnabled } from './flag';
import { isTerminalStatus, statusAfterStart } from './machine';
import { phoneLiveViewUrl } from './viewport';
import { attemptByLoginLink, childName, markEngaged, markOpened } from './store';

const GONE = { error: 'gone' as const };

export interface PaymentPageState {
  purpose: 'payment';
  status: PaymentAttempt['status'];
  program: string | null;
  child: string | null;
  provider: string;
  priceCents: number | null;
  currency: 'cad' | 'usd' | null;
  holdExpiresAt: string;
  confirmationNumber: string | null;
  amountCents: number | null;
  calendarUrl: string | null;
  phoneViewport: boolean;
}

export async function paymentPageState(
  database: Database,
  code: string,
  now: Date,
): Promise<PaymentPageState | typeof GONE | null> {
  if (!paymentHandoffEnabled()) return GONE;
  const looked = await lookupPaymentLink(database, code, now);
  if (!looked.ok) return GONE;
  const attempt = await attemptByLoginLink(database, looked.id);
  if (!attempt) return GONE;
  return stateOf(database, attempt);
}

export async function paymentPageView(
  database: Database,
  code: string,
  now: Date,
): Promise<'ok' | 'gone'> {
  const loaded = await loadOpen(database, code, now);
  if (!loaded) return 'gone';
  await markOpened(database, { id: loaded.attempt.id, now });
  return 'ok';
}

export async function paymentPageAnswer(
  database: Database,
  code: string,
  action: unknown,
  now: Date,
): Promise<PaymentPageState | typeof GONE | { error: 'action' }> {
  if (!paymentHandoffEnabled()) return GONE;
  if (action !== 'start' && action !== 'exit') return { error: 'action' };
  const loaded = await loadOpen(database, code, now);
  if (!loaded) return GONE;
  if (action === 'start') await markOpened(database, { id: loaded.attempt.id, now });
  else await markEngaged(database, { id: loaded.attempt.id, now });
  const next = await attemptByLoginLink(database, loaded.linkId);
  if (!next) return GONE;
  return stateOf(database, next);
}

export async function paymentPageLive(
  database: Database,
  code: string,
  now: Date,
): Promise<{ liveViewUrl: string } | typeof GONE | 'not_payment'> {
  if (!paymentHandoffEnabled()) return 'not_payment';
  const looked = await lookupPaymentLink(database, code, now);
  if (!looked.ok) return looked.reason === 'not_payment' ? 'not_payment' : GONE;
  if (looked.expired) return GONE;
  const attempt = await attemptByLoginLink(database, looked.id);
  if (!attempt || isTerminalStatus(attempt.status)) return GONE;
  const sealed = await cardLiveView(database, looked.id);
  if (!sealed) return GONE;
  const live = phoneLiveViewUrl(sealed);
  if (!live) return GONE;
  if (statusAfterStart(attempt.status) === 'paying') {
    await markOpened(database, { id: attempt.id, now });
  }
  return { liveViewUrl: live };
}

async function loadOpen(database: Database, code: string, now: Date) {
  if (!paymentHandoffEnabled()) return null;
  const looked = await lookupPaymentLink(database, code, now);
  if (!looked.ok || looked.expired) return null;
  const attempt = await attemptByLoginLink(database, looked.id);
  if (!attempt || isTerminalStatus(attempt.status)) return null;
  return { attempt, linkId: looked.id };
}

async function stateOf(database: Database, attempt: PaymentAttempt): Promise<PaymentPageState> {
  const child = attempt.childId
    ? await childName(database, { familyId: attempt.familyId, childId: attempt.childId })
    : null;
  return {
    purpose: 'payment',
    status: attempt.status,
    program: attempt.programLabel,
    child,
    provider: attempt.providerHost,
    priceCents: attempt.quotedCents,
    currency: attempt.currency,
    holdExpiresAt: attempt.holdExpiresAt.toISOString(),
    confirmationNumber: attempt.confirmationNumber,
    amountCents: attempt.amountCents,
    calendarUrl: attempt.calendarUrl,
    phoneViewport: phoneViewportEnabled(),
  };
}
