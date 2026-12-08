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

/**
 * An activation link from the family's mailbox. The body is not returned and
 * is not logged. A typed code is not a link: that read stays {@link readGmailVerification}.
 */
export async function readGmailActivationLink(input: {
  accessToken: string;
  providerHost: string;
  since: Date;
  accountEmail?: string | null;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; link: string } | { ok: false; reason: 'none' | 'unreadable' }> {
  const query = activationMailSearch({
    providerHost: input.providerHost,
    since: input.since,
    ...(input.accountEmail ? { accountEmail: input.accountEmail } : {}),
  });
  if (!query) return { ok: false, reason: 'none' };
  const fetchImpl = input.fetchImpl ?? fetch;
  const listUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${query.maxResults}&q=${encodeURIComponent(query.q)}`;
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
  for (const message of listed.messages ?? []) {
    if (!message.id) continue;
    const hit = await activationHit(fetchImpl, input.accessToken, message.id, input);
    if (hit === 'unreadable') return { ok: false, reason: 'unreadable' };
    if (hit) return { ok: true, link: hit };
  }
  return { ok: false, reason: 'none' };
}

async function activationHit(
  fetchImpl: typeof fetch,
  accessToken: string,
  id: string,
  input: { providerHost: string; accountEmail?: string | null },
): Promise<string | null | 'unreadable'> {
  const getUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=full`;
  try {
    const response = await fetchImpl(getUrl, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) return 'unreadable';
    const message = (await response.json()) as { payload?: GmailPart };
    const from = headerFrom(message.payload, 'from');
    if (!activationSenderTrusted(from, input.providerHost)) return null;
    const account = input.accountEmail?.trim() ?? '';
    if (account.length > 0) {
      const to = `${headerFrom(message.payload, 'to')} ${headerFrom(message.payload, 'delivered-to')}`;
      if (!addressedTo(to, account)) return null;
    }
    return extractActivationLink(partBodies(message.payload), input.providerHost);
  } catch {
    return 'unreadable';
  }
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
