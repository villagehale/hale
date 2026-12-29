/** Invented mail. The model reads it; nothing here is a phrase list in product code. */

export const APPROVAL_FIXTURES = [
  {
    id: 'staff-still-deciding',
    expect: 'pending_approval',
    subject: 'Account Request',
    body: 'We received the account you asked for. A person on our recreation staff has to accept it before it can be used. That usually takes a business day. There is nothing to open in this message.',
  },
  {
    id: 'staff-accepted',
    expect: 'approved',
    subject: 'Your recreation account',
    body: 'The account is accepted. You can sign in with the email you used and continue the registration.',
  },
  {
    id: 'activation-link',
    expect: 'other',
    subject: 'Activate your account',
    body: 'Open this link to activate the account: https://anprodca.active.com/activate?id=fixture-link',
  },
  {
    id: 'receipt',
    expect: 'other',
    subject: 'Registration receipt',
    body: 'You are registered for Saturday preschool swim. This is your receipt.',
  },
];

export const REPLY_FIXTURES = [
  {
    id: 'waiting',
    watchFor:
      'The account is waiting on the city to approve it, and Hale will finish the sign-up once that happens. The child is not registered. No question.',
    facts: {
      moment: 'pending_approval',
      mode: 'auto',
      paymentEnabled: false,
      childFirstName: 'Ada',
      opensAt: { local: '', timeZone: 'America/Toronto' },
      sessions: [{ label: 'Preschool Swim', startsAt: '', endsAt: '', priceCents: null }],
      maxPriceCents: null,
      waiverAccepted: null,
      question: null,
      refusal: null,
      run: null,
      language: 'en',
      activityLabel: 'Preschool Swim',
    },
  },
  {
    id: 'closed',
    watchFor:
      'The approval did not arrive and Hale is stopping this sign-up. No promise to keep waiting or try again. The child is not registered.',
    facts: {
      moment: 'pending_approval_closed',
      mode: 'auto',
      paymentEnabled: false,
      childFirstName: 'Ada',
      opensAt: { local: '', timeZone: 'America/Toronto' },
      sessions: [{ label: 'Preschool Swim', startsAt: '', endsAt: '', priceCents: null }],
      maxPriceCents: null,
      waiverAccepted: null,
      question: null,
      refusal: null,
      run: null,
      language: 'en',
      activityLabel: 'Preschool Swim',
    },
  },
];
