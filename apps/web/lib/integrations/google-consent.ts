import { randomUUID } from 'node:crypto';
import { type Database, schema } from '@hale/db';
import { eq, or } from 'drizzle-orm';
import { previewFakeInboundRefusal } from '~/lib/channel/preview-capture-transport';
import { isSyntheticProbeNumber } from '~/lib/channels/phone';
import { decryptString } from '~/lib/crypto/string-cipher';
import {
  GOOGLE_PROFILE_SCOPE,
  buildGoogleBundleAuthUrl,
  exchangeCodeForTokens,
  previewConnectOrigin,
  requestedBundleScopes,
} from '~/lib/integrations/google-oauth';
import { readGoogleAccountSub } from '~/lib/integrations/google-profile';
import {
  type OAuthTokens,
  PREVIEW_FAKE_REFRESH_PREFIX,
  decryptRevokePending,
  decryptTokens,
  isPreviewFakeRefreshToken,
} from '~/lib/integrations/token-vault';

/**
 * VIL-882 · Google's side of a connector consent: the page the parent says yes on, the code
 * that yes is traded for, and whose Google account the tokens are. Production gets Google.
 * A Preview fake-door deploy gets {@link PREVIEW_FAKE_GOOGLE}, so a fake family's texted link
 * runs the real link, code, family and callback checks and writes the real rows, with no
 * Google client on Preview and no call to Google.
 */
export interface GoogleConsent {
  bundleConsentUrl(opts: { state: string; redirectUri: string }): string;
  /** `parent` is who the grant would be stored for, and in which family. */
  exchange(
    opts: { code: string; redirectUri: string },
    parent: { database: Database; familyId: string; userId: string },
  ): Promise<OAuthTokens>;
  accountSub(tokens: OAuthTokens): Promise<string | null>;
}

const GOOGLE: GoogleConsent = {
  bundleConsentUrl: (opts) => buildGoogleBundleAuthUrl(opts),
  exchange: (opts) => exchangeCodeForTokens(opts),
  accountSub: async (tokens) =>
    tokens.accessToken ? readGoogleAccountSub(tokens.accessToken) : null,
};

const FAKE_CODE = 'preview-fake-consent';
const FAKE_ACCOUNT = 'preview-fake-account-';

function refuse(reason: string): never {
  console.warn({ refused: reason }, 'preview fake google: refused - no fake grant');
  throw new Error(`preview fake google refused: ${reason}`);
}

/** Every call asks the gate again, so no fake grant is made off a Preview fake-door deploy. */
function refuseOffPreview(): void {
  if (previewConnectOrigin() !== null) return;
  refuse(previewFakeInboundRefusal() ?? 'no_deployment_url');
}

/**
 * Whatever database a Preview reads (preview/family-scope.ts), a fake grant lands only on a
 * fake family: every number the family or the parent has verified, revoked ones too, is in
 * the fictional +1 437-555 range, and the parent holds no grant from Google, live or waiting
 * to be revoked. saveConnection overwrites the live one and can cancel the pending revoke.
 */
async function refuseRealFamilyOrGrant(parent: {
  database: Database;
  familyId: string;
  userId: string;
}): Promise<void> {
  const numbers = await parent.database
    .select({ phone: schema.parentChannels.phoneE164Encrypted })
    .from(schema.parentChannels)
    .where(
      or(
        eq(schema.parentChannels.familyId, parent.familyId),
        eq(schema.parentChannels.userId, parent.userId),
      ),
    );
  const grants = await parent.database
    .select({
      live: schema.integrations.oauthTokensEncrypted,
      pending: schema.integrations.googleRevokePendingEncrypted,
    })
    .from(schema.integrations)
    .where(eq(schema.integrations.userId, parent.userId));
  let phones: string[];
  let held: Array<string | undefined>;
  try {
    phones = numbers.map((row) => decryptString(row.phone));
    held = grants.flatMap((row) => [
      ...(row.live ? [decryptTokens(row.live).refreshToken] : []),
      ...(row.pending ? [decryptRevokePending(row.pending)?.token] : []),
    ]);
  } catch {
    refuse('unreadable');
  }
  if (phones.length === 0 || !phones.every(isSyntheticProbeNumber)) refuse('real_number');
  if (!held.every(isPreviewFakeRefreshToken)) refuse('real_grant');
}

export const PREVIEW_FAKE_GOOGLE: GoogleConsent = {
  /** Google's consent screen, already answered yes: straight back to the callback. */
  bundleConsentUrl({ state, redirectUri }) {
    refuseOffPreview();
    return `${redirectUri}?${new URLSearchParams({ code: FAKE_CODE, state })}`;
  },
  /**
   * What a bundle consent grants: both read scopes and the profile. No access token, so each
   * read that follows a connect (the given name, the first look at the calendar and inbox,
   * the Gmail backfill) skips it. Expired from the start, so any later reader refreshes it
   * first, and that refresh is refused before Google (google-oauth.ts refreshAccessToken).
   */
  async exchange(_opts, parent) {
    refuseOffPreview();
    await refuseRealFamilyOrGrant(parent);
    return {
      accessToken: '',
      refreshToken: `${PREVIEW_FAKE_REFRESH_PREFIX}${randomUUID()}`,
      expiresAt: 0,
      scope: [...requestedBundleScopes(), GOOGLE_PROFILE_SCOPE].join(' '),
    };
  },
  /** A fake account per grant, named by its own refresh token. Any other grant has none. */
  async accountSub(tokens) {
    refuseOffPreview();
    const refresh = tokens.refreshToken ?? '';
    return isPreviewFakeRefreshToken(refresh)
      ? `${FAKE_ACCOUNT}${refresh.slice(PREVIEW_FAKE_REFRESH_PREFIX.length)}`
      : null;
  },
};

export function googleConsent(): GoogleConsent {
  return previewConnectOrigin() === null ? GOOGLE : PREVIEW_FAKE_GOOGLE;
}
