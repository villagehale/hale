import { type Database, schema } from '@hale/db';
import { askPolicyTiersEnabled } from '@hale/worker/autonomy-gate';
import type {
  GoogleCalendarPlacement,
  GoogleCalendarPlacementRequest,
  GoogleCalendarSyncReport,
} from '@hale/worker/google-calendar-placement';
import { eq } from 'drizzle-orm';
import { offerConnectorLink } from '~/lib/channel/connect/offer';
import type { ReplyLanguage } from '~/lib/channel/language';
import { acceptedStatus } from '~/lib/channel/ledger';
import { resolveMessagingDoor } from '~/lib/channel/messaging-door';
import { type OptOutForm, withOptOut } from '~/lib/channel/opt-out';
import {
  PROACTIVE_CATEGORY,
  type ProactiveHoldReason,
  type ProactiveSendVerdict,
  assertProactiveSendAllowed,
  buildOutboundGatePorts,
} from '~/lib/channel/outbound-gate';
import {
  createOutboundTransport,
  failedSendPatch,
  readSendRefusal,
  sendLinqChatMessage,
  sendResolvingNewChat,
} from '~/lib/channel/outbound-transport';
import { readParentLanguage } from '~/lib/channel/parent-language';
import { handOffProactive, isQueuedForDecider } from '~/lib/channel/proactive/queue';
import { threadProactiveMessage } from '~/lib/channel/thread';
import { resolveSendablePhone } from '~/lib/channels/sms-consent-core';
import { createKatAlertClient } from '~/lib/integrations/kat-alert-model';
import { composeEventCancel } from '~/lib/loop/ics-invite';
import { inviteWhenLabel } from '~/lib/loop/templates/calendar-invite/sms';
import { type OpsPager, failurePageOpsPager } from '~/lib/monitoring/failure-page';
import { HOT_SMS_CLIENT_OPTIONS } from '~/lib/pipeline/client';
import {
  type CalendarWriteEvent,
  type CalendarWriteNoticeInput,
  calendarWriteNoticeEnabled,
  calendarWriteNoticeInput,
  calendarWriteOutcome,
  composeCalendarWriteNotice,
} from './notice';

/**
 * VIL-454 (T6) 2/3 — send the write-outcome notice after the Google leg.
 *
 * A decorator on the executor's Google placement port: `sync` runs exactly as before and
 * its report is returned untouched, so nothing here can change or fail a placement. Only
 * when `CALENDAR_WRITE_NOTICE_ENABLED` is exactly `true` AND a parent approved the write
 * (an `actorUserId`, i.e. a 1:1 agreement; an autonomous pass has none) does it compose
 * the AI-written notice and text it to that parent alone. A connect link is minted only
 * for an outcome that needs one. Every way this ends is logged (rule #11); nothing is
 * thrown.
 *
 * UNPROMPTED, SO GATED. The notice goes out after the drain finishes, not as the answer to a
 * text, so it passes {@link assertProactiveSendAllowed} as a `calendar_alert` (the parent's
 * own calendar changed; never urgent) BEFORE anything is read, minted, composed or sent.
 * A hold DROPS the notice: the drain has no retry queue, and a calendar outcome is not worth
 * waking a house for or texting someone who said stop. The hold reason is the logged result.
 */

export const CALENDAR_WRITE_NOTICE_TEMPLATE_KEY = 'calendar_write_notice';

/** Stable across retries of the same write. A clock in the key never matches. */
export function calendarWriteNoticeDedupeKey(
  familyId: string,
  parentUserId: string,
  familyEventId: string,
  op: string,
): string {
  return `calendar_write_notice:${familyId}:${parentUserId}:${familyEventId}:${op}`;
}

export type NoticeSendOutcome =
  | 'sent'
  | 'queued'
  | 'no_send_target'
  | 'no_chat'
  | 'send_failed'
  | 'errored';

export interface CalendarWriteNoticePorts {
  enabled(): boolean;
  /** The proactive-send gate (opt-out, consent, quiet hours) for this parent, now. */
  gate(familyId: string, parentUserId: string, now: Date): Promise<ProactiveSendVerdict>;
  now?(): Date;
  /** The event as this parent may see it, or why it can't be stated to them. */
  loadEvent(request: GoogleCalendarPlacementRequest & { actorUserId: string }): Promise<
    | {
        event: CalendarWriteEvent;
        language: ReplyLanguage;
      }
    | LoadEventRefusal
  >;
  /** A one-tap calendar connect link for this parent, or null when none could be minted. */
  connectLink(familyId: string, parentUserId: string): Promise<string | null>;
  compose(input: CalendarWriteNoticeInput): Promise<string | null>;
  /** True when live cadence already holds this write, so compose is skipped. */
  alreadyQueued?(request: GoogleCalendarPlacementRequest): Promise<boolean>;
  send(
    familyId: string,
    parentUserId: string,
    text: string,
    optOut: OptOutForm,
    dedupeKey: string,
  ): Promise<NoticeSendOutcome>;
  /**
   * VIL-719 · tells #ops when the notice (the tell-after for a calendar change the parent
   * said yes to) could not be written. Required (rule #11); read only while
   * ASK_POLICY_TIERS_ENABLED is on for the family.
   */
  pager: OpsPager;
}

/** `zone_unreadable`: no zone on record for this parent, or one Intl cannot read. */
export type LoadEventRefusal = 'event_unreadable' | 'zone_unreadable';

export type CalendarWriteNoticeResult =
  | 'disabled'
  | 'no_actor'
  | 'no_news'
  | `held:${ProactiveHoldReason}`
  | LoadEventRefusal
  | 'no_link'
  | 'unwritten'
  | NoticeSendOutcome;

/** Exported for tests: the notice leg for one finished sync. Never throws. */
export async function noticeAfterSync(
  request: GoogleCalendarPlacementRequest,
  report: GoogleCalendarSyncReport,
  ports: CalendarWriteNoticePorts,
): Promise<CalendarWriteNoticeResult> {
  try {
    if (!ports.enabled()) return 'disabled';
    const actorUserId = request.actorUserId;
    if (!actorUserId) return 'no_actor';
    const outcome = calendarWriteOutcome(request.op, report);
    if (!outcome) return 'no_news';
    const verdict = await ports.gate(request.familyId, actorUserId, ports.now?.() ?? new Date());
    if (!verdict.allowed) return `held:${verdict.reason}`;
    if ((await ports.alreadyQueued?.(request)) === true) return 'queued';
    const loaded = await ports.loadEvent({ ...request, actorUserId });
    if (typeof loaded === 'string') return loaded;
    const needsLink =
      outcome === 'no_calendar' || outcome === 'needs_permission' || outcome === 'needs_reconnect';
    const link = needsLink ? await ports.connectLink(request.familyId, actorUserId) : null;
    const input = calendarWriteNoticeInput({
      op: request.op,
      report,
      event: loaded.event,
      connectLink: link,
      language: loaded.language,
    });
    if (!input) return 'no_link';
    let text: string | null;
    try {
      text = await ports.compose(input);
    } catch (err) {
      // VIL-719 · a skill that will not load or a client that cannot be built left the notice
      // unwritten. With the ask policy on it pages like any other unwritten notice.
      if (!askPolicyTiersEnabled(request.familyId)) throw err;
      console.error(
        { familyId: request.familyId, err: err instanceof Error ? err.name : 'unknown' },
        'calendar write notice: the writer could not run, nothing sent',
      );
      text = null;
    }
    if (!text) return 'unwritten';
    return await ports.send(
      request.familyId,
      actorUserId,
      text,
      verdict.optOut,
      calendarWriteNoticeDedupeKey(
        request.familyId,
        actorUserId,
        request.familyEventId,
        request.op,
      ),
    );
  } catch (err) {
    console.error(
      { familyId: request.familyId, err: err instanceof Error ? err.name : 'unknown' },
      'calendar write notice: threw, placement unaffected',
    );
    return 'errored';
  }
}

export function withCalendarWriteNotice(
  inner: GoogleCalendarPlacement,
  ports: CalendarWriteNoticePorts,
): GoogleCalendarPlacement {
  return {
    writeTarget: (request) => inner.writeTarget(request),
    async sync(request) {
      const report = await inner.sync(request);
      const result = await noticeAfterSync(request, report, ports);
      // VIL-719 · the write happened and its notice could not be written: nothing was sent,
      // and ops hears of it while the ask policy is on for this family.
      const page =
        result === 'unwritten' && askPolicyTiersEnabled(request.familyId)
          ? await ports.pager.page({
              site: 'calendar_write_notice_unwritten',
              facts: { op: request.op },
              ref: request.familyEventId,
            })
          : null;
      console.info(
        { familyId: request.familyId, op: request.op, result, ...(page ? { page } : {}) },
        'calendar write notice: done',
      );
      return report;
    },
  };
}

async function familyGroupChatId(database: Database, familyId: string): Promise<string | null> {
  const [row] = await database
    .select({ linqGroupChatId: schema.families.linqGroupChatId })
    .from(schema.families)
    .where(eq(schema.families.id, familyId));
  return row?.linqGroupChatId ?? null;
}

async function parentTimezone(database: Database, userId: string): Promise<string | null> {
  const [row] = await database
    .select({ timezone: schema.users.timezone })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  return row?.timezone ?? null;
}

/** Null when Intl cannot read the zone (empty, or no IANA name). */
function whenLabelInZone(startsAt: Date, timeZone: string): string | null {
  try {
    return inviteWhenLabel(startsAt, timeZone);
  } catch (err) {
    if (err instanceof RangeError) return null;
    throw err;
  }
}

/** Production ports. The send is a 1:1 text on the parent's own door, never the group. */
export function productionCalendarWriteNoticePorts(
  database: Database,
  makeTransport: typeof createOutboundTransport = createOutboundTransport,
): CalendarWriteNoticePorts {
  return {
    enabled: () => calendarWriteNoticeEnabled(),
    pager: failurePageOpsPager(() => database),
    gate: (familyId, parentUserId, now) =>
      assertProactiveSendAllowed(
        { familyId, parentUserId, kind: 'calendar_alert', now },
        buildOutboundGatePorts(database),
      ),
    async loadEvent(request) {
      // READ-ONLY for every op: composeEventCancel only selects the event row (soft-deleted
      // included, which a delete needs) and the parent's privacy level, and mints nothing.
      // Pinned by send.pglite.test.ts.
      const composed = await composeEventCancel(
        {
          familyId: request.familyId,
          familyEventId: request.familyEventId,
          parentUserId: request.actorUserId,
        },
        { database },
      );
      if (composed.status !== 'composed') return 'event_unreadable';
      const timezone = await parentTimezone(database, request.actorUserId);
      const when = timezone === null ? null : whenLabelInZone(composed.startsAt, timezone);
      if (when === null) return 'zone_unreadable';
      return {
        // Rendered at this parent's own privacy level; the place is left out on purpose.
        event: { title: composed.summary, when, where: null },
        // The approving parent's stored language (VIL-690). A null store falls back
        // to the family language, which is what this notice used before.
        language: await readParentLanguage(database, {
          familyId: request.familyId,
          parentUserId: request.actorUserId,
        }),
      };
    },
    async connectLink(familyId, parentUserId) {
      const minted = await offerConnectorLink(database, {
        familyId,
        parentUserId,
        provider: 'gcal',
        now: new Date(),
      });
      return minted.status === 'minted' ? minted.url : null;
    },
    compose: (input) =>
      composeCalendarWriteNotice(
        createKatAlertClient(HOT_SMS_CLIENT_OPTIONS, { stage: 'notice' }),
        input,
      ),
    alreadyQueued: async (request) => {
      const actorUserId = request.actorUserId;
      if (!actorUserId) return false;
      return isQueuedForDecider(
        database,
        request.familyId,
        calendarWriteNoticeDedupeKey(
          request.familyId,
          actorUserId,
          request.familyEventId,
          request.op,
        ),
      );
    },
    async send(familyId, parentUserId, text, optOut, dedupeKey) {
      const now = new Date();
      if (await isQueuedForDecider(database, familyId, dedupeKey)) return 'queued';
      const handedOff = await handOffProactive(
        database,
        [
          {
            familyId,
            parentUserId,
            kind: 'calendar_alert',
            category: PROACTIVE_CATEGORY.calendar_alert,
            templateKey: CALENDAR_WRITE_NOTICE_TEMPLATE_KEY,
            what: text,
            why: 'calendar_alert',
            sourceUrl: null,
            worthlessAfter: null,
            parentRequested: false,
            dedupeKey,
            payload: { auditVerb: 'calendar_alert_sent' },
          },
        ],
        'candidate',
      );
      if (handedOff === 'queued') {
        await database.insert(schema.auditLog).values({
          familyId,
          actor: 'system',
          actionTaken: 'proactive_cadence_queued',
          targetTable: 'families',
          targetId: familyId,
          after: { kind: 'calendar_alert' },
        });
        return 'queued';
      }
      const body = withOptOut(text, optOut);
      const phone = await resolveSendablePhone(database, parentUserId);
      if (!phone) return 'no_send_target';
      const door = await resolveMessagingDoor(database, parentUserId, {
        excludeChatId: await familyGroupChatId(database, familyId),
      });
      const chatId = door.channel === 'imessage' ? door.chatId : null;
      if (door.channel === 'imessage' && !chatId) return 'no_chat';
      const channel = door.channel === 'imessage' ? 'imessage' : 'sms';
      const [claimed] = await database
        .insert(schema.channelMessages)
        .values({
          familyId,
          parentUserId,
          channel,
          direction: 'out',
          category: PROACTIVE_CATEGORY.calendar_alert,
          templateKey: CALENDAR_WRITE_NOTICE_TEMPLATE_KEY,
          providerChatId: chatId,
          status: acceptedStatus(channel),
          sentAt: now,
        })
        .returning({ id: schema.channelMessages.id });
      if (!claimed) return 'errored';
      let providerMessageId: string;
      try {
        if (chatId) {
          ({ providerMessageId } = await sendLinqChatMessage({ chatId, text: body }));
        } else {
          // Built here, per send, so a drain with the flag off never constructs one.
          ({ providerMessageId } = await sendResolvingNewChat(makeTransport(), {
            to: phone,
            body,
          }));
        }
      } catch (err) {
        const code = readSendRefusal(err)?.code ?? 'unknown';
        await database
          .update(schema.channelMessages)
          .set(failedSendPatch(code))
          .where(eq(schema.channelMessages.id, claimed.id));
        return 'send_failed';
      }
      await database
        .update(schema.channelMessages)
        .set({ providerMessageId })
        .where(eq(schema.channelMessages.id, claimed.id));
      await threadProactiveMessage(database, { familyId, parentUserId, body });
      return 'sent';
    },
  };
}
