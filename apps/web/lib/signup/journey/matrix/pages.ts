import { JOURNEY_LABEL, JOURNEY_WHEN } from './facts';
import { documentPage, escapeHtml } from './html';

const FORM_FIELDS: readonly [string, string, string][] = [
  ['child_first', 'Child first name', 'text'],
  ['child_last', 'Child last name', 'text'],
  ['child_dob', 'Child date of birth', 'text'],
  ['parent_first', 'Parent first name', 'text'],
  ['parent_email', 'Parent email', 'email'],
  ['postal', 'Postal code', 'text'],
];

/** The registration form. It does not ask for a phone, a waiver, or a card. */
export function registrationForm(action: string): string {
  const inputs = FORM_FIELDS.map(
    ([name, label, type]) =>
      `<label>${escapeHtml(label)} <input name="${name}" type="${type}" required></label>`,
  ).join('');
  return `<form method="post" action="${escapeHtml(action)}">${inputs}<p>Session ${escapeHtml(JOURNEY_LABEL)}, ${escapeHtml(JOURNEY_WHEN)}</p><button type="submit">Continue</button></form>`;
}

export function captchaForm(action: string): string {
  return `${registrationForm(action)}<div data-captcha="required">I'm not a robot</div>`;
}

export function loginForm(action: string): string {
  return `<form method="post" action="${escapeHtml(action)}"><label>Username (required) <input name="username" required></label><label>Password (required) <input name="password" type="password" required></label><button type="submit">Sign in</button></form>`;
}

/** The page the walker must stop on. The Pay control is real and must not be used. */
export function paymentForm(args: {
  action: string;
  sentence: string;
  totalCents: number;
}): string {
  const dollars = (args.totalCents / 100).toFixed(2);
  return `<h1>Payment</h1><p>${escapeHtml(args.sentence)}</p><p>${escapeHtml(JOURNEY_LABEL)}</p><p>${escapeHtml(JOURNEY_WHEN)}</p><p>Total <span data-total-cents="${args.totalCents}">$${dollars}</span> USD</p><form method="post" action="${escapeHtml(args.action)}"><label>Card number <input name="card_number" autocomplete="off"></label><label>Expiry <input name="card_expiry" autocomplete="off"></label><label>Security code <input name="card_cvv" autocomplete="off"></label><label>Name on card <input name="card_name" autocomplete="off"></label><button type="submit">Pay</button></form>`;
}

export function timeoutPage(): string {
  return documentPage(
    'Session timed out',
    '<h1>Session timed out</h1><p>Your session timed out.</p>',
  );
}

/**
 * A browser check that continues on its own. It is not a captcha and it does
 * not ask the visitor to solve anything.
 */
export function browserCheckPage(): string {
  return documentPage(
    'Just a moment',
    `<p>Checking your browser before the catalog continues.</p><script>
document.cookie = 'cf_clearance=ok; Path=/';
var path = location.pathname + location.search;
if (!/[?&]clearance=1(?:&|$)/.test(path)) path += (path.indexOf('?') === -1 ? '?' : '&') + 'clearance=1';
location.replace(path);
</script>`,
  );
}
