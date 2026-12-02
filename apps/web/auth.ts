import NextAuth from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
import { authConfig } from '~/auth.config';
import { presentChannelSigninToken } from '~/lib/auth/channel-signin';
import { authorizeClaimByPhone } from '~/lib/auth/claim-phone-authorize';
import { connectLinkCodeEnabled, verifyConnectLinkCode } from '~/lib/auth/connect-link-code';
import { connectLinkFamilyEnabled } from '~/lib/auth/connect-link-family';
import { authRateLimited } from '~/lib/auth/rate-limit';
import { db } from '~/lib/db';

// Full Auth.js v5 config for the Node API route (app/api/auth/[...nextauth]).
// Spreads the Edge-safe base (auth.config.ts — identity callbacks, no providers)
// and adds the phone Credentials providers, whose authorize pulls in Node-only
// deps (node:crypto, the Postgres client). The Edge middleware uses
// auth.config.ts directly, so those deps never reach the Edge bundle.
//
// Phone sign-in returns the external_auth_id the account already has
// (`sms:<blind index>`). That lands in users.external_auth_id, so the
// family-linking seam (lib/family.ts) does not care which door produced it.
// Email/password, magic-link, and the Google sign-in provider are gone.
// Gmail/Calendar consent is not a provider here; it lives in
// lib/integrations/google-oauth.ts.
const claimPhone = Credentials({
  // The phone door: a family that arrived by TEXT proving it holds the number
  // its account is already keyed to. This provider does NOT mint or
  // find-or-create an identity — the account exists, and authorize returns the
  // external_auth_id it already has, so signing in by phone can never fork a
  // second account off the same family.
  id: 'claim-phone',
  credentials: {
    phone: { label: 'Phone', type: 'tel' },
    code: { label: 'Code', type: 'text' },
  },
  // The whole check (per-IP throttle, OTP verify, both gates) lives in the
  // wrapper so this chokepoint is testable without standing up NextAuth.
  authorize: (raw) => authorizeClaimByPhone(raw),
});

const channelLink = Credentials({
  // The phone door's LINK shape (the connector handoff): a single-use, 15-minute
  // token Hale texted into a verified parent's own thread. Like claim-phone,
  // authorize can create nothing: it resolves the external_auth_id the account
  // already has, so redeeming a link can never fork a second account off the
  // same family.
  id: 'channel-link',
  credentials: {
    token: { label: 'Token', type: 'text' },
    code: { label: 'Code', type: 'text' },
  },
  // The chokepoint for EVERY channel-link sign-in — the /connect redeem action AND
  // a direct POST to /api/auth/callback/channel-link — so the per-IP rate limit
  // lives here to throttle token guessing on both paths. Null on ANY failure
  // (limited, malformed, unknown / expired / already consumed) so Auth.js surfaces
  // one generic CredentialsSignin (rule #1: never which gate closed).
  //
  // This does NOT burn the token. Google consent success does, so closing the
  // Google screen leaves the same link usable until it expires.
  async authorize(raw) {
    const token = typeof raw?.token === 'string' ? raw.token : '';
    if (!token) {
      return null;
    }
    if (await authRateLimited()) {
      return null;
    }
    if (connectLinkCodeEnabled()) {
      const code = typeof raw?.code === 'string' ? raw.code : '';
      const proof = await verifyConnectLinkCode(db(), { token, code });
      if (!proof.ok) {
        console.info({ reason: proof.reason }, 'channel-link: code refused');
        return null;
      }
    }
    const result = await presentChannelSigninToken(token, db(), {
      confirmed: connectLinkFamilyEnabled(),
    });
    if (!result.ok) {
      // The label only — the token never reaches a log line (rule #1).
      console.info({ reason: result.reason }, 'channel-link: sign-in refused');
      return null;
    }
    return { id: result.identity.id, email: result.identity.email };
  },
});

/** The only Auth.js session providers: phone code, and the texted /connect link. */
export const sessionProviders = [claimPhone, channelLink];

export const { handlers, auth, signIn, signOut } = NextAuth({
  ...authConfig,
  providers: [...authConfig.providers, ...sessionProviders],
});
