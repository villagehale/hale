import { type Database, schema } from '@hale/db';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import {
  type FamilyOutboundDelivery,
  type FamilyOutboundTarget,
  deliverFamilyOutbound,
} from '~/lib/channel/linq/family-outbound';
import { sendLinkOnce } from '~/lib/channel/linq/link-preview';
import {
  withApprovedSignupStartSend,
  withFamilyParentTextTurn,
} from '~/lib/channel/parent-text-send-gate';
import { resolveSendablePhone } from '~/lib/channels/sms-consent-core';
import { isLinkOnlyBubble } from './ask-anchors';
import { AskOrderUnmarked, type SendStamp, askStamp } from './store';

/**
 * One parent-facing signup text per bubble, on the thread they already opened.
 *
 * A new ask (`ask`) stamps every text bubble: the first replaces the anchors,
 * each later one appends, and a link-only bubble is never an anchor. An outcome
 * passes `stamp` for ask order on the first bubble only. A missed send is named
 * and is not reported as sent.
 */
export interface SignupBubbleInput {
  familyId: string;
  parentUserId: string;
  bubbles: readonly string[];
  link?: string | null;
  dedupeKey: string;
  now: Date;
  offerIds?: readonly string[];
  ask?: boolean;
  stamp?: SendStamp;
  replyIn?: { chatId: string; messageId: string };
  groupChatId?: string | null;
  inGroup?: boolean | null;
  /** The approved-yes reply for this offer. Other signup bubbles leave this unset. */
  approvedStartOfferId?: string;
}

export async function deliverSignupBubbles(
  database: Database,
  transport: ChannelTransport,
  input: SignupBubbleInput,
): Promise<'sent' | 'failed' | 'withheld'> {
  const offerId = input.approvedStartOfferId?.trim() ?? '';
  if (!offerId) return deliverSignupBubbleTexts(database, transport, input);
  return withFamilyParentTextTurn(database, input.familyId, () =>
    withApprovedSignupStartSend(offerId, () =>
      deliverSignupBubbleTexts(database, transport, input),
    ),
  );
}

async function deliverSignupBubbleTexts(
  database: Database,
  transport: ChannelTransport,
  input: SignupBubbleInput,
): Promise<'sent' | 'failed' | 'withheld'> {
  const to = await resolveSendablePhone(database, input.parentUserId);
  if (!to) {
    console.info(
      { absent: 'phone', reason: 'signup_approval_withheld' },
      'signup approval: not sent',
    );
    return 'withheld';
  }
  const texts = input.bubbles.map((bubble) => bubble.trim()).filter((bubble) => bubble.length > 0);
  const link = input.link?.trim() ?? '';
  const extraLink = link.length > 0 && !texts.some((bubble) => bubble.includes(link)) ? link : null;
  if (texts.length === 0 && !extraLink) return 'withheld';

  const thread = outboundThread(input);
  let sentAny = false;
  let replaced = false;
  let last: Extract<FamilyOutboundDelivery, { status: 'sent' }> | null = null;

  for (let index = 0; index < texts.length; index += 1) {
    const bubble = texts[index] as string;
    const offerIds = input.ask === true ? input.offerIds : undefined;
    let keep: Awaited<ReturnType<SendStamp>> | null = null;
    try {
      if (offerIds && offerIds.length > 0 && !isLinkOnlyBubble(bubble)) {
        const mode = replaced ? 'append' : 'replace';
        keep = await askStamp(
          database,
          {
            familyId: input.familyId,
            parentUserId: input.parentUserId,
            offerIds: [...offerIds],
          },
          { mode },
        )();
        replaced = true;
      } else if (index === 0 && input.stamp) {
        keep = await input.stamp();
      }
    } catch (err) {
      if (err instanceof AskOrderUnmarked) {
        if (!sentAny) return 'failed';
        console.info(
          { reason: 'signup_bubble_unstamped', absent: 'ask_order' },
          'signup approval: a later bubble was not sent',
        );
        break;
      }
      throw err;
    }

    let delivered: FamilyOutboundDelivery;
    try {
      delivered = await deliverFamilyOutbound(database, {
        familyId: input.familyId,
        body: bubble,
        to,
        legacy: transport,
        shareGroupCap: false,
        bubbleKind: 'uncapped',
        now: input.now,
        sendKey: `${input.dedupeKey}:${index}`,
        ...thread,
      });
    } catch (err) {
      console.info(
        {
          reason: 'signup_bubble_unsent',
          detail: err instanceof Error ? err.name : 'unknown',
          bubble: index,
        },
        'signup approval: a bubble was not sent',
      );
      return sentAny ? 'sent' : 'failed';
    }
    if (delivered.status !== 'sent') {
      console.info({ reason: delivered.reason, absent: 'send' }, 'signup approval: not sent');
      return sentAny ? 'sent' : delivered.status === 'skipped' ? 'failed' : 'withheld';
    }
    sentAny = true;
    last = delivered;
    const [row] = await database
      .insert(schema.channelMessages)
      .values({
        familyId: input.familyId,
        parentUserId: input.parentUserId,
        channel: delivered.channel,
        direction: 'out',
        category: 'reply',
        templateKey: 'authorized_signup',
        dedupeKey: `${input.dedupeKey}:${index}`,
        providerMessageId: delivered.providerMessageId,
        providerChatId: delivered.chatId,
        inGroup: input.inGroup ?? null,
        status: 'sent',
        sentAt: input.now,
      })
      .onConflictDoNothing()
      .returning({ id: schema.channelMessages.id });
    if (row && keep) await keep(row.id);
    else if (!row) {
      console.info(
        { reason: 'signup_bubble_unstamped', absent: 'ledger_row' },
        'signup approval: bubble went without a ledger row',
      );
    }
  }

  if (!extraLink) return sentAny ? 'sent' : 'failed';
  const linkSent = await sendExtraLink(database, transport, input, to, extraLink, last);
  if (sentAny || linkSent) return 'sent';
  return 'failed';
}

function outboundThread(input: SignupBubbleInput): {
  target?: FamilyOutboundTarget;
  replyIn?: { chatId: string; messageId: string };
} {
  if (input.groupChatId) {
    return {
      target: { channel: 'group', chatId: input.groupChatId, familyId: input.familyId },
    };
  }
  if (input.replyIn) return { replyIn: input.replyIn };
  return {};
}

async function sendExtraLink(
  database: Database,
  transport: ChannelTransport,
  input: SignupBubbleInput,
  to: string,
  url: string,
  last: Extract<FamilyOutboundDelivery, { status: 'sent' }> | null,
): Promise<boolean> {
  const thread = outboundThread(input);
  if (thread.replyIn || thread.target || !last) {
    try {
      const delivered = await deliverFamilyOutbound(database, {
        familyId: input.familyId,
        body: url,
        to,
        legacy: transport,
        shareGroupCap: false,
        bubbleKind: 'uncapped',
        now: input.now,
        sendKey: `${input.dedupeKey}:link`,
        ...thread,
      });
      if (delivered.status !== 'sent') {
        console.info(
          { reason: delivered.reason, absent: 'link' },
          'signup approval: the link was not sent',
        );
        return false;
      }
      return true;
    } catch (err) {
      console.info(
        { reason: 'signup_link_unsent', detail: err instanceof Error ? err.name : 'unknown' },
        'signup approval: the link was not sent',
      );
      return false;
    }
  }
  const sent = await sendLinkOnce({
    transport,
    to,
    channel: last.channel,
    chatId: last.chatId,
    url,
    database,
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    now: input.now,
    sendKey: `${input.dedupeKey}:link`,
  });
  return sent.status !== 'not_sent';
}
