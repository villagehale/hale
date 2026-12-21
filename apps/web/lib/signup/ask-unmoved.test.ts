import { describe, expect, it } from 'vitest';
import { claimsSignupStarted, withoutSignupStartClaims } from './ask-unmoved';

describe('a reply after a signup ask that did not move', () => {
  it('reads the live fill promise as a start, and leaves a question alone', () => {
    expect(
      claimsSignupStarted(
        "Got it, I'll get Gymnastics - Beginner filled in for Ada and stop at payment for you to tap.",
      ),
    ).toBe(true);
    expect(claimsSignupStarted('Want me to sign Ada up?')).toBe(false);
  });

  it('reads a fill promise even when the same reply also asks', () => {
    expect(
      claimsSignupStarted(
        "Got it, I'll get Gymnastics - Beginner filled in for Ada. Which session did you mean?",
      ),
    ).toBe(true);
  });

  it('drops the start claim and keeps nothing of it', () => {
    expect(
      withoutSignupStartClaims(
        "Got it, I'll get Gymnastics - Beginner filled in for Ada and stop at payment for you to tap.",
      ),
    ).toBe('');
  });

  it('keeps the question and drops the fill statement beside it', () => {
    expect(
      withoutSignupStartClaims(
        "Want me to sign Ada up? I'll fill it in and stop at payment for you to tap.",
      ),
    ).toBe('Want me to sign Ada up?');
  });
});
