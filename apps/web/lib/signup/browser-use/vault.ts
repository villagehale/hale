import { type Database, schema } from '@hale/db';
import { and, eq, inArray, lte } from 'drizzle-orm';
import { z } from 'zod';
import { decryptString, encryptString } from '~/lib/crypto/string-cipher';
import { type OpsPagerOutcome, pageOps } from '~/lib/monitoring/failure-page';
import { signupProviderHostAliases } from '../activenet-host';
import { signupProviderHost } from '../consent';
import { type FetchLike, browserUseApiFromEnv } from './client';

/**
 * Encrypted store for a parent's logged-in provider session (T8).
 *
 * Holds cookies and local storage captured the day before a registration.
 * Never a password: a storage key or cookie named like one is refused at
 * capture. Rows live at most 48 hours. A recapture deletes the remote profile
 * first, or leaves the row so the sweep still owns it. Erasure deletes the
 * remote profile before the row goes. The row is also deleted once the parent
 * is in.
 */
export const PROVIDER_SESSION_TTL_MS = 48 * 60 * 60 * 1000;

const PASSWORDISH = /pass(word|wd)?|pwd|secret/i;

const cookie = z.object({
  name: z.string().min(1).max(4096),
  value: z.string().max(16384),
  domain: z.string().min(1).max(253),
  path: z.string().max(2048).default('/'),
  expires: z.number().default(-1),
  httpOnly: z.boolean().default(false),
  secure: z.boolean().default(true),
  sameSite: z.enum(['Strict', 'Lax', 'None']).default('Lax'),
});

const storageState = z.object({
  cookies: z.array(cookie).max(500),
  origins: z
    .array(
      z.object({
        origin: z.string().url(),
        localStorage: z
          .array(z.object({ name: z.string().max(4096), value: z.string().max(65536) }))
          .max(500),
      }),
    )
    .max(50)
    .default([]),
});

export type ProviderStorageState = z.infer<typeof storageState>;

/** Playwright `storageState()` shape, minus anything that names a password. */
export function parseProviderStorageState(raw: unknown): ProviderStorageState | null {
  const parsed = storageState.safeParse(raw);
  if (!parsed.success) return null;
  const state = parsed.data;
  if (state.cookies.some((item) => PASSWORDISH.test(item.name))) return null;
  if (state.origins.some((origin) => origin.localStorage.some((e) => PASSWORDISH.test(e.name)))) {
    return null;
  }
  if (state.cookies.length === 0 && state.origins.every((o) => o.localStorage.length === 0)) {
    return null;
  }
  return state;
}

export type StoreProviderSessionResult =
  | { ok: true; id: string; expiresAt: Date }
  | { ok: false; reason: 'invalid_state' | 'invalid_host' | 'remote_pending' };

export async function storeProviderSession(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    providerHost: string;
    storageState: unknown;
    capturedAt: Date;
  },
  remote: RemoteProfileDeleter = remoteProfileDeleterFromEnv(),
): Promise<StoreProviderSessionResult> {
  const providerHost = signupProviderHost(input.providerHost);
  if (!providerHost || providerHost.length > 253) return { ok: false, reason: 'invalid_host' };
  const state = parseProviderStorageState(input.storageState);
  if (!state) return { ok: false, reason: 'invalid_state' };
  const expiresAt = new Date(input.capturedAt.getTime() + PROVIDER_SESSION_TTL_MS);
  const ciphertext = encryptString(JSON.stringify(state));
  const existingRows = await database
    .select({
      id: schema.providerSignupSessions.id,
      providerHost: schema.providerSignupSessions.providerHost,
      browserUseProfileId: schema.providerSignupSessions.browserUseProfileId,
    })
    .from(schema.providerSignupSessions)
    .where(
      and(
        eq(schema.providerSignupSessions.familyId, input.familyId),
        inArray(
          schema.providerSignupSessions.providerHost,
          signupProviderHostAliases(input.providerHost),
        ),
      ),
    );
  const existing = existingRows.find((row) => row.providerHost === providerHost) ?? existingRows[0];
  if (existing?.browserUseProfileId) {
    const gone = await remoteProfileGone(remote, existing.browserUseProfileId);
    if (gone !== 'gone') {
      // The old login stays on the row the sweep already owns. The new cookies
      // are not written onto a row that still names that profile.
      console.info(
        { reason: 'remote_pending' },
        'provider session: recapture left the saved login for the sweep',
      );
      return { ok: false, reason: 'remote_pending' };
    }
  }
  if (existing && existing.providerHost !== providerHost) {
    const canonical = existingRows.find((row) => row.providerHost === providerHost);
    if (!canonical) {
      const [rewritten] = await database
        .update(schema.providerSignupSessions)
        .set({
          parentUserId: input.parentUserId,
          providerHost,
          storageStateCiphertext: ciphertext,
          browserUseProfileId: null,
          capturedAt: input.capturedAt,
          expiresAt,
        })
        .where(eq(schema.providerSignupSessions.id, existing.id))
        .returning({ id: schema.providerSignupSessions.id });
      if (!rewritten) throw new Error('provider session rewrite returned no row');
      return { ok: true, id: rewritten.id, expiresAt };
    }
  }
  const [row] = await database
    .insert(schema.providerSignupSessions)
    .values({
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      providerHost,
      storageStateCiphertext: ciphertext,
      capturedAt: input.capturedAt,
      expiresAt,
    })
    .onConflictDoUpdate({
      target: [schema.providerSignupSessions.familyId, schema.providerSignupSessions.providerHost],
      set: {
        parentUserId: input.parentUserId,
        storageStateCiphertext: ciphertext,
        browserUseProfileId: null,
        capturedAt: input.capturedAt,
        expiresAt,
      },
    })
    .returning({ id: schema.providerSignupSessions.id });
  if (!row) throw new Error('provider session upsert returned no row');
  return { ok: true, id: row.id, expiresAt };
}

export interface LoadedProviderSession {
  id: string;
  parentUserId: string;
  capturedAt: Date;
  storageState: ProviderStorageState;
  browserUseProfileId: string | null;
  expiresAt: Date;
}

export type ProviderSessionRead =
  | { status: 'ready'; session: LoadedProviderSession }
  /** The other parent captured it. Nothing was decrypted. */
  | { status: 'other_parent' }
  /** Nothing was captured for this host, or it is past 48 hours. */
  | { status: 'absent' };

/** The session of the parent whose yes this is. No lane acts in another parent's account. */
export async function loadProviderSession(
  database: Database,
  input: { familyId: string; parentUserId: string; providerHost: string; now: Date },
): Promise<ProviderSessionRead> {
  const providerHost = signupProviderHost(input.providerHost);
  const rows = await database
    .select()
    .from(schema.providerSignupSessions)
    .where(
      and(
        eq(schema.providerSignupSessions.familyId, input.familyId),
        inArray(
          schema.providerSignupSessions.providerHost,
          signupProviderHostAliases(input.providerHost),
        ),
      ),
    );
  const row = rows.find((item) => item.providerHost === providerHost) ?? rows[0];
  if (!row || row.expiresAt.getTime() <= input.now.getTime()) return { status: 'absent' };
  if (row.parentUserId !== input.parentUserId) return { status: 'other_parent' };
  const state = parseProviderStorageState(JSON.parse(decryptString(row.storageStateCiphertext)));
  if (!state) return { status: 'absent' };
  return {
    status: 'ready',
    session: {
      id: row.id,
      parentUserId: row.parentUserId,
      capturedAt: row.capturedAt,
      storageState: state,
      browserUseProfileId: row.browserUseProfileId,
      expiresAt: row.expiresAt,
    },
  };
}

/** The capture this run loaded is still the row. A recapture changes both the parent and the time. */
export async function providerSessionStill(
  database: Database,
  input: { sessionRowId: string; parentUserId: string; capturedAt: Date },
): Promise<boolean> {
  const [row] = await database
    .select({ id: schema.providerSignupSessions.id })
    .from(schema.providerSignupSessions)
    .where(captureWhere(input))
    .limit(1);
  return row !== undefined;
}

/**
 * Writes the profile id only onto the capture that was loaded. Returns false
 * when that parent and time are no longer the row, and writes nothing.
 */
export async function recordBrowserUseProfile(
  database: Database,
  input: { sessionRowId: string; profileId: string; parentUserId: string; capturedAt: Date },
): Promise<boolean> {
  const updated = await database
    .update(schema.providerSignupSessions)
    .set({ browserUseProfileId: input.profileId })
    .where(captureWhere(input))
    .returning({ id: schema.providerSignupSessions.id });
  return updated.length > 0;
}

function captureWhere(input: { sessionRowId: string; parentUserId: string; capturedAt: Date }) {
  return and(
    eq(schema.providerSignupSessions.id, input.sessionRowId),
    eq(schema.providerSignupSessions.parentUserId, input.parentUserId),
    eq(schema.providerSignupSessions.capturedAt, input.capturedAt),
  );
}

/**
 * Deletes the remote Browser Use profile, then the row. Required, not optional:
 * a sweep that cannot reach Browser Use passes `not_configured` and the row
 * waits for the next run instead of leaving cookies on the remote profile.
 */
export type RemoteProfileDeleter =
  | { kind: 'api'; deleteProfile: (profileId: string) => Promise<void> }
  | { kind: 'not_configured' };

/** For the delete sweep and a recapture: delete remote profiles when configured, else say so. */
export function remoteProfileDeleterFromEnv(
  env: Record<string, string | undefined> = process.env,
  fetchImpl?: FetchLike,
): RemoteProfileDeleter {
  const configured = browserUseApiFromEnv(env, fetchImpl);
  if (!configured.api) return { kind: 'not_configured' };
  const api = configured.api;
  return { kind: 'api', deleteProfile: (profileId) => api.deleteProfile(profileId) };
}

async function remoteProfileGone(
  remote: RemoteProfileDeleter,
  profileId: string,
): Promise<'gone' | 'unanswered' | 'not_configured'> {
  if (remote.kind === 'not_configured') return 'not_configured';
  try {
    await remote.deleteProfile(profileId);
    return 'gone';
  } catch {
    return 'unanswered';
  }
}

export type PortalLoginScope = { familyId: string } | { parentUserId: string };

export type PortalLoginRelease =
  | { status: 'clear' }
  | { status: 'waiting'; reason: 'unanswered' | 'not_configured' };

/** Families or people an erasure could not free of a Browser Use profile. Named, never folded into erased. */
export interface PortalLoginWait {
  unanswered: number;
  notConfigured: number;
  page: OpsPagerOutcome | 'nothing_to_page' | 'page_failed';
}

export function emptyPortalLoginWait(): PortalLoginWait {
  return { unanswered: 0, notConfigured: 0, page: 'nothing_to_page' };
}

export function notePortalLoginWait(
  wait: PortalLoginWait,
  release: Extract<PortalLoginRelease, { status: 'waiting' }>,
): void {
  if (release.reason === 'unanswered') wait.unanswered += 1;
  else wait.notConfigured += 1;
}

/**
 * Deletes every remote profile in the scope. A family row is left for the
 * cascade. A person's rows go only after every profile is gone, because
 * nothing else deletes them. No profile id does not wait.
 */
export async function releasePortalLogins(
  database: Database,
  scope: PortalLoginScope,
  remote: RemoteProfileDeleter,
): Promise<PortalLoginRelease> {
  const person = 'parentUserId' in scope && !('familyId' in scope);
  const where =
    'familyId' in scope
      ? eq(schema.providerSignupSessions.familyId, scope.familyId)
      : eq(schema.providerSignupSessions.parentUserId, scope.parentUserId);
  const rows = await database
    .select({
      browserUseProfileId: schema.providerSignupSessions.browserUseProfileId,
    })
    .from(schema.providerSignupSessions)
    .where(where);
  const profiles = rows.flatMap((row) =>
    row.browserUseProfileId ? [row.browserUseProfileId] : [],
  );
  if (profiles.length > 0) {
    if (remote.kind === 'not_configured') return { status: 'waiting', reason: 'not_configured' };
    for (const profileId of profiles) {
      if ((await remoteProfileGone(remote, profileId)) !== 'gone') {
        return { status: 'waiting', reason: 'unanswered' };
      }
    }
  }
  if (person && rows.length > 0) {
    await database.delete(schema.providerSignupSessions).where(where);
  }
  return { status: 'clear' };
}

/** One #ops page, no email. `unanswered` wins when both reasons are waiting. */
export async function pagePortalLogins(database: Database, wait: PortalLoginWait): Promise<void> {
  const waiting = wait.unanswered + wait.notConfigured;
  if (waiting === 0) return;
  try {
    wait.page = await pageOps(database, {
      site: 'erasure_portal_login',
      facts: { reason: wait.unanswered > 0 ? 'unanswered' : 'not_configured' },
      count: waiting,
    });
  } catch (error) {
    wait.page = 'page_failed';
    console.error(
      { err: error instanceof Error ? error.name : 'unknown' },
      'portal login: ops page threw',
    );
  }
}

async function dropRow(
  database: Database,
  row: { id: string; browserUseProfileId: string | null },
  remote: RemoteProfileDeleter,
): Promise<'deleted' | 'remote_pending' | 'remote_failed'> {
  if (row.browserUseProfileId) {
    if (remote.kind === 'not_configured') return 'remote_pending';
    try {
      await remote.deleteProfile(row.browserUseProfileId);
    } catch {
      return 'remote_failed';
    }
  }
  await database
    .delete(schema.providerSignupSessions)
    .where(eq(schema.providerSignupSessions.id, row.id));
  return 'deleted';
}

/**
 * Another offer for this family and host still has to use the saved login.
 * A confirmed signup leaves the row until the last of those is done. The
 * offer that just finished is already completed or handed back, so it does
 * not count, and the sweep still owns the row while a sibling does.
 */
export async function portalLoginStillNeeded(
  database: Database,
  input: { familyId: string; providerHost: string },
): Promise<boolean> {
  const [row] = await database
    .select({ id: schema.authorizedSignupOffers.id })
    .from(schema.authorizedSignupOffers)
    .where(
      and(
        eq(schema.authorizedSignupOffers.familyId, input.familyId),
        inArray(
          schema.authorizedSignupOffers.providerHost,
          signupProviderHostAliases(input.providerHost),
        ),
        inArray(schema.authorizedSignupOffers.status, ['pending', 'planned', 'submitting']),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Deletes the remote profile, then the row. Called when a signup is confirmed
 * and by the verified-confirmation path once the provider page was read.
 * A 404 counts as already gone. Callers skip it while {@link portalLoginStillNeeded}.
 */
export async function deleteProviderSession(
  database: Database,
  input: { familyId: string; providerHost: string },
  remote: RemoteProfileDeleter,
): Promise<'deleted' | 'not_found' | 'remote_pending' | 'remote_failed'> {
  const [row] = await database
    .select({
      id: schema.providerSignupSessions.id,
      browserUseProfileId: schema.providerSignupSessions.browserUseProfileId,
    })
    .from(schema.providerSignupSessions)
    .where(
      and(
        eq(schema.providerSignupSessions.familyId, input.familyId),
        inArray(
          schema.providerSignupSessions.providerHost,
          signupProviderHostAliases(input.providerHost),
        ),
      ),
    )
    .limit(1);
  if (!row) return 'not_found';
  return dropRow(database, row, remote);
}

export interface ProviderSessionSweep {
  deleted: number;
  remotePending: number;
  remoteFailed: number;
}

/** Hourly: every row past its 48-hour stamp. Counts only, never a host or family. */
export async function sweepExpiredProviderSessions(
  database: Database,
  now: Date,
  remote: RemoteProfileDeleter,
): Promise<ProviderSessionSweep> {
  const rows = await database
    .select({
      id: schema.providerSignupSessions.id,
      browserUseProfileId: schema.providerSignupSessions.browserUseProfileId,
    })
    .from(schema.providerSignupSessions)
    .where(lte(schema.providerSignupSessions.expiresAt, now));
  const sweep: ProviderSessionSweep = { deleted: 0, remotePending: 0, remoteFailed: 0 };
  for (const row of rows) {
    const result = await dropRow(database, row, remote);
    if (result === 'deleted') sweep.deleted += 1;
    else if (result === 'remote_pending') sweep.remotePending += 1;
    else sweep.remoteFailed += 1;
  }
  return sweep;
}
