import { sessionsFromPatterns } from '../activenet-detail';
import { signupProviderHost } from '../activenet-host';
import { providerNoticeZone } from '../plan/open-clock';
import type { CartRead } from '../terms/types';

/**
 * ActiveNet checkout shows payment and an order summary, not labelled cart rows.
 * The same signed-in page can GET the site's own REST documents. Only CartRead
 * fields leave this file: no address, email, phone, cookie, or URL.
 */

export interface ActiveNetCartFields {
  cart: CartRead | null;
  totalCents: number | null;
  taxCents: number | null;
  feesCents: number | null;
  currency: string | null;
}

const BLANK: ActiveNetCartFields = {
  cart: null,
  totalCents: null,
  taxCents: null,
  feesCents: null,
  currency: null,
};

const UNREAD_LINE: CartRead = {
  provider_course_id: null,
  session_label: null,
  session_date: null,
  session_time: null,
  participant_first_name: null,
  line_count: null,
  quantity: null,
};

/**
 * Runs inside the attached page. Same-origin GET, credentials included, no
 * navigation. The return value is already stripped of participant contact fields.
 */
export async function readActiveNetCartInPage(): Promise<unknown> {
  const org = location.pathname.split('/').filter((part) => part.length > 0)[0];
  if (!org) return null;
  const get = async (path: string) => {
    const response = await fetch(path, { method: 'GET', credentials: 'same-origin' });
    if (!response.ok) return null;
    return response.json();
  };
  const [transaction, summary] = await Promise.all([
    get(`/${org}/rest/transaction?locale=en-US`),
    get(`/${org}/rest/order/summary?from=checkout&locale=en-US`),
  ]);
  const itemId = firstItemId(transaction);
  const [detail, dates] =
    itemId === null
      ? [null, null]
      : await Promise.all([
          get(`/${org}/rest/activity/detail/${itemId}?locale=en-US`),
          get(`/${org}/rest/activity/detail/meetingandregistrationdates/${itemId}?locale=en-US`),
        ]);
  const configurations =
    (
      window as unknown as {
        __reduxInitialState?: { configurations?: Record<string, unknown> };
      }
    ).__reduxInitialState?.configurations ?? {};
  return {
    transaction: stripTransaction(transaction),
    summary: stripSummary(summary),
    detail: stripDetail(detail),
    dates: stripDates(dates),
    currency:
      typeof configurations.google_pay_currency_code === 'string'
        ? configurations.google_pay_currency_code
        : null,
    defaultCountry:
      typeof configurations.default_country === 'string' ? configurations.default_country : null,
  };

  function asRecord(value: unknown): Record<string, unknown> | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  }

  function firstItemId(payload: unknown): string | null {
    const body = asRecord(asRecord(payload)?.body);
    const participants = Array.isArray(body?.participants) ? body.participants : [];
    for (const participant of participants) {
      const transactions = asRecord(participant)?.transactions;
      if (!Array.isArray(transactions)) continue;
      for (const row of transactions) {
        const id = asRecord(row)?.item_id;
        if (typeof id === 'number' && Number.isInteger(id)) return String(id);
        if (typeof id === 'string' && /^\d+$/.test(id)) return id;
      }
    }
    return null;
  }

  function stripTransaction(payload: unknown) {
    const root = asRecord(payload);
    const headers = asRecord(root?.headers);
    const body = asRecord(root?.body);
    const participants = Array.isArray(body?.participants) ? body.participants : [];
    return {
      headers: { response_code: headers?.response_code ?? null },
      body: {
        pay_on_account: Array.isArray(body?.pay_on_account) ? body.pay_on_account : null,
        participants: participants.map((participant) => {
          const row = asRecord(participant);
          const transactions = Array.isArray(row?.transactions) ? row.transactions : [];
          return {
            first_name: typeof row?.first_name === 'string' ? row.first_name : null,
            transactions: transactions.map((item) => {
              const line = asRecord(item);
              return {
                item_id: line?.item_id ?? null,
                item_name: line?.item_name ?? null,
                description: line?.description ?? null,
                transaction_qty: line?.transaction_qty ?? null,
                amount: line?.amount ?? null,
                taxes: line?.taxes ?? null,
                waitlist: line?.waitlist ?? null,
                is_waitlist: line?.is_waitlist ?? null,
                is_standard_activity: line?.is_standard_activity ?? null,
                allow_flexible_class: line?.allow_flexible_class ?? null,
                flexible_dates: line?.flexible_dates ?? null,
              };
            }),
          };
        }),
      },
    };
  }

  function stripSummary(payload: unknown) {
    const root = asRecord(payload);
    const headers = asRecord(root?.headers);
    const summary = asRecord(asRecord(root?.body)?.order_summary);
    return {
      headers: { response_code: headers?.response_code ?? null },
      body: {
        order_summary: summary
          ? {
              total_charges: summary.total_charges ?? null,
              due_now: summary.due_now ?? null,
              taxes: summary.taxes ?? null,
              processing_fee: summary.processing_fee ?? null,
              cart_count: summary.cart_count ?? null,
              activenet_asset_id: summary.activenet_asset_id ?? null,
              activenet_asset_qty: summary.activenet_asset_qty ?? null,
              coupon: summary.coupon ?? null,
              gift_card_amount: summary.gift_card_amount ?? null,
              payment_from_account: summary.payment_from_account ?? null,
              subsidy_amount: summary.subsidy_amount ?? null,
              is_drop_in_customer_express_reg: summary.is_drop_in_customer_express_reg ?? null,
            }
          : null,
      },
    };
  }

  function stripDetail(payload: unknown) {
    const root = asRecord(payload);
    const headers = asRecord(root?.headers);
    const detail = asRecord(asRecord(root?.body)?.detail);
    return {
      headers: { response_code: headers?.response_code ?? null },
      body: {
        detail: detail
          ? {
              activity_id: detail.activity_id ?? null,
              activity_name: detail.activity_name ?? null,
              activity_number: detail.activity_number ?? null,
              first_date: detail.first_date ?? null,
              allow_drop_in_reg: detail.allow_drop_in_reg ?? null,
              allow_flexible_class: detail.allow_flexible_class ?? null,
              private_lesson: detail.private_lesson ?? null,
              is_package: detail.is_package ?? null,
            }
          : null,
      },
    };
  }

  function stripDates(payload: unknown) {
    const root = asRecord(payload);
    const headers = asRecord(root?.headers);
    const meeting = asRecord(asRecord(root?.body)?.meeting_and_registration_dates);
    return {
      headers: { response_code: headers?.response_code ?? null },
      body: {
        meeting_and_registration_dates: meeting
          ? {
              activity_id: meeting.activity_id ?? null,
              no_meeting_dates: meeting.no_meeting_dates ?? null,
              activity_patterns: meeting.activity_patterns ?? null,
            }
          : null,
      },
    };
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function responseOk(payload: unknown): boolean {
  return asRecord(asRecord(payload)?.headers)?.response_code === '0000';
}

function moneyCents(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const cents = Math.round(value * 100);
  return Number.isSafeInteger(cents) ? cents : null;
}

function idText(value: unknown): string | null {
  if (typeof value === 'number' && Number.isInteger(value)) return String(value);
  if (typeof value === 'string' && value.trim()) return value.trim();
  return null;
}

function truthy(value: unknown): boolean {
  return value === true;
}

function nonzeroMoney(value: unknown): boolean {
  const cents = moneyCents(value);
  return cents !== null && cents !== 0;
}

function currencyOf(code: unknown, country: unknown): string | null {
  if (typeof code !== 'string') return null;
  const currency = code.trim().toUpperCase();
  const nation = typeof country === 'string' ? country.trim().toUpperCase() : '';
  if (currency === 'CAD' && (nation === '' || nation === 'CA')) return 'cad';
  if (currency === 'USD' && (nation === '' || nation === 'US')) return 'usd';
  return null;
}

function wallClock(startsAt: string, zone: string): { date: string; time: string } | null {
  const at = new Date(startsAt);
  if (Number.isNaN(at.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const part = (type: string) => parts.find((item) => item.type === type)?.value;
  const date = `${part('year')}-${part('month')}-${part('day')}`;
  const time = `${part('hour')}:${part('minute')}`;
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && /^\d{2}:\d{2}$/.test(time) ? { date, time } : null;
}

/**
 * The cart line is the whole activity. One meeting pattern gives the first class
 * date and time the same way the approved session was derived. Several patterns
 * are ambiguous: the parent approved one clock, and picking it here would hide a
 * different enrolment. Date and time stay unread.
 */
export function cartFromActiveNetDocuments(
  raw: unknown,
  registrationUrl: string,
): ActiveNetCartFields {
  const docs = asRecord(raw);
  if (!docs) return { ...BLANK };
  const transaction = docs.transaction;
  const summaryDoc = docs.summary;
  if (!responseOk(transaction) || !responseOk(summaryDoc)) return { ...BLANK };

  const body = asRecord(asRecord(transaction)?.body);
  const payOnAccount = body?.pay_on_account;
  if (!Array.isArray(payOnAccount) || payOnAccount.length > 0) return { ...BLANK };

  const participants = Array.isArray(body?.participants) ? body.participants : [];
  const lines: Array<{ firstName: string | null; line: Record<string, unknown> }> = [];
  for (const participant of participants) {
    const row = asRecord(participant);
    const transactions = Array.isArray(row?.transactions) ? row.transactions : [];
    const firstName = typeof row?.first_name === 'string' ? row.first_name : null;
    for (const item of transactions) {
      const line = asRecord(item);
      if (line) lines.push({ firstName, line });
    }
  }

  const summary = asRecord(asRecord(asRecord(summaryDoc)?.body)?.order_summary);
  if (!summary) return { ...BLANK };
  const cartCount = typeof summary.cart_count === 'number' ? summary.cart_count : null;
  const lineCount = lines.length > 0 ? lines.length : cartCount;
  if (lineCount === null) return { ...BLANK };

  const totalCents = moneyCents(summary.total_charges);
  const dueNow = moneyCents(summary.due_now);
  const taxCents = moneyCents(summary.taxes);
  const feesCents = moneyCents(summary.processing_fee);
  const currency = currencyOf(docs.currency, docs.defaultCountry);
  const totalsDisagree =
    dueNow !== null && totalCents !== null && dueNow !== totalCents
      ? true
      : nonzeroMoney(summary.coupon) ||
        nonzeroMoney(summary.gift_card_amount) ||
        nonzeroMoney(summary.payment_from_account) ||
        nonzeroMoney(summary.subsidy_amount);

  if (lines.length !== 1 || cartCount !== 1) {
    return {
      cart: { ...UNREAD_LINE, line_count: lineCount },
      totalCents: totalsDisagree ? null : totalCents,
      taxCents,
      feesCents,
      currency,
    };
  }

  const only = lines[0];
  if (!only) {
    return {
      cart: { ...UNREAD_LINE, line_count: lineCount },
      totalCents: totalsDisagree ? null : totalCents,
      taxCents,
      feesCents,
      currency,
    };
  }
  const line = only.line;
  const itemId = idText(line.item_id);
  const quantity = typeof line.transaction_qty === 'number' ? line.transaction_qty : null;
  const nonstandard =
    truthy(line.waitlist) ||
    truthy(line.is_waitlist) ||
    line.is_standard_activity === false ||
    truthy(line.allow_flexible_class) ||
    line.flexible_dates != null ||
    truthy(summary.is_drop_in_customer_express_reg);

  const detailDoc = docs.detail;
  const datesDoc = docs.dates;
  const detail = responseOk(detailDoc)
    ? asRecord(asRecord(asRecord(detailDoc)?.body)?.detail)
    : null;
  const meeting = responseOk(datesDoc)
    ? asRecord(asRecord(asRecord(datesDoc)?.body)?.meeting_and_registration_dates)
    : null;
  const detailId = idText(detail?.activity_id);
  const meetingId = idText(meeting?.activity_id);
  const idsMatch = itemId !== null && detailId === itemId && meetingId === itemId;
  const dropIn =
    truthy(detail?.allow_drop_in_reg) ||
    truthy(detail?.allow_flexible_class) ||
    truthy(detail?.private_lesson) ||
    truthy(detail?.is_package);

  let sessionDate: string | null = null;
  let sessionTime: string | null = null;
  if (idsMatch && !nonstandard && !dropIn && itemId) {
    const zone = providerNoticeZone(registrationUrl, hostOf(registrationUrl));
    const sessions = sessionsFromPatterns(itemId, meeting, false, null, zone);
    // Several clocks mean the cart line is the activity, not one approved meeting.
    if (sessions.length === 1 && sessions[0]) {
      const wall = wallClock(sessions[0].startsAt, zone);
      if (wall) {
        sessionDate = wall.date;
        sessionTime = wall.time;
      }
    }
  }

  const label =
    typeof line.item_name === 'string' && line.item_name.trim()
      ? line.item_name.trim()
      : typeof detail?.activity_name === 'string'
        ? detail.activity_name
        : null;

  return {
    cart: {
      provider_course_id: itemId,
      session_label: label,
      session_date: sessionDate,
      session_time: sessionTime,
      participant_first_name: only.firstName,
      line_count: 1,
      quantity,
    },
    totalCents: totalsDisagree || nonstandard || dropIn ? null : totalCents,
    taxCents,
    feesCents,
    currency,
  };
}

function hostOf(registrationUrl: string): string {
  try {
    return signupProviderHost(new URL(registrationUrl).hostname);
  } catch {
    return '';
  }
}
