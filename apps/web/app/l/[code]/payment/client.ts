/**
 * Thin client for the payment handoff page.
 *
 * Shapes follow docs/payment-handoff-contract.md when that file is present.
 * Until then this is the page's reading of the handoff:
 *
 * GET  /api/signup/l/:code/state
 *   { state, program, child, provider, providerHost, price, calendarToken }
 *   state is ready | paying | paid | expired | full | failed.
 *   Strings are null when unknown. The live view URL is not on this response.
 *
 * POST /api/signup/l/:code/answer
 *   { answer: "start" | "leave" } → the same object, or 404 when the link is gone.
 *
 * POST /api/signup/l/:code/view
 *   { state } — a beacon that the parent is looking. Failures are ignored.
 *
 * POST /api/signup/l/:code/live
 *   the existing takeover response { liveViewUrl }.
 *
 * A 404 is the spent link. Anything else that fails is worth another tap.
 */

export const PAYMENT_STATES = ['ready', 'paying', 'paid', 'expired', 'full', 'failed'] as const;

export type PaymentState = (typeof PAYMENT_STATES)[number];

export type PaymentAnswer = 'start' | 'leave';

export interface PaymentHandoffView {
  state: PaymentState;
  program: string | null;
  child: string | null;
  provider: string | null;
  providerHost: string | null;
  /** Already formatted, such as "$98". Null when the price is not known. */
  price: string | null;
  /** Paid only. The page links to /api/ics/event/:token. */
  calendarToken: string | null;
}

export type PaymentResult =
  | { ok: true; view: PaymentHandoffView }
  | { ok: false; reason: 'gone' | 'retry' };

const PREVIEW_FIXTURE = {
  program: 'Preschool swim',
  child: 'Ada',
  provider: 'Halton Hills',
  providerHost: 'haltonhills.perfectmind.com',
  price: '$98',
} as const;

export function isPaymentState(value: unknown): value is PaymentState {
  return typeof value === 'string' && (PAYMENT_STATES as readonly string[]).includes(value);
}

/**
 * A payment handoff on the existing link. `kind: "payment"`, or a takeover whose
 * step is `payment`. The login-link schema grows in the backend; this reads either shape.
 */
export function isPaymentHandoffPurpose(
  purpose: { kind: string; takeover?: string } | null,
): boolean {
  if (!purpose) return false;
  if (purpose.kind === 'payment') return true;
  return purpose.kind === 'takeover' && purpose.takeover === 'payment';
}

function textOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function parsePaymentHandoff(body: unknown): PaymentHandoffView | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  if (!isPaymentState(record.state)) return null;
  return {
    state: record.state,
    program: textOrNull(record.program),
    child: textOrNull(record.child),
    provider: textOrNull(record.provider),
    providerHost: textOrNull(record.providerHost),
    price: textOrNull(record.price),
    calendarToken: textOrNull(record.calendarToken),
  };
}

export function withFallbackHost(
  view: PaymentHandoffView,
  host: string | null,
): PaymentHandoffView {
  if (view.providerHost || !host) return view;
  return { ...view, providerHost: host };
}

/** One path segment. Empty and whitespace tokens are not links. */
export function calendarEventPath(token: string | null): string | null {
  if (!token) return null;
  if (/[\s/\\]/.test(token)) return null;
  return `/api/ics/event/${encodeURIComponent(token)}`;
}

export function paymentPreviewFixture(state: string): PaymentHandoffView | null {
  if (!isPaymentState(state)) return null;
  return {
    state,
    program: PREVIEW_FIXTURE.program,
    child: PREVIEW_FIXTURE.child,
    provider: PREVIEW_FIXTURE.provider,
    providerHost: PREVIEW_FIXTURE.providerHost,
    price: state === 'ready' || state === 'paid' ? PREVIEW_FIXTURE.price : null,
    calendarToken: state === 'paid' ? 'preview' : null,
  };
}

function paymentPath(code: string, leaf: string): string {
  return `/api/signup/l/${encodeURIComponent(code)}/${leaf}`;
}

async function readResult(response: Response): Promise<PaymentResult> {
  if (response.status === 404) return { ok: false, reason: 'gone' };
  if (!response.ok) return { ok: false, reason: 'retry' };
  const body: unknown = await response.json().catch(() => null);
  const view = parsePaymentHandoff(body);
  return view ? { ok: true, view } : { ok: false, reason: 'retry' };
}

export async function loadPaymentState(code: string): Promise<PaymentResult> {
  try {
    const response = await fetch(paymentPath(code, 'state'), {
      method: 'GET',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
    return await readResult(response);
  } catch {
    return { ok: false, reason: 'retry' };
  }
}

export async function postPaymentAnswer(
  code: string,
  answer: PaymentAnswer,
): Promise<PaymentResult> {
  try {
    const response = await fetch(paymentPath(code, 'answer'), {
      method: 'POST',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ answer }),
    });
    return await readResult(response);
  } catch {
    return { ok: false, reason: 'retry' };
  }
}

/** The parent is looking. A failure changes nothing on the page. */
export async function postPaymentView(code: string, state: PaymentState): Promise<void> {
  try {
    await fetch(paymentPath(code, 'view'), {
      method: 'POST',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state }),
    });
  } catch {
    // The beacon is not the payment.
  }
}

export async function openPaymentLive(
  code: string,
): Promise<{ ok: true; url: string } | { ok: false; reason: 'gone' | 'retry' }> {
  try {
    const response = await fetch(paymentPath(code, 'live'), {
      method: 'POST',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
    if (response.status === 404) return { ok: false, reason: 'gone' };
    if (!response.ok) return { ok: false, reason: 'retry' };
    const body: unknown = await response.json().catch(() => null);
    const url =
      body &&
      typeof body === 'object' &&
      'liveViewUrl' in body &&
      typeof body.liveViewUrl === 'string'
        ? body.liveViewUrl
        : null;
    return url ? { ok: true, url } : { ok: false, reason: 'retry' };
  } catch {
    return { ok: false, reason: 'retry' };
  }
}
