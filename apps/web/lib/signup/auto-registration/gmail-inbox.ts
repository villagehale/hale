import { type Database, schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { integrationAccessToken } from '~/lib/integrations/gmail-draft-service';

import { readGmailVerification } from './verify-gmail';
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
  if (!row) return { secret: null, reason: 'not_connected' };
  if (!gmailReadAllowed(row.scopes)) return { secret: null, reason: 'unreadable' };
  const accessToken = await integrationAccessToken(database, row.id);
  if (!accessToken) return { secret: null, reason: 'unreadable' };
  const read = await readGmailVerification({
    accessToken,
    providerHost: input.providerHost,
    since: new Date(input.now.getTime() - RECENT_MS),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });
  if (!read.ok) return { secret: null, reason: read.reason === 'none' ? 'none' : 'unreadable' };
  return { secret: read.found.value, reason: 'read' };
}
