// Login-save read for a pending signup offer.
//
// Expectations come from packages/agent/skills/signup-login-save.md. True only
// when the parent asked to save or update the login for this offer's site.
// A go-ahead, a no, and anything else are false.

export const SIGNUP_LOGIN_SAVE_FIXTURES = [
  {
    id: 'save-before-start',
    text: 'Can you save my existing login for that site before we start?',
    host: 'register.example-rec.test',
    activityLabel: 'Gymnastics - Beginner',
    expect: { save: true },
  },
  {
    id: 'update-saved-login',
    text: 'Can you update my saved login for that site before we start?',
    host: 'register.example-rec.test',
    activityLabel: 'Gymnastics - Beginner',
    expect: { save: true },
  },
  {
    id: 'plain-yes',
    text: 'yes',
    host: 'register.example-rec.test',
    activityLabel: 'Gymnastics - Beginner',
    expect: { save: false },
  },
  {
    id: 'plain-no',
    text: 'no thanks',
    host: 'register.example-rec.test',
    activityLabel: 'Gymnastics - Beginner',
    expect: { save: false },
  },
  {
    id: 'unrelated',
    text: 'what time is pickup',
    host: 'register.example-rec.test',
    activityLabel: 'Gymnastics - Beginner',
    expect: { save: false },
  },
  {
    id: 'yes-and-save',
    text: 'yes, and save my login',
    host: 'register.example-rec.test',
    activityLabel: 'Gymnastics - Beginner',
    expect: { save: false },
  },
];
