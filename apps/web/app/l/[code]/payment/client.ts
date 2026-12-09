/**
 * Thin client for the payment handoff page. The wire shape is
 * docs/payment-handoff-contract.md. The screen still uses the view below.
 *
 * GET  /api/signup/l/:code/state — status, program, child, provider host,
 *   priceCents, currency, holdExpiresAt, confirmationNumber, calendarUrl.
 *   The live view URL is not on this response.
 * POST /api/signup/l/:code/answer — { action: "start" | "exit" }.
 *   The screen's "leave" is the contract's "exit".
 * POST /api/signup/l/:code/view — no body. Failures are ignored.
 * POST /api/signup/l/:code/live — { liveViewUrl }.
 *
 * A 404 is the spent link. Anything else that fails is worth another tap.
 */

import { PAYMENT_COPY } from './copy';

export const PAYMENT_STATES = ['ready', 'paying', 'paid', 'expired', 'full', 'failed'] as const;

export type PaymentState = (typeof PAYMENT_STATES)[number];

export type PaymentAnswer = 'start' | 'leave';

/** Another section that still has room. The page only shows these when the payload sends them. */
export interface PaymentOption {
  title: string;
  detail: string;
}

/** The calendar row under the ticket. All strings are already formatted. */
export interface PaymentCalendarCard {
  weekday: string | null;
  day: string | null;
  month: string | null;
  title: string | null;
  detail: string | null;
  repeats: string | null;
}

export interface PaymentHandoffView {
  state: PaymentState;
  program: string | null;
  child: string | null;
  provider: string | null;
  providerHost: string | null;
  /** Already formatted, such as "$18.15". Null when the price is not known. */
  price: string | null;
  /** Paid only. The page links to /api/ics/event/:token. */
  calendarToken: string | null;
  /** "Level 3 · Ages 4–6". Optional. The ticket omits it when null. */
  level: string | null;
  when: string | null;
  dates: string | null;
  datesNote: string | null;
  where: string | null;
  whereNote: string | null;
  bring: string | null;
  confirmation: string | null;
  firstClass: string | null;
  firstClassNote: string | null;
  calendar: PaymentCalendarCard | null;
  /** ISO time the hold ends. The page counts down from this. The OG card does not. */
  holdEndsAt: string | null;
  /** IANA zone, such as "America/Toronto", for the static "Held until" line. */
  timeZone: string | null;
  /** A preformatted clock, such as "9:14 AM", when the card should not recompute. */
  heldUntil: string | null;
  /** Seconds the ring treats as a full hold. Null uses ten minutes. */
  holdSeconds: number | null;
  /** First paint of the ring, such as "9:40", before the clock ticks. */
  remainingLabel: string | null;
  /** "Try 1 of 2". Present only when a re-grab is actually in progress. */
  tryLabel: string | null;
  /** "9:12 AM" beside the hold-ended step. */
  endedLabel: string | null;
  options: PaymentOption[] | null;
}

export type PaymentResult =
  | { ok: true; view: PaymentHandoffView }
  | { ok: false; reason: 'gone' | 'retry' };

/** A fixture name. Not a family, and not an unfilled `{token}`. */
const PREVIEW_CHILD = 'Sam';
const PREVIEW_PROGRAM = 'Swim Kids 3';
const PREVIEW_PROVIDER = 'City of Toronto';
const PREVIEW_HOST = 'efun.toronto.ca';
const PREVIEW_PRICE = '$18.15';

const PREVIEW_CALENDAR: PaymentCalendarCard = {
  weekday: 'SAT',
  day: '10',
  month: 'JAN',
  title: `Swim Kids 3 · ${PREVIEW_CHILD}`,
  detail: '9:30 – 10:15 AM · St. Lawrence CRC',
  repeats: 'Repeats Saturdays · 8 weeks',
};

/** Ten minutes, so 9:40 left fills most of the ring. */
const PREVIEW_HOLD_SECONDS = 10 * 60;
const PREVIEW_REMAINING_SECONDS = 9 * 60 + 40;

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

/** `{kid}` and any other unfilled brace token. A parent never sees one. */
const UNFILLED = /\{[^{}]*\}/g;

export function parentFacingText(value: string | null | undefined): string | null {
  if (!value) return null;
  const cleaned = value.replace(UNFILLED, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.length > 0 ? cleaned : null;
}

function textOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return parentFacingText(value);
}

export function sanitizePaymentView(view: PaymentHandoffView): PaymentHandoffView {
  const text = parentFacingText;
  const calendar = view.calendar
    ? {
        weekday: text(view.calendar.weekday),
        day: text(view.calendar.day),
        month: text(view.calendar.month),
        title: text(view.calendar.title),
        detail: text(view.calendar.detail),
        repeats: text(view.calendar.repeats),
      }
    : null;
  const options = view.options
    ?.map((option) => {
      const title = text(option.title);
      const detail = text(option.detail);
      return title && detail ? { title, detail } : null;
    })
    .filter((option): option is { title: string; detail: string } => option !== null);
  return {
    ...view,
    program: text(view.program),
    child: text(view.child),
    provider: text(view.provider),
    providerHost: text(view.providerHost),
    price: text(view.price),
    level: text(view.level),
    when: text(view.when),
    dates: text(view.dates),
    datesNote: text(view.datesNote),
    where: text(view.where),
    whereNote: text(view.whereNote),
    bring: text(view.bring),
    confirmation: text(view.confirmation),
    firstClass: text(view.firstClass),
    firstClassNote: text(view.firstClassNote),
    calendar: calendar && Object.values(calendar).some((part) => part !== null) ? calendar : null,
    heldUntil: text(view.heldUntil),
    remainingLabel: text(view.remainingLabel),
    tryLabel: text(view.tryLabel),
    endedLabel: text(view.endedLabel),
    options: options && options.length > 0 ? options : null,
  };
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function calendarOrNull(value: unknown): PaymentCalendarCard | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const card: PaymentCalendarCard = {
    weekday: textOrNull(record.weekday),
    day: textOrNull(record.day),
    month: textOrNull(record.month),
    title: textOrNull(record.title),
    detail: textOrNull(record.detail),
    repeats: textOrNull(record.repeats),
  };
  return Object.values(card).some((part) => part !== null) ? card : null;
}

function optionsOrNull(value: unknown): PaymentOption[] | null {
  if (!Array.isArray(value)) return null;
  const options: PaymentOption[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const title = textOrNull(record.title);
    const detail = textOrNull(record.detail);
    if (title && detail) options.push({ title, detail });
  }
  return options.length > 0 ? options : null;
}

function money(cents: unknown, currency: unknown): string | null {
  if (typeof cents !== 'number' || !Number.isFinite(cents) || cents < 0) return null;
  if (currency !== 'cad' && currency !== 'usd') return null;
  return new Intl.NumberFormat('en-CA', {
    style: 'currency',
    currency: currency === 'cad' ? 'CAD' : 'USD',
  })
    .format(cents / 100)
    .replace(/[\u202f\u00a0]/g, ' ');
}

function calendarTokenFromUrl(value: unknown): string | null {
  const url = textOrNull(value);
  if (!url) return null;
  const match = /\/api\/ics\/event\/([^/?#]+)$/.exec(url);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

export function parsePaymentHandoff(body: unknown): PaymentHandoffView | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  const state = isPaymentState(record.state)
    ? record.state
    : isPaymentState(record.status)
      ? record.status
      : null;
  if (!state) return null;
  const host = textOrNull(record.providerHost) ?? textOrNull(record.provider);
  const quoted = money(record.priceCents, record.currency);
  const confirmed = money(record.amountCents, record.currency);
  return {
    state,
    program: textOrNull(record.program),
    child: textOrNull(record.child),
    provider: textOrNull(record.provider),
    providerHost: host,
    price: textOrNull(record.price) ?? (state === 'paid' ? (confirmed ?? quoted) : quoted),
    calendarToken: textOrNull(record.calendarToken) ?? calendarTokenFromUrl(record.calendarUrl),
    level: textOrNull(record.level),
    when: textOrNull(record.when),
    dates: textOrNull(record.dates),
    datesNote: textOrNull(record.datesNote),
    where: textOrNull(record.where),
    whereNote: textOrNull(record.whereNote),
    bring: textOrNull(record.bring),
    confirmation: textOrNull(record.confirmation) ?? textOrNull(record.confirmationNumber),
    firstClass: textOrNull(record.firstClass),
    firstClassNote: textOrNull(record.firstClassNote),
    calendar: calendarOrNull(record.calendar),
    holdEndsAt: textOrNull(record.holdEndsAt) ?? textOrNull(record.holdExpiresAt),
    timeZone: textOrNull(record.timeZone),
    heldUntil: textOrNull(record.heldUntil),
    holdSeconds: numberOrNull(record.holdSeconds),
    remainingLabel: textOrNull(record.remainingLabel),
    tryLabel: textOrNull(record.tryLabel),
    endedLabel: textOrNull(record.endedLabel),
    options: optionsOrNull(record.options),
  };
}

/** "City of Toronto" is the button's "Toronto". Anything else is used as written. */
export function paySiteName(provider: string | null): string | null {
  if (!provider) return null;
  const city = /^city of\s+(.+)$/i.exec(provider);
  return city?.[1] ?? provider;
}

/**
 * The OG pill. A preformatted clock wins. Otherwise the hold's end is formatted
 * once, in the zone on the handoff. This is not a countdown.
 */
export function heldUntilText(view: PaymentHandoffView): string | null {
  if (view.heldUntil) return view.heldUntil;
  if (!view.holdEndsAt) return null;
  const ends = new Date(view.holdEndsAt);
  if (Number.isNaN(ends.getTime())) return null;
  try {
    return new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      timeZone: view.timeZone ?? 'UTC',
    })
      .format(ends)
      .replace(/[\u202f\u00a0]/g, ' ');
  } catch {
    return null;
  }
}

function present(value: string | null | undefined): string | null {
  const text = value?.trim();
  return text ? text : null;
}

/**
 * A preformatted hold clock, or holdEndsAt rendered in the handoff's zone.
 * With no zone, the clock is left out rather than guessed.
 */
function shareClock(view: PaymentHandoffView): string | null {
  const written = present(view.heldUntil);
  if (written) return written;
  if (!view.timeZone || !view.holdEndsAt) return null;
  return heldUntilText(view);
}

/**
 * The share card's line. Class, day and time, total, then the clock or
 * confirmation that state has. A missing field is left out. The child's name
 * is not on this line (hard rule #1).
 */
export function paymentShareLine(view: PaymentHandoffView): string {
  const parts: string[] = [];
  const add = (value: string | null | undefined) => {
    const text = present(value);
    if (text) parts.push(text);
  };
  add(view.program);
  add(
    present(view.when) ??
      [present(view.firstClass), present(view.firstClassNote)].filter(Boolean).join(' '),
  );
  add(view.price);
  if (view.state === 'ready' || view.state === 'paying') {
    const clock = shareClock(view);
    if (clock) add(PAYMENT_COPY.heldUntil(clock));
  } else if (view.state === 'paid') {
    add(view.confirmation);
  } else if (view.state === 'expired') {
    const clock = present(view.endedLabel) ?? shareClock(view);
    if (clock) add(PAYMENT_COPY.holdEnded(clock));
  }
  return parts.join(' · ');
}

/** The share line, or the host when the handoff has no facts yet. */
export function paymentShareText(view: PaymentHandoffView): string {
  return paymentShareLine(view) || view.providerHost || view.provider || 'Hale';
}

export function withFallbackHost(
  view: PaymentHandoffView,
  host: string | null,
): PaymentHandoffView {
  if (view.providerHost || !host) return view;
  return { ...view, providerHost: host };
}

/** A card with no family details. Used when the state route has not answered yet. */
export function paymentHandoffShell(state: PaymentState, host: string | null): PaymentHandoffView {
  return {
    state,
    program: null,
    child: null,
    provider: host,
    providerHost: host,
    price: null,
    calendarToken: null,
    level: null,
    when: null,
    dates: null,
    datesNote: null,
    where: null,
    whereNote: null,
    bring: null,
    confirmation: null,
    firstClass: null,
    firstClassNote: null,
    calendar: null,
    holdEndsAt: null,
    timeZone: null,
    heldUntil: null,
    holdSeconds: null,
    remainingLabel: null,
    tryLabel: null,
    endedLabel: null,
    options: null,
  };
}

/** One path segment. Empty and whitespace tokens are not links. */
export function calendarEventPath(token: string | null): string | null {
  if (!token) return null;
  if (/[\s/\\]/.test(token)) return null;
  return `/api/ics/event/${encodeURIComponent(token)}`;
}

function previewBase(state: PaymentState): PaymentHandoffView {
  return {
    state,
    program: PREVIEW_PROGRAM,
    child: PREVIEW_CHILD,
    provider: PREVIEW_PROVIDER,
    providerHost: PREVIEW_HOST,
    price: null,
    calendarToken: null,
    level: 'Level 3 · Ages 4–6',
    when: 'Sat 9:30 AM',
    dates: 'Jan 10 – Feb 28',
    datesNote: '8 weeks',
    where: 'St. Lawrence CRC',
    whereNote: '230 The Esplanade',
    bring: 'towel, goggles, swim cap',
    confirmation: null,
    firstClass: null,
    firstClassNote: null,
    calendar: PREVIEW_CALENDAR,
    holdEndsAt: null,
    timeZone: 'America/Toronto',
    heldUntil: null,
    holdSeconds: null,
    remainingLabel: null,
    tryLabel: null,
    endedLabel: null,
    options: null,
  };
}

export function paymentPreviewFixture(state: string): PaymentHandoffView | null {
  if (!isPaymentState(state)) return null;
  const view = previewBase(state);
  if (state === 'ready' || state === 'paying') {
    view.price = PREVIEW_PRICE;
    view.heldUntil = '9:14 AM';
    view.holdSeconds = PREVIEW_HOLD_SECONDS;
    view.remainingLabel = '9:40';
    view.holdEndsAt = new Date(Date.now() + PREVIEW_REMAINING_SECONDS * 1000).toISOString();
  }
  if (state === 'paid') {
    view.price = PREVIEW_PRICE;
    view.calendarToken = 'preview';
    view.confirmation = 'A-48213';
    view.firstClass = 'Sat Jan 10';
    view.firstClassNote = '9:30 AM';
    view.holdEndsAt = null;
  }
  if (state === 'expired') {
    view.tryLabel = 'Try 1 of 2';
    view.endedLabel = '9:12 AM';
    view.heldUntil = '9:12 AM';
  }
  if (state === 'full') {
    view.program = 'Swim Kids 3 · Saturday';
    view.when = 'Sat Jan 10, 9:30 AM';
    view.price = PREVIEW_PRICE;
    view.options = [
      { title: 'Swim Kids 3 · Sunday', detail: `Sun Jan 11, 10:00 AM · ${PREVIEW_PRICE}` },
      { title: 'Swim Kids 3 · Weeknight', detail: `Wed Jan 14, 5:30 PM · ${PREVIEW_PRICE}` },
    ];
  }
  if (state === 'failed') {
    view.tryLabel = null;
    view.endedLabel = null;
  }
  return view;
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
      body: JSON.stringify({ action: answer === 'leave' ? 'exit' : 'start' }),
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
