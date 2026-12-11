import { schema } from '@hale/db';
import { and, eq, isNotNull } from 'drizzle-orm';
import type { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as claimPhoneRequest } from '~/app/api/auth/claim-phone/request/route';
import { GET as callbackRoute } from '~/app/api/integrations/callback/route';
import { GET as bundleConnectRoute } from '~/app/api/integrations/google/connect/route';
import { redeemChannelLinkAction } from '~/lib/auth/channel-link-actions';
import { CLAIM_CODE_ERROR } from '~/lib/auth/claim-phone-copy';
import { REDEEM_UNAVAILABLE } from '~/lib/channel/connect/connect-page-copy';
import { offerGoogleBundleLink } from '~/lib/channel/connect/offer';
import type { ReplyIntentReader } from '~/lib/channel/intake/intent';
import { type IntakeDeps, handleInboundSms } from '~/lib/channel/intake/machine';
import { readCapturedSends } from '~/lib/channel/preview-capture-store';
import { PreviewCaptureRefused } from '~/lib/channel/preview-capture-transport';
import { setSharedSpokenLineWriter } from '~/lib/channel/spoken-line';
import { createOtpSender, isOtpSenderConfigured } from '~/lib/channels/otp-sender';
import { googleAccountBlindIndex, phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { PREVIEW_FAKE_GOOGLE, googleConsent } from '~/lib/integrations/google-consent';
import { createGoogleTokenRevoker } from '~/lib/integrations/google-disconnect';
import { connectorRedirectUri, refreshAccessToken } from '~/lib/integrations/google-oauth';
import { listActiveConnectorConnections, saveConnection } from '~/lib/integrations/store';
import {
  decryptTokens,
  encryptRevokePending,
  isPreviewFakeRefreshToken,
} from '~/lib/integrations/token-vault';
import { setRateLimiterForTesting } from '~/lib/rate-limit/apply';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';

/**
 * VIL-882 · On a Preview fake-door deploy a fake family's texted Google link can be proven end
 * to end: the code reaches the capture store, the link and the consent run on the deploy's own
 * host, and Google is the fake, so no Google client is set and nothing calls Google. The mint,
 * the redeem action, the sign-in provider, the consent door, the callback, the intake machine,
 * the capture transport and store and the connection store are the real ones on pglite.
 * Replaced: NextAuth's session plumbing, the receipt (its words are the model's), and the two
 * reads that follow a connect, which must never be reached with a fake grant. Off that deploy,
 * every piece is main's.
 */

const h = vi.hoisted(() => {
  class Redirected extends Error {
    constructor(readonly url: string) {
      super('redirected');
    }
  }
  return {
    Redirected,
    database: null as unknown,
    session: null as { user: { id: string } } | null,
    ip: '203.0.113.1',
    receipt: vi.fn(),
    aha: vi.fn(),
    backfill: vi.fn(),
    fetch: vi.fn(),
  };
});

vi.unmock('~/lib/integrations/held-reply');
vi.mock('~/lib/db', () => ({ db: () => h.database }));
vi.mock('~/lib/auth-config', () => ({ authConfigured: () => true }));
vi.mock('~/lib/analytics/server-capture', () => ({ capturePortalEventAfter: () => undefined }));
vi.mock('~/lib/channel/connect/connected-notice', async (load) => ({
  ...(await load<typeof import('~/lib/channel/connect/connected-notice')>()),
  sendConnectorConnectedText: (...args: unknown[]) => h.receipt(...args),
}));
vi.mock('~/lib/channel/connect/aha-read', async (load) => ({
  ...(await load<typeof import('~/lib/channel/connect/aha-read')>()),
  loadConnectedAha: (...args: unknown[]) => h.aha(...args),
}));
vi.mock('~/lib/integrations/booked-backfill-kick', () => ({
  kickGmailBookedBackfill: (...args: unknown[]) => h.backfill(...args),
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'x-forwarded-for': h.ip }),
}));
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new h.Redirected(url);
  },
}));
vi.mock('next-auth/providers/credentials', () => ({
  default: (config: object) => ({ ...config, type: 'credentials' }),
}));
vi.mock('next-auth', () => {
  class AuthError extends Error {
    type = 'CredentialsSignin';
  }
  type Provider = { id: string; authorize: (raw: object) => Promise<{ id: string } | null> };
  return {
    AuthError,
    default: (config: { providers: Provider[] }) => ({
      handlers: {},
      auth: async () => h.session,
      signOut: async () => undefined,
      signIn: async (id: string, options: { redirectTo: string } & Record<string, unknown>) => {
        const provider = config.providers.find((candidate) => candidate.id === id);
        if (!provider) throw new Error(`no provider ${id}`);
        const { redirectTo, ...credentials } = options;
        const user = await provider.authorize(credentials);
        if (!user) throw new AuthError();
        h.session = { user: { id: user.id } };
        throw new h.Redirected(redirectTo);
      },
    }),
  };
});

const KEY = Buffer.alloc(32, 7).toString('base64');
const START = new Date('2026-11-30T15:01:00.000Z');
const APP = 'https://app.example.test';
const DEPLOY_HOST = 'hale-web-preview-proof.vercel.app';
const PREVIEW = `https://${DEPLOY_HOST}`;
const GMAIL = 'https://www.googleapis.com/auth/gmail.readonly';
const GCAL = 'https://www.googleapis.com/auth/calendar.events.owned.readonly';
const PROFILE = 'https://www.googleapis.com/auth/userinfo.profile';
const YES = 'yes that was me, go ahead';

/** A Preview fake-door deploy (preview-fake-inbound.ts) and its own URL, as Vercel sets it. */
const FAKE_DOOR = {
  VERCEL_ENV: 'preview',
  PREVIEW_CAPTURE_TRANSPORT: 'on',
  PREVIEW_FAKE_INBOUND_SECRET: 'preview-connect-proof-secret',
  VERCEL_URL: DEPLOY_HOST,
};

/** Each of the fake door's gates off, one at a time, and production with every other on. */
const GATE_OFF: Array<[string, Record<string, string | undefined>]> = [
  ['production, every other switch on', { VERCEL_ENV: 'production' }],
  ['no VERCEL_ENV', { VERCEL_ENV: undefined }],
  ['the capture switch not exactly on', { PREVIEW_CAPTURE_TRANSPORT: 'yes' }],
  ['a Linq key', { LINQ_API_KEY: 'configured' }],
  ['a Linq line', { LINQ_FROM_E164: 'configured' }],
  ['a Linq webhook secret', { LINQ_WEBHOOK_SECRET: 'configured' }],
  ['no fake door secret', { PREVIEW_FAKE_INBOUND_SECRET: '' }],
];

interface Parent {
  familyId: string;
  userId: string;
  phone: string;
  externalAuthId: string;
}

interface Link {
  url: string;
  token: string;
  tokenId: string;
}

let seated = 0;
let seq = 0;

describe('VIL-882 · the texted Google link on a Preview fake-door deploy', () => {
  let db: TestDb;
  const readIntent = vi.fn<ReplyIntentReader['read']>();

  beforeAll(async () => {
    db = await createTestDb();
    h.database = db.database;
    setRateLimiterForTesting(undefined);
  });

  afterAll(async () => {
    setRateLimiterForTesting(undefined);
    await db.close();
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: START });
    vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
    vi.stubEnv('APP_URL', APP);
    vi.stubEnv('AUTH_SECRET', 'connect-link-preview-test-secret');
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
    vi.stubEnv('CONNECT_LINK_CODE_ENABLED', 'true');
    vi.stubEnv('CONNECT_LINK_FAMILY_ENABLED', 'true');
    vi.stubEnv('GOOGLE_WRITE_SCOPES_ENABLED', 'false');
    vi.stubEnv('GOOGLE_PUSH_SYNC_ENABLED', '');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('GEMINI_API_KEY', '');
    // No Google client on the Preview deploy: the fake needs none.
    for (const name of [
      'GOOGLE_OAUTH_CLIENT_ID',
      'GOOGLE_OAUTH_CLIENT_SECRET',
      'GOOGLE_CONNECTOR_CLIENT_ID',
      'GOOGLE_CONNECTOR_CLIENT_SECRET',
      'LINQ_API_KEY',
      'LINQ_FROM_E164',
      'LINQ_WEBHOOK_SECRET',
    ]) {
      vi.stubEnv(name, '');
    }
    for (const [name, value] of Object.entries(FAKE_DOOR)) vi.stubEnv(name, value);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', h.fetch);
    h.fetch.mockReset();
    h.fetch.mockImplementation(async (url: unknown) => {
      throw new Error(`a network call from a test: ${String(url)}`);
    });
    for (const spy of [h.receipt, h.aha, h.backfill]) spy.mockReset();
    h.receipt.mockResolvedValue({ status: 'sent', channelMessageId: 'receipt-row' });
    h.aha.mockResolvedValue({ read: 'ok', calendar: [], email: [] });
    h.backfill.mockResolvedValue({ outcome: 'off' });
    setSharedSpokenLineWriter({ write: async ({ purpose }) => `[${purpose}]` });
    h.session = null;
    seq += 1;
    h.ip = `203.0.113.${seq}`;
    readIntent.mockReset();
    readIntent.mockImplementation(async ({ reply }) => ({
      intent: reply === YES ? 'assent' : 'ambiguous',
      verbatim: reply,
      interpretation: 'scripted',
      candidateRefusal: null,
    }));
  });

  afterEach(() => {
    setSharedSpokenLineWriter(null);
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function stub(env: Record<string, string | undefined>) {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  }

  /** A parent with a verified number in the fictional range the capture store keeps. */
  async function seedParent(phone = `+14375550${String(100 + (seated++ % 100))}`): Promise<Parent> {
    const { familyId, parentUserId: userId } = await seedFamily(db.database);
    const externalAuthId = `sms:${phoneBlindIndex(phone)}`;
    await db.database
      .update(schema.users)
      .set({ externalAuthId })
      .where(eq(schema.users.id, userId));
    await db.database.insert(schema.parentChannels).values({
      familyId,
      userId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(phone),
      phoneE164Hash: phoneBlindIndex(phone),
      verifiedAt: START,
    });
    return { familyId, userId, phone, externalAuthId };
  }

  async function openLinkIds(userId: string): Promise<string[]> {
    const rows = await db.database
      .select({
        id: schema.channelSigninTokens.id,
        consumedAt: schema.channelSigninTokens.consumedAt,
      })
      .from(schema.channelSigninTokens)
      .where(eq(schema.channelSigninTokens.userId, userId));
    return rows.filter((row) => row.consumedAt === null).map((row) => row.id);
  }

  async function mint(parent: Parent, familyId = parent.familyId): Promise<Link> {
    const before = new Set(await openLinkIds(parent.userId));
    const minted = await offerGoogleBundleLink(db.database, {
      familyId,
      parentUserId: parent.userId,
      now: new Date(),
      invalidatePrior: false,
    });
    if (minted.status !== 'minted') throw new Error(minted.status);
    const token = new URL(minted.url).searchParams.get('t');
    const tokenId = (await openLinkIds(parent.userId)).find((id) => !before.has(id));
    if (!token || !tokenId) throw new Error('expected a token and its row');
    return { url: minted.url, token, tokenId };
  }

  async function tap(link: Link, code?: string) {
    const form = new FormData();
    if (code) form.set('code', code);
    try {
      return {
        state: await redeemChannelLinkAction(link.token, 'google', { status: 'idle' }, form),
      };
    } catch (err) {
      if (err instanceof h.Redirected) return { redirect: err.url };
      throw err;
    }
  }

  function openDoor(link: Link, origin: string) {
    return bundleConnectRoute(
      new Request(
        `${origin}/api/integrations/google/connect?from=text&link=${link.tokenId}`,
      ) as unknown as NextRequest,
    );
  }

  function location(res: Response): URL {
    return new URL(res.headers.get('location') ?? '');
  }

  function returnTo(url: URL) {
    return callbackRoute(new Request(url) as unknown as NextRequest);
  }

  /** Their link opened with the code captured for them, up to the fake consent's answer. */
  async function consentFor(parent: Parent, link: Link): Promise<URL> {
    expect((await tap(link)).state).toEqual({ status: 'code', message: null });
    const opened = await tap(link, await capturedCode(parent.phone));
    expect(opened.redirect).toContain(`link=${link.tokenId}`);
    return location(await openDoor(link, PREVIEW));
  }

  async function captured(phone: string): Promise<string[]> {
    return (await readCapturedSends(db.database, phone)).map((row) => row.body);
  }

  /** The code in the last sign-in text captured for this number. */
  async function capturedCode(phone: string): Promise<string> {
    const codes = (await captured(phone)).flatMap((body) => body.match(/\b\d{6}\b/g) ?? []);
    const code = codes.at(-1);
    if (!code) throw new Error('no code was captured for this number');
    return code;
  }

  function intakeDeps(): IntakeDeps {
    return {
      transport: { send: async () => ({ providerMessageId: 'reply' }) },
      threadMessage: async () => 'conversation',
      limiter: { check: async () => ({ allowed: true, retryAfterSeconds: 0 }) },
      optOutReader: { read: async () => ({ intent: 'none', confirmation: null }) },
      intentReader: { read: readIntent },
      openQuestions: async () => [],
    } as unknown as IntakeDeps;
  }

  /** One text from this parent, through the real intake machine. */
  async function say(parent: Parent, body: string) {
    seq += 1;
    vi.setSystemTime(new Date(Date.now() + 1_000));
    return handleInboundSms(
      db.database,
      {
        from: parent.phone,
        body,
        providerId: `in-${seq}`,
        receivedAt: new Date(),
        sentAt: new Date(),
        isGroup: false,
      },
      intakeDeps(),
    );
  }

  async function connections(familyId: string) {
    return db.database
      .select({
        provider: schema.integrations.provider,
        userId: schema.integrations.userId,
        tokens: schema.integrations.oauthTokensEncrypted,
      })
      .from(schema.integrations)
      .where(eq(schema.integrations.familyId, familyId));
  }

  async function heldCodes(userId: string): Promise<string[]> {
    const rows = await db.database
      .select({ id: schema.channelSigninTokens.id })
      .from(schema.channelSigninTokens)
      .where(
        and(
          eq(schema.channelSigninTokens.userId, userId),
          isNotNull(schema.channelSigninTokens.heldCodeEncrypted),
        ),
      );
    return rows.map((row) => row.id);
  }

  async function auditVerbs(tokenId: string): Promise<string[]> {
    const rows = await db.database
      .select({ verb: schema.auditLog.actionTaken })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.targetId, tokenId));
    return rows.map((row) => row.verb).sort();
  }

  describe("the parent's own link", () => {
    it('and the code captured for their number connect the family the link was minted for', async () => {
      const parent = await seedParent();
      const link = await mint(parent);
      expect(new URL(link.url).origin).toBe(PREVIEW);

      expect((await tap(link)).state).toEqual({ status: 'code', message: null });
      const code = await capturedCode(parent.phone);
      expect((await tap(link, code)).redirect).toBe(
        `/api/integrations/google/connect?from=text&link=${link.tokenId}`,
      );

      const consent = location(await openDoor(link, PREVIEW));
      expect(`${consent.origin}${consent.pathname}`).toBe(`${PREVIEW}/api/integrations/callback`);
      const landed = location(await returnTo(consent));
      expect(`${landed.origin}${landed.pathname}`).toBe(`${PREVIEW}/connected`);
      expect(landed.searchParams.get('status')).toBe('confirm');
      expect(await heldCodes(parent.userId)).toEqual([link.tokenId]);
      expect(await captured(parent.phone)).toHaveLength(2);

      expect(await say(parent, YES)).toEqual({ status: 'google_connect_answered', spoke: true });

      const rows = await connections(parent.familyId);
      expect(rows.map((row) => row.provider).sort()).toEqual(['gcal', 'gmail']);
      for (const row of rows) {
        expect(row.userId).toBe(parent.userId);
        const tokens = decryptTokens(row.tokens ?? '');
        expect(tokens.accessToken).toBe('');
        expect(tokens.refreshToken).toMatch(/^preview-fake-refresh-/);
        expect(tokens.scope?.split(' ').sort()).toEqual([GCAL, GMAIL, PROFILE].sort());
      }
      expect(h.receipt).toHaveBeenCalledTimes(1);
      expect(h.receipt.mock.calls[0]?.[1]).toMatchObject({
        familyId: parent.familyId,
        parentUserId: parent.userId,
      });
      // One row per step: minted, code texted, signed in with it, spent at the callback,
      // held, and their yes.
      expect(await auditVerbs(link.tokenId)).toEqual(
        [
          'connector_link_minted',
          'connector_link_code_sent',
          'connector_link_signed_in',
          'connector_link_signed_in',
          'google_connect_held',
          'google_connect_confirmed',
        ].sort(),
      );
      expect(await openLinkIds(parent.userId)).toEqual([]);
      expect(await heldCodes(parent.userId)).toEqual([]);
      // Nothing went to Google, and the reads a real grant starts were never reached.
      expect(h.fetch).not.toHaveBeenCalled();
      expect(h.aha).not.toHaveBeenCalled();
      expect(h.backfill).not.toHaveBeenCalled();
    });

    it('sends no code to a number outside the fictional range, and stores none', async () => {
      const parent = await seedParent('+14165550142');
      const link = await mint(parent);

      expect((await tap(link)).state).toEqual({
        status: 'error',
        message: 'This link did not open. Tap it again in a moment.',
      });

      expect(await captured(parent.phone)).toEqual([]);
      const codes = await db.database
        .select({ id: schema.phoneVerifications.id })
        .from(schema.phoneVerifications)
        .where(eq(schema.phoneVerifications.userId, parent.userId));
      expect(codes).toEqual([]);
    });
  });

  describe('a forwarded link', () => {
    async function expectNothingConnected(parent: Parent, link: Link) {
      expect(await connections(parent.familyId)).toEqual([]);
      expect(await heldCodes(parent.userId)).toEqual([]);
      expect(await openLinkIds(parent.userId)).toContain(link.tokenId);
      expect(h.receipt).not.toHaveBeenCalled();
      expect(h.fetch).not.toHaveBeenCalled();
    }

    it.each([
      ['another number of the same family', 'same'],
      ['a member of another family', 'other'],
    ] as const)('with a code typed by %s connects nothing', async (_, whose) => {
      const parent = await seedParent();
      const holder = await seedParent();
      let holderFamily = holder.familyId;
      if (whose === 'same') {
        await db.database
          .insert(schema.familyMembers)
          .values({ familyId: parent.familyId, userId: holder.userId, role: 'co_parent' });
        holderFamily = parent.familyId;
      }
      const link = await mint(parent);
      const theirs = await mint(holder, holderFamily);

      // Opening the forwarded link texts the parent, never whoever holds it.
      expect((await tap(link)).state).toEqual({ status: 'code', message: null });
      expect(await captured(holder.phone)).toEqual([]);
      expect(await captured(parent.phone)).toHaveLength(1);

      // A code the holder can read is one sent to their own number, for their own link.
      expect((await tap(theirs)).state).toEqual({ status: 'code', message: null });
      const theirCode = await capturedCode(holder.phone);
      expect(await tap(link, theirCode)).toEqual({
        state: { status: 'code', message: CLAIM_CODE_ERROR },
      });
      expect(h.session).toBeNull();

      // Signed in as themselves, the parent's consent still does not open for them.
      expect((await tap(theirs, theirCode)).redirect).toContain(`link=${theirs.tokenId}`);
      const refused = location(await openDoor(link, PREVIEW));
      expect(`${refused.origin}${refused.pathname}`).toBe(`${PREVIEW}/connected`);
      expect(refused.searchParams.get('status')).toBe('invalid');

      await expectNothingConnected(parent, link);
    });

    it("a co-parent's browser finishing the parent's consent connects nothing", async () => {
      const parent = await seedParent();
      const coParent = await seedParent();
      await db.database
        .insert(schema.familyMembers)
        .values({ familyId: parent.familyId, userId: coParent.userId, role: 'co_parent' });
      const link = await mint(parent);
      const consent = await consentFor(parent, link);

      h.session = { user: { id: coParent.externalAuthId } };
      expect(location(await returnTo(consent)).searchParams.get('status')).toBe('invalid');
      expect(await heldCodes(parent.userId)).toEqual([]);

      // Positive control: the same consent, finished in the parent's own browser.
      h.session = { user: { id: parent.externalAuthId } };
      expect(location(await returnTo(consent)).searchParams.get('status')).toBe('confirm');
      expect(await heldCodes(parent.userId)).toEqual([link.tokenId]);
    });
  });

  describe.each(['first', 'second'] as const)(
    'a parent in two families, link for the %s',
    (which) => {
      it('connects the family the link was minted for, and not the other', async () => {
        const parent = await seedParent();
        const { familyId: second } = await seedFamily(db.database);
        await db.database
          .insert(schema.familyMembers)
          .values({ familyId: second, userId: parent.userId, role: 'co_parent' });
        const [mine, other] =
          which === 'first' ? [parent.familyId, second] : [second, parent.familyId];
        const link = await mint(parent, mine);

        const consent = await consentFor(parent, link);
        expect(location(await returnTo(consent)).searchParams.get('status')).toBe('confirm');
        expect(await say(parent, YES)).toEqual({ status: 'google_connect_answered', spoke: true });

        expect((await connections(mine)).map((row) => row.provider).sort()).toEqual([
          'gcal',
          'gmail',
        ]);
        expect(await connections(other)).toEqual([]);
      });
    },
  );

  describe('every other code door on that deploy', () => {
    it('stays main: one answer for a member and a stranger, and no code captured', async () => {
      const member = await seedParent('+14165550144');
      const fake = await seedParent();
      for (const phone of [member.phone, fake.phone, '+14165550145']) {
        const res = await claimPhoneRequest(
          new Request(`${PREVIEW}/api/auth/claim-phone/request`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ phone }),
          }),
        );
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ status: 'accepted' });
      }
      expect(await captured(fake.phone)).toEqual([]);
      expect(isOtpSenderConfigured()).toBe(false);
      expect(await createOtpSender().sendCode({ phoneE164: fake.phone, code: '428913' })).toEqual({
        status: 'not_configured',
      });
      expect(await captured(fake.phone)).toEqual([]);
    });
  });

  describe('the fake never touches a real family or a real grant', () => {
    /** Another family this parent also sits in. */
    async function theirOtherFamily(parent: Parent): Promise<string> {
      const { familyId } = await seedFamily(db.database);
      await db.database
        .insert(schema.familyMembers)
        .values({ familyId, userId: parent.userId, role: 'co_parent' });
      return familyId;
    }

    function exchangeFor(parent: Parent) {
      return PREVIEW_FAKE_GOOGLE.exchange(
        { code: 'preview-fake-consent', redirectUri: `${PREVIEW}/api/integrations/callback` },
        { database: db.database, familyId: parent.familyId, userId: parent.userId },
      );
    }

    it.each([
      ['another parent of the family has a real number', 'other', '+14165550146'],
      ['their own earlier real number, now revoked', 'own', '+14165550147'],
      ['their real number sits in another family of theirs', 'elsewhere', '+14165550148'],
    ] as const)('grants nothing when %s', async (_, whose, phone) => {
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const parent = await seedParent();
      await db.database.insert(schema.parentChannels).values({
        familyId: whose === 'elsewhere' ? await theirOtherFamily(parent) : parent.familyId,
        userId: whose === 'other' ? (await seedFamily(db.database)).parentUserId : parent.userId,
        kind: 'sms',
        phoneE164Encrypted: encryptString(phone),
        phoneE164Hash: phoneBlindIndex(phone),
        verifiedAt: START,
        // The parent's own number, since replaced by the fictional one they use now.
        ...(whose === 'other' ? {} : { revokedAt: START }),
      });

      await expect(exchangeFor(parent)).rejects.toThrow('preview fake google refused: real_number');
      expect(warned.mock.calls.map(([first]) => first)).toContainEqual({ refused: 'real_number' });
    });

    it('grants nothing when no number at all vouches for the family', async () => {
      const { familyId, parentUserId } = await seedFamily(db.database);
      await expect(
        PREVIEW_FAKE_GOOGLE.exchange(
          { code: 'preview-fake-consent', redirectUri: PREVIEW },
          { database: db.database, familyId, userId: parentUserId },
        ),
      ).rejects.toThrow('preview fake google refused: real_number');
    });

    it('names a number it cannot read, and grants nothing', async () => {
      const parent = await seedParent();
      await db.database.insert(schema.parentChannels).values({
        familyId: parent.familyId,
        userId: parent.userId,
        kind: 'sms',
        phoneE164Encrypted: 'not-a-sealed-number',
        phoneE164Hash: phoneBlindIndex('+14165550149'),
        verifiedAt: START,
        revokedAt: START,
      });

      await expect(exchangeFor(parent)).rejects.toThrow('preview fake google refused: unreadable');
    });

    it.each(['live', 'waiting to be revoked', 'live in another family of theirs'] as const)(
      'grants nothing over a real grant of theirs (%s)',
      async (held) => {
        const parent = await seedParent();
        const familyId =
          held === 'live in another family of theirs'
            ? await theirOtherFamily(parent)
            : parent.familyId;
        await saveConnection(db.database, {
          familyId,
          userId: parent.userId,
          provider: 'gcal',
          scopes: [GCAL, PROFILE],
          tokens: { accessToken: 'ya29.real', refreshToken: '1//real' },
          googleAccountKey: googleAccountBlindIndex('real-account'),
        });
        if (held === 'waiting to be revoked') {
          await db.database
            .update(schema.integrations)
            .set({
              oauthTokensEncrypted: null,
              googleRevokePendingEncrypted: encryptRevokePending({
                kind: 'refresh',
                token: '1//real',
              }),
              googleRevokePendingSince: START,
            })
            .where(eq(schema.integrations.familyId, parent.familyId));
        }

        await expect(exchangeFor(parent)).rejects.toThrow(
          'preview fake google refused: real_grant',
        );
      },
    );

    it('positive control: an earlier fake grant of theirs is no reason to refuse', async () => {
      const parent = await seedParent();
      const earlier = await exchangeFor(parent);
      await saveConnection(db.database, {
        familyId: parent.familyId,
        userId: parent.userId,
        provider: 'gmail',
        scopes: [GMAIL, PROFILE],
        tokens: earlier,
        googleAccountKey: googleAccountBlindIndex('preview-fake-account-1'),
      });

      expect((await exchangeFor(parent)).refreshToken).toMatch(/^preview-fake-refresh-/);
    });
  });

  // Found by review: the family-number check and the mixed-grant refusal, end to end.
  describe('the fake refuses a family that holds anything real', () => {
    it('another parent of the link family holds a real number, so the yes connects nothing', async () => {
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const parent = await seedParent();
      const other = await seedFamily(db.database);
      await db.database.insert(schema.parentChannels).values({
        familyId: parent.familyId,
        userId: other.parentUserId,
        kind: 'sms',
        phoneE164Encrypted: encryptString('+14165550151'),
        phoneE164Hash: phoneBlindIndex('+14165550151'),
        verifiedAt: START,
      });
      const link = await mint(parent);
      const consent = await consentFor(parent, link);
      expect(location(await returnTo(consent)).searchParams.get('status')).toBe('confirm');
      await say(parent, YES);
      expect(await connections(parent.familyId)).toEqual([]);
      expect(warned.mock.calls.map(([first]) => first)).toContainEqual({ refused: 'real_number' });
    });

    it('a fake grant beside a real grant of theirs is refused: nothing is granted', async () => {
      const parent = await seedParent();
      const ask = () =>
        PREVIEW_FAKE_GOOGLE.exchange(
          { code: 'preview-fake-consent', redirectUri: PREVIEW },
          { database: db.database, familyId: parent.familyId, userId: parent.userId },
        );
      const fake = await ask();
      await saveConnection(db.database, {
        familyId: parent.familyId,
        userId: parent.userId,
        provider: 'gmail',
        scopes: [GMAIL, PROFILE],
        tokens: fake,
        googleAccountKey: googleAccountBlindIndex('preview-fake-account-x'),
      });
      await saveConnection(db.database, {
        familyId: parent.familyId,
        userId: parent.userId,
        provider: 'gcal',
        scopes: [GCAL, PROFILE],
        tokens: { accessToken: 'ya29.real', refreshToken: '1//real' },
        googleAccountKey: googleAccountBlindIndex('real-account'),
      });
      await expect(ask()).rejects.toThrow('preview fake google refused: real_grant');
    });
  });

  describe('a stored fake grant is never used as a credential', () => {
    it('is told apart by the start of the token only, never by a token that holds the words', () => {
      expect(isPreviewFakeRefreshToken('preview-fake-refresh-abc')).toBe(true);
      // Google's refresh tokens start `1//`; one holding the words further on is real.
      expect(isPreviewFakeRefreshToken('1//x-preview-fake-refresh-')).toBe(false);
      expect(isPreviewFakeRefreshToken(null)).toBe(false);
    });

    it('is expired from the start, so any reader refreshes it first', async () => {
      const parent = await seedParent();
      const grant = await PREVIEW_FAKE_GOOGLE.exchange(
        { code: 'preview-fake-consent', redirectUri: PREVIEW },
        { database: db.database, familyId: parent.familyId, userId: parent.userId },
      );
      expect(grant.expiresAt).toBeLessThanOrEqual(Date.now());
    });

    it('a refresh of it is refused here, and a real one still goes to Google', async () => {
      vi.stubEnv('GOOGLE_OAUTH_CLIENT_ID', 'test-client-id');
      vi.stubEnv('GOOGLE_OAUTH_CLIENT_SECRET', 'test-client-secret');
      const google = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'ya29.fresh', expires_in: 3600 }),
      }));

      await expect(refreshAccessToken('preview-fake-refresh-1', google)).rejects.toThrow(
        'google token refresh refused: preview fake grant',
      );
      expect(google).not.toHaveBeenCalled();
      expect((await refreshAccessToken('1//real', google)).accessToken).toBe('ya29.fresh');
      expect(google).toHaveBeenCalledTimes(1);
    });

    it('a revoke of it asks Google nothing, and a real one still does', async () => {
      const google = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
      const revoker = createGoogleTokenRevoker(google);

      expect(await revoker.revoke('preview-fake-refresh-1')).toEqual({ outcome: 'invalid_token' });
      expect(google).not.toHaveBeenCalled();
      expect(await revoker.revoke('1//real')).toEqual({ outcome: 'revoked' });
      expect(google).toHaveBeenCalledTimes(1);
    });

    it('the connector sweeps never list it', async () => {
      const parent = await seedParent();
      const fake = await PREVIEW_FAKE_GOOGLE.exchange(
        { code: 'preview-fake-consent', redirectUri: PREVIEW },
        { database: db.database, familyId: parent.familyId, userId: parent.userId },
      );
      const real = await seedParent();
      for (const [owner, provider, tokens] of [
        [parent, 'gmail', fake],
        [real, 'gcal', { accessToken: 'ya29.real', refreshToken: '1//real' }],
      ] as const) {
        await saveConnection(db.database, {
          familyId: owner.familyId,
          userId: owner.userId,
          provider,
          scopes: [GMAIL, GCAL, PROFILE],
          tokens,
        });
      }

      // A blob that does not decrypt stays listed, so the sweep names it as on main.
      await db.database.insert(schema.integrations).values({
        familyId: real.familyId,
        userId: real.userId,
        provider: 'gmail',
        oauthTokensEncrypted: 'not-a-sealed-grant',
        status: 'active',
      });

      const listed = (await listActiveConnectorConnections(db.database)).filter((row) =>
        [parent.familyId, real.familyId].includes(row.familyId),
      );
      expect(listed.map((row) => [row.familyId, row.provider]).sort()).toEqual([
        [real.familyId, 'gcal'],
        [real.familyId, 'gmail'],
      ]);
    });
  });

  describe.each(GATE_OFF)('with %s', (_, off) => {
    it('is main: no captured code, the app host, wrong_host there, and Google itself', async () => {
      stub(off);
      vi.stubEnv('GOOGLE_OAUTH_CLIENT_ID', 'test-client-id');
      const parent = await seedParent();
      const link = await mint(parent);

      expect(new URL(link.url).origin).toBe(APP);
      expect((await tap(link)).state).toEqual({ status: 'error', message: REDEEM_UNAVAILABLE });
      expect(await captured(parent.phone)).toEqual([]);

      const door = await openDoor(link, PREVIEW);
      expect(door.status).toBe(409);
      expect(await door.json()).toEqual({ error: 'wrong_host' });

      expect(connectorRedirectUri()).toBe(`${APP}/api/integrations/callback`);
      const consent = new URL(
        googleConsent().bundleConsentUrl({ state: 'signed', redirectUri: connectorRedirectUri() }),
      );
      expect(consent.host).toBe('accounts.google.com');
      expect(consent.searchParams.get('redirect_uri')).toBe(`${APP}/api/integrations/callback`);
    });

    it('the fake refuses to answer for Google', async () => {
      stub(off);
      const parent = await seedParent();
      const refused = /^preview fake google refused: /;
      expect(() =>
        PREVIEW_FAKE_GOOGLE.bundleConsentUrl({ state: 'signed', redirectUri: PREVIEW }),
      ).toThrow(refused);
      await expect(
        PREVIEW_FAKE_GOOGLE.exchange(
          { code: 'c', redirectUri: PREVIEW },
          { database: db.database, familyId: parent.familyId, userId: parent.userId },
        ),
      ).rejects.toThrow(refused);
      await expect(
        PREVIEW_FAKE_GOOGLE.accountSub({ accessToken: '', refreshToken: 'preview-fake-refresh-1' }),
      ).rejects.toThrow(refused);
    });
  });

  describe('without its own URL (no VERCEL_URL)', () => {
    it('still captures the code, and the connect leg is main', async () => {
      vi.stubEnv('VERCEL_URL', '');
      vi.stubEnv('GOOGLE_OAUTH_CLIENT_ID', 'test-client-id');
      const parent = await seedParent();
      const link = await mint(parent);

      expect(new URL(link.url).origin).toBe(APP);
      expect((await tap(link)).state).toEqual({ status: 'code', message: null });
      expect(await captured(parent.phone)).toHaveLength(1);
      expect(connectorRedirectUri()).toBe(`${APP}/api/integrations/callback`);
      expect(new URL(googleConsent().bundleConsentUrl({ state: 's', redirectUri: APP })).host).toBe(
        'accounts.google.com',
      );
      await expect(
        PREVIEW_FAKE_GOOGLE.exchange(
          { code: 'c', redirectUri: APP },
          { database: db.database, familyId: parent.familyId, userId: parent.userId },
        ),
      ).rejects.toThrow('preview fake google refused: no_deployment_url');
    });
  });

  describe('the fake grant', () => {
    it('is obviously fake, names its own fake account, and names none for any other grant', async () => {
      const parent = await seedParent();
      const grant = await PREVIEW_FAKE_GOOGLE.exchange(
        { code: 'preview-fake-consent', redirectUri: `${PREVIEW}/api/integrations/callback` },
        { database: db.database, familyId: parent.familyId, userId: parent.userId },
      );
      expect(grant.accessToken).toBe('');
      expect(grant.refreshToken).toMatch(/^preview-fake-refresh-/);
      expect(await PREVIEW_FAKE_GOOGLE.accountSub(grant)).toMatch(/^preview-fake-account-/);
      expect(
        await PREVIEW_FAKE_GOOGLE.accountSub({ accessToken: 'ya29.x', refreshToken: '1//x' }),
      ).toBe(null);
    });

    it("never replaces a real family's grant: their link opened here connects nothing", async () => {
      // With the code flag off on this deploy, holding the link signs in, so the fake itself
      // is what keeps a real family's connection theirs.
      stub({ CONNECT_LINK_CODE_ENABLED: '', CONNECT_LINK_FAMILY_ENABLED: '' });
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const parent = await seedParent('+14165550143');
      await saveConnection(db.database, {
        familyId: parent.familyId,
        userId: parent.userId,
        provider: 'gmail',
        scopes: [GMAIL, PROFILE],
        tokens: { accessToken: 'ya29.real', refreshToken: '1//real' },
        googleAccountKey: googleAccountBlindIndex('real-account'),
      });
      const link = await mint(parent);

      expect((await tap(link)).redirect).toContain(`link=${link.tokenId}`);
      const consent = location(await openDoor(link, PREVIEW));
      expect(location(await returnTo(consent)).searchParams.get('status')).toBe('error');

      const rows = await connections(parent.familyId);
      expect(rows.map((row) => row.provider)).toEqual(['gmail']);
      expect(decryptTokens(rows[0]?.tokens ?? '')).toMatchObject({
        accessToken: 'ya29.real',
        refreshToken: '1//real',
      });
      expect(warned.mock.calls.map(([first]) => first)).toContainEqual({
        refused: 'real_number',
      });
      expect(h.fetch).not.toHaveBeenCalled();
    });

    it('off Preview, Google is asked whose account a grant is only with its access token', async () => {
      stub({ VERCEL_ENV: 'production' });
      h.fetch.mockImplementation(async () => Response.json({ sub: 'scripted-account' }));

      expect(await googleConsent().accountSub({ accessToken: '', refreshToken: '1//x' })).toBe(
        null,
      );
      expect(h.fetch).not.toHaveBeenCalled();
      expect(await googleConsent().accountSub({ accessToken: 'ya29.x' })).toBe('scripted-account');
      expect(h.fetch).toHaveBeenCalledTimes(1);
    });

    it('is never stored off Preview: production with every other switch on stores what Google granted', async () => {
      stub({ VERCEL_ENV: 'production', CONNECT_LINK_FAMILY_ENABLED: '' });
      vi.stubEnv('GOOGLE_OAUTH_CLIENT_ID', 'test-client-id');
      vi.stubEnv('GOOGLE_OAUTH_CLIENT_SECRET', 'test-client-secret');
      const granted = `${GMAIL} ${GCAL} ${PROFILE}`;
      h.fetch.mockImplementation(async (url: unknown) => {
        if (url === 'https://oauth2.googleapis.com/token') {
          return Response.json({
            access_token: 'ya29.scripted',
            refresh_token: '1//scripted',
            expires_in: 3600,
            scope: granted,
          });
        }
        if (url === 'https://www.googleapis.com/oauth2/v3/userinfo') {
          return Response.json({ sub: 'scripted-account' });
        }
        return new Response(null, { status: 404 });
      });
      const parent = await seedParent();
      const link = await mint(parent);
      // No Linq here, so no code can be texted: the parent's browser is already signed in.
      h.session = { user: { id: parent.externalAuthId } };

      const consent = location(await openDoor(link, APP));
      expect(consent.host).toBe('accounts.google.com');
      const back = new URL(`${APP}/api/integrations/callback`);
      back.searchParams.set('code', 'google-code');
      back.searchParams.set('state', consent.searchParams.get('state') ?? '');
      // The rows land first. The receipt then has no door: the capture switch refuses every
      // send off Preview, as on main.
      const ended = await returnTo(back).catch((err: unknown) => err);
      expect(ended).toBeInstanceOf(PreviewCaptureRefused);

      expect(h.fetch.mock.calls.map(([url]) => url)).toContain(
        'https://oauth2.googleapis.com/token',
      );
      const rows = await connections(parent.familyId);
      expect(rows.map((row) => row.provider).sort()).toEqual(['gcal', 'gmail']);
      for (const row of rows) {
        expect(decryptTokens(row.tokens ?? '')).toMatchObject({
          accessToken: 'ya29.scripted',
          refreshToken: '1//scripted',
        });
      }
    });
  });
});
