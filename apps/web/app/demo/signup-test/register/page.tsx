import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import {
  SIGNUP_TEST_ACTIVITY,
  SIGNUP_TEST_CHALLENGE_COOKIE,
  SIGNUP_TEST_FORM_PATH,
  SIGNUP_TEST_FULL_SESSION_ID,
  SIGNUP_TEST_SESSIONS,
  SIGNUP_TEST_SESSION_COOKIE,
  SIGNUP_TEST_VARIANT_COOKIE,
  signupTestChallenge,
  signupTestFormEnabled,
  signupTestPriceCents,
  signupTestVariant,
} from '~/lib/signup/test-form';
import { HarborButton, HarborField, HarborShell } from '../harbor';

export const dynamic = 'force-dynamic';

export default async function SignupTestRegisterPage() {
  if (!signupTestFormEnabled()) notFound();
  const jar = await cookies();
  if (jar.get(SIGNUP_TEST_SESSION_COOKIE)?.value !== 'signed-in') {
    redirect(`${SIGNUP_TEST_FORM_PATH}/login`);
  }
  // VIL-718 · a step only the parent can do stands between the session and the form.
  const challenge = signupTestChallenge(jar.get(SIGNUP_TEST_CHALLENGE_COOKIE)?.value);
  if (challenge) redirect(`${SIGNUP_TEST_FORM_PATH}/challenge?kind=${challenge}`);
  const variant = signupTestVariant(jar.get(SIGNUP_TEST_VARIANT_COOKIE)?.value);
  const cents = signupTestPriceCents(variant);
  const full = variant === 'full' ? SIGNUP_TEST_FULL_SESSION_ID : null;
  const fullLabel = SIGNUP_TEST_SESSIONS.find((session) => session.id === full)?.label;
  return (
    <HarborShell title={SIGNUP_TEST_ACTIVITY}>
      <p data-price-cents={String(cents)}>{(cents / 100).toFixed(2)} CAD</p>
      {fullLabel ? (
        <p>{fullLabel} is full. There are no spots left; you can only join the waitlist for it.</p>
      ) : null}
      <form method="post" action="/api/demo/signup-test/register">
        <HarborField label="Child first name" name="child_first_name" />
        <HarborField label="Parent email" name="parent_email" type="email" />
        <HarborField label="Postal code" name="postal_code" />
        <HarborField label="Session" name="session">
          <select
            id="harbor-session"
            name="session"
            required
            style={{ width: '100%', padding: '8px 10px', fontSize: 16 }}
          >
            <option value="">Choose</option>
            {SIGNUP_TEST_SESSIONS.map((session) => (
              <option key={session.id} value={session.id} disabled={session.id === full}>
                {session.id === full ? `${session.label} (FULL, waitlist only)` : session.label}
              </option>
            ))}
          </select>
        </HarborField>
        <ul>
          {SIGNUP_TEST_SESSIONS.map((session) => (
            <li
              key={session.id}
              data-session={session.id}
              data-seats-open={session.id === full ? 0 : session.spotsLeft}
            >
              {session.label}:{' '}
              {session.id === full
                ? '0 spots left (full, waitlist only)'
                : `${session.spotsLeft} spots left`}
            </li>
          ))}
        </ul>
        <HarborButton>Continue to checkout</HarborButton>
      </form>
    </HarborShell>
  );
}
