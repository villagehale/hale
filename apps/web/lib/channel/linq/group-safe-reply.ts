import { type Database, schema } from '@hale/db';
import { and, desc, eq, isNotNull, ne } from 'drizzle-orm';
import { joinGroupBubbles } from './group-bubbles';
import { type GroupLookup, groupAskLookup } from './group-find';
import type { SendGroup } from './multi-family';
import { deliverShared, denyListForChat } from './multi-family';
import { familyLanguage } from './roster-ask';
import type { SharedGroupVoiceRequest } from './shared-group-line-input';
import type { SharedGroupComposer } from './shared-group-voice';
import { composeSharedGroupLine } from './shared-group-voice';

/**
 * A group-safe answer. The household coach does not run, and no family's
 * calendar, inbox, or children are put in the prompt. The model writes the
 * line from the chat. A line it does not write is named and nothing is sent.
 */

const TEMPLATE = 'linq:group_safe_reply';

export async function sendGroupSafeReply(
  database: Database,
  input: {
    chatId: string;
    familyId: string;
    parentUserId: string;
    parentWords: string;
    messageId: string;
    now: Date;
    voice: SharedGroupComposer | undefined;
    send?: SendGroup;
    mustAnswer?: boolean;
    needsGrant?: { knownParentName: string | null; claimedRole: string } | null;
    /** VIL-952 · the live search a must-answer ask runs. Tests inject; absent runs the finder. */
    lookup?: (familyId: string, words: string) => Promise<GroupLookup | null>;
  },
): Promise<{ sent: boolean; notice: string }> {
  const request: SharedGroupVoiceRequest = {
    kind: 'answer',
    // VIL-952 · a must-answer ask searches before it speaks, so the line answers, not declines.
    lookup: input.mustAnswer
      ? await (input.lookup ?? defaultLookup(database))(input.familyId, input.parentWords).catch(
          () => null,
        )
      : null,
    ...(input.mustAnswer ? { mustAnswer: true } : {}),
    ...(input.needsGrant ? { needsGrant: input.needsGrant } : {}),
  };
  const prior = await priorGroupLines(database, input.chatId, input.messageId);
  const spoken = await composeSharedGroupLine(database, {
    familyId: input.familyId,
    request,
    language: await familyLanguage(database, input.familyId),
    parentWords: input.parentWords,
    threadSaid: prior.map((text) => ({ speaker: null, text })),
    deny: await denyListForChat(database, input.chatId),
    voice: input.voice,
  });
  if (!spoken.send) return { sent: false, notice: spoken.fallback };
  const text = joinGroupBubbles(spoken.body);
  if (!text) return { sent: false, notice: 'refused_text' };
  const notice = await deliverShared(database, {
    chatId: input.chatId,
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    text,
    templateKey: TEMPLATE,
    dedupeKey: `${TEMPLATE}:${input.chatId}:${input.messageId}`,
    now: input.now,
    send: input.send,
  });
  return { sent: notice === 'sent' || notice === 'already_sent', notice };
}

function defaultLookup(database: Database) {
  return (familyId: string, words: string) => groupAskLookup(database, { familyId, words });
}

async function priorGroupLines(
  database: Database,
  chatId: string,
  providerMessageId: string,
): Promise<string[]> {
  const rows = await database
    .select({ body: schema.channelMessages.body })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.providerChatId, chatId),
        eq(schema.channelMessages.direction, 'in'),
        ne(schema.channelMessages.providerMessageId, providerMessageId),
        isNotNull(schema.channelMessages.body),
      ),
    )
    .orderBy(desc(schema.channelMessages.sentAt))
    .limit(6);
  return rows
    .map((row) => row.body?.trim() ?? '')
    .filter((text) => text.length > 0)
    .reverse();
}
