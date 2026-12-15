import { describe, expect, it } from 'vitest';
import { cannotStartBubbles } from './cannot-start-reply';

const REG =
  'https://anc.ca.apm.activecommunities.com/toronto/activity/search/enroll/208717?wishlist_id=0&locale=en-US';
const LOGIN = 'https://villagehale.com/l/abc123';

describe('a sign-up Hale could not start', () => {
  it('gives the registration link and the sign-in step, with the login link', () => {
    const bubbles = cannotStartBubbles({
      registrationUrl: REG,
      step: 'sign_in',
      loginUrl: LOGIN,
      language: 'en',
    });
    expect(bubbles).toContain(REG);
    expect(bubbles).toContain(LOGIN);
    expect(bubbles.join('\n')).toMatch(/sign in to your account/);
    expect(bubbles.join('\n')).not.toMatch(/can(?:'|’)t|cannot/i);
    expect(bubbles.join('\n')).not.toMatch(/signed up|started/i);
  });

  it('still gives the registration link and the sign-in step when no login link was minted', () => {
    const bubbles = cannotStartBubbles({
      registrationUrl: REG,
      step: 'sign_in',
      loginUrl: null,
      language: null,
    });
    expect(bubbles).toContain(REG);
    expect(bubbles.join('\n')).toMatch(/sign in to your account on that page/);
  });

  it('gives the registration link and says the parent completes it when signup is closed', () => {
    const bubbles = cannotStartBubbles({
      registrationUrl: REG,
      step: 'register_yourself',
      loginUrl: null,
      language: 'en',
    });
    expect(bubbles).toContain(REG);
    expect(bubbles.join('\n')).toMatch(/complete the registration yourself/);
    expect(bubbles.join('\n')).not.toMatch(/can(?:'|’)t|cannot/i);
  });
});
