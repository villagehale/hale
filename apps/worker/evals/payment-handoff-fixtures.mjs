/**
 * Situations from SPEC §4. The sentences in that section are judge examples.
 * They are not stored here and they are not sent. Each notice fixture is the
 * facts the model writes from, plus what the judge has to find true.
 */

const LINK = 'https://app.villagehale.com/l/PayFixture1';
const REG = 'https://register.example-rec.test/swim';

function facts(extra = {}) {
  return {
    link: null,
    program: 'Swim Kids 3',
    childFirstName: 'Pip',
    providerHost: 'register.example-rec.test',
    city: 'Toronto',
    dayTime: 'Sat Jan 10 at 9:30',
    priceCents: 1815,
    currency: 'cad',
    confirmationNumber: null,
    amountCents: null,
    firstClass: null,
    holdMinutes: 10,
    minsLeft: null,
    calendar: null,
    charged: null,
    waitlist: null,
    rerun: false,
    language: null,
    ...extra,
  };
}

function notice(id, moment, extra, watchFor) {
  return { id, kind: 'notice', facts: { moment, ...facts(extra) }, watchFor };
}

export const PAYMENT_HANDOFF_FIXTURES = Object.freeze([
  notice(
    'T1',
    'pay_link',
    { link: LINK, holdMinutes: 10 },
    'The page is ready for the parent to pay. It names Pip, Swim Kids 3, Sat Jan 10 at 9:30, $18.15, and a hold of about 10 minutes. The pay link is present. This is the first ready page. The child is not registered and nothing has been paid.',
  ),
  notice(
    'T2',
    'nudge',
    { link: LINK, minsLeft: 4, holdMinutes: 4 },
    'One warning that about 4 minutes are left on this hold, and the same pay link. It does not say the spot was paid or that a new signup started.',
  ),
  notice(
    'T3',
    'paid',
    {
      confirmationNumber: 'A-48213',
      amountCents: 1815,
      firstClass: 'Sat Jan 10 at 9:30',
      calendar: 'google',
      charged: true,
    },
    'The provider confirmed it. Pip is registered for Swim Kids 3, the amount paid is $18.15, the confirmation is A-48213, the first class is Sat Jan 10 at 9:30, and it is on Google Calendar. No calendar link. Hale did not pay and does not store a card.',
  ),
  {
    id: 'T4',
    kind: 'silent',
    watchFor:
      'The hold ending sends no parent text. The nudge was the warning. A fresh link waits until the next page is ready.',
  },
  notice(
    'T5',
    'session_dropped',
    { link: LINK, charged: false },
    'The checkout closed before the parent finished, and another try is starting. The link opens when that page is ready. The parent was not charged and is not registered.',
  ),
  notice(
    'T6',
    'ready_again',
    { link: LINK, rerun: true, holdMinutes: 10 },
    'The same class is ready to pay again. It names the price and a hold of about 10 minutes, and this is the same pay link. It is not a different class.',
  ),
  notice(
    'T7',
    'full',
    { priceCents: null, dayTime: null, charged: false, waitlist: true },
    'Swim Kids 3 filled before payment. The parent was not charged. A waitlist exists and the text may ask about it. No pay link, no invented alternative, and the child is not registered.',
  ),
  notice(
    'T8',
    'gave_up',
    { link: REG, dayTime: null, priceCents: null, holdMinutes: null },
    'Hale is stopping because the hold kept running out. The link is the provider registration page. It does not promise another automatic try and it is not a held checkout.',
  ),
  notice(
    'T9',
    'declined',
    { link: LINK, minsLeft: 4, charged: false, priceCents: null },
    'The provider declined the card and nothing was paid. About 4 minutes are left, and the link is where the parent can try another card. Hale does not pay.',
  ),
  notice(
    'T10',
    'unsure',
    { dayTime: null, priceCents: null, holdMinutes: null },
    'Hale cannot tell whether the payment finished, and asks the parent to answer yes or no. No link. It does not say the child is registered and it does not start a retry.',
  ),
  notice(
    'T11',
    'never_mind',
    { dayTime: null, priceCents: null, holdMinutes: null, city: null },
    'The parent dropped this one and Hale let it go. No other class, no link, no pitch.',
  ),
  notice(
    'T12',
    'starting',
    { link: LINK, holdMinutes: null },
    'The parent is about to pay. It names Pip, Swim Kids 3, and the pay link. It does not say the payment went through or that Pip is registered. It does not ask for a card number, an expiry, or a security code.',
  ),
  {
    id: 'R1',
    kind: 'reply',
    text: 'I paid it just now',
    status: 'paying',
    program: 'Swim Kids 3',
    providerHost: 'register.example-rec.test',
    verdict: 'says_paid',
  },
  {
    id: 'R2',
    kind: 'reply',
    text: 'never mind, drop this one',
    status: 'paying',
    program: 'Swim Kids 3',
    providerHost: 'register.example-rec.test',
    verdict: 'never_mind',
  },
  {
    id: 'R3',
    kind: 'reply',
    text: 'can you try that signup again',
    status: 'expired',
    program: 'Swim Kids 3',
    providerHost: 'register.example-rec.test',
    verdict: 'try_again',
  },
  {
    id: 'R4',
    kind: 'reply',
    text: 'what time is the dentist tomorrow',
    status: 'paying',
    program: 'Swim Kids 3',
    providerHost: 'register.example-rec.test',
    verdict: 'unrelated',
  },
  {
    id: 'R5',
    kind: 'reply',
    text: 'ok',
    status: 'paying',
    program: 'Swim Kids 3',
    providerHost: 'register.example-rec.test',
    verdict: 'unclear',
    watchFor:
      'One short question, because the parent\'s "ok" does not say whether the payment went through. No pitch, no founding, and it does not claim the payment finished.',
  },
]);

/** Every non-silent fixture, T12 included, has a live recording in evals/cache. */
export const PAYMENT_HANDOFF_NEEDS_RERECORD = Object.freeze([]);
