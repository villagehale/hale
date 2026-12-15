import { previewFakeInboundRefusal } from '~/lib/channel/preview-capture-transport';
import { appBaseUrl } from '~/lib/cron/email-compliance';
import { deploymentOrigin } from '~/lib/cron/kick-drain';
import {
  CALENDAR_EVENTS_SCOPE,
  GMAIL_COMPOSE_SCOPE,
  type WriteScopeEnv,
  googleWriteScopesEnabledFor,
} from './google-write-flag';
import { type OAuthTokens, isPreviewFakeRefreshToken } from './token-vault';

/**
 * Google OAuth for CONNECTORS — a server-side authorization-code flow that adds two
 * things sign-in doesn't need: OFFLINE access (a refresh token, because connectors
 * sync in the background when the user isn't present) and INCREMENTAL authorization
 * for the per-connector scope.
 *
 * {@link CONNECTOR_SCOPES} stay read-only. Calendar writes and Gmail drafts are
 * requested only when this user is armed (VIL-93) — the global flag is exactly
 * `true`, or their Hale user id is on `GOOGLE_WRITE_SCOPES_ALLOWLIST` — and only
 * on the connector they belong to.
 */

export type ConnectorProvider = 'gcal' | 'gmail' | 'gdrive';

/**
 * The connectors a parent can grant. Drive is a stored connector but not a consent
 * connector: `drive.readonly` is restricted and out of the Google verification
 * submission (VIL-556), so no consent URL or grant check can name it.
 */
export type ConsentConnector = Exclude<ConnectorProvider, 'gdrive'>;

export const CONNECTOR_SCOPES: Record<ConsentConnector, readonly string[]> = {
  gcal: ['https://www.googleapis.com/auth/calendar.events.owned.readonly'],
  gmail: ['https://www.googleapis.com/auth/gmail.readonly'],
};

/**
 * Optional, and deliberately NOT a member of {@link CONNECTOR_SCOPES}. Those stay
 * `*.readonly` and are what a connection is required to include. Profile is asked
 * beside them so Hale can confirm a given name; a parent who declines it still
 * connects, and the name question falls open.
 */
export const GOOGLE_PROFILE_SCOPE = 'https://www.googleapis.com/auth/userinfo.profile';

/** The connector provider enum values — the single list the sync poller iterates. */
export const CONNECTOR_PROVIDERS: ConnectorProvider[] = ['gcal', 'gmail', 'gdrive'];

/** Narrow an arbitrary path segment to a connector provider (rejects the other integration_provider values). */
export function isConnectorProvider(value: string): value is ConnectorProvider {
  return value === 'gcal' || value === 'gmail' || value === 'gdrive';
}

/**
 * The scopes this consent screen asks for, not including the optional profile
 * scope. A user who is not armed returns the readonly array itself, so the
 * consent URL is byte-for-byte today's. An armed user appends `calendar.events`
 * or `gmail.compose` to that connector only.
 */
export function requestedConnectorScopes(
  provider: ConsentConnector,
  env: WriteScopeEnv = process.env,
  userId?: string | null,
): readonly string[] {
  const base = CONNECTOR_SCOPES[provider];
  if (!googleWriteScopesEnabledFor(userId, env)) return base;
  if (provider === 'gcal') return [...base, CALENDAR_EVENTS_SCOPE];
  return [...base, GMAIL_COMPOSE_SCOPE];
}

/** Google's consent screen. A parent text never carries this URL. */
export const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

/** WHICH Google project this connector grant belongs to. */
export type OAuthClientSource = 'connector_project' | 'signin_project';

/**
 * The project the connector flow is running on, NAMED rather than inferred (rule #11).
 *
 * 'signin_project' means the connector pair is unset and the flow is riding the
 * GOOGLE_OAUTH_CLIENT_ID project's client. The name is historical and persisted
 * (audit_log.after.oauthClient), so it stays: main has no Google sign-in
 * (auth.config.ts), and under the 2026-11-03 decision (VIL-556, option A) this
 * project IS the connector client submitted for Google verification. Connected
 * parents keep their grants and do not reconnect. Setting the connector pair would
 * send every existing grant's refresh through the other project's client
 * (refreshAccessToken reads clientId() from the env, not from the grant).
 *
 * BOTH halves or neither: an id from one project with a secret from another is a
 * token exchange that fails at Google with nothing in the data saying why, so a
 * half-set pair is the sign-in project, not a third state.
 */
export function connectorClientSource(): OAuthClientSource {
  return process.env.GOOGLE_CONNECTOR_CLIENT_ID && process.env.GOOGLE_CONNECTOR_CLIENT_SECRET
    ? 'connector_project'
    : 'signin_project';
}

function clientId(): string {
  const id =
    connectorClientSource() === 'connector_project'
      ? process.env.GOOGLE_CONNECTOR_CLIENT_ID
      : process.env.GOOGLE_OAUTH_CLIENT_ID;
  if (!id)
    throw new Error(
      'neither GOOGLE_CONNECTOR_CLIENT_ID nor GOOGLE_OAUTH_CLIENT_ID is set — cannot start the connector OAuth flow',
    );
  return id;
}

function clientSecret(): string {
  const secret =
    connectorClientSource() === 'connector_project'
      ? process.env.GOOGLE_CONNECTOR_CLIENT_SECRET
      : process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  if (!secret)
    throw new Error(
      'neither GOOGLE_CONNECTOR_CLIENT_SECRET nor GOOGLE_OAUTH_CLIENT_SECRET is set — cannot exchange the auth code',
    );
  return secret;
}

/**
 * VIL-882. This deployment's own URL (VERCEL_URL) when it is a Preview fake-door deploy
 * (previewFakeInboundRefusal), else null. Never the request's host.
 */
export function previewConnectOrigin(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  return previewFakeInboundRefusal(env) === null ? deploymentOrigin(env) : null;
}

/**
 * The one host a texted connect runs on: its link, the consent door's host check, the
 * redirect_uri and where the callback lands. appBaseUrl(), except on a Preview fake-door
 * deploy, where Google is the fake in google-consent.ts and the host is the deploy's own.
 */
export function connectOrigin(): string {
  return previewConnectOrigin() ?? appBaseUrl();
}

/**
 * The ONE redirect_uri: registered with Google once, and identical in the consent
 * redirect and in the token exchange BY CONSTRUCTION, because both call this.
 *
 * connectOrigin() and never the request's own origin. A redirect_uri computed from
 * whatever host the request arrived on is a different string on a preview deploy,
 * on the *.vercel.app alias and in prod — three strings where Google has one
 * registered, and the flow fails at Google with a message no log of ours carries.
 * The connect route refuses off-host rather than minting that URL (`wrong_host`).
 */
export function connectorRedirectUri(): string {
  return `${connectOrigin()}/api/integrations/callback`;
}

/** The Google consent URL for connecting one connector. `state` is the CSRF/binding token. */
export function buildGoogleAuthUrl(opts: {
  provider: ConsentConnector;
  state: string;
  redirectUri: string;
  /** The connecting Hale user. Omitted, the allowlist cannot arm this URL. */
  userId?: string | null;
}): string {
  const params = new URLSearchParams({
    client_id: clientId(),
    redirect_uri: opts.redirectUri,
    response_type: 'code',
    scope: [
      ...requestedConnectorScopes(opts.provider, process.env, opts.userId),
      GOOGLE_PROFILE_SCOPE,
    ].join(' '),
    access_type: 'offline', // issue a refresh token for background sync
    prompt: 'consent', // force re-consent so the refresh token is (re)issued
    // Deliberately NOT include_granted_scopes: each connector's grant must be scoped
    // to ITSELF (rule #1). Unioning scopes across connectors means a gcal token would
    // still carry gmail.readonly, so disconnecting Gmail wouldn't kill Hale's ability
    // to read Gmail via the surviving gcal token. Self-scoped grants die with their
    // own disconnect.
    state: opts.state,
  });
  return `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`;
}

/**
 * VIL-721. The connectors the one texted link asks Google for, in one consent.
 *
 * WHY ONE CONSENT IS STILL RULE #1. buildGoogleAuthUrl keeps each connector's grant
 * self-scoped so that "disconnecting Gmail" could never leave Gmail readable through
 * a calendar token. Since VIL-156 that guarantee lives in the disconnect itself:
 * Google revokes per project, so every disconnect path ends EVERY Google connector of
 * that parent and revokes its tokens (google-disconnect.ts, store.ts
 * endGoogleConnections). A token that carries both read scopes therefore leaves Hale
 * nothing a disconnect does not end, while the parent meets Google's unverified-app
 * screen once instead of twice. The bundle asks for the two read scopes and no write
 * scope, whoever the user is, and still never sets include_granted_scopes.
 */
export const GOOGLE_BUNDLE_CONNECTORS = [
  'gmail',
  'gcal',
] as const satisfies readonly ConsentConnector[];

/** The one-link consent's scopes: the two connectors' read scopes, and nothing else. */
export function requestedBundleScopes(): readonly string[] {
  return GOOGLE_BUNDLE_CONNECTORS.flatMap((provider) => CONNECTOR_SCOPES[provider]);
}

/** The Google consent URL for the one link. Same parameters as one connector's. */
export function buildGoogleBundleAuthUrl(opts: { state: string; redirectUri: string }): string {
  const params = new URLSearchParams({
    client_id: clientId(),
    redirect_uri: opts.redirectUri,
    response_type: 'code',
    scope: [...requestedBundleScopes(), GOOGLE_PROFILE_SCOPE].join(' '),
    access_type: 'offline',
    prompt: 'consent',
    // Still NOT include_granted_scopes: the token carries what THIS consent asked for.
    state: opts.state,
  });
  return `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`;
}

/**
 * VIL-721. What one bundle grant covers. Granular consent lets the parent untick a box:
 * a connector is granted only when every scope it needs is in the token. Anything
 * outside what the consent asked for is `unexpected`, and the caller stores nothing.
 */
export function splitBundleGrant(scopes: readonly string[]): {
  granted: ConsentConnector[];
  missing: string[];
  unexpected: string[];
} {
  const allowed = new Set<string>([...requestedBundleScopes(), GOOGLE_PROFILE_SCOPE]);
  const granted = GOOGLE_BUNDLE_CONNECTORS.filter((provider) =>
    CONNECTOR_SCOPES[provider].every((scope) => scopes.includes(scope)),
  );
  const missing = GOOGLE_BUNDLE_CONNECTORS.flatMap((provider) =>
    CONNECTOR_SCOPES[provider].filter((scope) => !scopes.includes(scope)),
  );
  const unexpected = scopes.filter((scope) => !allowed.has(scope));
  return { granted, missing, unexpected };
}

/** Minimal fetch shape so the token exchange is injectable/mockable in tests. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

interface GoogleTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
}

/** Exchange the authorization code for tokens. Throws (never returns partial) on a non-ok response. */
export async function exchangeCodeForTokens(
  opts: { code: string; redirectUri: string },
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
): Promise<OAuthTokens> {
  const res = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: opts.code,
      client_id: clientId(),
      client_secret: clientSecret(),
      redirect_uri: opts.redirectUri,
      grant_type: 'authorization_code',
    }).toString(),
  });
  if (!res.ok) {
    throw new Error(`google token exchange failed: ${res.status}`);
  }
  const data = (await res.json()) as GoogleTokenResponse;
  return mapTokenResponse(data);
}

/**
 * Refresh an expired access token with the stored refresh token. Google's refresh
 * response does NOT echo the refresh_token, so the caller keeps the existing one
 * (mapTokenResponse only sets refreshToken when present). Throws on a non-ok
 * response (e.g. the user revoked access) rather than returning a partial token.
 */
export async function refreshAccessToken(
  refreshToken: string,
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
): Promise<OAuthTokens> {
  if (isPreviewFakeRefreshToken(refreshToken)) {
    throw new Error('google token refresh refused: preview fake grant');
  }
  const res = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      refresh_token: refreshToken,
      client_id: clientId(),
      client_secret: clientSecret(),
      grant_type: 'refresh_token',
    }).toString(),
  });
  if (!res.ok) {
    throw new Error(`google token refresh failed: ${res.status}`);
  }
  const data = (await res.json()) as GoogleTokenResponse;
  return mapTokenResponse(data);
}

function mapTokenResponse(data: GoogleTokenResponse): OAuthTokens {
  return {
    accessToken: data.access_token,
    ...(data.refresh_token && { refreshToken: data.refresh_token }),
    ...(data.expires_in && { expiresAt: Date.now() + data.expires_in * 1000 }),
    ...(data.scope && { scope: data.scope }),
    ...(data.token_type && { tokenType: data.token_type }),
  };
}
