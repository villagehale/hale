import { type Database, schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { integrationAccessToken } from '~/lib/integrations/gmail-draft-service';
import { gmailReadAllowed, verificationSearch } from '../auto-registration/verify-mail';
import { signupProviderHost } from '../consent';
import { sameProviderSite } from './page-read';

/**
 * One confirmation from the provider's own domain, for this handoff. The body is not
 * logged. A sender on another site is dropped before the model sees it.
 */

export type PaymentMailFetch =
  | { status: 'none' }
  | { status: 'not_connected' }
  | { status: 'unreadable' }
  | { status: 'other_sender'; messageId: string }
  | { status: 'message'; messageId: string; fromDomain: string; subject: string; excerpt: string };

const MAX_EXCERPT = 1500;

export async function readPaymentMail(
  database: Database,
  input: { familyId: string; parentUserId: string; providerHost: string; since: Date },
  fetchImpl: typeof fetch = fetch,
): Promise<PaymentMailFetch> {
  const rows = await database
    .select({ id: schema.integrations.id, scopes: schema.integrations.scopes })
    .from(schema.integrations)
    .where(
      and(
        eq(schema.integrations.familyId, input.familyId),
        eq(schema.integrations.userId, input.parentUserId),
        eq(schema.integrations.provider, 'gmail'),
        eq(schema.integrations.status, 'active'),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row) return { status: 'not_connected' };
  if (!gmailReadAllowed(row.scopes)) return { status: 'unreadable' };
  const accessToken = await integrationAccessToken(database, row.id);
  if (!accessToken) return { status: 'unreadable' };

  const query = verificationSearch({ providerHost: input.providerHost, since: input.since });
  const listUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=1&q=${encodeURIComponent(query.q)}`;
  let listed: { messages?: Array<{ id?: string }> };
  try {
    const response = await fetchImpl(listUrl, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) return { status: 'unreadable' };
    listed = (await response.json()) as { messages?: Array<{ id?: string }> };
  } catch {
    return { status: 'unreadable' };
  }
  const id = listed.messages?.[0]?.id;
  if (!id) return { status: 'none' };

  try {
    const response = await fetchImpl(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=full`,
      { headers: { authorization: `Bearer ${accessToken}` } },
    );
    if (!response.ok) return { status: 'unreadable' };
    const message = (await response.json()) as { payload?: GmailPart };
    const from = headerOf(message.payload, 'from');
    const domain = senderDomain(from);
    if (!domain || !sameProviderSite(domain, signupProviderHost(input.providerHost))) {
      return { status: 'other_sender', messageId: id };
    }
    return {
      status: 'message',
      messageId: id,
      fromDomain: domain,
      subject: headerOf(message.payload, 'subject').slice(0, 180),
      excerpt: partText(message.payload).slice(0, MAX_EXCERPT),
    };
  } catch {
    return { status: 'unreadable' };
  }
}

interface GmailPart {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailPart[];
  headers?: Array<{ name?: string; value?: string }>;
}

function headerOf(part: GmailPart | undefined, name: string): string {
  const found = part?.headers?.find((header) => header.name?.toLowerCase() === name);
  return found?.value ?? '';
}

function senderDomain(from: string): string | null {
  const at = from.lastIndexOf('@');
  if (at < 0) return null;
  const rest = from.slice(at + 1).toLowerCase();
  const end = rest.indexOf('>');
  const host = (end >= 0 ? rest.slice(0, end) : rest).trim();
  return host.length > 0 ? host : null;
}

function partText(part: GmailPart | undefined): string {
  if (!part) return '';
  if (part.mimeType === 'text/plain' && part.body?.data) return decode(part.body.data);
  const nested = (part.parts ?? [])
    .map((child) => partText(child))
    .filter((text) => text.length > 0);
  if (nested.length > 0) return nested.join('\n');
  if (part.body?.data && part.mimeType !== 'text/html') return decode(part.body.data);
  return '';
}

function decode(data: string): string {
  try {
    const padded = data.replace(/-/g, '+').replace(/_/g, '/');
    return Buffer.from(padded, 'base64').toString('utf8');
  } catch {
    return '';
  }
}
