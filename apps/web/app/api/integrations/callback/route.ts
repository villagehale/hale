import type { Database } from '@hale/db';
import { type NextRequest, NextResponse } from 'next/server';
import { auth } from '~/auth';
import { consumeChannelSigninTokenById } from '~/lib/auth/channel-signin';
import { connectLinkFamilyEnabled } from '~/lib/auth/connect-link-family';
import {
  type TextConnectProvider,
  asTextConnectProvider,
} from '~/lib/channel/connect/text-connect';
import { db } from '~/lib/db';
import { resolveFamilyForUser, resolveUserIdForUser } from '~/lib/family';
import { spendConfirmedConnectLink } from '~/lib/integrations/adopt-signin-token';
import { type ConnectState, verifyConnectState } from '~/lib/integrations/connect-state';
import {
  type Back,
  bundleConnectFailed,
  finishConnector,
  finishGoogleBundle,
  textConnectFailed,
} from '~/lib/integrations/finish-connect';
import { googleCallbackKind } from '~/lib/integrations/google-callback-kind';
import { textGoogleConnectUnavailable } from '~/lib/integrations/google-connect-unavailable';
import { connectOrigin } from '~/lib/integrations/google-oauth';
import { type HeldConsent, holdConnect } from '~/lib/integrations/held-connect';

// Node runtime: node:crypto (state verify), fetch (token exchange), Drizzle.
export const runtime = 'nodejs';

/**
 * GET /api/integrations/callback — Google's redirect back after consent. The
 * provider-agnostic single callback: the signed `state` carries which
 * family+user+provider this is for, so there's no per-provider callback path and
 * nothing to trust from the query except the signature.
 *
 * The signature stops forgery/cross-family FORGING but NOT consent-fixation: a
 * signed state binds to the user who MINTED it, and without a second check the
 * browser COMPLETING consent needn't be that user — an attacker could mint a state
 * for their own family and phish a victim into granting THEIR Google account, whose
 * tokens would then land under the attacker's family (rule #1). So we bind the
 * completer to the minter before storing anything:
 *   - web and text: require an authed session whose user == the bound user. The texted
 *     link's redeem page signs that session in before the consent starts, so the two
 *     surfaces are held to exactly the same check.
 *   - mobile: rejected outright — the native mint route (and the single-use-nonce
 *     binding that made mobile consent bindable) was retired with the Expo app
 *     (VIL-318), so a mobile-surface state can only be stale or replayed.
 *
 * WHERE IT LANDS is the surface's, not the query's: a parent who started in a text
 * thread ends on a page they can close plus one text back (no portal in the path), and a
 * parent who started in Settings goes back to Settings. Failures redirect with a status
 * flag — never a raw error (no token/secret leak).
 */
export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  // The same one host the consent was minted against (google-oauth connectorRedirectUri),
  // never the request's origin: Google returns to the registered redirect_uri, so the
  // only host that can legitimately be here is this one, and reading it from the request
  // would only let a proxy or an alias decide where the parent lands next.
  const origin = connectOrigin();
  // Before the state is verified we can't know the surface — web is the safe
  // default (an unverifiable state never reached another flow anyway).
  const back = (
    status: string,
    surface?: ConnectState['surface'],
    provider?: string,
    extra?: { who?: string; lang?: string; fresh?: string },
  ) => {
    if (surface === 'text') {
      const query = new URLSearchParams({ provider: provider ?? '', status });
      if (extra?.who) query.set('who', extra.who);
      if (extra?.lang) query.set('lang', extra.lang);
      if (extra?.fresh) query.set('fresh', extra.fresh);
      return NextResponse.redirect(`${origin}/connected?${query.toString()}`);
    }
    if (surface === 'mobile') {
      return NextResponse.redirect(`${origin}/connected?status=${status}`);
    }
    return NextResponse.redirect(`${origin}/settings?connect=${status}`);
  };

  const textFailure = (
    status: 'denied' | 'invalid',
    provider: TextConnectProvider,
    who: { familyId: string; userId: string },
  ) => textConnectFailed(back, status, provider, who);

  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  // Google echoes the state even on a denial, so a denial that CAN be read still
  // answers on the surface its consent started from. One that cannot is the web dead
  // end, and keeps the word it has always had.
  // VIL-556, lit: access_denied is that denial. Any other Google error is not the
  // parent saying no.
  const oauthError = url.searchParams.get('error');
  const kind = googleCallbackKind({ error: oauthError, code });
  const declined = kind === 'declined';
  if (!state) return back(kind === 'unavailable' ? 'error' : 'denied');

  let bound: ReturnType<typeof verifyConnectState>;
  try {
    bound = verifyConnectState(state);
  } catch {
    return back(kind === 'unavailable' ? 'error' : declined ? 'denied' : 'invalid');
  }

  // Bind the completing party to the state's minter (consent-fixation guard, rule #1).
  if (bound.surface === 'mobile') {
    // The mobile mint (and its single-use-nonce binding) was retired with the Expo
    // app (VIL-318): nothing mints a mobile state any more, so one arriving here is
    // stale or replayed — fail closed rather than complete an unbindable consent.
    return back('invalid', 'mobile');
  }
  // VIL-721. The one link: one consent for Gmail and the calendar together. Its own
  // path end to end, so the single-connector path below is the code it was.
  if (bound.provider === 'google') {
    return completeGoogleBundle(
      { ...bound, provider: 'google' },
      { code, declined, kind, error: oauthError, back },
    );
  }
  // A text surface names a provider Hale has a receipt for, or this deployment did not
  // mint it: fail closed rather than complete a connect whose promised text is a blank.
  const textProvider = bound.surface === 'text' ? asTextConnectProvider(bound.provider) : null;
  if (bound.surface === 'text' && !textProvider) return back('invalid');
  const surface = bound.surface;

  // The Drive consent door is closed, but a Drive state signed before the deploy still
  // verifies for its TTL: refuse it before the code is exchanged, so Google issues no
  // token and nothing is stored.
  if (bound.provider === 'gdrive') {
    console.info(
      { familyId: bound.familyId, provider: bound.provider, outcome: 'connector_not_offered' },
      'connector consent: no consent door for this connector - nothing exchanged, nothing stored',
    );
    return back('denied', surface, bound.provider);
  }

  // Who completes this and for which link, before anything is spent or sent, as the one
  // link's path does below.
  const ownLinkOnly = textProvider !== null && connectLinkFamilyEnabled();
  if (ownLinkOnly && !(await spendConfirmedConnectLink(db(), bound, await completerUserId(db())))) {
    return back('invalid', surface, bound.provider);
  }

  if (kind === 'unavailable') {
    const told = await textGoogleConnectUnavailable(
      db(),
      { familyId: bound.familyId, userId: bound.userId },
      { error: oauthError },
    );
    console.info(
      { familyId: bound.familyId, provider: bound.provider, outcome: told },
      'connector consent: google connect unavailable',
    );
    return back('error', surface, bound.provider);
  }

  if (declined) {
    if (surface === 'text' && textProvider) {
      return textFailure('denied', textProvider, {
        familyId: bound.familyId,
        userId: bound.userId,
      });
    }
    return back('denied', surface, bound.provider);
  }
  // proceed is the only kind left, and it always carries a code. A missing one
  // is the same dead end a decline has always been.
  if (!code) return back('denied', surface, bound.provider);

  const database = db();
  if (textProvider && ownLinkOnly) {
    return holdForTheirWord(database, { ...bound, provider: textProvider }, code, back);
  }
  const session = await auth();
  const externalAuthId = session?.user?.id;
  const sessionUserId = externalAuthId
    ? await resolveUserIdForUser(externalAuthId, database)
    : null;
  if (!sessionUserId || sessionUserId !== bound.userId) {
    if (surface === 'text' && textProvider) {
      return textFailure('invalid', textProvider, {
        familyId: bound.familyId,
        userId: bound.userId,
      });
    }
    return back('invalid', surface, bound.provider);
  }

  return finishConnector(
    database,
    { ...bound, provider: bound.provider },
    { code, back, textProvider, linkSpent: false },
  );
}

/** The signed-in parent completing this consent, by users.id. */
async function completerUserId(database: Database): Promise<string | null> {
  const externalAuthId = (await auth())?.user?.id;
  return externalAuthId ? resolveUserIdForUser(externalAuthId, database) : null;
}

/**
 * CONNECT_LINK_FAMILY_ENABLED: nothing is exchanged here. The consent waits for the parent's
 * own word in their 1:1 thread (held-connect.ts).
 */
async function holdForTheirWord(
  database: Database,
  bound: HeldConsent,
  code: string,
  back: Back<NextResponse>,
): Promise<NextResponse> {
  const held = await holdConnect(database, bound, code);
  return back(held === 'asked' ? 'confirm' : 'error', 'text', bound.provider);
}

/**
 * VIL-721 · the one texted link's return leg: ONE Google consent that asked for Gmail
 * and the calendar together (api/integrations/google/connect).
 *
 * The same guards as one connector's, in the same order: a text surface only (the
 * bundle exists for a texted link and nowhere else), the completer bound to the
 * minter (consent fixation, rule #1), a grant that holds nothing the consent did not
 * ask for (anything broader is stored nowhere), the other parent's Google account
 * refused. Granular consent lets the parent untick a box: each connector whose scopes
 * all arrived is stored as itself, the other is not, and the receipt names only what
 * landed. Neither box ticked is `partial`, and a fresh ONE link goes out, never two.
 *
 * One token, one row per granted connector, one burn of the texted link, one aha read
 * per source merged into one snapshot, and ONE receipt. Every way this ends is named in
 * a log line and on the done page (rule #11).
 */
async function completeGoogleBundle(
  bound: ConnectState & { provider: 'google' },
  leg: {
    code: string | null;
    declined: boolean;
    kind: 'proceed' | 'declined' | 'unavailable';
    error: string | null;
    back: Back<NextResponse>;
  },
): Promise<NextResponse> {
  const { back } = leg;
  if (bound.surface !== 'text') {
    console.info(
      { familyId: bound.familyId, outcome: 'bundle_off_text' },
      'google bundle: not from a text - nothing exchanged, nothing stored',
    );
    return back('invalid', bound.surface, 'google');
  }
  // Who completes this, before anything is spent or sent: a state in someone else's hands
  // earns no exchange and no text to the parent it names.
  const database = db();
  if (connectLinkFamilyEnabled()) {
    if (!(await spendConfirmedConnectLink(database, bound, await completerUserId(database)))) {
      return back('invalid', 'text', 'google');
    }
  } else {
    const session = await auth();
    const externalAuthId = session?.user?.id;
    const [sessionUserId, sessionFamilyId] = externalAuthId
      ? await Promise.all([
          resolveUserIdForUser(externalAuthId, database),
          resolveFamilyForUser(externalAuthId, database),
        ])
      : [null, null];
    if (sessionUserId !== bound.userId || sessionFamilyId !== bound.familyId) {
      console.info(
        { familyId: bound.familyId, outcome: 'bundle_wrong_completer' },
        'google bundle: not the parent and family this consent was for - nothing exchanged',
      );
      return back('invalid', 'text', 'google');
    }
    // The texted link is spent first, once: a replayed state stops here, whatever it carries.
    const spent = bound.channelSigninTokenId
      ? await consumeChannelSigninTokenById(database, {
          tokenId: bound.channelSigninTokenId,
          userId: bound.userId,
          ignoreExpiry: true,
        })
      : ({ ok: false, reason: 'not_usable' } as const);
    console.info(
      { familyId: bound.familyId, provider: 'google', burned: spent.ok ? 'burned' : spent.reason },
      'channel sign-in: token burned before the exchange',
    );
    if (!spent.ok) return back('invalid', 'text', 'google');
  }

  if (leg.kind === 'unavailable') {
    const told = await textGoogleConnectUnavailable(
      database,
      { familyId: bound.familyId, userId: bound.userId },
      { error: leg.error },
    );
    console.info(
      { familyId: bound.familyId, provider: 'google', outcome: told },
      'google bundle: connect unavailable',
    );
    return back('error', 'text', 'google');
  }

  if (leg.declined || !leg.code) return bundleConnectFailed(back, 'denied', bound);

  if (connectLinkFamilyEnabled()) {
    return holdForTheirWord(database, bound, leg.code, back);
  }
  return finishGoogleBundle(database, bound, { code: leg.code, back });
}
