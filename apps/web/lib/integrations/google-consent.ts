import { randomUUID } from 'node:crypto';
import type { Database } from '@hale/db';
import { previewFakeInboundRefusal } from '~/lib/channel/preview-capture-transport';
import { isSyntheticProbeNumber } from '~/lib/channels/phone';
import { resolveSendablePhone } from '~/lib/channels/sms-consent-core';
import {
  GOOGLE_PROFILE_SCOPE,
  buildGoogleBundleAuthUrl,
  exchangeCodeForTokens,
  previewConnectOrigin,
  requestedBundleScopes,
} from '~/lib/integrations/google-oauth';
import { readGoogleAccountSub } from '~/lib/integrations/google-profile';
import type { OAuthTokens } from '~/lib/integrations/token-vault';

/**
 * VIL-882 · Google's side of a connector consent: the page the parent says yes on, the code
 * that yes is traded for, and whose Google account the tokens are. Production gets Google.
 * A Preview fake-door deploy gets {@link PREVIEW_FAKE_GOOGLE}, so a fake family's texted link
 * runs the real link, code, family and callback checks and writes the real rows, with no
 * Google client on Preview and no call to Google.
 */
export interface GoogleConsent {
  bundleConsentUrl(opts: { state: string; redirectUri: string }): string;
  /** `parent` is who the grant would be stored for. */
  exchange(
    opts: { code: string; redirectUri: string },
    parent: { database: Database; userId: string },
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
const FAKE_REFRESH = 'preview-fake-refresh-';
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

export const PREVIEW_FAKE_GOOGLE: GoogleConsent = {
  /** Google's consent screen, already answered yes: straight back to the callback. */
  bundleConsentUrl({ state, redirectUri }) {
    refuseOffPreview();
    return `${redirectUri}?${new URLSearchParams({ code: FAKE_CODE, state })}`;
  },
  /**
   * What a bundle consent grants: both read scopes and the profile, and only to a parent whose
   * verified number is in the fictional +1 437-555 range, as the capture door only sends there.
   * Whatever database a Preview reads (preview/family-scope.ts), a fake grant never replaces a
   * real family's. No access token: each read that follows a connect (the given name, the
   * first look at the calendar and inbox, the Gmail backfill) skips a grant without one, so
   * nothing goes to Google.
   */
  async exchange(_opts, parent) {
    refuseOffPreview();
    const phone = await resolveSendablePhone(parent.database, parent.userId);
    if (!phone || !isSyntheticProbeNumber(phone)) refuse('parent_not_synthetic');
    return {
      accessToken: '',
      refreshToken: `${FAKE_REFRESH}${randomUUID()}`,
      scope: [...requestedBundleScopes(), GOOGLE_PROFILE_SCOPE].join(' '),
    };
  },
  /** A fake account per grant, named by its own refresh token. Any other grant has none. */
  async accountSub(tokens) {
    refuseOffPreview();
    const refresh = tokens.refreshToken ?? '';
    return refresh.startsWith(FAKE_REFRESH)
      ? `${FAKE_ACCOUNT}${refresh.slice(FAKE_REFRESH.length)}`
      : null;
  },
};

export function googleConsent(): GoogleConsent {
  return previewConnectOrigin() === null ? GOOGLE : PREVIEW_FAKE_GOOGLE;
}
