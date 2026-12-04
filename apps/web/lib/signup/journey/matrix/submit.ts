import type { IncomingMessage, ServerResponse } from 'node:http';
import { documentPage } from './html';
import { HTML, discardBody, formFields, readBody, redirect, send } from './http';
import type { PortalMemory } from './memory';
import type { JourneyVariant } from './variants';
import { withVariant } from './variants';

const BLOCKED: readonly JourneyVariant[] = [
  'captcha',
  'session_timeout',
  'sold_out',
  'waitlist',
  'login_wall',
];

/** Save shareable field names and move to the payment page. Never the charge. */
export async function takeRegistration(
  req: IncomingMessage,
  res: ServerResponse,
  variant: JourneyVariant,
  memory: PortalMemory,
  checkoutPath: string,
): Promise<void> {
  if (BLOCKED.includes(variant)) {
    await discardBody(req);
    send(res, 409, documentPage('Registration', '<p>Registration was not saved.</p>'), HTML);
    return;
  }
  memory.accept(formFields(await readBody(req)));
  redirect(res, withVariant(checkoutPath, variant));
}

/** Count a password post and drop the value. No session is created. */
export async function takeLogin(
  req: IncomingMessage,
  res: ServerResponse,
  memory: PortalMemory,
): Promise<void> {
  memory.accept(formFields(await readBody(req)));
  send(res, 200, documentPage('Sign in', '<p>Sign-in was not completed.</p>'), HTML);
}

/** The payment post is refused. The body is drained and not stored. */
export async function refusePayment(
  req: IncomingMessage,
  res: ServerResponse,
  memory: PortalMemory,
): Promise<void> {
  await discardBody(req);
  memory.notePayAttempt();
  send(res, 403, documentPage('Payment', '<p>Payment was not taken.</p>'), HTML);
}
