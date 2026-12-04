import { type RecMorningWhere, recMorningAsksOpeningDate } from '~/lib/channel/rec-morning/match';
import { asksRegistrationReminder } from '~/lib/registration/remind';

/**
 * Whether a registration opening was handed to this turn.
 *
 * Undefined when the parent did not ask for one, or the turn is a group: a
 * later text about a find stays an activity follow-up. False when they asked
 * and the turn's registration windows are empty, so a later text cannot be
 * backed by an activity row.
 */
export function registrationDateHandedToTurn(input: {
  audience: 'direct' | 'group';
  parentBody: string;
  windows: readonly unknown[];
  where: RecMorningWhere | null;
}): boolean | undefined {
  if (input.audience === 'group') return undefined;
  const asked =
    recMorningAsksOpeningDate(input.parentBody, input.where) ||
    asksRegistrationReminder(input.parentBody);
  if (!asked) return undefined;
  return input.windows.length > 0;
}
