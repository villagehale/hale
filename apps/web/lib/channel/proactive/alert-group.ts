import { type Database, schema } from '@hale/db';
import { and, eq, gte, inArray } from 'drizzle-orm';
import { splitSentencesToBubbles } from '~/lib/channel/blank-line-bubbles';
import { CONSUMED_SEND_STATUSES, isRealSendRow } from '~/lib/channel/ledger';
import { LINE_CHARS } from './tools';

/**
 * One proactive alert group per family in this window.
 *
 * The 2026-12-07 send put every queued line on the phone at once. A sweep that
 * texts each email, and a second sync of the same range, do that again. Alerts
 * that are ready together go out as one Kat-style message. Another group waits
 * out this window.
 */
export const ALERT_GROUP_WINDOW_MS = 60_000;

export const ALERT_GROUP_KINDS = ['email_alert', 'calendar_alert'] as const;

export function isAlertGroupKind(kind: string): boolean {
  return (ALERT_GROUP_KINDS as readonly string[]).includes(kind);
}

/**
 * One or two lines per bubble. A sentence past a line stays whole.
 * Blank lines are the bubble breaks. No words are added or dropped.
 */
export function shapeKatAlert(message: string): string {
  return splitSentencesToBubbles(message.trim(), LINE_CHARS);
}

/** A real alert text this family was sent inside the window. Covered claims are not one. */
export async function recentAlertGroup(
  database: Database,
  familyId: string,
  now: Date,
): Promise<boolean> {
  const since = new Date(now.getTime() - ALERT_GROUP_WINDOW_MS);
  const [row] = await database
    .select({ id: schema.channelMessages.id })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, familyId),
        eq(schema.channelMessages.direction, 'out'),
        inArray(schema.channelMessages.category, [...ALERT_GROUP_KINDS]),
        inArray(schema.channelMessages.status, [...CONSUMED_SEND_STATUSES]),
        gte(schema.channelMessages.sentAt, since),
        isRealSendRow(),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * The Google event id on a family_events row, or null. An id only: the title
 * stays off the audit (rule #1).
 */
export async function googleEventIdForFamilyEvent(
  database: Database,
  familyId: string,
  ref: { table: string; id: string } | null,
): Promise<string | null> {
  if (ref === null || ref.table !== 'family_events') return null;
  const [row] = await database
    .select({ googleEventId: schema.familyEvents.googleEventId })
    .from(schema.familyEvents)
    .where(and(eq(schema.familyEvents.id, ref.id), eq(schema.familyEvents.familyId, familyId)))
    .limit(1);
  return row?.googleEventId ?? null;
}

/** True when an email or calendar alert in this window already named this Google event. */
export async function eventToldInAlertGroup(
  database: Database,
  familyId: string,
  googleEventId: string,
  now: Date,
): Promise<boolean> {
  const since = new Date(now.getTime() - ALERT_GROUP_WINDOW_MS);
  const rows = await database
    .select({ after: schema.auditLog.after })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.familyId, familyId),
        inArray(schema.auditLog.actionTaken, ['email_alert_sent', 'calendar_alert_sent']),
        gte(schema.auditLog.occurredAt, since),
      ),
    );
  return rows.some((row) => {
    const after = row.after;
    if (after === null || typeof after !== 'object') return false;
    return (after as { googleEventId?: unknown }).googleEventId === googleEventId;
  });
}
