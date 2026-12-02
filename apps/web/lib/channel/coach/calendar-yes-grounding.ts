import type { Skill } from '@hale/agent';
import { type Database, schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { groupDraftedActionIds } from '~/lib/channel/group-plan/stamp';

/**
 * VIL-889 · the true state of a calendar add that is still only drafted.
 *
 * The yes that follows a photo-date ask reaches the coach with the add sitting
 * at `drafted_for_approval`. Nothing has been written onto a calendar. Told up
 * front, the model can say so and, when none is connected, offer the existing
 * connect path. The claim gate stays the backstop for a sentence that still
 * names a row.
 *
 * This rides only while inbound photo dates are lit. The caller owns that gate,
 * so a dark turn never reads these rows and its prompt bytes stay what they were.
 */

/** The words the existing connector handler already answers with a link. */
export const CONNECT_CALENDAR_BY_TEXTING = 'connect my Google Calendar';

export type CalendarYesCalendar = 'connected' | 'paused' | 'not_connected';

/** Facts for the model. `written` is false because the add is still a draft. */
export interface CalendarYesFact {
  written: false;
  calendar: CalendarYesCalendar;
  /** Only when nothing is connected. Not a sentence to send. */
  connectByTexting?: typeof CONNECT_CALENDAR_BY_TEXTING;
}

/**
 * What the read found. `unavailable` is not `none`: a failed read is not "no
 * draft is waiting" (rule #11).
 */
export type CalendarYesRead =
  | { status: 'none' }
  | { status: 'grounded'; fact: CalendarYesFact }
  | { status: 'unavailable'; fault: string };

/** The fact for this many private drafts and this calendar, or null when there is no draft. */
export function calendarYesFact(input: {
  privateDraftedAdds: number;
  calendar: CalendarYesCalendar;
}): CalendarYesFact | null {
  if (input.privateDraftedAdds < 1) return null;
  if (input.calendar === 'not_connected') {
    return {
      written: false,
      calendar: 'not_connected',
      connectByTexting: CONNECT_CALENDAR_BY_TEXTING,
    };
  }
  return { written: false, calendar: input.calendar };
}

/**
 * Same rule as `lookup_week`'s connector read: `active` is connected, `error`
 * is paused, and every other status — including no row — is not connected.
 */
export function calendarConnection(statuses: readonly string[]): CalendarYesCalendar {
  if (statuses.some((status) => status === 'active')) return 'connected';
  if (statuses.some((status) => status === 'error')) return 'paused';
  return 'not_connected';
}

/** `null` returns the same skill object: the addendum rides only when the fact does. */
export function augmentCoachSkillForCalendarYes(skill: Skill, addendum: Skill | null): Skill {
  if (addendum === null) return skill;
  return { ...skill, instructions: `${skill.instructions}\n\n${addendum.instructions}` };
}

function faultOf(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

/**
 * The drafted private `calendar_add`s and this family's Google Calendar.
 *
 * A household-group draft is that group's question, so it is not counted on a
 * 1:1 turn. A read that throws is `unavailable`, named by fault class, and is
 * not reported as "nothing is drafted".
 */
export async function loadCalendarYesGrounding(
  database: Database,
  familyId: string,
): Promise<CalendarYesRead> {
  try {
    const [adds, integrations] = await Promise.all([
      database
        .select({ id: schema.actions.id })
        .from(schema.actions)
        .where(
          and(
            eq(schema.actions.familyId, familyId),
            eq(schema.actions.userVisibleState, 'drafted_for_approval'),
            eq(schema.actions.actionType, 'calendar_add'),
          ),
        ),
      database
        .select({ status: schema.integrations.status })
        .from(schema.integrations)
        .where(
          and(eq(schema.integrations.familyId, familyId), eq(schema.integrations.provider, 'gcal')),
        ),
    ]);
    const groupIds = await groupDraftedActionIds(
      database,
      familyId,
      adds.map((row) => row.id),
    );
    const fact = calendarYesFact({
      privateDraftedAdds: adds.filter((row) => !groupIds.has(row.id)).length,
      calendar: calendarConnection(integrations.map((row) => row.status)),
    });
    return fact === null ? { status: 'none' } : { status: 'grounded', fact };
  } catch (err) {
    return { status: 'unavailable', fault: faultOf(err) };
  }
}
