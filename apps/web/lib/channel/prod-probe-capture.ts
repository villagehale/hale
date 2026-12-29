import { createHash, randomUUID } from 'node:crypto';
import { type Database, schema } from '@hale/db';
import { isEnabled } from '@hale/flags';
import { asc, eq } from 'drizzle-orm';
import type { OutboundMessage } from '~/lib/channel/intake/transport';
import { syntheticPhonesForProbeChat } from '~/lib/channel/probe-household';
import { isSyntheticProbeNumber, normalizePhoneE164 } from '~/lib/channels/phone';
import { decryptString } from '~/lib/crypto/string-cipher';

/**
 * The production capture store for the fictional +1 437-555 range.
 *
 * A phone send to that range, a chat send for a probe household, and a
 * partner call addressed by a `prod-probe-` message id are written here and
 * never handed to Linq, whether or not the probe door is on.
 * A failed write throws. A chat lookup that fails throws too, so the outbound
 * queue retries instead of sending. Vitest, with the door off, still reaches
 * the phone door: `VITEST` is unset in production, so that bypass cannot open
 * there.
 *
 * Privacy (rule #1): logs carry the fictional number and the provider id, never
 * the body and never the door secret.
 */

type Env = Readonly<Record<string, string | undefined>>;

const ADDRESS_KEYS = ['to', 'address', 'phone_number', 'phone', 'handle'] as const;

/** The chat's families could not be read. Retry. Do not send. */
export class ProdProbeLookupFailed extends Error {
  constructor() {
    super('prod_probe_lookup_failed');
    this.name = 'ProdProbeLookupFailed';
  }
}

/**
 * Vitest suites text this number range through the phone door. Production
 * leaves `VITEST` unset, and a production `NODE_ENV` is not `test`, so the
 * bypass stays shut there even if one of those variables is set by mistake.
 */
export function probeCaptureYieldsToVitest(env: Env = process.env): boolean {
  return env.VITEST === 'true' && env.NODE_ENV === 'test' && !prodProbeDoorEnabled(env);
}

export class ProdProbeCaptureRefused extends Error {
  readonly reason: 'recipient_not_synthetic' | 'persist_failed' | 'mixed_recipients';

  constructor(reason: ProdProbeCaptureRefused['reason']) {
    super(reason);
    this.name = 'ProdProbeCaptureRefused';
    this.reason = reason;
  }
}

export interface ProdProbeCapturedSend {
  to: string;
  body: string;
  mediaUrls?: string[] | null;
  decorations?:
    | readonly { range: readonly [number, number]; style?: string; animation?: string }[]
    | null;
  providerMessageId: string;
  capturedAt: string;
}

/** Exact `true` only. PostHog cannot light this. */
export function prodProbeDoorEnabled(env: Env = process.env): boolean {
  return isEnabled('prod-probe-door', undefined, env);
}

let sinkOverride: ((send: ProdProbeCapturedSend) => Promise<void>) | null = null;
let databaseOverride: Database | null = null;

/** Test seam. Production uses the table. A throwing sink is a failed store. */
export function setProdProbeCaptureForTests(
  sink: ((send: ProdProbeCapturedSend) => Promise<void>) | null,
): void {
  sinkOverride = sink;
}

/** Test seam for the chat-household lookup. Production uses `db()`. */
export function setProdProbeDatabaseForTests(database: Database | null): void {
  databaseOverride = database;
}

async function probeDatabase(): Promise<Database> {
  if (databaseOverride) return databaseOverride;
  return (await import('~/lib/db')).db();
}

export async function persistProdProbeSend(
  send: ProdProbeCapturedSend,
  database?: Database,
): Promise<void> {
  if (!isSyntheticProbeNumber(send.to)) {
    throw new ProdProbeCaptureRefused('recipient_not_synthetic');
  }
  const target = database ?? (await probeDatabase());
  await target.insert(schema.prodProbeCapturedSends).values({
    toE164: send.to,
    body: send.body,
    mediaUrls: send.mediaUrls ?? null,
    decorations: send.decorations && send.decorations.length > 0 ? [...send.decorations] : null,
    providerMessageId: send.providerMessageId,
    capturedAt: new Date(send.capturedAt),
  });
}

async function writeCapture(send: ProdProbeCapturedSend): Promise<void> {
  try {
    await (sinkOverride ?? ((row: ProdProbeCapturedSend) => persistProdProbeSend(row)))(send);
  } catch (err) {
    if (err instanceof ProdProbeCaptureRefused) throw err;
    console.error(
      {
        door: 'prod_probe',
        code: 'prod_probe_persist_failed',
        err: err instanceof Error ? err.name : 'error',
      },
      'outbound: prod probe capture failed; nothing sent',
    );
    throw new ProdProbeCaptureRefused('persist_failed');
  }
}

/** One captured bubble. Throws when the store cannot take it. Never sends. */
export async function captureProdProbePhone(
  input: OutboundMessage,
): Promise<{ providerMessageId: string }> {
  const to = normalizePhoneE164(input.to);
  if (!to || !isSyntheticProbeNumber(to)) {
    throw new ProdProbeCaptureRefused('recipient_not_synthetic');
  }
  const providerMessageId = `prod-probe-capture-${randomUUID()}`;
  await writeCapture({
    to,
    body: input.body,
    mediaUrls: input.mediaUrls ?? null,
    decorations: input.decorations ?? null,
    providerMessageId,
    capturedAt: new Date().toISOString(),
  });
  console.info(
    { door: 'prod_probe', to, providerMessageId, captured: true },
    'outbound: prod probe capture, not sent',
  );
  return { providerMessageId };
}

/** The image bytes stay out of the row. The hash is what a proof run compares. */
export async function captureProdProbeImage(input: {
  to: string;
  png: Uint8Array;
}): Promise<{ providerMessageId: string }> {
  const hash = createHash('sha256').update(input.png).digest('hex');
  return captureProdProbePhone({
    to: input.to,
    body: `[image ${input.png.byteLength} bytes, sha256 ${hash}]`,
  });
}

/** Every capture for one fictional number, oldest first. */
export async function readProdProbeCaptured(database: Database, toE164: string) {
  return database
    .select({
      body: schema.prodProbeCapturedSends.body,
      mediaUrls: schema.prodProbeCapturedSends.mediaUrls,
      decorations: schema.prodProbeCapturedSends.decorations,
      providerMessageId: schema.prodProbeCapturedSends.providerMessageId,
      capturedAt: schema.prodProbeCapturedSends.capturedAt,
    })
    .from(schema.prodProbeCapturedSends)
    .where(eq(schema.prodProbeCapturedSends.toE164, toE164))
    .orderBy(asc(schema.prodProbeCapturedSends.capturedAt));
}

function phonesIn(value: unknown, into: Set<string>): void {
  if (typeof value === 'string') {
    const phone = normalizePhoneE164(value);
    if (phone) into.add(phone);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) phonesIn(item, into);
    return;
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    phonesIn(record.phone, into);
    phonesIn(record.phone_number, into);
    phonesIn(record.address, into);
    phonesIn(record.handle, into);
  }
}

/** Address fields only. A number quoted in the message text is not an address. */
function addressedPhones(body: unknown, path: string): string[] {
  const into = new Set<string>();
  if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
    const record = body as Record<string, unknown>;
    for (const key of ADDRESS_KEYS) phonesIn(record[key], into);
  }
  const query = path.split('?')[1];
  if (query) {
    const params = new URLSearchParams(query);
    for (const key of ADDRESS_KEYS) {
      for (const value of params.getAll(key)) phonesIn(value, into);
    }
  }
  return [...into];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The first `/messages/{id}` segment, when that id belongs to a probe turn. */
function probeMessageIdOf(path: string): string | null {
  const bare = path.split('?')[0] ?? '';
  if (!bare.startsWith('/messages/')) return null;
  const segment = bare.slice('/messages/'.length).split('/')[0];
  if (!segment) return null;
  let id = segment;
  try {
    id = decodeURIComponent(segment);
  } catch {
    id = segment;
  }
  return id.startsWith('prod-probe-') ? id : null;
}

function tapbackLabel(body: unknown): string | null {
  if (!isRecord(body) || typeof body.type !== 'string' || !body.type.trim()) return null;
  return `[tapback ${body.type.trim()}]`;
}

function editLabel(body: unknown): string | null {
  if (!isRecord(body) || typeof body.text !== 'string' || body.text.length === 0) return null;
  return `[edit] ${body.text}`;
}

/** A tapback or an edit, as one captured line. Other message-id calls stay held with no row. */
function probeMessageLabel(method: string, path: string, body: unknown): string | null {
  const bare = path.split('?')[0] ?? '';
  if (method === 'POST' && bare.endsWith('/reactions')) return tapbackLabel(body);
  if (method === 'PATCH' && /^\/messages\/[^/]+$/.test(bare)) return editLabel(body);
  return null;
}

function syntheticSenderFromWebhook(raw: string): string | null {
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(payload) || !isRecord(payload.data)) return null;
  const handle = payload.data.sender_handle;
  const fromHandle = isRecord(handle) && typeof handle.handle === 'string' ? handle.handle : null;
  const phone = fromHandle ? normalizePhoneE164(fromHandle) : null;
  if (phone && isSyntheticProbeNumber(phone)) return phone;
  const chat = payload.data.chat;
  const chatId = isRecord(chat) && typeof chat.id === 'string' ? chat.id : null;
  const chatPhone = chatId ? normalizePhoneE164(chatId) : null;
  return chatPhone && isSyntheticProbeNumber(chatPhone) ? chatPhone : null;
}

/**
 * Who a probe message id was for. An edit names a captured send. A tapback
 * names the inbound event, or the chat id stored on the channel row once the
 * event body has been cleared. An unreadable body is not a phone.
 */
async function phonesForProbeMessage(messageId: string): Promise<string[]> {
  const database = await probeDatabase();
  const captured = await database
    .select({ toE164: schema.prodProbeCapturedSends.toE164 })
    .from(schema.prodProbeCapturedSends)
    .where(eq(schema.prodProbeCapturedSends.providerMessageId, messageId));
  const fromCapture = [
    ...new Set(captured.map((row) => row.toE164).filter((phone) => isSyntheticProbeNumber(phone))),
  ];
  if (fromCapture.length > 0) return fromCapture;

  const events = await database
    .select({ bodyEncrypted: schema.linqInboundEvents.bodyEncrypted })
    .from(schema.linqInboundEvents)
    .where(eq(schema.linqInboundEvents.providerMessageId, messageId));
  for (const event of events) {
    if (!event.bodyEncrypted) continue;
    try {
      const phone = syntheticSenderFromWebhook(decryptString(event.bodyEncrypted));
      if (phone) return [phone];
    } catch {
      // The ciphertext did not open. A later row may still name the number.
    }
  }

  const messages = await database
    .select({ chatId: schema.channelMessages.providerChatId })
    .from(schema.channelMessages)
    .where(eq(schema.channelMessages.providerMessageId, messageId));
  return [
    ...new Set(
      messages
        .map((row) => row.chatId)
        .filter((chatId): chatId is string => !!chatId && isSyntheticProbeNumber(chatId)),
    ),
  ];
}

async function holdProbeMessage(
  input: { method: string; path: string; body?: unknown },
  messageId: string,
): Promise<{ status: number; payload: unknown }> {
  const label = probeMessageLabel(input.method, input.path, input.body);
  let recipients: string[];
  try {
    recipients = label ? await phonesForProbeMessage(messageId) : [];
  } catch (err) {
    if (err instanceof ProdProbeCaptureRefused || err instanceof ProdProbeLookupFailed) throw err;
    console.error(
      { door: 'prod_probe', err: err instanceof Error ? err.name : 'error' },
      'prod probe: message lookup failed; retrying, not sent',
    );
    throw new ProdProbeLookupFailed();
  }
  if (label && recipients.length > 0) {
    for (const to of recipients) {
      await captureProdProbePhone({ to, body: label });
    }
  } else {
    console.info(
      { door: 'prod_probe', captured: label ? 'no_recipient' : 'effect' },
      'outbound: prod probe capture, not sent',
    );
  }
  // The same message id Linq would have kept, so a tapback counts as sent and
  // an edit does not look like a new bubble.
  return heldPayload(messageId, messageId);
}

function chatIdOf(path: string): string | null {
  if (!path.startsWith('/chats/')) return null;
  const segment = path.slice('/chats/'.length).split(/[/?]/)[0];
  if (!segment) return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Every outbound part the Linq transport can send: text, a rich-link `link`
 * part (the connect URL, token included), media, and an experience card.
 * An effect has none. Probe capture is the only store that keeps the full
 * URL; `messages.content` still strips the token.
 */
function messageBodies(body: unknown): string[] {
  const spoken: string[] = [];
  const media: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    const record = value as Record<string, unknown>;
    if (record.type === 'text' && typeof record.value === 'string' && record.value.trim()) {
      spoken.push(record.value);
    }
    if (record.type === 'link' && typeof record.value === 'string' && record.value.trim()) {
      spoken.push(record.value);
    }
    if (record.type === 'media') {
      const url = typeof record.url === 'string' && record.url ? record.url : null;
      const attachment =
        typeof record.attachment_id === 'string' && record.attachment_id
          ? record.attachment_id
          : null;
      media.push(url ? `[media] ${url}` : attachment ? `[media] ${attachment}` : '[media]');
    }
    // An experience card is the whole message: `{ message: { experience } }`, no parts.
    if (
      typeof record.name === 'string' &&
      typeof record.action === 'string' &&
      isRecord(record.params) &&
      typeof record.params.url === 'string' &&
      record.params.url.trim()
    ) {
      spoken.push(record.params.url);
    }
    if (record.message) visit(record.message);
    if (record.parts) visit(record.parts);
    if (record.experience) visit(record.experience);
  };
  visit(body);
  return spoken.length > 0 ? spoken : media;
}

function heldPayload(messageId: string, chatId: string): { status: number; payload: unknown } {
  return {
    status: 200,
    payload: {
      id: messageId,
      success: true,
      message: { id: messageId },
      chat: { id: chatId, is_group: false, message: { id: messageId } },
      chats: [],
    },
  };
}

async function captureHold(
  recipients: readonly string[],
  bodies: readonly string[],
  chatId: string | null,
): Promise<{ status: number; payload: unknown }> {
  const id =
    chatId ??
    `prod-probe-chat-${createHash('sha256')
      .update([...recipients].sort().join(','))
      .digest('hex')
      .slice(0, 16)}`;
  let messageId = `prod-probe-capture-${randomUUID()}`;
  if (bodies.length === 0 || recipients.length === 0) {
    console.info(
      { door: 'prod_probe', captured: bodies.length === 0 ? 'effect' : 'no_recipient' },
      'outbound: prod probe capture, not sent',
    );
    return heldPayload(messageId, id);
  }
  for (const to of recipients) {
    for (const body of bodies) {
      const captured = await captureProdProbePhone({ to, body });
      messageId = captured.providerMessageId;
    }
  }
  return heldPayload(messageId, id);
}

/**
 * A Linq-shaped answer for a probe call, or null when this call is not one.
 * Throws when the call names both a fictional number and a real one, when a
 * known probe bubble cannot be stored, or when the chat's families cannot be
 * read. A lookup failure is retried. It is not sent.
 */
export async function holdProdProbeLinqCall(
  input: { method: string; path: string; body?: unknown },
  env: Env = process.env,
): Promise<{ status: number; payload: unknown } | null> {
  const phones = addressedPhones(input.body, input.path);
  const synthetic = phones.filter((phone) => isSyntheticProbeNumber(phone));
  const real = phones.filter((phone) => !isSyntheticProbeNumber(phone));
  if (synthetic.length > 0 && real.length > 0) {
    throw new ProdProbeCaptureRefused('mixed_recipients');
  }
  if (synthetic.length > 0) {
    return captureHold(synthetic, messageBodies(input.body), chatIdOf(input.path));
  }
  const chatId = chatIdOf(input.path);
  // A probe turn's Linq chat id is the fictional number, so a chat send, a
  // mark-read, and a typing bubble are held with no family lookup and no fetch.
  if (chatId && isSyntheticProbeNumber(chatId)) {
    return captureHold([chatId], messageBodies(input.body), chatId);
  }
  // A tapback or an edit names the message, not a phone or a chat. Those ids
  // are ours (`prod-probe-inbound-`, `prod-probe-capture-`). Hold the call and
  // answer in Linq's shape so the router does not treat it as unsent.
  const probeMessageId = probeMessageIdOf(input.path);
  if (probeMessageId) return holdProbeMessage(input, probeMessageId);
  if (!chatId) return null;
  let recipients: string[] | null;
  try {
    recipients = await syntheticPhonesForProbeChat(await probeDatabase(), chatId, env);
  } catch (err) {
    if (err instanceof ProdProbeCaptureRefused || err instanceof ProdProbeLookupFailed) throw err;
    console.error(
      { door: 'prod_probe', err: err instanceof Error ? err.name : 'error' },
      'prod probe: chat lookup failed; retrying, not sent',
    );
    throw new ProdProbeLookupFailed();
  }
  if (!recipients) return null;
  return captureHold(recipients, messageBodies(input.body), chatId);
}
