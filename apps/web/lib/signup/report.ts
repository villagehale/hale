import { type Database, schema } from '@hale/db';
import { and, eq, isNull } from 'drizzle-orm';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { deliverFamilyOutbound } from '~/lib/channel/linq/family-outbound';
import { sendLinqLinkPreview } from '~/lib/channel/linq/link-preview';
import type { SendStamp } from './store';

export interface GroupSignupDelivery {
  familyId: string;
  parentUserId: string;
  chatId: string;
  body: string;
  /** A page the parent opens themselves, sent as its own preview bubble. */
  link?: string;
  dedupeKey: string;
  now: Date;
  /** The ask this result is about: brackets the send (`askStamp`). A row that already
   * went (`already_sent`) is not sent again, and the attempt that sent it stamped it. Absent:
   * this text is about no open ask, so the parent's ask order stays as it was. */
  stamp?: SendStamp;
}

const refusedNewThread: ChannelTransport = {
  async send() {
    throw new Error('authorized_signup_refused_new_1_1');
  },
};

/**
 * The result goes to the co-parent group. The ledger row is written before
 * the send and stores no body. A failure is named; this function does not
 * open an SMS thread.
 */
export async function sendSignupToGroup(
  database: Database,
  input: GroupSignupDelivery,
): Promise<'sent' | 'failed' | 'already_sent'> {
  const inserted = await database
    .insert(schema.channelMessages)
    .values({
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      channel: 'imessage',
      direction: 'out',
      category: 'reply',
      templateKey: 'authorized_signup',
      dedupeKey: input.dedupeKey,
      providerChatId: input.chatId,
      status: 'queued',
      sentAt: null,
    })
    .onConflictDoNothing()
    .returning({ id: schema.channelMessages.id });
  let row = inserted[0];
  if (!row) {
    const again = await claimGroupRetry(database, input);
    if (again === 'accepted') return 'already_sent';
    if (again === 'stop') return 'failed';
    row = again;
  }
  try {
    const keep = await input.stamp?.();
    const delivered = await deliverFamilyOutbound(database, {
      familyId: input.familyId,
      body: input.body,
      to: '',
      legacy: refusedNewThread,
      target: { channel: 'group', chatId: input.chatId, familyId: input.familyId },
      shareGroupCap: false,
      bubbleKind: 'uncapped',
      now: input.now,
    });
    if (delivered.status !== 'sent') {
      await markFailed(database, row.id, input.familyId, delivered.reason);
      return 'failed';
    }
    await database
      .update(schema.channelMessages)
      .set({
        status: 'sent',
        providerMessageId: delivered.providerMessageId,
        sentAt: input.now,
      })
      .where(
        and(
          eq(schema.channelMessages.id, row.id),
          eq(schema.channelMessages.familyId, input.familyId),
        ),
      );
    // After the row recorded the send: its recorded time is the text's (VIL-302).
    await keep?.(row.id);
    if (input.link) {
      try {
        await sendLinqLinkPreview({
          channel: 'imessage',
          chatId: input.chatId,
          url: input.link,
          database,
          familyId: input.familyId,
          parentUserId: input.parentUserId,
          now: input.now,
          sendKey: `${input.dedupeKey}:link`,
        });
      } catch (err) {
        console.info(
          { reason: 'signup_link_unsent', detail: err instanceof Error ? err.name : 'unknown' },
          'signup reply: the page stayed with the words',
        );
      }
    }
    return 'sent';
  } catch (err) {
    // The transport may have accepted this. Same key, no second call (VIL-749).
    const code = err instanceof Error ? err.constructor.name : 'send_threw';
    await markFailed(database, row.id, input.familyId, `unconfirmed:${code}`.slice(0, 80));
    return 'failed';
  }
}

/**
 * VIL-749 / VIL-874. A provider id or a send time was an acceptance. `unconfirmed:` or
 * `retried` is not tried again. Anything else never reached Linq, so it may be sent once.
 */
async function claimGroupRetry(
  database: Database,
  input: GroupSignupDelivery,
): Promise<{ id: string } | 'accepted' | 'stop'> {
  const messages = schema.channelMessages;
  const [prior] = await database
    .select({
      id: messages.id,
      sentAt: messages.sentAt,
      providerMessageId: messages.providerMessageId,
      errorCode: messages.errorCode,
    })
    .from(messages)
    .where(and(eq(messages.familyId, input.familyId), eq(messages.dedupeKey, input.dedupeKey)))
    .limit(1);
  if (!prior) return 'stop';
  if (prior.providerMessageId || prior.sentAt) return 'accepted';
  const code = prior.errorCode ?? '';
  if (code.startsWith('unconfirmed:') || code === 'retried') return 'stop';
  const [taken] = await database
    .update(messages)
    .set({ errorCode: 'retried' })
    .where(
      and(
        eq(messages.id, prior.id),
        eq(messages.familyId, input.familyId),
        isNull(messages.sentAt),
        isNull(messages.providerMessageId),
        prior.errorCode === null
          ? isNull(messages.errorCode)
          : eq(messages.errorCode, prior.errorCode),
      ),
    )
    .returning({ id: messages.id });
  return taken ?? 'stop';
}

async function markFailed(
  database: Database,
  id: string,
  familyId: string,
  errorCode: string,
): Promise<void> {
  await database
    .update(schema.channelMessages)
    .set({ status: 'failed', errorCode })
    .where(and(eq(schema.channelMessages.id, id), eq(schema.channelMessages.familyId, familyId)));
}
