import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { claimsSignupStarted, signupStartMaySend } from './start-claim';

const source = (path: string) =>
  readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

describe('a signup start claim', () => {
  it.each([
    'Getting Leo started on the sign-up.',
    'On it.',
    'On it!',
    'The sign-up is in progress.',
    'I am starting the sign-up now.',
    'Hale is starting now.',
  ])('is a claim: %s', (text) => {
    expect(claimsSignupStarted(text)).toBe(true);
  });

  it.each([
    "Want me to sign Leo up? I'll fill it in and stop at payment.",
    "I'll fill it in and stop at payment for you to tap.",
    'I have not started the sign-up.',
    'Has the sign-up started?',
    'On it, I will check Saturday.',
    "I'll text you when the sign-up is under way.",
  ])('is not a claim that a run is under way: %s', (text) => {
    expect(claimsSignupStarted(text)).toBe(false);
  });

  it('may be sent only when a run id exists', async () => {
    const claim = 'Getting Leo started on the sign-up.';
    expect(await signupStartMaySend(claim, null)).toBe(false);
    expect(await signupStartMaySend(claim, '   ')).toBe(false);
    expect(await signupStartMaySend(claim, 'run-1')).toBe(true);
    expect(await signupStartMaySend("I'll fill it in and stop at payment.", null)).toBe(true);
    expect(await signupStartMaySend('On it.', () => Promise.resolve(null))).toBe(false);
    expect(await signupStartMaySend('On it.', () => Promise.resolve('run-1'))).toBe(true);
  });

  it('fails if a start claim can leave the planner or the coach with no run id', () => {
    const planner = source('./plan/conversation.ts');
    const coach = source('../channel/router/route.ts');
    expect(planner).toContain('signupStartMaySend');
    expect(coach).toContain('signupStartMaySend');
    expect(planner).toContain('signup_start_unbacked');
    expect(coach).toContain('a signup was claimed started and no run id exists');
  });
});
