import { type VerificationHit, readVerification, verificationSearch } from './verify-mail';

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

function decode(data: string): string {
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}
