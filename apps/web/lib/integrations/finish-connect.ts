import { type Database, schema } from '@hale/db';
import { deriveStage } from '@hale/types';
import { eq } from 'drizzle-orm';
import { capturePortalEventAfter } from '~/lib/analytics/server-capture';
import { consumeChannelSigninTokenById } from '~/lib/auth/channel-signin';
import {
  type AhaSnapshot,
  failedAha,
  loadConnectedAha,
  mergeAhaSnapshots,
} from '~/lib/channel/connect/aha-read';
import {
  type ConnectedNoticeLabel,
  connectedNoticeLabel,
  defaultConnectedNoticePorts,
  sendConnectorConnectedText,
} from '~/lib/channel/connect/connected-notice';
import { textFreshConnectorLink } from '~/lib/channel/connect/fresh-link';
import type { TextConnectProvider } from '~/lib/channel/connect/text-connect';
import { householdTimezone } from '~/lib/channel/household-timezone';
import { holdGoogleGivenName } from '~/lib/channel/identity/parent-call-name';
import { threadOnboardingV2Enabled } from '~/lib/channel/intake/thread-onboarding-v2';
import { googleAccountBlindIndex } from '~/lib/crypto/blind-index';
import { db } from '~/lib/db';
import { kickGmailBookedBackfill } from '~/lib/integrations/booked-backfill-kick';
import type { ConnectState } from '~/lib/integrations/connect-state';
import { type GoogleConsent, googleConsent } from '~/lib/integrations/google-consent';
import { settleSupersededGoogleRevoke } from '~/lib/integrations/google-disconnect';
import {
  CONNECTOR_SCOPES,
  type ConsentConnector,
  GOOGLE_PROFILE_SCOPE,
  connectorRedirectUri,
  requestedConnectorScopes,
  splitBundleGrant,
} from '~/lib/integrations/google-oauth';
import { readGoogleGivenName } from '~/lib/integrations/google-profile';
import {
  ensurePushWatchAfterConnect,
  googleJsonClient,
} from '~/lib/integrations/google-push-runtime';
import { otherParentHoldsGoogleAccount, saveConnection } from '~/lib/integrations/store';

// The refused-grant scope lists come straight from Google's token response; bound them.
const LOGGED_SCOPES_MAX = 10;

export type Back<R> = (
  status: string,
  surface?: ConnectState['surface'],
  provider?: string,
  extra?: { who?: string; lang?: string; fresh?: string },
) => R;

interface Leg<R> {
  /** Google's authorization code. */
  code: string;
  back: Back<R>;
  /** What the receipt did. The page never waits on it; the parent's own yes does. */
  onReceipt?: (label: ConnectedNoticeLabel) => void;
}

/**
 * Expired, denied, or failed text connect. Mint and text a fresh link for the
 * provider on the link, then say so on the page only when the text actually left.
 */
export async function textConnectFailed<R>(
  back: Back<R>,
  status: 'denied' | 'partial' | 'invalid' | 'error',
  provider: TextConnectProvider,
  who: { familyId: string; userId: string },
): Promise<R> {
  let fresh: string | undefined;
  try {
    const outcome = await textFreshConnectorLink(db(), {
      familyId: who.familyId,
      parentUserId: who.userId,
      provider,
      now: new Date(),
    });
    if (outcome === 'sent') fresh = 'sent';
    console.info(
      { familyId: who.familyId, provider, outcome, status },
      'connector link: fresh link after a failed connect',
    );
  } catch (err) {
    console.error(
      { familyId: who.familyId, code: err instanceof Error ? err.name : 'unknown' },
      'connector link: fresh link after a failed connect threw',
    );
  }
  return back(status, 'text', provider, fresh ? { fresh } : undefined);
}

/** The one link's failed connect: a fresh ONE link, never two, unless the walk is off. */
export async function bundleConnectFailed<R>(
  back: Back<R>,
  status: 'denied' | 'partial' | 'error',
  bound: { familyId: string; userId: string },
): Promise<R> {
  // Turned off while this consent was at Google: a fresh one link would land on a
  // redeem page that no longer opens it, so none is minted. Named, not silent.
  if (!threadOnboardingV2Enabled()) {
    console.info(
      { familyId: bound.familyId, provider: 'google', status, fresh: 'skipped_flag_off' },
      'connector link: no fresh one link - the flag is off',
    );
    return back(status, 'text', 'google');
  }
  let fresh: string | undefined;
  try {
    const outcome = await textFreshConnectorLink(db(), {
      familyId: bound.familyId,
      parentUserId: bound.userId,
      provider: 'google',
      now: new Date(),
    });
    if (outcome === 'sent') fresh = 'sent';
    console.info(
      { familyId: bound.familyId, provider: 'google', outcome, status },
      'connector link: fresh link after a failed connect',
    );
  } catch (err) {
    console.error(
      { familyId: bound.familyId, code: err instanceof Error ? err.name : 'unknown' },
      'connector link: fresh link after a failed connect threw',
    );
  }
  return back(status, 'text', 'google', fresh ? { fresh } : undefined);
}

/**
 * One connector's consent, from the code Google gave to the receipt. Called by the callback,
 * and by the parent's own yes for a consent that waited for it (held-connect.ts).
 */
export async function finishConnector<R>(
  database: Database,
  bound: ConnectState & { provider: ConsentConnector },
  leg: Leg<R> & { textProvider: TextConnectProvider | null; linkSpent: boolean },
  google: GoogleConsent = googleConsent(),
): Promise<R> {
  const { code, back, textProvider } = leg;
  const surface = bound.surface;
  const textFailure = (
    status: 'partial' | 'denied' | 'error',
    provider: TextConnectProvider,
    who: { familyId: string; userId: string },
  ) => textConnectFailed(back, status, provider, who);

  let connectId: string;
  let grantedAccessToken = '';
  try {
    const tokens = await google.exchange(
      { code, redirectUri: connectorRedirectUri() },
      { database, familyId: bound.familyId, userId: bound.userId },
    );
    grantedAccessToken = tokens.accessToken;
    // Granular consent lets the user deselect the scope, and a provider bug could
    // broaden it: the grant must contain EXACTLY what this connector needs and
    // nothing its consent did not ask for — otherwise store nothing (a stored
    // 'active' connection whose token 403s would error-flap forever; a broader
    // one would silently hold power we never asked the parent to consent to).
    const scopes = (tokens.scope ?? '').split(' ').filter(Boolean);
    const expected = CONNECTOR_SCOPES[bound.provider];
    // Allowed is exactly what this connector's consent asked for, from the same
    // function the consent URL is built with, plus the optional profile. Another
    // connector's scope, or a write scope this user was not armed for on this
    // connector, is broader than we asked and is stored nowhere.
    const allowed = new Set<string>([
      ...requestedConnectorScopes(bound.provider, process.env, bound.userId),
      GOOGLE_PROFILE_SCOPE,
    ]);
    const grantedOk =
      expected.every((sc) => scopes.includes(sc)) && scopes.every((sc) => allowed.has(sc));
    if (!grantedOk) {
      // A required box left unticked, with nothing broader than we asked, is
      // partial: nothing is stored, and a text connect still gets a fresh link.
      // A scope outside the allowed set stays denied.
      const missing = expected.filter((sc) => !scopes.includes(sc));
      const unexpected = scopes.filter((sc) => !allowed.has(sc));
      const grantStatus = missing.length > 0 && unexpected.length === 0 ? 'partial' : 'denied';
      console.info(
        {
          familyId: bound.familyId,
          provider: bound.provider,
          grantStatus,
          unexpected: unexpected.slice(0, LOGGED_SCOPES_MAX),
          missing: missing.slice(0, LOGGED_SCOPES_MAX),
        },
        'connector grant: refused - nothing stored',
      );
      if (surface === 'text' && textProvider) {
        return textFailure(grantStatus, textProvider, {
          familyId: bound.familyId,
          userId: bound.userId,
        });
      }
      return back(grantStatus, surface, bound.provider);
    }
    let googleAccountKey: string | undefined;
    if (scopes.includes(GOOGLE_PROFILE_SCOPE) && tokens.accessToken) {
      const sub = await google.accountSub(tokens);
      if (!sub) {
        console.info({ familyId: bound.familyId }, 'google account: identity unread');
      } else {
        const accountKey = googleAccountBlindIndex(sub);
        const held = await otherParentHoldsGoogleAccount(database, {
          familyId: bound.familyId,
          userId: bound.userId,
          accountKey,
        });
        if (held) {
          console.info(
            { familyId: bound.familyId, provider: bound.provider },
            'google account: held by the other parent',
          );
          // Nothing is stored. The page tells them the co-parent opens the link.
          const { who, lang } = await ownLinkWho(database, bound);
          return back('own_link', surface, bound.provider, who ? { who, lang } : undefined);
        }
        googleAccountKey = accountKey;
      }
    }
    const saved = await saveConnection(database, {
      familyId: bound.familyId,
      userId: bound.userId,
      provider: bound.provider,
      scopes,
      tokens,
      googleAccountKey,
    });
    connectId = saved.connectId;
    if (saved.superseded) await settleSupersededGoogleRevoke(database, saved.superseded);
    {
      const connected =
        bound.provider === 'gmail'
          ? 'portal_gmail_connected'
          : bound.provider === 'gcal'
            ? 'portal_calendar_connected'
            : null;
      const familyId = bound.familyId;
      if (connected) {
        capturePortalEventAfter(connected, familyId, surface === 'text' ? 'connected' : 'settings');
      }
    }
    await rememberGoogleGivenName(database, {
      familyId: bound.familyId,
      userId: bound.userId,
      scopes,
      accessToken: tokens.accessToken,
    });
    // Flag off returns before any read. A failure here must not undo a connect
    // that already stored its tokens — the poll still syncs, and the next sweep
    // retries the watch.
    try {
      const watch = await ensurePushWatchAfterConnect(database, {
        familyId: bound.familyId,
        userId: bound.userId,
        provider: bound.provider,
        tokens,
      });
      console.info(
        { familyId: bound.familyId, provider: bound.provider, push: watch.outcome },
        'google push: connect',
      );
    } catch (err) {
      console.info(
        { familyId: bound.familyId, code: err instanceof Error ? err.name : 'unknown' },
        'google push: connect watch failed',
      );
    }
    if (bound.provider === 'gmail' && tokens.accessToken) {
      try {
        const kick = await kickGmailBookedBackfill(database, {
          id: connectId,
          familyId: bound.familyId,
          userId: bound.userId,
          accessToken: tokens.accessToken,
          providerMetadata: {},
        });
        console.info(
          { familyId: bound.familyId, kick: kick.outcome },
          'gmail backfill: connect kick',
        );
      } catch (err) {
        console.info(
          { familyId: bound.familyId, code: err instanceof Error ? err.name : 'unknown' },
          'gmail backfill: connect kick failed',
        );
      }
    }
  } catch {
    if (surface === 'text' && textProvider) {
      return textFailure('error', textProvider, {
        familyId: bound.familyId,
        userId: bound.userId,
      });
    }
    return back('error', surface, bound.provider);
  }

  if (bound.channelSigninTokenId && !leg.linkSpent) {
    try {
      const burned = await consumeChannelSigninTokenById(database, {
        tokenId: bound.channelSigninTokenId,
        userId: bound.userId,
      });
      console.info(
        {
          familyId: bound.familyId,
          provider: bound.provider,
          burned: burned.ok ? 'burned' : burned.reason,
        },
        'channel sign-in: token burned after consent',
      );
    } catch (err) {
      console.info(
        { familyId: bound.familyId, code: err instanceof Error ? err.name : 'unknown' },
        'channel sign-in: token burn failed after consent',
      );
    }
  }

  if (textProvider) {
    // Awaited inside the handler on purpose: this runs on the request Google redirected,
    // and `after()` would let the process finish before the one text the parent is
    // standing there waiting for. The receipt never changes what the page says — the
    // connection is already stored — so its outcome is a log line (rule #11).
    const now = new Date();
    const aha = await ahaForTextConnect(database, {
      familyId: bound.familyId,
      provider: textProvider,
      accessToken: grantedAccessToken,
      now,
    });
    const receipt = await sendConnectorConnectedText(
      database,
      {
        familyId: bound.familyId,
        parentUserId: bound.userId,
        provider: textProvider,
        connectId,
        now,
        ...(aha ? { aha } : {}),
      },
      defaultConnectedNoticePorts(),
    );
    console.info(
      { familyId: bound.familyId, provider: textProvider, receipt: connectedNoticeLabel(receipt) },
      'connector connected from a text - the done page is up; this is what the receipt did',
    );
    leg.onReceipt?.(connectedNoticeLabel(receipt));
    return back('ok', 'text', textProvider);
  }

  return back(bound.provider);
}

/**
 * The aha read for a texted connect. Flag off skips Google entirely: the locked
 * receipt does not use the facts. A throw becomes a failed snapshot so the
 * done page still loads and the model is not handed a gap it could fill in.
 */
async function ahaForTextConnect(
  database: Database,
  input: {
    familyId: string;
    provider: 'gcal' | 'gmail';
    accessToken: string;
    now: Date;
  },
): Promise<AhaSnapshot | undefined> {
  let hasTeen = true;
  try {
    hasTeen = await familyHasTeen(database, input.familyId, input.now);
  } catch (err) {
    console.error(
      { familyId: input.familyId, err: err instanceof Error ? err.name : 'unknown' },
      'connector connected: child ages unread, email aha withheld',
    );
  }
  try {
    if (!input.accessToken) {
      console.info(
        { familyId: input.familyId, provider: input.provider },
        'connector connected: aha not read, no access token',
      );
      const bare = failedAha(input.provider);
      return hasTeen && input.provider === 'gmail' ? { ...bare, email: [] } : bare;
    }
    const snapshot = await loadConnectedAha({
      provider: input.provider,
      accessToken: input.accessToken,
      now: input.now,
      timeZone: await householdTimezone(database, input.familyId),
      hasTeen,
      googleFetch: (url, accessToken) =>
        googleJsonClient.request({ method: 'GET', url, accessToken }),
    });
    console.info(
      {
        familyId: input.familyId,
        provider: input.provider,
        read: snapshot.read,
        calendar: snapshot.calendar.length,
        email: snapshot.email.length,
      },
      'connector connected: aha read',
    );
    return snapshot;
  } catch (err) {
    console.error(
      { familyId: input.familyId, err: err instanceof Error ? err.name : 'unknown' },
      'connector connected: aha read threw',
    );
    return failedAha(input.provider);
  }
}

async function familyHasTeen(database: Database, familyId: string, now: Date): Promise<boolean> {
  const rows = await database
    .select({
      familyId: schema.children.familyId,
      dateOfBirth: schema.children.dateOfBirth,
    })
    .from(schema.children)
    .where(eq(schema.children.familyId, familyId));
  return rows.some(
    (row) => row.familyId === familyId && deriveStage(row.dateOfBirth, now) === 'teenager',
  );
}

/**
 * Hold a Google given name when the parent actually granted profile, and name
 * every way that does not happen. Never throws: the connection is already stored,
 * and a profile miss must not turn a successful connect into `connect=error`.
 */
async function rememberGoogleGivenName(
  database: Database,
  input: { familyId: string; userId: string; scopes: string[]; accessToken: string },
): Promise<void> {
  if (!input.scopes.includes(GOOGLE_PROFILE_SCOPE)) {
    console.info({ familyId: input.familyId }, 'google profile: not granted');
    return;
  }
  if (!input.accessToken) {
    console.info({ familyId: input.familyId }, 'google profile: no access token');
    return;
  }
  try {
    const given = await readGoogleGivenName(input.accessToken);
    if (!given) {
      console.info({ familyId: input.familyId }, 'google profile: no usable given name');
      return;
    }
    const held = await holdGoogleGivenName(database, {
      familyId: input.familyId,
      userId: input.userId,
      givenName: given,
    });
    console.info({ familyId: input.familyId, held }, 'google profile: given name hold');
  } catch (err) {
    console.error(
      { familyId: input.familyId, err: err instanceof Error ? err.name : 'unknown' },
      'google profile: hold failed',
    );
  }
}

/** The parent's name and language for the own-link page. A miss is named, never thrown. */
async function ownLinkWho(
  database: Database,
  bound: { familyId: string; userId: string },
): Promise<{ who: string; lang: string }> {
  let who = '';
  let lang = 'en';
  try {
    const [named] = await database
      .select({ name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.id, bound.userId))
      .limit(1);
    const [home] = await database
      .select({ primaryLanguage: schema.families.primaryLanguage })
      .from(schema.families)
      .where(eq(schema.families.id, bound.familyId))
      .limit(1);
    who = named?.name?.trim() ?? '';
    if (home?.primaryLanguage?.toLowerCase().startsWith('fr')) lang = 'fr';
  } catch (err) {
    console.info(
      { familyId: bound.familyId, code: err instanceof Error ? err.name : 'unknown' },
      'google account: own-link name unread',
    );
  }
  return { who, lang };
}

/** The one link's consent for Gmail and the calendar, from Google's code to the receipt. */
export async function finishGoogleBundle<R>(
  database: Database,
  bound: ConnectState & { provider: 'google' },
  leg: Leg<R>,
  google: GoogleConsent = googleConsent(),
): Promise<R> {
  const { back } = leg;
  const freshAfter = (status: 'denied' | 'partial' | 'error') =>
    bundleConnectFailed(back, status, bound);

  const connectIds: string[] = [];
  let granted: ConsentConnector[] = [];
  let grantedAccessToken = '';
  try {
    const tokens = await google.exchange(
      { code: leg.code, redirectUri: connectorRedirectUri() },
      { database, familyId: bound.familyId, userId: bound.userId },
    );
    grantedAccessToken = tokens.accessToken;
    const scopes = (tokens.scope ?? '').split(' ').filter(Boolean);
    const split = splitBundleGrant(scopes);
    if (split.unexpected.length > 0 || split.granted.length === 0) {
      const grantStatus = split.unexpected.length > 0 ? 'denied' : 'partial';
      console.info(
        {
          familyId: bound.familyId,
          provider: 'google',
          grantStatus,
          unexpected: split.unexpected.slice(0, LOGGED_SCOPES_MAX),
          missing: split.missing.slice(0, LOGGED_SCOPES_MAX),
        },
        'connector grant: refused - nothing stored',
      );
      return freshAfter(grantStatus);
    }
    granted = split.granted;
    // Whose Google account this is decides whether it may land here at all, so a grant
    // that cannot say is stored nowhere: one parent's inbox never lands on the other's.
    const profileGranted = scopes.includes(GOOGLE_PROFILE_SCOPE);
    const sub = profileGranted ? await google.accountSub(tokens) : null;
    if (!sub) {
      console.info(
        { familyId: bound.familyId, provider: 'google', profileGranted },
        'google account: identity unread - nothing stored',
      );
      return freshAfter(profileGranted ? 'error' : 'partial');
    }
    const googleAccountKey = googleAccountBlindIndex(sub);
    const held = await otherParentHoldsGoogleAccount(database, {
      familyId: bound.familyId,
      userId: bound.userId,
      accountKey: googleAccountKey,
    });
    if (held) {
      console.info(
        { familyId: bound.familyId, provider: 'google' },
        'google account: held by the other parent',
      );
      const named = await ownLinkWho(database, bound);
      return back(
        'own_link',
        'text',
        'google',
        named.who ? { who: named.who, lang: named.lang } : undefined,
      );
    }
    // One row per granted connector, each holding the token as granted: the row's
    // scopes are the token's scopes, so no row claims less power than its token has.
    for (const provider of granted) {
      const saved = await saveConnection(database, {
        familyId: bound.familyId,
        userId: bound.userId,
        provider,
        scopes,
        tokens,
        googleAccountKey,
      });
      connectIds.push(saved.connectId);
      if (saved.superseded) await settleSupersededGoogleRevoke(database, saved.superseded);
      capturePortalEventAfter(
        provider === 'gmail' ? 'portal_gmail_connected' : 'portal_calendar_connected',
        bound.familyId,
        'connected',
      );
    }
    await rememberGoogleGivenName(database, {
      familyId: bound.familyId,
      userId: bound.userId,
      scopes,
      accessToken: tokens.accessToken,
    });
    for (const provider of granted) {
      try {
        const watch = await ensurePushWatchAfterConnect(database, {
          familyId: bound.familyId,
          userId: bound.userId,
          provider,
          tokens,
        });
        console.info(
          { familyId: bound.familyId, provider, push: watch.outcome },
          'google push: connect',
        );
      } catch (err) {
        console.info(
          { familyId: bound.familyId, code: err instanceof Error ? err.name : 'unknown' },
          'google push: connect watch failed',
        );
      }
    }
    const gmailAt = granted.indexOf('gmail');
    const gmailRow = gmailAt >= 0 ? connectIds[gmailAt] : undefined;
    if (gmailRow && tokens.accessToken) {
      try {
        const kick = await kickGmailBookedBackfill(database, {
          id: gmailRow,
          familyId: bound.familyId,
          userId: bound.userId,
          accessToken: tokens.accessToken,
          providerMetadata: {},
        });
        console.info(
          { familyId: bound.familyId, kick: kick.outcome },
          'gmail backfill: connect kick',
        );
      } catch (err) {
        console.info(
          { familyId: bound.familyId, code: err instanceof Error ? err.name : 'unknown' },
          'gmail backfill: connect kick failed',
        );
      }
    }
  } catch {
    // Rows already written stay: the connection IS stored for what landed, and the
    // receipt names only that. The connector that did not land is in the log line
    // below; the parent can ask for its link in the thread. Nothing is a partial claim.
    if (connectIds.length === 0) return freshAfter('error');
    console.error(
      { familyId: bound.familyId, stored: connectIds.length },
      'google bundle: connect threw after a row was stored - receipt still goes',
    );
  }

  // What landed: both (the one-link receipt), or the one box they left ticked.
  const landed = granted.slice(0, connectIds.length);
  const connectId = connectIds[0];
  const now = new Date();
  const snapshots = await Promise.all(
    landed.map(async (provider) => {
      const read = await ahaForTextConnect(database, {
        familyId: bound.familyId,
        provider,
        accessToken: grantedAccessToken,
        now,
      });
      return read ?? failedAha(provider);
    }),
  );
  const receiptFor = landed.length === 2 ? 'google' : landed[0];
  if (!connectId || !receiptFor) return freshAfter('error');
  const aha = landed.length === 2 ? mergeAhaSnapshots(snapshots) : snapshots[0];
  const receipt = await sendConnectorConnectedText(
    database,
    {
      familyId: bound.familyId,
      parentUserId: bound.userId,
      provider: receiptFor,
      connectId,
      now,
      fromBundle: true,
      ...(aha ? { aha } : {}),
    },
    defaultConnectedNoticePorts(),
  );
  console.info(
    {
      familyId: bound.familyId,
      provider: 'google',
      landed,
      receipt: connectedNoticeLabel(receipt),
    },
    'connector connected from a text - the done page is up; this is what the receipt did',
  );
  leg.onReceipt?.(connectedNoticeLabel(receipt));
  return back('ok', 'text', receiptFor);
}
