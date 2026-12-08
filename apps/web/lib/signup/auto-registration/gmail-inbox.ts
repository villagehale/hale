import { type Database, schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { integrationAccessToken } from '~/lib/integrations/gmail-draft-service';

import type { ActivationLinkRead } from './activation-link';
import { readGmailActivationLink, readGmailVerification } from './verify-gmail';
import { gmailReadAllowed } from './verify-mail';

const RECENT_MS = 15 * 60 * 1000;

export type GmailVerification =
  | { secret: string; reason: 'read' }
  | { secret: null; reason: 'not_connected' | 'unreadable' | 'none' };

/**
 * One recent message from the provider, read with the Gmail connection the
 * parent already granted. gmail.readonly can read a message. This does not
 * send mail and does not ask for a new scope.
 */
export async function readFamilyGmailVerification(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    providerHost: string;
    now: Date;
    fetchImpl?: typeof fetch;
  },
): Promise<GmailVerification> {
  const connection = await gmailConnection(database, input);
  if (!connection.ok) return { secret: null, reason: connection.reason };
  const read = await readGmailVerification({
    accessToken: connection.accessToken,
    providerHost: input.providerHost,
    since: new Date(input.now.getTime() - RECENT_MS),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });
  if (!read.ok) return { secret: null, reason: read.reason === 'none' ? 'none' : 'unreadable' };
  return { secret: read.found.value, reason: 'read' };
}

/**
 * One look for an activation link in the same mailbox the code reader uses.
 * A miss is `none` so the caller can poll. A missing connection is `unavailable`
 * and the caller stops. The link is returned to the caller and is not logged.
 */
export async function probeFamilyActivationLink(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    providerHost: string;
    now: Date;
    accountEmail?: string | null;
    fetchImpl?: typeof fetch;
  },
): Promise<ActivationLinkRead> {
  const connection = await gmailConnection(database, input);
  if (!connection.ok) return { status: 'unavailable' };
  const read = await readGmailActivationLink({
    accessToken: connection.accessToken,
    providerHost: input.providerHost,
    since: new Date(input.now.getTime() - RECENT_MS),
    ...(input.accountEmail ? { accountEmail: input.accountEmail } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });
  if (!read.ok) return read.reason === 'none' ? { status: 'none' } : { status: 'unavailable' };
  return { status: 'link', url: read.link };
}

async function gmailConnection(
  database: Database,
  input: { familyId: string; parentUserId: string },
): Promise<
  { ok: true; accessToken: string } | { ok: false; reason: 'not_connected' | 'unreadable' }
> {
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
  if (!row) return { ok: false, reason: 'not_connected' };
  if (!gmailReadAllowed(row.scopes)) return { ok: false, reason: 'unreadable' };
  const accessToken = await integrationAccessToken(database, row.id);
  if (!accessToken) return { ok: false, reason: 'unreadable' };
  return { ok: true, accessToken };
}
