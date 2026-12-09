import { type Database, schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { integrationAccessToken } from '~/lib/integrations/gmail-draft-service';

import { type AccountApprovalKind, defaultApprovalJudge } from './account-approval';
import type { ActivationLinkRead } from './activation-link';
import { pendingApprovalEnabled } from './flag';
import {
  type AccountMailNote,
  readGmailAccountNotes,
  readGmailActivationLink,
  readGmailVerification,
} from './verify-gmail';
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
const noteJudgments = new Map<string, AccountApprovalKind | 'miss'>();

/**
 * A link is returned before any judgment, so a town whose mail has an activation
 * link never waits on the model. The flag off never reads a note.
 */
export async function resolveActivationRead(
  link: { ok: true; link: string } | { ok: false; reason: 'none' | 'unreadable' },
  loadNote: () => Promise<AccountMailNote | null>,
  judge: (note: AccountMailNote) => Promise<AccountApprovalKind | null>,
  flagOn: boolean,
): Promise<ActivationLinkRead> {
  if (link.ok) return { status: 'link', url: link.link };
  if (link.reason !== 'none') return { status: 'unavailable' };
  if (!flagOn) return { status: 'none' };
  const note = await loadNote();
  if (!note || note.hasActivationLink) return { status: 'none' };
  let kind: AccountApprovalKind | null;
  try {
    kind = await judge(note);
  } catch {
    kind = null;
  }
  if (kind === 'pending_approval' || kind === 'approved') return { status: 'pending_approval' };
  return { status: 'none' };
}

async function cachedKind(
  id: string,
  judge: () => Promise<AccountApprovalKind | null>,
): Promise<AccountApprovalKind | null> {
  const hit = noteJudgments.get(id);
  if (hit === 'miss') return null;
  if (hit) return hit;
  const kind = await judge().catch(() => null);
  noteJudgments.set(id, kind ?? 'miss');
  if (noteJudgments.size > 100) {
    const first = noteJudgments.keys().next().value;
    if (first) noteJudgments.delete(first);
  }
  return kind;
}

export async function probeFamilyActivationLink(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    providerHost: string;
    now: Date;
    accountEmail?: string | null;
    fetchImpl?: typeof fetch;
    judge?: (note: { subject: string; body: string }) => Promise<AccountApprovalKind | null>;
  },
): Promise<ActivationLinkRead> {
  const connection = await gmailConnection(database, input);
  if (!connection.ok) return { status: 'unavailable' };
  const since = new Date(input.now.getTime() - RECENT_MS);
  const read = await readGmailActivationLink({
    accessToken: connection.accessToken,
    providerHost: input.providerHost,
    since,
    ...(input.accountEmail ? { accountEmail: input.accountEmail } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });
  if (!read.ok && read.reason !== 'none') return { status: 'unavailable' };
  const flagOn = pendingApprovalEnabled();
  return resolveActivationRead(
    read.ok ? { ok: true, link: read.link } : { ok: false, reason: 'none' },
    async () => {
      const notes = await readGmailAccountNotes({
        accessToken: connection.accessToken,
        providerHost: input.providerHost,
        since,
        ...(input.accountEmail ? { accountEmail: input.accountEmail } : {}),
        ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      });
      if (notes === 'unreadable') return null;
      return notes.find((note) => !note.hasActivationLink) ?? null;
    },
    (note) => cachedKind(note.id, () => (input.judge ?? defaultApprovalJudge)(note)),
    flagOn,
  );
}

/** Notes since `since` for a parked signup. A missing mailbox is an empty list, not a throw. */
export async function readFamilyAccountNotes(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    providerHost: string;
    since: Date;
    accountEmail?: string | null;
    fetchImpl?: typeof fetch;
  },
): Promise<AccountMailNote[]> {
  const connection = await gmailConnection(database, input);
  if (!connection.ok) return [];
  const notes = await readGmailAccountNotes({
    accessToken: connection.accessToken,
    providerHost: input.providerHost,
    since: input.since,
    ...(input.accountEmail ? { accountEmail: input.accountEmail } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });
  return notes === 'unreadable' ? [] : notes;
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
