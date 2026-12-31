import { isEnabled } from '@hale/flags';

/**
 * A class Hale already found or offered carries its provider item id and page
 * into the coach and the signup tools. Off unless
 * COACH_KNOWN_FIND_SIGNUP_ENABLED is exactly `true`.
 */
export function coachKnownFindSignupEnabled(familyId?: string): boolean {
  return isEnabled('coach-known-find-signup', familyId);
}
