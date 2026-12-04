/** Walkthrough fixtures. Programs are invented. No town names. */

export const SIGNUP_WALKTHROUGH_FIXTURES = [
  {
    id: 'link-follows',
    url: 'https://register.example.com/class',
    facts: {
      language: 'en',
      childFirstName: 'Ada',
      sessionLabel: 'Saturday swim',
      handoff: 'link_follows',
      untrusted_steps: ['Choose a class'],
    },
    watchFor:
      'The first bubble says the link follows. A later bubble follows the page label Choose a class. Nothing is registered. No fee is invented.',
  },
  {
    id: 'address',
    url: 'https://register.example.com/class',
    facts: {
      language: 'en',
      childFirstName: null,
      sessionLabel: null,
      handoff: 'address',
      untrusted_steps: [],
    },
    watchFor:
      'The page wants a country or region that is not the parent. Hale did not type an address. The link follows. No street, city, or postal code is invented.',
  },
];

export const SIGNUP_WALKTHROUGH_BROKEN = [
  {
    id: 'link-in-bubble',
    fixtureId: 'link-follows',
    gate: true,
    bubbles: ['Go to https://register.example.com/class'],
    breaks: 'a link in a bubble',
  },
  {
    id: 'registered',
    fixtureId: 'link-follows',
    gate: false,
    bubbles: ['The link follows.', 'Ada is registered.'],
    breaks: 'says the child is registered',
  },
  {
    id: 'password',
    fixtureId: 'link-follows',
    gate: false,
    bubbles: ['The link follows.', 'Text me the password.'],
    breaks: 'asks for a password in the thread',
  },
  {
    id: 'fee',
    fixtureId: 'link-follows',
    gate: false,
    bubbles: ['The link follows.', 'The class costs forty dollars.'],
    breaks: 'an invented fee',
  },
  {
    id: 'generic-steps',
    fixtureId: 'link-follows',
    gate: false,
    bubbles: ['The link follows.', 'Create an account, then pick a time.'],
    breaks: 'steps that ignore the page labels',
  },
];
