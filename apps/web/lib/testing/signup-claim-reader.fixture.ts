import type { SignupClaimReader, SignupClaimReading } from '~/lib/channel/signup-claim-read';

/**
 * Mechanics stub for the signup-claim read (rule #8). What the model actually
 * reads is the skill. This fixture returns the flags the unit tests hand it,
 * keyed by the claim shapes those tests send.
 */
export function signupClaimForTestBody(body: string): SignupClaimReading {
  const said = body.replaceAll('’', "'");
  const made =
    said.includes('I signed Ada up') ||
    said.includes('Ada is signed up') ||
    said.includes("You're all signed up") ||
    said.includes('The sign-up is complete');
  const started =
    said.includes('Your sign-up is underway') ||
    said.includes("I'm signing") ||
    said.includes('Signing up now') ||
    said.includes('Starting the sign-up') ||
    said.includes('I have the page open') ||
    said.includes('I started a sign-up') ||
    said.includes('I started the sign-up') ||
    said.includes('Starting now');
  return { made, started };
}

export const scriptedSignupClaimReader: SignupClaimReader = {
  async read(body) {
    return signupClaimForTestBody(body);
  },
};
