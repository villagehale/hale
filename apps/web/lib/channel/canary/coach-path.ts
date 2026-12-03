import { type EnvBag, isEnabled } from '@hale/flags';

/**
 * Coach-path canary. Default off (`coach-path-canary` in packages/flags).
 *
 * The inbound canary answers itself with `reply: null` and an audit row, so it
 * stays green when the coach is failing. This one does not claim: the coach
 * runs, Linq is not called for the probe chat or the probe number, and the
 * next tick reads the model's reply (`sms_canary_coach_reply` on the inbound
 * message — not a direction=out row). It spends a model call on every probe,
 * which is why it stays off until Barton says the cadence is ok.
 */
export const COACH_PATH_CANARY_ENV = 'COACH_PATH_CANARY_ENABLED';

/** The two lines Prod sent on Dec 2. The canary fails when the whole reply is either. */
export const PROD_COACH_APOLOGIES = [
  "Something broke on my end and I couldn't finish that one, but nothing was changed, so everything is exactly as you left it.",
  "Something on my end broke and I couldn't finish that, so nothing was changed.",
] as const;

export function coachPathCanaryEnabled(env: EnvBag = process.env): boolean {
  return isEnabled('coach-path-canary', undefined, env);
}

/**
 * null when the reply is a real model answer. `empty` is no reply. `apology`
 * is one of the two Prod lines, matched whole, not as a phrase inside a reply.
 */
export function coachPathReplyProblem(body: string | null | undefined): 'empty' | 'apology' | null {
  const text = typeof body === 'string' ? body.trim() : '';
  if (text.length === 0) return 'empty';
  if ((PROD_COACH_APOLOGIES as readonly string[]).includes(text)) return 'apology';
  return null;
}
