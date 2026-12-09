import { activationSenderTrusted, addressedTo, extractActivationLink } from './activation-link';
import {
  type VerificationHit,
  activationMailSearch,
  readVerification,
  verificationSearch,
} from './verify-mail';

interface GmailList {
  messages?: Array<{ id?: string }>;
}

interface GmailHeader {
  name?: string;
  value?: string;
}

interface GmailPart {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailPart[];
  headers?: GmailHeader[];
}

type GmailMessage = { internalDate?: string; payload?: GmailPart };

/**
 * One activation wait shares list and message reads. The poll must not ask
 * Gmail for the same list or the same message again. Bodies are not logged.
 */
export interface GmailReadMemo {
  lists: Map<string, string[] | 'unreadable'>;
  messages: Map<string, GmailMessage | 'unreadable'>;
}

/**
 * Read one Gmail message. The caller has already checked gmail.readonly.
 * This never calls the send API.
 */
export async function readGmailVerification(input: {
  accessToken: string;
  providerHost: string;
  since: Date;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; found: VerificationHit } | { ok: false; reason: 'none' | 'unreadable' }> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const query = verificationSearch({ providerHost: input.providerHost, since: input.since });
  const listUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=1&q=${encodeURIComponent(query.q)}`;
  let listed: GmailList;
  try {
    const response = await fetchImpl(listUrl, {
      headers: { authorization: `Bearer ${input.accessToken}` },
    });
    if (!response.ok) return { ok: false, reason: 'unreadable' };
    listed = (await response.json()) as GmailList;
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  const id = listed.messages?.[0]?.id;
  if (!id) return { ok: false, reason: 'none' };
  const getUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=full`;
  try {
    const response = await fetchImpl(getUrl, {
      headers: { authorization: `Bearer ${input.accessToken}` },
    });
    if (!response.ok) return { ok: false, reason: 'unreadable' };
    const message = (await response.json()) as { payload?: GmailPart };
    const from = headerFrom(message.payload, 'from');
    const body = partText(message.payload);
    const found = readVerification({ from, body }, input.providerHost);
    if (!found) return { ok: false, reason: 'none' };
    return { ok: true, found };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}

/** Newest inbox and spam rows read when search has not indexed the message yet. */
const RECENT_LABEL_MAX = 20;

/**
 * An activation link from the family's mailbox. The body is not returned and
 * is not logged. A typed code is not a link: that read stays {@link readGmailVerification}.
 *
 * Gmail's `q=` search index trails the inbox: a message already labeled INBOX
 * can be missing from `messages.list?q=` for a few minutes, and every poll
 * then returns none. The indexed search still runs first. INBOX and SPAM are
 * listed by label, which does not use that index. Every candidate still has
 * to match the sender, the exact alias, the link host, and `since`.
 */
export async function readGmailActivationLink(input: {
  accessToken: string;
  providerHost: string;
  since: Date;
  accountEmail?: string | null;
  memo?: GmailReadMemo;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; link: string } | { ok: false; reason: 'none' | 'unreadable' }> {
  const query = activationMailSearch({
    providerHost: input.providerHost,
    since: input.since,
    ...(input.accountEmail ? { accountEmail: input.accountEmail } : {}),
  });
  if (!query) return { ok: false, reason: 'none' };
  const fetchImpl = input.fetchImpl ?? fetch;
  const seen = new Set<string>();
  const searched = await messageIds(
    fetchImpl,
    input.accessToken,
    `maxResults=${query.maxResults}&q=${encodeURIComponent(query.q)}`,
    input.memo,
  );
  if (searched === 'unreadable') return { ok: false, reason: 'unreadable' };
  const fromSearch = await firstActivationLink(fetchImpl, input, searched, seen, false, input.memo);
  if (fromSearch === 'unreadable') return { ok: false, reason: 'unreadable' };
  if (fromSearch) return { ok: true, link: fromSearch };
  const inbox = await messageIds(
    fetchImpl,
    input.accessToken,
    `maxResults=${RECENT_LABEL_MAX}&labelIds=INBOX`,
    input.memo,
  );
  if (inbox === 'unreadable') return { ok: false, reason: 'unreadable' };
  const fromInbox = await firstActivationLink(fetchImpl, input, inbox, seen, true, input.memo);
  if (fromInbox === 'unreadable') return { ok: false, reason: 'unreadable' };
  if (fromInbox) return { ok: true, link: fromInbox };
  const spam = await messageIds(
    fetchImpl,
    input.accessToken,
    `maxResults=${RECENT_LABEL_MAX}&labelIds=SPAM`,
    input.memo,
  );
  // Search and the inbox already answered. A spam-list failure is a miss.
  if (spam === 'unreadable') return { ok: false, reason: 'none' };
  const fromSpam = await firstActivationLink(fetchImpl, input, spam, seen, true, input.memo);
  if (fromSpam === 'unreadable') return { ok: false, reason: 'unreadable' };
  if (fromSpam) return { ok: true, link: fromSpam };
  return { ok: false, reason: 'none' };
}

async function messageIds(
  fetchImpl: typeof fetch,
  accessToken: string,
  query: string,
  memo?: GmailReadMemo,
): Promise<string[] | 'unreadable'> {
  const cached = memo?.lists.get(query);
  if (cached) return cached;
  const listUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?${query}`;
  let value: string[] | 'unreadable';
  try {
    const response = await fetchImpl(listUrl, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) value = 'unreadable';
    else {
      const listed = (await response.json()) as GmailList;
      value = (listed.messages ?? []).flatMap((message) => (message.id ? [message.id] : []));
    }
  } catch {
    value = 'unreadable';
  }
  memo?.lists.set(query, value);
  return value;
}

async function loadMessage(
  fetchImpl: typeof fetch,
  accessToken: string,
  id: string,
  memo?: GmailReadMemo,
): Promise<GmailMessage | 'unreadable'> {
  const cached = memo?.messages.get(id);
  if (cached) return cached;
  const getUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=full`;
  let value: GmailMessage | 'unreadable';
  try {
    const response = await fetchImpl(getUrl, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) value = 'unreadable';
    else value = (await response.json()) as GmailMessage;
  } catch {
    value = 'unreadable';
  }
  memo?.messages.set(id, value);
  return value;
}

async function firstActivationLink(
  fetchImpl: typeof fetch,
  input: {
    accessToken: string;
    providerHost: string;
    since: Date;
    accountEmail?: string | null;
  },
  ids: readonly string[],
  seen: Set<string>,
  labelList: boolean,
  memo?: GmailReadMemo,
): Promise<string | null | 'unreadable'> {
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const hit = await activationHit(fetchImpl, input.accessToken, id, input, labelList, memo);
    if (hit === 'unreadable') return 'unreadable';
    if (hit === 'older') {
      if (labelList) return null;
      continue;
    }
    if (hit) return hit;
  }
  return null;
}

async function activationHit(
  fetchImpl: typeof fetch,
  accessToken: string,
  id: string,
  input: { providerHost: string; since: Date; accountEmail?: string | null },
  labelList: boolean,
  memo?: GmailReadMemo,
): Promise<string | null | 'older' | 'unreadable'> {
  const message = await loadMessage(fetchImpl, accessToken, id, memo);
  if (message === 'unreadable') return 'unreadable';
  try {
    const age = messageAge(message.internalDate, input.since);
    if (labelList && age !== 'fresh') return age === 'older' ? 'older' : null;
    if (age === 'older') return 'older';
    const from = headerFrom(message.payload, 'from');
    if (!activationSenderTrusted(from, input.providerHost)) return null;
    const account = input.accountEmail?.trim() ?? '';
    if (account.length > 0 && !addressedTo(recipientHeaders(message.payload), account)) return null;
    return extractActivationLink(partBodies(message.payload), input.providerHost);
  } catch {
    return 'unreadable';
  }
}

function messageAge(internalDate: string | undefined, since: Date): 'fresh' | 'older' | 'unknown' {
  if (!internalDate) return 'unknown';
  const millis = Number(internalDate);
  if (!Number.isFinite(millis)) return 'unknown';
  return millis < since.getTime() ? 'older' : 'fresh';
}

function recipientHeaders(part: GmailPart | undefined): string {
  return ['to', 'cc', 'delivered-to', 'x-original-to']
    .map((name) => headerFrom(part, name))
    .join(' ');
}

function headerFrom(part: GmailPart | undefined, name: string): string {
  const header = part?.headers?.find((item) => item.name?.toLowerCase() === name);
  return header?.value ?? '';
}

function partText(part: GmailPart | undefined): string {
  if (!part) return '';
  if (part.mimeType === 'text/plain' && part.body?.data) return decode(part.body.data);
  for (const child of part.parts ?? []) {
    const text = partText(child);
    if (text) return text;
  }
  return '';
}

function partBodies(part: GmailPart | undefined): string {
  if (!part) return '';
  const own =
    part.body?.data && (part.mimeType === 'text/plain' || part.mimeType === 'text/html')
      ? decode(part.body.data)
      : '';
  const nested = (part.parts ?? [])
    .map((child) => partBodies(child))
    .filter((text) => text.length > 0);
  return [own, ...nested].filter((text) => text.length > 0).join('\n');
}

function decode(data: string): string {
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

const NOTE_BODY_MAX = 6_000;

export interface AccountMailNote {
  id: string;
  subject: string;
  body: string;
  internalDateMs: number;
  /** An activation link this run would open. The body is still returned for a later judgment. */
  hasActivationLink: boolean;
}

/**
 * Provider mail in the activation search, including a note with no link.
 * The body is returned to the caller and is not logged. Nothing is sent.
 */
export async function readGmailAccountNotes(input: {
  accessToken: string;
  providerHost: string;
  since: Date;
  accountEmail?: string | null;
  /** Stops after this many message reads. Lists are not counted. */
  maxMessages?: number;
  memo?: GmailReadMemo;
  fetchImpl?: typeof fetch;
}): Promise<AccountMailNote[] | 'unreadable'> {
  const query = activationMailSearch({
    providerHost: input.providerHost,
    since: input.since,
    ...(input.accountEmail ? { accountEmail: input.accountEmail } : {}),
  });
  if (!query) return [];
  const fetchImpl = input.fetchImpl ?? fetch;
  const searched = await messageIds(
    fetchImpl,
    input.accessToken,
    `maxResults=${query.maxResults}&q=${encodeURIComponent(query.q)}`,
    input.memo,
  );
  if (searched === 'unreadable') return 'unreadable';
  const inbox = await messageIds(
    fetchImpl,
    input.accessToken,
    `maxResults=${RECENT_LABEL_MAX}&labelIds=INBOX`,
    input.memo,
  );
  if (inbox === 'unreadable') return 'unreadable';
  const spam = await messageIds(
    fetchImpl,
    input.accessToken,
    `maxResults=${RECENT_LABEL_MAX}&labelIds=SPAM`,
    input.memo,
  );
  const ids = [...searched, ...inbox, ...(spam === 'unreadable' ? [] : spam)];
  const seen = new Set<string>();
  const notes: AccountMailNote[] = [];
  let reads = 0;
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (input.maxMessages !== undefined && reads >= input.maxMessages) break;
    reads += 1;
    const note = await accountNote(
      fetchImpl,
      input.accessToken,
      id,
      input,
      !searched.includes(id),
      input.memo,
    );
    if (note === 'unreadable') return 'unreadable';
    if (note) notes.push(note);
  }
  return notes;
}

async function accountNote(
  fetchImpl: typeof fetch,
  accessToken: string,
  id: string,
  input: { providerHost: string; since: Date; accountEmail?: string | null },
  labelList: boolean,
  memo?: GmailReadMemo,
): Promise<AccountMailNote | null | 'unreadable'> {
  const message = await loadMessage(fetchImpl, accessToken, id, memo);
  if (message === 'unreadable') return 'unreadable';
  try {
    const age = messageAge(message.internalDate, input.since);
    if (labelList && age !== 'fresh') return null;
    if (age === 'older') return null;
    const from = headerFrom(message.payload, 'from');
    if (!activationSenderTrusted(from, input.providerHost)) return null;
    const account = input.accountEmail?.trim() ?? '';
    if (account.length > 0 && !addressedTo(recipientHeaders(message.payload), account)) return null;
    const bodies = partBodies(message.payload);
    const plain = partText(message.payload).trim();
    const body = (plain || bodies.replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, NOTE_BODY_MAX);
    const millis = Number(message.internalDate);
    return {
      id,
      subject: headerFrom(message.payload, 'subject').slice(0, 300),
      body,
      internalDateMs: Number.isFinite(millis) ? millis : 0,
      hasActivationLink: extractActivationLink(bodies, input.providerHost) !== null,
    };
  } catch {
    return 'unreadable';
  }
}
