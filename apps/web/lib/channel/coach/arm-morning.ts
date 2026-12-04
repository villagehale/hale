import type { Database } from '@hale/db';
import {
  matchHandWindows,
  productionRegistrationContextPorts,
} from '~/lib/channel/coach/registration-context';
import { armLiveReminder, armWatch, asksRegistrationReminder } from '~/lib/registration/remind';

/**
 * The parent asked to be reminded when registration opens. Arm that morning.
 *
 * The live page is tried first, the same arm the reminder handler uses. When
 * that page has nothing still ahead, the hand-verified window already on the
 * coach's context is armed instead. Either way the row is parent-asked, so the
 * morning text goes out whether or not the unsolicited ladder is lit. A message
 * that did not ask is not armed.
 */
export async function armRegistrationMorning(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    body: string;
    now: Date;
  },
): Promise<{ watching: true } | { watching: false }> {
  if (!asksRegistrationReminder(input.body)) return { watching: false };
  const live = await armLiveReminder(database, { ...input, language: null });
  if (live.armed) return { watching: true };
  const ports = productionRegistrationContextPorts(database);
  const [match] = await matchHandWindows(ports, input.familyId, input.now);
  if (!match) {
    console.error(
      { outcome: 'registration_morning_unarmed', reason: 'no_window' },
      'registration morning: the parent asked and no window is stored',
    );
    return { watching: false };
  }
  const sequenceId = await armWatch(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    windowId: match.window.id,
    sourceUrl: match.window.sourceUrl,
    now: input.now,
  });
  if (sequenceId === null) return { watching: false };
  return { watching: true };
}
