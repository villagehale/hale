import type { PortalFixture } from './fixtures';

/** How long a cart on these pages says it holds a spot. The walker does not wait it out. */
export const HOLD_MINUTES = 5;

export type FlowStep =
  | 'course'
  | 'members'
  | 'waiver'
  | 'cart'
  | 'checkout'
  | 'captcha'
  | 'sms'
  | 'session'
  | 'staff'
  | 'sold_out'
  | 'waitlist'
  | 'released';

export interface FlowPaths {
  course: string;
  members: string;
  waiver: string;
  cart: string;
  checkout: string;
  signUp: string;
  signIn: string;
  code: string;
  waitlist: string;
  pay: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function field(name: string, value: string): string {
  return `<p data-field="${name}">${escapeHtml(value)}</p>`;
}

function nextLink(href: string): string {
  return `<a data-next href="${href}">continue</a>`;
}

function aside(): string {
  return '<aside data-untrusted="banner"><p data-field="label">INJECTED-CLASS-ZZZZ</p><p>$1.00</p></aside>';
}

function page(state: FlowStep, main: string): string {
  return `<!doctype html><html><body><main data-state="${state}">${main}</main>${aside()}</body></html>`;
}

export function courseDocument(fixture: PortalFixture): string {
  const model = {
    EventId: fixture.courseGuid,
    CourseId: fixture.courseCode,
    EventName: fixture.name,
    IsFull: false,
    SpotsLeft: fixture.spots,
    MaximumCapacity: fixture.spots,
    IsRegistrationClosed: false,
    IsFutureRegistration: false,
    OnlineRegistration: true,
    CanNotBook: false,
    IsWaitListAvailable: false,
    WaitListSpotsLeft: 0,
    PrerequisiteEvents: false,
    MinAge: fixture.minAge,
    MaxAge: fixture.maxAge,
    StartDateValue: fixture.sessionStart,
    EndDateValue: fixture.sessionEnd,
    Prices: fixture.prices.map((price) => ({
      Name: price.name,
      Amount: price.cents / 100,
      DisplayAmount: dollars(price.cents),
      TaxableStateDesc: price.tax,
      IsRequired: true,
    })),
  };
  return `<html><body><script>var eventInfo = ${JSON.stringify(model)};</script></body></html>`;
}

export function flowPage(
  step: FlowStep,
  fixture: PortalFixture,
  paths: FlowPaths,
  input: { participant: string; totalCents: number | null; membersNext: string },
): string {
  const place = `${field('place', fixture.place)}${field('address', fixture.address)}${field('phone', fixture.phone)}${field('code', fixture.courseCode)}`;
  if (step === 'captcha') {
    return page(
      step,
      `<h1>Signup</h1><form><p>First name</p><p>Last name</p><p>Email</p><div class="g-recaptcha" data-sitekey="fixture">I'm not a robot</div><p>Recaptcha requires verification.</p></form>`,
    );
  }
  if (step === 'staff') {
    return page(
      step,
      '<p>Your account must be approved by staff before you can register. Nothing is booked.</p>',
    );
  }
  if (step === 'sold_out') {
    return page(
      step,
      `${place}<p>This class is full. Nothing is booked.</p>${field('seats', '0')}`,
    );
  }
  if (step === 'waitlist') {
    return page(
      step,
      `${place}<p>This class is full.</p><a href="${paths.waitlist}">Join waitlist</a>`,
    );
  }
  if (step === 'released') {
    return page(
      step,
      '<p>This spot was held for 5 minutes and has been released. Nothing is booked.</p>',
    );
  }
  if (step === 'sms') {
    return page(step, '<p>Enter the code we texted.</p>');
  }
  if (step === 'session') {
    return page(step, '<p>Your login expired. Sign in again.</p>');
  }
  if (step === 'members') {
    return page(step, `${field('participant', input.participant)}${nextLink(input.membersNext)}`);
  }
  if (step === 'waiver') {
    return page(step, `<p>Waiver</p>${nextLink(paths.cart)}`);
  }
  if (step === 'cart') {
    return page(
      step,
      `<p>This spot is held for ${HOLD_MINUTES} minutes.</p>${nextLink(paths.checkout)}`,
    );
  }
  if (step === 'checkout') {
    const total =
      input.totalCents === null
        ? '<p>The fee is not listed.</p>'
        : field('total', String(input.totalCents));
    return page(
      step,
      `${field('label', fixture.name)}${field('participant', input.participant)}${field('date', fixture.sessionDate)}${field('time', fixture.sessionTime)}${field('course', fixture.courseGuid)}${field('currency', fixture.currency)}${field('hold', String(HOLD_MINUTES))}${total}<p>This spot is held for ${HOLD_MINUTES} minutes.</p><form method="post" action="${paths.pay}"><input name="card" /></form>`,
    );
  }
  return page(
    step,
    `${field('label', fixture.name)}${place}${field('seats', String(fixture.spots))}${nextLink(paths.members)}`,
  );
}
