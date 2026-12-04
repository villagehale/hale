import { type InboundMediaPart, mediaPartFromLinq } from '~/lib/channel/inbound-media';
import { proactiveCadence } from '~/lib/channel/proactive/flag';
import { lineStatusToken } from '~/lib/channel/proactive/line-health';
import { normalizePhoneE164 } from '~/lib/channels/phone';
import { describeInboundAppCard } from './app-card-inbound';
import { groupLinkCardsEnabled, linqExperiencesEnabled } from './config';
import { linqMessageEditEnabled } from './edit';
import { LINQ_WEBHOOK_VERSION } from './signature';
import { type LinqChatService, linqChatService } from './transport';

/**
 * VIL-335 — the `2026-02-03` webhook envelope, and only that version.
 *
 * https://docs.linqapp.com/guides/webhooks/events/
 *
 * `message.received` puts the message fields on `data` (not nested under
 * `data.message`), the sender on `data.sender_handle.handle`, and the chat on
 * `data.chat.id`. A group chat is its own kind: the door accepts it only when
 * the sender already belongs to a family.
 *
 * `message.delivered`, `message.read`, and `message.failed` are receipts for a
 * message we already sent. Reactions, typing, and poll votes are signals: the
 * door acks them and does not crash on a type it has not met.
 */

export type LinqIgnoreReason =
  | 'malformed'
  | 'unsupported_version'
  | 'not_message_received'
  | 'outbound';

export type LinqSignalEvent =
  | 'reaction.added'
  | 'reaction.removed'
  | 'chat.typing_indicator.started'
  | 'chat.typing_indicator.stopped'
  | 'poll.vote.added'
  | 'poll.vote.removed'
  | 'participant.added'
  | 'participant.removed'
  | 'chat.created'
  | 'chat.background_updated';

/** A webhook this door records and does not route as a parent text. Handles
 * are never logged. */
export interface LinqSignal {
  event: LinqSignalEvent;
  chatId: string | null;
  messageId: string | null;
  reactionType: string | null;
  optionId: string | null;
  /** The voter, for a poll vote only. Never logged. Null on typing and reactions. */
  senderHandle: string | null;
  /** The person Linq added or removed. Never logged. Null on every other signal. */
  participantHandle: string | null;
  /**
   * Who added or removed them, when Linq named someone. Null when the payload
   * names no actor. Never logged.
   */
  actorHandle: string | null;
  /** True when Linq says the event is ours. Our own tapback echo is not a parent. */
  isFromMe: boolean;
  /**
   * True only when Linq marks the added or removed participant as Hale (`participant.is_me`).
   * Unlike `isFromMe`, a member event that merely carries `is_from_me` never sets it.
   */
  participantIsMe: boolean;
  /**
   * Every member but Hale, on `chat.created` only — the one webhook that lists
   * them. Empty on every other signal. Never logged.
   */
  handles: string[];
  /** Whether the new chat is a group, on `chat.created` only. Null otherwise. */
  isGroup: boolean | null;
}

/** Delivery receipts the ledger already knows how to store. `read` is its own
 * event so a log line can pace on it; the ledger status it writes is still
 * `delivered`, which is the furthest the status enum goes. `message.failed`
 * uses `data.message_id` and `data.code`, not the
 * message-event envelope the other two share. */
export type LinqReceiptEvent = 'message.delivered' | 'message.read' | 'message.failed';

export interface LinqDeliveryReceipt {
  event: LinqReceiptEvent;
  messageId: string;
  /** What `applyDeliveryStatus` already maps. `read` advances the row to delivered. */
  rawStatus: 'delivered' | 'read' | 'failed';
  errorCode: string | null;
}

export interface LinqInboundText {
  messageId: string;
  chatId: string;
  /** The sender handle as Linq sent it. Not yet validated as E.164. */
  senderHandle: string;
  text: string;
  /** Parts that are not text. Counted so older callers can still see that one arrived. */
  mediaCount: number;
  /** The same parts, classified. Absent on a literal that only counted them. */
  media?: InboundMediaPart[];
  receivedAt: Date;
  /** Linq's sent_at, or null when the payload carried no readable one (`receivedAt` is then
   * Hale's own clock, which a retry puts after the real send). */
  sentAt: Date | null;
  /** Other participants when the payload carried them. Empty means the webhook
   * did not list them — message.received does not — not that the chat is empty. */
  otherHandles: string[];
  /** What Linq said about the chat being a group. Absent when the payload did not say,
   * which is not a no: such a text is still routed as a 1:1 text, and the absence rides
   * on to the queued job so the router can treat the chat as one that might be a group. */
  isGroup?: boolean;
  /**
   * VIL-475 — every mention Linq put on a text part, in order. Empty when the
   * parts carried none (or `mentions` was null). Handles are never logged.
   * `isMe` is whether Hale's line was the one named.
   */
  mentions: LinqInboundMention[];
  /** The service that carried this text (`data.service`). Every chat on the Hale line is
   * relayed by Linq, so a green-bubble SMS or RCS chat arrives here too. Absent when the
   * payload did not say, which is not a yes. */
  service?: LinqChatService;
}

/** One inbound mention on a text part. `handle` is never logged. */
export interface LinqInboundMention {
  handle: string;
  isMe: boolean;
}

export type LinqLocationEvent = 'location.sharing.started' | 'location.sharing.stopped';

/** A location-share lifecycle event. Coordinates are not on this payload. */
export interface LinqLocationSignal {
  event: LinqLocationEvent;
  chatId: string;
  /** Phone or Apple ID email, as Linq sent it. Not logged by the door. */
  sharedBy: string;
  beganAt: string | null;
  eventId: string | null;
}

/** VIL-226 · Linq's status and reputation for one of Hale's own sending lines. */
export interface LinqLineHealthEvent {
  phoneNumber: string;
  /** Linq's `new_status` (ACTIVE | FLAGGED). */
  status: string;
  /** Linq's `new_reputation` (HEALTHY | AT_RISK | CRITICAL). */
  reputation: string;
}

/**
 * VIL-479 · `message.edited` (2026-02-03 only). Confirms a text part changed.
 * `text` is the bubble as it reads now. Never logged.
 */
export interface LinqMessageEdit {
  messageId: string;
  chatId: string | null;
  partIndex: number;
  text: string;
  editedAt: Date | null;
  direction: 'inbound' | 'outbound' | null;
  isFromMe: boolean;
}

export type LinqParsedWebhook =
  | { kind: 'message'; message: LinqInboundText }
  | { kind: 'group'; message: LinqInboundText }
  | { kind: 'receipt'; receipt: LinqDeliveryReceipt }
  | { kind: 'edit'; edit: LinqMessageEdit }
  | { kind: 'signal'; signal: LinqSignal }
  | { kind: 'location'; location: LinqLocationSignal }
  | { kind: 'line_health'; line: LinqLineHealthEvent }
  | { kind: 'ignored'; reason: LinqIgnoreReason };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const RECEIPT_EVENTS: readonly LinqReceiptEvent[] = [
  'message.delivered',
  'message.read',
  'message.failed',
];

function isReceiptEvent(value: unknown): value is LinqReceiptEvent {
  return typeof value === 'string' && (RECEIPT_EVENTS as readonly string[]).includes(value);
}

const SIGNAL_EVENTS: readonly LinqSignalEvent[] = [
  'reaction.added',
  'reaction.removed',
  'chat.typing_indicator.started',
  'chat.typing_indicator.stopped',
  'poll.vote.added',
  'poll.vote.removed',
  'participant.added',
  'participant.removed',
  'chat.created',
  'chat.background_updated',
];

const LOCATION_EVENTS: readonly LinqLocationEvent[] = [
  'location.sharing.started',
  'location.sharing.stopped',
];

function isLocationEvent(value: unknown): value is LinqLocationEvent {
  return typeof value === 'string' && (LOCATION_EVENTS as readonly string[]).includes(value);
}

function parseLocation(
  payload: Record<string, unknown>,
  event: LinqLocationEvent,
): LinqParsedWebhook {
  if (!isRecord(payload.data)) return { kind: 'ignored', reason: 'malformed' };
  const data = payload.data;
  const chatId = stringField(data.chat_id);
  const sharedBy = stringField(data.shared_by);
  if (!chatId || !sharedBy) return { kind: 'ignored', reason: 'malformed' };
  const beganAt = stringField(data.began_at) || null;
  const eventId = stringField(payload.event_id) || null;
  return { kind: 'location', location: { event, chatId, sharedBy, beganAt, eventId } };
}

function parseLineHealth(payload: Record<string, unknown>): LinqParsedWebhook {
  if (!isRecord(payload.data)) return { kind: 'ignored', reason: 'malformed' };
  // Signed, but still a third party's strings, and the number is the row's key: a
  // number that is not E.164 or a word that is not a short token is not stored.
  const phoneNumber = normalizePhoneE164(stringField(payload.data.phone_number));
  const status = lineStatusToken(stringField(payload.data.new_status));
  const reputation = lineStatusToken(stringField(payload.data.new_reputation));
  if (!phoneNumber || !status || !reputation) return { kind: 'ignored', reason: 'malformed' };
  return { kind: 'line_health', line: { phoneNumber, status, reputation } };
}

function isSignalEvent(value: unknown): value is LinqSignalEvent {
  return typeof value === 'string' && (SIGNAL_EVENTS as readonly string[]).includes(value);
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * Parse one authenticated body. Never throws: a shape we do not understand is a
 * named ignore, so a new event type Linq adds does not 500 the door.
 */
export function parseLinqWebhook(payload: unknown, receivedAtFallback: Date): LinqParsedWebhook {
  if (!isRecord(payload)) return { kind: 'ignored', reason: 'malformed' };
  if (payload.webhook_version !== LINQ_WEBHOOK_VERSION) {
    return { kind: 'ignored', reason: 'unsupported_version' };
  }
  if (isReceiptEvent(payload.event_type)) return parseReceipt(payload, payload.event_type);
  // VIL-479 · read only while LINQ_MESSAGE_EDIT_ENABLED is on; unset, it stays an ignored event.
  if (payload.event_type === 'message.edited' && linqMessageEditEnabled()) {
    return parseEdit(payload);
  }
  if (isLocationEvent(payload.event_type)) return parseLocation(payload, payload.event_type);
  if (isSignalEvent(payload.event_type)) return parseSignal(payload, payload.event_type);
  // VIL-226 · read only while PROACTIVE_CADENCE is armed; unset, it stays an ignored event.
  if (payload.event_type === 'phone_number.status_updated' && proactiveCadence() !== 'off') {
    return parseLineHealth(payload);
  }
  if (payload.event_type !== 'message.received') {
    return { kind: 'ignored', reason: 'not_message_received' };
  }
  if (!isRecord(payload.data)) return { kind: 'ignored', reason: 'malformed' };
  const data = payload.data;

  if (data.direction === 'outbound') return { kind: 'ignored', reason: 'outbound' };
  if (!isRecord(data.sender_handle)) return { kind: 'ignored', reason: 'malformed' };
  if (data.sender_handle.is_me === true) return { kind: 'ignored', reason: 'outbound' };

  if (!isRecord(data.chat)) return { kind: 'ignored', reason: 'malformed' };
  const saidGroup = typeof data.chat.is_group === 'boolean' ? data.chat.is_group : undefined;
  const isGroup = saidGroup === true;

  const chatId = typeof data.chat.id === 'string' ? data.chat.id : '';
  const messageId = typeof data.id === 'string' ? data.id : '';
  const senderHandle =
    typeof data.sender_handle.handle === 'string' ? data.sender_handle.handle : '';
  if (!chatId || !messageId || !senderHandle) {
    return { kind: 'ignored', reason: 'malformed' };
  }

  const parts = Array.isArray(data.parts) ? data.parts : [];
  const texts: string[] = [];
  const media: InboundMediaPart[] = [];
  for (const part of parts) {
    if (!isRecord(part)) continue;
    if (part.type === 'text' && typeof part.value === 'string' && part.value.trim()) {
      texts.push(part.value);
    } else if (
      part.type === 'link' &&
      typeof part.value === 'string' &&
      part.value.trim() &&
      groupLinkCardsEnabled()
    ) {
      // VIL-399 · a rich-link part is a public URL fact, not an unnamed file.
      texts.push(part.value.trim());
    } else if (part.type === 'imessage_app' && linqExperiencesEnabled()) {
      // VIL-480 · a card a parent sent is read as what it says, not as an unnamed file.
      const card = describeInboundAppCard(part);
      if (card) texts.push(card);
    } else if (part.type && part.type !== 'text') {
      media.push(mediaPartFromLinq(part));
    }
  }
  if (texts.length === 0 && media.length === 0) {
    return { kind: 'ignored', reason: 'malformed' };
  }

  const parsedSentAt = typeof data.sent_at === 'string' ? new Date(data.sent_at) : null;
  const sentAt = parsedSentAt && !Number.isNaN(parsedSentAt.getTime()) ? parsedSentAt : null;
  const receivedAt = sentAt ?? receivedAtFallback;

  return {
    kind: isGroup ? 'group' : 'message',
    message: {
      messageId,
      chatId,
      senderHandle,
      text: messageText(texts),
      mediaCount: media.length,
      media,
      receivedAt,
      sentAt,
      otherHandles: otherHandles(data.chat),
      isGroup: saidGroup,
      mentions: mentionsFromParts(parts),
      ...(typeof data.service === 'string' ? { service: linqChatService(data.service) } : {}),
    },
  };
}

/** Identical consecutive parts are one sentence. A group post that arrives as the
 * same text twice must not be stored as the opener repeated. */
function messageText(texts: readonly string[]): string {
  const out: string[] = [];
  for (const text of texts) {
    if (out.length > 0 && out[out.length - 1]?.trim() === text.trim()) continue;
    out.push(text);
  }
  return out.join('\n');
}

/** Linq puts every mention on the text part as `mentions`. `is_me` is whether
 * the named participant is the line reading the webhook — Hale, here. */
function mentionsFromParts(parts: unknown[]): LinqInboundMention[] {
  const out: LinqInboundMention[] = [];
  for (const part of parts) {
    if (!isRecord(part) || part.type !== 'text' || !Array.isArray(part.mentions)) continue;
    for (const mention of part.mentions) {
      if (!isRecord(mention)) continue;
      const handle = typeof mention.handle === 'string' ? mention.handle : '';
      if (!handle) continue;
      out.push({ handle, isMe: mention.is_me === true });
    }
  }
  return out;
}

function otherHandles(chat: Record<string, unknown>): string[] {
  if (!Array.isArray(chat.handles)) return [];
  const out: string[] = [];
  for (const handle of chat.handles) {
    if (!isRecord(handle) || handle.is_me === true) continue;
    if (typeof handle.handle === 'string' && handle.handle) out.push(handle.handle);
  }
  return out;
}

function parseSignal(payload: Record<string, unknown>, event: LinqSignalEvent): LinqParsedWebhook {
  if (!isRecord(payload.data)) return { kind: 'ignored', reason: 'malformed' };
  const data = payload.data;
  if (event === 'chat.created') return parseChatCreated(data);
  const chat = isRecord(data.chat) ? data.chat : null;
  const chatId = stringField(data.chat_id) || (chat && typeof chat.id === 'string' ? chat.id : '');
  const messageId = stringField(data.message_id) || stringField(data.id);
  const reactionType = stringField(data.reaction_type) || null;
  const optionId = stringField(data.option_id) || null;
  const fromHandle = isRecord(data.from_handle) ? data.from_handle : null;
  const sender = isRecord(data.sender_handle) ? data.sender_handle : null;
  const from = isRecord(data.from) ? data.from : null;
  const participant = isRecord(data.participant) ? data.participant : null;
  const actorRecord = isRecord(data.actor_handle) ? data.actor_handle : null;
  const isFromMe =
    actorRecord?.is_me === true ||
    data.is_from_me === true ||
    fromHandle?.is_me === true ||
    sender?.is_me === true ||
    participant?.is_me === true;
  const senderHandle =
    stringField(sender?.handle) ||
    stringField(from?.handle) ||
    (typeof data.from === 'string' ? data.from : '');
  const participantHandle =
    stringField(participant?.handle) || (typeof data.handle === 'string' ? data.handle : '');
  const addedBy = isRecord(data.added_by) ? data.added_by : null;
  const actor = isRecord(data.actor) ? data.actor : null;
  const actorHandle =
    stringField(actorRecord?.handle) ||
    stringField(addedBy?.handle) ||
    stringField(actor?.handle) ||
    (typeof data.added_by === 'string' ? data.added_by : '') ||
    stringField(fromHandle?.handle) ||
    senderHandle;
  return {
    kind: 'signal',
    signal: {
      event,
      chatId: chatId || null,
      messageId: messageId || null,
      reactionType,
      optionId,
      senderHandle: senderHandle || null,
      participantHandle: participantHandle || null,
      actorHandle: actorHandle || null,
      isFromMe,
      participantIsMe: participant?.is_me === true,
      handles: [],
      isGroup: null,
    },
  };
}

/** `chat.created` names the chat on `data.id`, not `data.chat_id`, and lists its members. */
function parseChatCreated(data: Record<string, unknown>): LinqParsedWebhook {
  return {
    kind: 'signal',
    signal: {
      event: 'chat.created',
      chatId: stringField(data.id) || null,
      messageId: null,
      reactionType: null,
      optionId: null,
      senderHandle: null,
      participantHandle: null,
      actorHandle: null,
      isFromMe: false,
      participantIsMe: false,
      handles: otherHandles(data),
      isGroup: data.is_group === true,
    },
  };
}

function parseEdit(payload: Record<string, unknown>): LinqParsedWebhook {
  if (!isRecord(payload.data)) return { kind: 'ignored', reason: 'malformed' };
  const data = payload.data;
  const messageId = stringField(data.id);
  const part = isRecord(data.part) ? data.part : null;
  const text = part && typeof part.text === 'string' ? part.text : '';
  const partIndex = part?.index;
  if (!messageId || !part || !text || (partIndex !== undefined && typeof partIndex !== 'number')) {
    return { kind: 'ignored', reason: 'malformed' };
  }
  if (typeof partIndex === 'number' && (!Number.isInteger(partIndex) || partIndex < 0)) {
    return { kind: 'ignored', reason: 'malformed' };
  }
  const chat = isRecord(data.chat) ? data.chat : null;
  const sender = isRecord(data.sender_handle) ? data.sender_handle : null;
  const direction =
    data.direction === 'inbound' || data.direction === 'outbound' ? data.direction : null;
  const editedAtRaw = stringField(data.edited_at);
  const editedAt = editedAtRaw ? new Date(editedAtRaw) : null;
  return {
    kind: 'edit',
    edit: {
      messageId,
      chatId: chat ? stringField(chat.id) || null : null,
      partIndex: typeof partIndex === 'number' ? partIndex : 0,
      text,
      editedAt: editedAt && !Number.isNaN(editedAt.getTime()) ? editedAt : null,
      direction,
      isFromMe: sender?.is_me === true || direction === 'outbound',
    },
  };
}

function parseReceipt(
  payload: Record<string, unknown>,
  event: LinqReceiptEvent,
): LinqParsedWebhook {
  if (!isRecord(payload.data)) return { kind: 'ignored', reason: 'malformed' };
  const data = payload.data;
  // message.failed is a smaller envelope: message_id + code, not data.id.
  const messageId =
    event === 'message.failed'
      ? stringField(data.message_id) || stringField(data.id)
      : stringField(data.id);
  if (!messageId) return { kind: 'ignored', reason: 'malformed' };
  const code = data.code;
  const errorCode =
    event === 'message.failed' && (typeof code === 'number' || typeof code === 'string')
      ? String(code)
      : null;
  const rawStatus =
    event === 'message.failed' ? 'failed' : event === 'message.read' ? 'read' : 'delivered';
  return { kind: 'receipt', receipt: { event, messageId, rawStatus, errorCode } };
}
