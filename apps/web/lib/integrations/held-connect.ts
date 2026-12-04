import { type Database, schema } from '@hale/db';
import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import { CONSENT_SETTLED, channelSigninIdentity } from '~/lib/auth/channel-signin';
import {
  type ConnectedNoticeLabel,
  defaultConnectedNoticePorts,
} from '~/lib/channel/connect/connected-notice';
import { textFreshConnectorLink } from '~/lib/channel/connect/fresh-link';
import {
  IN_FLIGHT_STALE_MS,
  claimGoogleSend,
  googleSendGate,
  releaseGoogleClaim,
  sendClaimedGoogleText,
} from '~/lib/channel/connect/google-send-receipt';
import type { ReplyIntentReader } from '~/lib/channel/intake/intent';
import { LinqSendError } from '~/lib/channel/linq/transport';
import { resolveMessagingDoor } from '~/lib/channel/messaging-door';
import { HELD_CONSENT_UNENDED, sendResolvingNewChat } from '~/lib/channel/outbound-transport';
import { readParentLanguage } from '~/lib/channel/parent-language';
import { type SpokenLineRequest, speak } from '~/lib/channel/spoken-line';
import { threadProactiveMessage } from '~/lib/channel/thread';
import { resolveSendablePhone } from '~/lib/channels/sms-consent-core';
import { appendMessage, resolveOrCreateNoteConversation } from '~/lib/coach/conversation';
import { channelSmsNoteKey } from '~/lib/coach/note-key';
import { decryptString, encryptString } from '~/lib/crypto/string-cipher';
import type { ConnectState } from '~/lib/integrations/connect-state';
import {
  type Back,
  bundleConnectFailed,
  finishConnector,
  finishGoogleBundle,
  textConnectFailed,
} from '~/lib/integrations/finish-connect';
import {
  type HeldConnectPurpose,
  type HeldProvider,
  heldConnectLineRequest,
  sharingAService,
} from '~/lib/integrations/held-connect-line';
import { HELD_QUESTION, type HeldQuestion } from '~/lib/integrations/held-reply';

/**
 * VIL-758, CONNECT_LINK_FAMILY_ENABLED. The code typed on the page proves who opened the
 * link. It does not prove whose Google account then said yes, so the consent waits here for
 * the parent's own word in their own 1:1 thread.
 *
 * What waits is Google's authorization code, encrypted on the link's row and not exchanged.
 * There is no token, no connection, no read and no receipt to undo: a no drops the code, and
 * an unanswered one dies at Google by itself.
 *
 * The answer is bound in code. It must come from the verified number of the parent the link
 * names, in the chat the question went to, sent after Linq took the question. It must be the
 * first text they sent since the consent waited (held-reply.ts), while every consent of theirs
 * that waits is on that one question. Nothing of Hale's may be on its way when the question
 * leaves, and nothing else sent there since. The model only reads whether those words are a
 * yes.
 *
 * A parent has one consent waiting per service, in one family. A newer one drops the older
 * before its own question is asked, so no yes can reach the older.
 */

export type HeldConsent = ConnectState & { provider: HeldProvider };

const CONFIRM_TEMPLATE_KEY = 'connector:confirm';
const CONFIRM_ANSWER_TEMPLATE_KEY = 'connector:confirm_answer';

/** How long Google honours an authorization code. */
const GOOGLE_CODE_LIVES_MS = 10 * 60_000;

/** Turned away before the send: nothing of these reached anyone. */
const NEVER_SENT = [
  'suppressed_quiet_hours',
  'suppressed_cap',
  'suppressed_consent',
  'suppressed_pref',
] as const;

/** This question's own row when it was given up before it left. It is no text of Hale's. */
const OVERTAKEN = 'overtaken';

/** A row's code that proves Linq refused it or was handed nothing. Linq's own can be a 5xx's. */
const NOTHING_LANDED = [
  'http_400',
  'http_401',
  'http_403',
  'http_404',
  'http_422',
  'no_send_target',
  'not_configured',
  HELD_CONSENT_UNENDED,
  OVERTAKEN,
] as const;

interface Parent {
  familyId: string;
  userId: string;
}

type TextOutcome =
  | 'sent'
  | 'unwritten'
  | 'no_send_target'
  | 'no_chat'
  | 'not_claimed'
  | 'overtaken'
  | 'gated'
  | 'refused'
  | 'unconfirmed';

/** One model-written text to this parent's own 1:1 thread, never the family group. */
async function textOwnThread(
  database: Database,
  parent: Parent,
  line: SpokenLineRequest,
  row: { templateKey: string; dedupeKey: string | null },
  asking?: { ids: string[]; bind: (messageId: string, body: string) => Promise<void> },
): Promise<TextOutcome> {
  const phone = await resolveSendablePhone(database, parent.userId);
  if (!phone) return 'no_send_target';
  const [family] = await database
    .select({ groupChatId: schema.families.linqGroupChatId })
    .from(schema.families)
    .where(eq(schema.families.id, parent.familyId));
  const door = await resolveMessagingDoor(database, parent.userId, {
    excludeChatId: family?.groupChatId ?? null,
  });
  const chatId = door.channel === 'imessage' ? door.chatId : null;
  if (door.channel === 'imessage' && !chatId) return 'no_chat';

  const body = await speak(line);
  if (!body) return 'unwritten';

  const ports = defaultConnectedNoticePorts();
  const now = new Date();
  const who = {
    familyId: parent.familyId,
    parentUserId: parent.userId,
    channel: door.channel,
    now,
  };
  const claimed = await claimGoogleSend(database, {
    ...who,
    ...row,
    category: 'reply',
    providerChatId: chatId,
  });
  if (claimed.kind !== 'try') return 'not_claimed';
  const { claim } = claimed;
  if (asking && (await overtaken(database, parent, { claimId: claim.id, chatId, ...asking }))) {
    await releaseGoogleClaim(database, claim, OVERTAKEN);
    return 'overtaken';
  }
  const outcome = await sendClaimedGoogleText(
    database,
    claim,
    { ...who, chatId, surface: 'ask' },
    async (sendKey) => {
      const heldQuestion: HeldQuestion | undefined = asking && HELD_QUESTION;
      if (!chatId) {
        return sendResolvingNewChat(ports.transport, { to: phone, body, sendKey, heldQuestion });
      }
      if (!ports.imessage) throw new LinqSendError('imessage_not_configured', 0, true);
      return ports.imessage({ chatId, body, sendKey, heldQuestion });
    },
    asking ? () => asking.bind(claim.id, body) : undefined,
  );
  if (outcome.status !== 'accepted') return outcome.status;
  try {
    await threadProactiveMessage(database, { ...parentArgs(parent), body });
  } catch (err) {
    // Linq took the text, so it went. The thread's copy is what is missing.
    console.error(
      { familyId: parent.familyId, err: err instanceof Error ? err.name : 'unknown' },
      'connector consent: the text went and its thread copy did not land',
    );
  }
  return 'sent';
}

function thisThread(parent: Parent, question: { id: string; chatId: string | null }) {
  const messages = schema.channelMessages;
  return and(
    eq(messages.parentUserId, parent.userId),
    eq(messages.direction, 'out'),
    ne(messages.id, question.id),
    question.chatId
      ? or(isNull(messages.providerChatId), eq(messages.providerChatId, question.chatId))
      : undefined,
  );
}

/**
 * Read once the question's own row is claimed and before it leaves: whether one of the consents
 * it names was dropped or got a text of theirs since, or another text of Hale's to them may
 * still be on its way. Then it is not asked. Its row is dated here by the database, which dates every other row, so a text
 * this read did not see is one the yes is checked against.
 */
async function overtaken(
  database: Database,
  parent: Parent,
  question: { claimId: string; chatId: string | null; ids: string[] },
): Promise<boolean> {
  const messages = schema.channelMessages;
  const tokens = schema.channelSigninTokens;
  await database
    .update(messages)
    .set({ createdAt: sql`clock_timestamp()` })
    .where(eq(messages.id, question.claimId));
  const waiting = await database
    .select({ id: tokens.id })
    .from(tokens)
    .where(
      and(
        inArray(tokens.id, question.ids),
        isNotNull(tokens.heldCodeEncrypted),
        isNull(tokens.heldReplyId),
      ),
    );
  if (waiting.length < question.ids.length) return true;
  const [onItsWay] = await database
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        thisThread(parent, { id: question.claimId, chatId: question.chatId }),
        mayBeOnItsWay(new Date()),
      ),
    )
    .limit(1);
  return onItsWay !== undefined;
}

/** Begun in the minutes before `at` and Linq has not answered, or nobody knows what. */
function mayBeOnItsWay(at: Date) {
  const messages = schema.channelMessages;
  const recent = new Date(at.getTime() - IN_FLIGHT_STALE_MS);
  return and(
    isNull(messages.providerMessageId),
    notInArray(messages.status, [...NEVER_SENT]),
    // Some writers record the send before they make it.
    or(gte(messages.sendRecordedAt, recent), gte(messages.createdAt, recent)),
    or(isNull(messages.errorCode), notInArray(messages.errorCode, [...NOTHING_LANDED])),
  );
}

function parentArgs(parent: Parent) {
  return { familyId: parent.familyId, parentUserId: parent.userId };
}

async function lineFor(
  database: Database,
  parent: Parent,
  purpose: HeldConnectPurpose,
  of: HeldProvider[],
) {
  const language = await readParentLanguage(database, parentArgs(parent));
  return heldConnectLineRequest(purpose, language, of);
}

/**
 * Holds one consent and asks the parent about all that wait. The link is already spent, so
 * one link holds one consent. The new question takes the place of the one before it, whose
 * one reply may be used, so anything but `asked` drops every code it would have covered.
 */
export async function holdConnect(
  database: Database,
  bound: HeldConsent,
  code: string,
): Promise<'asked' | Exclude<TextOutcome, 'sent'> | 'errored'> {
  const tokenId = bound.channelSigninTokenId;
  if (!tokenId) throw new Error('holdConnect: a held consent names its link');
  const now = new Date();
  const parent = { familyId: bound.familyId, userId: bound.userId };
  const tokens = schema.channelSigninTokens;
  const dead = new Date(now.getTime() - GOOGLE_CODE_LIVES_MS);
  const waiting = await database.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    await oneConsentAtATime(tx, parent);
    // The question to come gets its own one reply. First, so it locks their rows in the order
    // a reply takes them.
    await tx
      .update(tokens)
      .set({ heldReplyId: null })
      .where(and(eq(tokens.userId, parent.userId), isNotNull(tokens.heldCodeEncrypted)));
    const dropped = await tx
      .update(tokens)
      .set(CONSENT_SETTLED)
      .where(
        and(
          eq(tokens.userId, parent.userId),
          isNotNull(tokens.heldCodeEncrypted),
          or(
            lt(tokens.heldAt, dead),
            ne(tokens.familyId, parent.familyId),
            inArray(tokens.heldProvider, sharingAService(bound.provider)),
          ),
        ),
      )
      .returning({ id: tokens.id });
    await tx
      .update(tokens)
      .set({
        heldCodeEncrypted: encryptString(code),
        heldProvider: bound.provider,
        heldAt: now,
        // A link older than the column is in the one family the callback proved.
        familyId: parent.familyId,
      })
      .where(and(eq(tokens.id, tokenId), eq(tokens.userId, parent.userId)));
    await tx.insert(schema.auditLog).values(
      heldAudit('google_connect_held', parent, tokenId, {
        provider: bound.provider,
        dropped: dropped.map((row) => row.id),
      }),
    );
    // What still waits is for other services, and is asked about together with this one: two
    // taps in a row leave one question that covers both.
    return tx
      .select({ id: tokens.id, provider: tokens.heldProvider })
      .from(tokens)
      .where(and(eq(tokens.userId, parent.userId), isNotNull(tokens.heldCodeEncrypted)))
      .orderBy(tokens.heldAt);
  });
  const ids = [...new Set([tokenId, ...waiting.map((row) => row.id)])];
  const providers = waiting.flatMap((row) => (row.provider ? [row.provider] : []));
  let outcome: TextOutcome | 'errored' = 'errored';
  try {
    outcome = await textOwnThread(
      database,
      parent,
      await lineFor(database, parent, 'google_connect_confirm', providers),
      { templateKey: CONFIRM_TEMPLATE_KEY, dedupeKey: `${CONFIRM_TEMPLATE_KEY}:${tokenId}` },
      {
        ids,
        bind: async (heldAskId, body) => {
          await database
            .update(tokens)
            .set({ heldAskId, heldAskEncrypted: encryptString(body) })
            .where(and(inArray(tokens.id, ids), isNotNull(tokens.heldCodeEncrypted)));
        },
      },
    );
  } catch (err) {
    console.error(
      { familyId: parent.familyId, err: err instanceof Error ? err.name : 'unknown' },
      'connector consent: the question could not be asked',
    );
  } finally {
    console.info(
      { familyId: parent.familyId, provider: bound.provider, outcome },
      'connector consent: held for their own word - nothing exchanged',
    );
    if (outcome !== 'sent') {
      await database.update(tokens).set(CONSENT_SETTLED).where(inArray(tokens.id, ids));
    }
  }
  return outcome === 'sent' ? 'asked' : outcome;
}

/** Two consents at once drop each other's older half in turn, never side by side. */
async function oneConsentAtATime(tx: Database, parent: Parent): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`held_google_connect:${parent.userId}`}))`,
  );
}

function heldAudit(
  actionTaken: 'google_connect_held' | 'google_connect_confirmed' | 'google_connect_declined',
  parent: Parent,
  tokenId: string,
  after: Record<string, unknown>,
) {
  return {
    familyId: parent.familyId,
    actor: parent.userId,
    actionTaken,
    targetTable: 'channel_signin_tokens',
    targetId: tokenId,
    // About one adult's account: never a row the other parent reads.
    audience: parent.userId,
    after,
  };
}

interface OwnThreadReply {
  userId: string;
  body: string;
  /** The provider's id of this text. */
  providerId: string;
  sentAt?: Date | null;
  transport?: 'sms' | 'whatsapp' | 'imessage';
  chatId?: string;
  isGroup?: boolean;
}

export interface HeldConnectAnswer {
  parent: Parent;
  askId: string;
  /** The text that was read, by the provider's id. */
  providerId: string;
  verdict: 'yes' | 'no';
}

/** This reply's answer to the question standing in this very thread, or null. */
export async function readHeldConnectAnswer(
  database: Database,
  reply: OwnThreadReply,
  reader: ReplyIntentReader,
): Promise<HeldConnectAnswer | null> {
  const { sentAt } = reply;
  if (!sentAt) return null;
  const tokens = schema.channelSigninTokens;
  const messages = schema.channelMessages;
  const held = await database
    .select({
      familyId: tokens.familyId,
      askId: tokens.heldAskId,
      question: tokens.heldAskEncrypted,
      heldAt: tokens.heldAt,
      replyId: tokens.heldReplyId,
    })
    .from(tokens)
    .where(and(eq(tokens.userId, reply.userId), isNotNull(tokens.heldCodeEncrypted)));
  const first = held.filter((row) => row.replyId === reply.providerId);
  if (first.length === 0) return null;
  const [ask] = await database
    .select({
      id: schema.channelMessages.id,
      askedAt: schema.channelMessages.sendRecordedAt,
      startedAt: schema.channelMessages.createdAt,
      chatId: schema.channelMessages.providerChatId,
    })
    .from(schema.channelMessages)
    .where(
      inArray(
        schema.channelMessages.id,
        first.flatMap((row) => row.askId ?? []),
      ),
    )
    .orderBy(desc(schema.channelMessages.sendRecordedAt))
    .limit(1);
  const asked = first.find((row) => row.askId === ask?.id);
  if (!ask?.askedAt || !asked?.familyId || !asked.question) return null;
  // A live consent on no question, or on another one, is a question still being asked: which
  // of the two this reply answers is not known. A dead one was left by a crash.
  const dead = new Date(Date.now() - GOOGLE_CODE_LIVES_MS);
  if (held.some((row) => row.askId !== ask.id && row.heldAt && row.heldAt >= dead)) return null;
  const sameThread = ask.chatId
    ? reply.chatId === ask.chatId && reply.isGroup !== true
    : reply.isGroup === false || (reply.isGroup === undefined && reply.transport !== 'imessage');
  if (!sameThread || sentAt <= ask.askedAt) return null;
  // Anything else of Hale's in this thread since the question was handed to Linq: recorded, or
  // begun and not known to have stayed home. A retry can carry an earlier start of its own, so
  // what may be on its way is read again.
  const [since] = await database
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        thisThread({ familyId: asked.familyId, userId: reply.userId }, ask),
        or(
          gte(messages.sendRecordedAt, ask.startedAt),
          and(
            isNull(messages.sendRecordedAt),
            gte(messages.createdAt, ask.startedAt),
            notInArray(messages.status, [...NEVER_SENT]),
            or(isNull(messages.errorCode), ne(messages.errorCode, OVERTAKEN)),
          ),
          mayBeOnItsWay(ask.startedAt),
        ),
      ),
    )
    .limit(1);
  if (since) return null;
  try {
    const { intent } = await reader.read({
      question: decryptString(asked.question),
      reply: reply.body,
      origin: { kind: 'parent_text' },
      addendum: 'google-connect-intent',
    });
    if (intent === 'ambiguous') return null;
    return {
      parent: { familyId: asked.familyId, userId: reply.userId },
      askId: ask.id,
      providerId: reply.providerId,
      verdict: intent === 'assent' ? 'yes' : 'no',
    };
  } catch (err) {
    // An unread answer is no answer: the turn goes on and nothing connects.
    console.error(
      { familyId: asked.familyId, err: err instanceof Error ? err.name : 'unknown' },
      'connector consent: the answer could not be read - still held',
    );
    return null;
  }
}

/**
 * Acts on the answer, once. Each consent is taken by the one update that clears its code, so
 * a second yes finds nothing. `spoke` is whether the parent was texted.
 */
export async function settleHeldConnect(
  database: Database,
  answer: HeldConnectAnswer,
  reply: { channelMessageId: string; body: string; now: Date },
): Promise<{ spoke: boolean }> {
  const { parent, verdict } = answer;
  const tokens = schema.channelSigninTokens;
  const conversationId = await resolveOrCreateNoteConversation(
    parent.familyId,
    channelSmsNoteKey(parent.userId),
    database,
  );
  await appendMessage(conversationId, 'user', reply.body, database);

  const taken = await database.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    await oneConsentAtATime(tx, parent);
    const open = await tx
      .select({
        id: tokens.id,
        code: tokens.heldCodeEncrypted,
        provider: tokens.heldProvider,
        heldAt: tokens.heldAt,
      })
      .from(tokens)
      .where(
        and(
          eq(tokens.userId, parent.userId),
          eq(tokens.heldAskId, answer.askId),
          eq(tokens.heldReplyId, answer.providerId),
        ),
      )
      .for('update');
    const held = open.flatMap((row) =>
      row.code && row.provider && row.heldAt
        ? [{ id: row.id, code: row.code, provider: row.provider, heldAt: row.heldAt }]
        : [],
    );
    if (held.length === 0) return [];
    await tx
      .update(tokens)
      .set(CONSENT_SETTLED)
      .where(
        inArray(
          tokens.id,
          held.map((row) => row.id),
        ),
      );
    await tx
      .insert(schema.auditLog)
      .values(
        held.map((row) =>
          heldAudit(
            verdict === 'yes' ? 'google_connect_confirmed' : 'google_connect_declined',
            parent,
            row.id,
            { provider: row.provider, channelMessageId: reply.channelMessageId },
          ),
        ),
      );
    return held;
  });
  if (taken.length === 0) return { spoke: false };

  const say = async (purpose: HeldConnectPurpose, providers: HeldProvider[]) => {
    const outcome = await textOwnThread(
      database,
      parent,
      await lineFor(database, parent, purpose, providers),
      { templateKey: CONFIRM_ANSWER_TEMPLATE_KEY, dedupeKey: null },
    );
    console.info({ familyId: parent.familyId, purpose, outcome }, 'connector consent: answered');
    return outcome === 'sent';
  };

  if (verdict === 'no') {
    return {
      spoke: await say(
        'google_connect_left_out',
        taken.map((row) => row.provider),
      ),
    };
  }

  const refused = await refusedAtTheYes(database, parent);
  if (refused) {
    console.info(
      { familyId: parent.familyId, refused },
      'connector consent: confirmed and not theirs to connect now - nothing exchanged',
    );
    return { spoke: false };
  }

  const isDead = (row: { heldAt: Date }) =>
    reply.now.getTime() - row.heldAt.getTime() > GOOGLE_CODE_LIVES_MS;
  // A fresh link spends the one before it, so two dead consents earn their links in one text.
  if (taken.length > 1 && taken.every(isDead)) {
    const outcome = await textFreshConnectorLink(database, {
      familyId: parent.familyId,
      parentUserId: parent.userId,
      provider: 'both',
      now: new Date(),
    });
    console.info(
      { familyId: parent.familyId, outcome },
      'connector consent: confirmed after both died at Google',
    );
    return { spoke: outcome === 'sent' };
  }

  let spoke = false;
  for (const row of taken) {
    const bound = { ...parent, surface: 'text' as const, channelSigninTokenId: row.id };
    const expired = isDead(row);
    let receipt: ConnectedNoticeLabel | null = null;
    const back: Back<{ status: string; fresh: boolean }> = (
      status,
      _surface,
      _provider,
      extra,
    ) => ({
      status,
      fresh: extra?.fresh === 'sent',
    });
    const leg = {
      code: expired ? '' : decryptString(row.code),
      back,
      onReceipt: (label: ConnectedNoticeLabel) => {
        receipt = label;
      },
    };
    const { provider } = row;
    const ended =
      provider === 'google'
        ? expired
          ? await bundleConnectFailed(back, 'error', bound)
          : await finishGoogleBundle(database, { ...bound, provider }, leg)
        : expired
          ? await textConnectFailed(back, 'error', provider, bound)
          : await finishConnector(
              database,
              { ...bound, provider },
              { ...leg, textProvider: provider, linkSpent: true },
            );
    console.info(
      { familyId: parent.familyId, provider, status: ended.status, receipt, expired },
      'connector consent: confirmed in the thread',
    );
    const told =
      ended.status === 'own_link'
        ? await say('google_connect_other_parent', [provider])
        : ended.fresh || receipt === 'sent';
    spoke = spoke || told;
  }
  return { spoke };
}

/** Why a confirmed consent exchanges nothing: no parent seat, or the question's own send gate. */
async function refusedAtTheYes(database: Database, parent: Parent): Promise<string | null> {
  const seat = await channelSigninIdentity(database, parent.userId, parent.familyId);
  if (!seat.ok) return seat.reason;
  if (seat.familyId !== parent.familyId) return 'other_family';
  const gate = await googleSendGate(database, parentArgs(parent));
  return gate === 'open' ? null : gate;
}
