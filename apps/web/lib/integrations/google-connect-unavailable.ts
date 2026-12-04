import { type Database, schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { defaultFreshLinkPorts } from '~/lib/channel/connect/fresh-link';
import { claimGoogleSend, sendClaimedGoogleText } from '~/lib/channel/connect/google-send-receipt';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import {
  type FloorPass,
  allowFlooredReply,
  deliverFlooredReply,
} from '~/lib/channel/linq/group-audience';
import { resolveMessagingDoor } from '~/lib/channel/messaging-door';
import { sendResolvingNewChat } from '~/lib/channel/outbound-transport';
import { readParentLanguage } from '~/lib/channel/parent-language';
import { type SpokenLineRequest, speak } from '~/lib/channel/spoken-line';
import { threadProactiveMessage } from '~/lib/channel/thread';
import { resolveSendablePhone } from '~/lib/channels/sms-consent-core';
import { pageOps } from '~/lib/monitoring/failure-page';
import { googleOauthErrorCode } from './google-callback-kind';

/**
 * VIL-556. Google returned something other than the parent saying no. Hale tells
 * them, in the model's words, that connecting is not available right now, and
 * does not mint another link.
 *
 * The line is the spoken-line writer with the google-connect-unavailable
 * addendum. A line it does not write is not sent: that writer already pages
 * #ops. A send that does not land is the existing google-connect text page,
 * under the surface the page vocabulary already allows (`ask`). Every way out
 * is named.
 */

export const GOOGLE_UNAVAILABLE_TEMPLATE_KEY = 'connector:google_unavailable';

export type GoogleUnavailableOutcome =
  | 'sent'
  | 'unwritten'
  | 'no_send_target'
  | 'no_chat'
  | 'floor_held'
  | 'send_failed'
  | 'gated'
  | 'errored';

export interface GoogleUnavailablePorts {
  write: (request: SpokenLineRequest) => Promise<string | null>;
  transport: ChannelTransport;
  threadMessage: typeof threadProactiveMessage;
  now: () => Date;
}

export function defaultGoogleUnavailablePorts(): GoogleUnavailablePorts {
  return {
    write: (request) => speak(request),
    // The phone door is the one fresh links already open. This file does not
    // build another.
    transport: defaultFreshLinkPorts().transport,
    threadMessage: threadProactiveMessage,
    now: () => new Date(),
  };
}

/** What the writer is handed. The eval replays exactly this. */
export function googleConnectUnavailableRequest(language: string | null): SpokenLineRequest {
  return {
    purpose: 'google_connect_unavailable',
    language,
    facts: { services: 'Gmail, Google Calendar' },
    addendum: 'google-connect-unavailable',
  };
}

async function familyGroupChatId(database: Database, familyId: string): Promise<string | null> {
  const [row] = await database
    .select({ linqGroupChatId: schema.families.linqGroupChatId })
    .from(schema.families)
    .where(eq(schema.families.id, familyId));
  return row?.linqGroupChatId ?? null;
}

async function recordUnavailable(
  database: Database,
  who: { familyId: string; userId: string },
  error: string | null,
  told: 'written' | 'unwritten',
): Promise<void> {
  await database.insert(schema.auditLog).values({
    familyId: who.familyId,
    actor: who.userId,
    actionTaken: 'google_connect_unavailable',
    targetTable: 'users',
    targetId: who.userId,
    audience: who.userId,
    after: { error: googleOauthErrorCode(error), told },
  });
}

/**
 * Text this parent that Google connect is not available, and record that this
 * was not a decline. Never writes `google_connect_declined`.
 */
export async function textGoogleConnectUnavailable(
  database: Database,
  who: { familyId: string; userId: string },
  input: { error: string | null },
  ports: GoogleUnavailablePorts = defaultGoogleUnavailablePorts(),
): Promise<GoogleUnavailableOutcome> {
  try {
    const language = await readParentLanguage(database, {
      familyId: who.familyId,
      parentUserId: who.userId,
    });
    const body = await ports.write(googleConnectUnavailableRequest(language));
    if (!body) {
      await recordUnavailable(database, who, input.error, 'unwritten');
      console.error(
        { familyId: who.familyId, outcome: 'unwritten' },
        'google connect: unavailable line not written',
      );
      return 'unwritten';
    }
    await recordUnavailable(database, who, input.error, 'written');

    const phone = await resolveSendablePhone(database, who.userId);
    if (!phone) {
      console.info(
        { familyId: who.familyId, outcome: 'no_send_target' },
        'google connect: unavailable line not sent - no sendable number',
      );
      return 'no_send_target';
    }
    const door = await resolveMessagingDoor(database, who.userId, {
      excludeChatId: await familyGroupChatId(database, who.familyId),
    });
    const chatId = door.channel === 'imessage' ? door.chatId : null;
    if (door.channel === 'imessage' && !chatId) {
      console.info(
        { familyId: who.familyId, outcome: 'no_chat' },
        'google connect: unavailable line not sent - iMessage has no chat',
      );
      return 'no_chat';
    }
    const channel = door.channel === 'imessage' ? 'imessage' : 'sms';
    let floorPass: FloorPass | null = null;
    if (channel === 'imessage' && chatId) {
      const floor = await allowFlooredReply(database, {
        chatId,
        recipientUserId: who.userId,
      });
      if (!floor.allowed) {
        console.info(
          { familyId: who.familyId, outcome: 'floor_held', reason: floor.reason },
          'google connect: unavailable line held by the chat floor, nothing sent',
        );
        return 'floor_held';
      }
      floorPass = floor.pass;
    }
    const now = ports.now();
    const claimed = await claimGoogleSend(database, {
      familyId: who.familyId,
      parentUserId: who.userId,
      channel,
      category: 'reply',
      templateKey: GOOGLE_UNAVAILABLE_TEMPLATE_KEY,
      dedupeKey: null,
      providerChatId: chatId,
      now,
    });
    if (claimed.kind !== 'try') return 'errored';
    // `ask` is the page vocabulary's existing surface for a connect text that is
    // not a card, a fresh link, or a receipt. The audit row names this one.
    const outcome = await sendClaimedGoogleText(
      database,
      claimed.claim,
      {
        familyId: who.familyId,
        parentUserId: who.userId,
        now,
        channel,
        chatId,
        surface: 'ask',
      },
      async (sendKey) => {
        if (channel === 'imessage') {
          if (!floorPass || !chatId) {
            throw new Error('google connect: unavailable line has no floor pass');
          }
          return deliverFlooredReply(floorPass, { chatId, text: body, sendKey });
        }
        return sendResolvingNewChat(ports.transport, { to: phone, body, sendKey });
      },
    );
    if (outcome.status === 'gated') return 'gated';
    if (outcome.status !== 'accepted') {
      console.error(
        { familyId: who.familyId, code: outcome.code, outcome: 'send_failed' },
        'google connect: unavailable line did not reach the parent',
      );
      return 'send_failed';
    }
    await ports.threadMessage(database, {
      familyId: who.familyId,
      parentUserId: who.userId,
      body,
    });
    console.info(
      { familyId: who.familyId, outcome: 'sent' },
      'google connect: unavailable line sent',
    );
    return 'sent';
  } catch (err) {
    console.error(
      {
        familyId: who.familyId,
        err: err instanceof Error ? err.name : 'unknown',
        outcome: 'errored',
      },
      'google connect: unavailable line threw',
    );
    try {
      await pageOps(database, { site: 'spoken_line_unwritten', facts: { stage: 'after_retry' } });
    } catch (pageErr) {
      console.error(
        { err: pageErr instanceof Error ? pageErr.name : 'unknown' },
        'google connect: unavailable page failed',
      );
    }
    return 'errored';
  }
}
