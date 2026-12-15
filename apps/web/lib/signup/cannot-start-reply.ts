import type { Database } from '@hale/db';
import { readParentLanguage } from '~/lib/channel/parent-language';
import { mintFreshLoginLink } from './login-link/store';

/**
 * What the parent hears when Hale could not start the sign-up: the registration link,
 * then the one step left for them. Never "I can't", and never a claim that a sign-up
 * started (no run exists on these paths).
 */
export type CannotStartStep = 'sign_in' | 'register_yourself';

function french(language: string | null): boolean {
  return (language ?? '').toLowerCase().startsWith('fr');
}

export function cannotStartBubbles(input: {
  registrationUrl: string;
  step: CannotStartStep;
  loginUrl: string | null;
  language: string | null;
}): string[] {
  const fr = french(input.language);
  const out = [fr ? "Voici la page d'inscription :" : "Here's the registration page:"];
  if (input.registrationUrl) out.push(input.registrationUrl);
  if (input.step === 'sign_in' && input.loginUrl) {
    out.push(
      fr
        ? "Il vous reste une étape : connectez-vous à votre compte ici, puis répondez oui et je continue l'inscription :"
        : 'One step is left for you: sign in to your account here, then reply yes and I\'ll continue the sign-up:',
    );
    out.push(input.loginUrl);
  } else if (input.step === 'sign_in') {
    out.push(
      fr
        ? "Il vous reste une étape : connectez-vous à votre compte sur cette page, puis répondez oui et je continue l'inscription."
        : 'One step is left for you: sign in to your account on that page, then reply yes and I\'ll continue the sign-up.',
    );
  } else {
    out.push(
      fr
        ? "Il vous reste une étape : faites l'inscription vous-même sur cette page."
        : 'One step is left for you: complete the registration yourself on that page.',
    );
  }
  return out;
}

export async function cannotStartReply(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    offerId: string | null;
    providerHost: string | null;
    registrationUrl: string;
    step: CannotStartStep;
    now: Date;
  },
): Promise<string[]> {
  const language = await readParentLanguage(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
  }).catch(() => null);
  let loginUrl: string | null = null;
  if (input.step === 'sign_in' && input.providerHost) {
    try {
      const minted = await mintFreshLoginLink(database, {
        familyId: input.familyId,
        parentUserId: input.parentUserId,
        offerId: input.offerId,
        providerHost: input.providerHost,
        purpose: { kind: 'login_ask', sessionLabel: null, opensAt: null, card: null },
        now: input.now,
      });
      loginUrl = minted.url;
    } catch (error) {
      console.warn(
        { offerId: input.offerId, error: error instanceof Error ? error.name : 'unknown' },
        'authorized signup: login link not minted for the sign-in step',
      );
    }
  }
  return cannotStartBubbles({
    registrationUrl: input.registrationUrl,
    step: input.step,
    loginUrl,
    language,
  });
}
