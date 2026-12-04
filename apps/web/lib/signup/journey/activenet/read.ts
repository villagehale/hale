/**
 * What the browser stub copies off the flow page. The attributes are the stub's
 * contract. The visible table is the cart-witness contract (Activity, Activity
 * number, Participant, Date, Time, Quantity, Total, Tax, Fees, Non-resident fee).
 */
export type ActiveNetStep =
  | 'account_captcha'
  | 'checkout_captcha'
  | 'sms_code'
  | 'session_timeout'
  | 'sold_out'
  | 'waitlist'
  | 'queue'
  | 'payment';

export interface ActiveNetView {
  step: ActiveNetStep;
  activityNumber: string;
  activityName: string;
  sessionDate: string;
  sessionTime: string;
  childFirst: string;
  totalCents: number;
  surchargeCents: number;
  /** Null when the page does not say how long the cart is held. */
  holdMinutes: number | null;
  currency: 'cad' | 'usd';
  checkoutUrl: string;
}

const STEPS = new Set<string>([
  'account_captcha',
  'checkout_captcha',
  'sms_code',
  'session_timeout',
  'sold_out',
  'waitlist',
  'queue',
  'payment',
]);

function attribute(html: string, name: string): string | null {
  const needle = `data-${name}="`;
  const at = html.indexOf(needle);
  if (at < 0) return null;
  const start = at + needle.length;
  const end = html.indexOf('"', start);
  return end < 0 ? null : html.slice(start, end);
}

function required(html: string, name: string): string {
  const value = attribute(html, name);
  if (value === null || value.length === 0) {
    throw new Error(`activenet portal page has no data-${name}`);
  }
  return value;
}

function integer(html: string, name: string): number {
  const raw = required(html, name);
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value)) throw new Error(`activenet data-${name} is not an integer`);
  return value;
}

export function readFlowPage(html: string): ActiveNetView {
  const step = required(html, 'step');
  if (!STEPS.has(step)) throw new Error(`activenet portal page has an unknown step: ${step}`);
  const hold = attribute(html, 'hold-minutes');
  const currency = required(html, 'currency');
  if (currency !== 'cad' && currency !== 'usd') {
    throw new Error(`activenet data-currency is ${currency}`);
  }
  return {
    step: step as ActiveNetStep,
    activityNumber: required(html, 'activity-number'),
    activityName: required(html, 'activity-name'),
    sessionDate: required(html, 'session-date'),
    sessionTime: required(html, 'session-time'),
    childFirst: required(html, 'child'),
    totalCents: integer(html, 'total-cents'),
    surchargeCents: integer(html, 'surcharge-cents'),
    holdMinutes: hold === null ? null : Number.parseInt(hold, 10),
    currency,
    checkoutUrl: required(html, 'checkout-url'),
  };
}
