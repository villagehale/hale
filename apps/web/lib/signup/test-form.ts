/**
 * Preview-only Harbor Rec test registration (VIL-470).
 *
 * A public form Hale hosts on Preview so Browser Use can fill a page we
 * control. Production (`VERCEL_ENV=production`) does not serve it. Nothing
 * here is a parent-facing Hale sentence, and nothing seeds a family.
 */

export const SIGNUP_TEST_FORM_PATH = '/demo/signup-test';
export const SIGNUP_TEST_SESSION_COOKIE = 'hale_signup_test_session';
export const SIGNUP_TEST_CART_COOKIE = 'hale_signup_test_cart';

/**
 * VIL-718 · a step only the parent can do, for the takeover link's Preview runs. A session
 * carrying this cookie meets the step before the registration form; passing it sets
 * `passed`. A sign-in wall needs no cookie: a session whose session cookie is not
 * `signed-in` already lands on the sign-in page.
 */
export const SIGNUP_TEST_CHALLENGE_COOKIE = 'hale_signup_test_challenge';
export const SIGNUP_TEST_CHALLENGES = ['code', 'passkey', 'captcha'] as const;
export type SignupTestChallenge = (typeof SIGNUP_TEST_CHALLENGES)[number];
/** The one-time code the fake provider "texted". Shown on its page: it is a test site. */
export const SIGNUP_TEST_CODE = '424242';
/** The word the fake "prove you are human" check asks for. */
export const SIGNUP_TEST_CAPTCHA_WORD = 'harbor';

export function signupTestChallenge(raw: string | undefined): SignupTestChallenge | null {
  return (SIGNUP_TEST_CHALLENGES as readonly string[]).includes(raw ?? '')
    ? (raw as SignupTestChallenge)
    : null;
}

/** Whether an answer passes the step. A passkey never does: there is none on this browser. */
export function signupTestChallengePassed(kind: SignupTestChallenge, answer: string): boolean {
  if (kind === 'code') return answer.trim() === SIGNUP_TEST_CODE;
  if (kind === 'captcha') return answer.trim().toLowerCase() === SIGNUP_TEST_CAPTCHA_WORD;
  return false;
}

/**
 * PROOF-ONLY (VIL-927 E2E, noah/vil-897-preview-proof). A cookie that makes the page differ
 * from what Hale asked about: `full` lists the session as full with a waitlist only, `price`
 * shows a higher price. No cookie: the page as Hale saw it.
 */
export const SIGNUP_TEST_VARIANT_COOKIE = 'hale_signup_test_variant';
export type SignupTestVariant = 'full' | 'price';
export function signupTestVariant(raw: string | undefined): SignupTestVariant | null {
  return raw === 'full' || raw === 'price' ? raw : null;
}
export const SIGNUP_TEST_RAISED_PRICE_CENTS = 5500;
export function signupTestPriceCents(variant: SignupTestVariant | null): number {
  return variant === 'price' ? SIGNUP_TEST_RAISED_PRICE_CENTS : SIGNUP_TEST_PRICE_CENTS;
}
/** The session the `full` variant marks full. */
export const SIGNUP_TEST_FULL_SESSION_ID = 'sat-1000';

export const SIGNUP_TEST_PROVIDER = 'Harbor Rec';
export const SIGNUP_TEST_ACTIVITY = 'Parent & Tot Swim';
export const SIGNUP_TEST_PRICE_CENTS = 4000;

/**
 * Dated, and in the future, so a run can match the parent's session on the page. A past
 * date, or a label with no date, sends Browser Use to `session_not_found` (VIL-897).
 * Times are Toronto (EST): 16:30 and 10:00. The page shows the spots left, which the signup
 * skill reads before it adds a session to the cart; with no count it stops at the form.
 */
export const SIGNUP_TEST_SESSIONS = [
  {
    id: 'tue-1630',
    label: 'Tue Mar 2, 4:30 PM',
    startsAt: '2027-03-02T21:30:00.000Z',
    endsAt: '2027-03-02T22:15:00.000Z',
    full: false,
    spotsLeft: 6,
    priceCents: SIGNUP_TEST_PRICE_CENTS,
  },
  {
    id: 'sat-1000',
    label: 'Sat Mar 6, 10:00 AM',
    startsAt: '2027-03-06T15:00:00.000Z',
    endsAt: '2027-03-06T15:45:00.000Z',
    full: false,
    spotsLeft: 4,
    priceCents: SIGNUP_TEST_PRICE_CENTS,
  },
] as const;

export type SignupTestSessionId = (typeof SIGNUP_TEST_SESSIONS)[number]['id'];

export interface SignupTestCart {
  childFirstName: string;
  parentEmail: string;
  postalCode: string;
  sessionId: SignupTestSessionId;
}

/** On for local `next start` and Vercel Preview. Off on production. */
export function signupTestFormEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.VERCEL_ENV !== 'production';
}

export function signupTestSession(id: string): (typeof SIGNUP_TEST_SESSIONS)[number] | null {
  return SIGNUP_TEST_SESSIONS.find((session) => session.id === id) ?? null;
}

export function parseSignupTestCart(raw: string | undefined): SignupTestCart | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<SignupTestCart>;
    if (
      typeof value.childFirstName !== 'string' ||
      typeof value.parentEmail !== 'string' ||
      typeof value.postalCode !== 'string' ||
      typeof value.sessionId !== 'string'
    ) {
      return null;
    }
    if (!signupTestSession(value.sessionId)) return null;
    return {
      childFirstName: value.childFirstName,
      parentEmail: value.parentEmail,
      postalCode: value.postalCode,
      sessionId: value.sessionId as SignupTestSessionId,
    };
  } catch {
    return null;
  }
}

/**
 * Playwright storageState for a parent who signed in on this host. With `challenge`, the
 * session meets that step before the form (VIL-718); a `sessionValue` other than
 * `signed-in` meets the sign-in wall.
 */
export function signupTestStorageState(
  host: string,
  sessionValue = 'signed-in',
  challenge: SignupTestChallenge | null = null,
  variant: SignupTestVariant | null = null,
): unknown {
  const cookie = (name: string, value: string) => ({
    name,
    value,
    domain: host,
    path: '/',
    expires: -1,
    httpOnly: true,
    secure: true,
    sameSite: 'Lax' as const,
  });
  return {
    cookies: [
      cookie(SIGNUP_TEST_SESSION_COOKIE, sessionValue),
      ...(challenge ? [cookie(SIGNUP_TEST_CHALLENGE_COOKIE, challenge)] : []),
      ...(variant ? [cookie(SIGNUP_TEST_VARIANT_COOKIE, variant)] : []),
    ],
    origins: [],
  };
}
