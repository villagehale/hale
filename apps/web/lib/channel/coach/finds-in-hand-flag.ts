import { isEnabled } from '@hale/flags';

/**
 * Coach send check: a find turn hands over a class already in hand, and a
 * follow-up promise waits until find_activities has run. Off unless
 * COACH_FINDS_IN_HAND_ENABLED is exactly `true`.
 */
export function coachFindsInHandEnabled(familyId?: string): boolean {
  return isEnabled('coach-finds-in-hand', familyId);
}
