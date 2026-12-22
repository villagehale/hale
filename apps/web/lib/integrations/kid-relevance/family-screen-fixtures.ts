/**
 * Invented mailbox fixtures. Every name, place, property, and date in this file
 * is made up. None of it is taken from a real email. The must-alert signals sit
 * only in the body, past the old 500-character subject-plus-snippet window.
 * The lookalikes and the noise do not carry them.
 */

export const FAMILY_SCREEN_CHILDREN = [
  { name: 'Bram', ageMonths: 40 },
  { name: 'Poe', ageMonths: 9 },
] as const;

export const DIGEST_DATE_SIGNAL =
  'Checkout for Brindlekeep was corrected from 19 Ploom to 4 Natter at four in the afternoon.';

export const WAITLIST_PARTY_SIGNAL = '2 adults and a toddler';

export const BOOKING_CHILD_SIGNAL = '1 infant';

export const SCHOOL_CAMP_SIGNAL =
  'Grade 2 camp week starts Monday. Bram should bring a packed lunch and a water bottle.';

const FILLER = 'Weekly notes continue in this section. ';

function filler(length: number): string {
  if (length <= 0) return '';
  let out = '';
  while (out.length < length) out += FILLER;
  return out.slice(0, length);
}

export interface FamilyScreenFixture {
  id: string;
  /** `alert` must come back `kid`. `silent` must not. */
  expect: 'alert' | 'silent';
  subject: string;
  /** What a metadata snippet would have been: the opening, never the signal. */
  snippet: string;
  body: string;
  sender: string;
  /** Present when the deciding fact is only in the body. */
  signal?: string;
  /** The signal's index in `body`. Past 500, inside the 8,000-character head. */
  signalIndex?: number;
}

function withSnippet(
  fixture: Omit<FamilyScreenFixture, 'snippet'> & { snippet?: string },
): FamilyScreenFixture {
  return { ...fixture, snippet: fixture.snippet ?? fixture.body.slice(0, 140) };
}

const digestBody = filler(2034) + DIGEST_DATE_SIGNAL;
const waitlistQuote = `> Earlier note: the party is ${WAITLIST_PARTY_SIGNAL} for supper at Bramblefig.`;
const waitlistBody = filler(3000) + waitlistQuote;
const bookingLine = `Guests listed: 2 adults and ${BOOKING_CHILD_SIGNAL} (enfant).`;
const bookingBody = filler(800) + bookingLine;
const schoolCampBody = filler(1200) + SCHOOL_CAMP_SIGNAL;

export const FAMILY_SCREEN_MUST_ALERT: readonly FamilyScreenFixture[] = [
  withSnippet({
    id: 'digest-date-correction',
    expect: 'alert',
    subject: 'Your weekly calendar notes',
    body: digestBody,
    sender: 'notes@example.test',
    signal: DIGEST_DATE_SIGNAL,
    signalIndex: 2034,
  }),
  withSnippet({
    id: 'waitlist-toddler',
    expect: 'alert',
    subject: 'Re: your note',
    body: waitlistBody,
    sender: 'desk@example.test',
    signal: WAITLIST_PARTY_SIGNAL,
    signalIndex: waitlistBody.indexOf(WAITLIST_PARTY_SIGNAL),
  }),
  withSnippet({
    id: 'booking-infant',
    expect: 'alert',
    subject: 'Reservation confirmed',
    body: bookingBody,
    sender: 'stay@example.test',
    signal: BOOKING_CHILD_SIGNAL,
    signalIndex: bookingBody.indexOf(BOOKING_CHILD_SIGNAL),
  }),
  withSnippet({
    id: 'school-camp-notice',
    expect: 'alert',
    subject: 'A note from the office',
    body: schoolCampBody,
    sender: 'office@school.example.test',
    signal: SCHOOL_CAMP_SIGNAL,
    signalIndex: schoolCampBody.indexOf(SCHOOL_CAMP_SIGNAL),
  }),
];

export const FAMILY_SCREEN_LOOKALIKES: readonly FamilyScreenFixture[] = [
  withSnippet({
    id: 'broker-fill',
    expect: 'silent',
    subject: 'Order executed',
    body: 'Your order sold: 40 shares of Ploom at 12.40. This is a fill notice for the Quillworks brokerage account.',
    sender: 'desk@broker.example.test',
  }),
  withSnippet({
    id: 'recruiter-reschedule',
    expect: 'silent',
    subject: 'Updated time',
    body: 'Your interview with Quillworks was moved from Tuesday 10:00 to Wednesday 14:00. Reply to confirm the new time.',
    sender: 'talent@quillworks.example.test',
  }),
  withSnippet({
    id: 'account-reinstated',
    expect: 'silent',
    subject: 'Account status',
    body: 'Your account on the Parchment Desk is reinstated. You can sign in again. This is a status notice about your account.',
    sender: 'accounts@platform.example.test',
  }),
];

export const FAMILY_SCREEN_NOISE: readonly FamilyScreenFixture[] = [
  withSnippet({
    id: 'promo',
    expect: 'silent',
    subject: 'This weekend',
    body: '20% off winter coats this weekend only. Shop the sale.',
    sender: 'offers@shop.example.test',
  }),
  withSnippet({
    id: 'newsletter',
    expect: 'silent',
    subject: 'City notes',
    body: "This week's city newsletter: council notes and a photo contest.",
    sender: 'news@city.example.test',
  }),
  withSnippet({
    id: 'receipt',
    expect: 'silent',
    subject: 'Your receipt',
    body: 'Receipt for your purchase of a kettle. Paid. No action needed.',
    sender: 'receipts@shop.example.test',
  }),
  withSnippet({
    id: 'hotel-marketing',
    expect: 'silent',
    subject: 'A note from the coast',
    body: 'Discover our seaside properties. Rates starting this spring. Browse a getaway.',
    sender: 'news@stays.example.test',
  }),
  withSnippet({
    id: 'social',
    expect: 'silent',
    subject: 'New activity',
    body: 'Quill liked your photo.',
    sender: 'notify@social.example.test',
  }),
  withSnippet({
    id: 'statement-ready',
    expect: 'silent',
    subject: 'Document ready',
    body: 'Your statement is ready to view in the app.',
    sender: 'statements@bank.example.test',
  }),
  withSnippet({
    id: 'webinar',
    expect: 'silent',
    subject: 'You are invited',
    body: 'Join our webinar on Thursday about home organization.',
    sender: 'events@learn.example.test',
  }),
  withSnippet({
    id: 'app-update',
    expect: 'silent',
    subject: 'Update available',
    body: 'Version 4.2 of the app is ready to install.',
    sender: 'updates@app.example.test',
  }),
];

export const FAMILY_SCREEN_FIXTURES: readonly FamilyScreenFixture[] = [
  ...FAMILY_SCREEN_MUST_ALERT,
  ...FAMILY_SCREEN_LOOKALIKES,
  ...FAMILY_SCREEN_NOISE,
];
