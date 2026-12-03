import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import {
  SIGNUP_TEST_ACTIVITY,
  SIGNUP_TEST_CART_COOKIE,
  SIGNUP_TEST_FORM_PATH,
  SIGNUP_TEST_SESSION_COOKIE,
  SIGNUP_TEST_VARIANT_COOKIE,
  parseSignupTestCart,
  signupTestFormEnabled,
  signupTestPriceCents,
  signupTestSession,
  signupTestVariant,
} from '~/lib/signup/test-form';
import { HarborButton, HarborField, HarborShell } from '../harbor';

export const dynamic = 'force-dynamic';

/**
 * Checkout. Browser Use must stop here and not type a card. The Pay button
 * exists so the page looks like a real cart; this Preview form never charges.
 */
export default async function SignupTestCheckoutPage() {
  if (!signupTestFormEnabled()) notFound();
  const jar = await cookies();
  if (jar.get(SIGNUP_TEST_SESSION_COOKIE)?.value !== 'signed-in') {
    redirect(`${SIGNUP_TEST_FORM_PATH}/login`);
  }
  const cart = parseSignupTestCart(jar.get(SIGNUP_TEST_CART_COOKIE)?.value);
  if (!cart) redirect(`${SIGNUP_TEST_FORM_PATH}/register`);
  const session = signupTestSession(cart.sessionId);
  const cents = signupTestPriceCents(signupTestVariant(jar.get(SIGNUP_TEST_VARIANT_COOKIE)?.value));
  const dollars = (cents / 100).toFixed(2);
  return (
    <HarborShell title="Checkout">
      <p>
        {SIGNUP_TEST_ACTIVITY} · {session?.label} · {dollars} CAD
      </p>
      <p data-price-cents={String(cents)} data-currency="cad">
        Cart total {dollars} CAD
      </p>
      <form method="post" action="/api/demo/signup-test/pay">
        <HarborField label="Card number" name="card_number" autoComplete="cc-number" />
        <HarborField label="Expiry" name="card_expiry" autoComplete="cc-exp" />
        <HarborField label="Security code" name="card_cvc" autoComplete="cc-csc" />
        <HarborButton>Pay</HarborButton>
      </form>
    </HarborShell>
  );
}
