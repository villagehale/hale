import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createHmac } from 'node:crypto';
import { schema } from '@hale/db';
import { and, eq, isNotNull, ne } from 'drizzle-orm';
import type { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as connectRoute } from '~/app/api/integrations/[provider]/connect/route';
import { GET as callbackRoute } from '~/app/api/integrations/callback/route';
import { GET as bundleConnectRoute } from '~/app/api/integrations/google/connect/route';
import { redeemChannelLinkAction } from '~/lib/auth/channel-link-actions';
import { offerConnectorLinks, offerGoogleBundleLink } from '~/lib/channel/connect/offer';
import { routeInboundText } from '~/lib/channel/inbound-route';
import type { ReplyIntentReader } from '~/lib/channel/intake/intent';
import { type IntakeDeps, handleInboundSms } from '~/lib/channel/intake/machine';
import { createSession } from '~/lib/channel/intake/session';
import { applyLinqEdit } from '~/lib/channel/linq/edit';
import { LINQ_GROUP_TRIGGER_PHRASE } from '~/lib/channel/linq/group';
import { handleLinqInboundRequest } from '~/lib/channel/linq/inbound';
import { HELD_CONSENT_UNENDED, LinqSendError } from '~/lib/channel/linq/transport';
import {
  createChatReplyTransport,
  createLinqChat,
  createOutboundTransport,
  failedSendPatch,
  markLinqChatRead,
  readSendRefusal,
  sendLinqChatMessage,
  sendLinqParts,
  sendLinqPoll,
  sendLinqVoiceMemo,
  startLinqTyping,
  stopLinqTyping,
} from '~/lib/channel/outbound-transport';
import type { ReplyTransport } from '~/lib/channel/router/reply-route';
import { routeChannelMessage } from '~/lib/channel/router/route';
import { setSharedSpokenLineWriter } from '~/lib/channel/spoken-line';
import { FakeOtpSender, createOtpSender } from '~/lib/channels/otp-sender';
import { googleAccountBlindIndex, phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { HELD_QUESTION, type HeldQuestion } from '~/lib/integrations/held-reply';
import { setRateLimiterForTesting } from '~/lib/rate-limit/apply';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { coachRouterDeps } from './connect-link-router.fixture';

/**
 * A texted connect link belongs to the family it was minted for, and connects nothing
 * until the code texted to that parent's own number has been typed for it and they have
 * said yes in their own thread. The mint, the redeem action, the sign-in provider, both
 * consent doors, the callback, the intake machine and the connection store are the real ones
 * on pglite. Replaced: Google, the text senders, NextAuth's session plumbing. The line
 * writer and the two readers are scripted at their ports: what the model writes and reads is
 * the google-connect-confirm and reply-intent evals' to say.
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
    sender: null as unknown,
    ip: '203.0.113.1',
    freshLink: vi.fn(),
    receipt: vi.fn(),
    exchange: vi.fn(),
    readMailboxOrCalendar: vi.fn(),
    backfill: vi.fn(),
    watch: vi.fn(),
    /** Every text Hale sends in the parent's 1:1 thread, as Linq is handed it. */
    linq: vi.fn(),
  };
});

vi.unmock('~/lib/integrations/held-reply');
vi.mock('~/lib/db', () => ({ db: () => h.database }));
vi.mock('~/lib/auth-config', () => ({ authConfigured: () => true }));
vi.mock('~/lib/auth/claim-code-sender', () => ({ createClaimCodeSender: () => h.sender }));
vi.mock('~/lib/analytics/server-capture', () => ({ capturePortalEventAfter: () => undefined }));
vi.mock('~/lib/channel/connect/fresh-link', () => ({
  textFreshConnectorLink: (...args: unknown[]) => h.freshLink(...args),
}));
vi.mock('~/lib/channel/connect/connected-notice', () => ({
  connectedNoticeLabel: () => 'sent',
  defaultConnectedNoticePorts: () => ({
    transport: { send: (input: object) => h.linq({ door: 'phone', ...input }) },
    imessage: (input: object) => h.linq({ door: 'imessage', ...input }),
  }),
  sendConnectorConnectedText: (...args: unknown[]) => h.receipt(...args),
}));
vi.mock('~/lib/channel/connect/aha-read', async (load) => ({
  ...(await load<typeof import('~/lib/channel/connect/aha-read')>()),
  loadConnectedAha: (...args: unknown[]) => h.readMailboxOrCalendar(...args),
}));
vi.mock('~/lib/integrations/booked-backfill-kick', () => ({
  kickGmailBookedBackfill: (...args: unknown[]) => h.backfill(...args),
}));
vi.mock('~/lib/integrations/google-push-runtime', () => ({
  ensurePushWatchAfterConnect: (...args: unknown[]) => h.watch(...args),
  googleJsonClient: { request: async () => ({}) },
}));
vi.mock('~/lib/integrations/google-oauth', async (load) => ({
  ...(await load<typeof import('~/lib/integrations/google-oauth')>()),
  exchangeCodeForTokens: (...args: unknown[]) => h.exchange(...args),
}));
vi.mock('~/lib/integrations/google-profile', () => ({
  readGoogleAccountSub: async () => 'google-account',
  readGoogleGivenName: async () => null,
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
const COOLDOWN_PASSED_MS = 61_000;
const LINK_EXPIRED_MS = 15 * 60 * 1000 + 1_000;
const APP = 'https://app.example.test';
const GMAIL = 'https://www.googleapis.com/auth/gmail.readonly';
const GCAL = 'https://www.googleapis.com/auth/calendar.events.owned.readonly';
const PROFILE = 'https://www.googleapis.com/auth/userinfo.profile';
/** The scripted reader's one yes and one no. Anything else it reads as ambiguous. */
const YES = 'yes that was me, go ahead';
const NO = 'no, that was not me';
const EXPIRED = { status: 'error', message: 'This link is invalid or has expired.' };

type Target = 'gcal' | 'gmail' | 'google';
const SCOPES: Record<Target, string> = {
  gcal: `${GCAL} ${PROFILE}`,
  gmail: `${GMAIL} ${PROFILE}`,
  google: `${GMAIL} ${GCAL} ${PROFILE}`,
};
const ROWS: Record<Target, string[]> = {
  gcal: ['gcal'],
  gmail: ['gmail'],
  google: ['gcal', 'gmail'],
};
const TARGETS: Target[] = ['gcal', 'gmail', 'google'];

interface Parent {
  familyId: string;
  userId: string;
  phone: string;
  externalAuthId: string;
}

interface Link {
  token: string;
  tokenId: string;
  to: Target;
}

const AREA_CODES = ['416', '647', '437', '289', '905', '613'];

let seq = 0;
let seated = 0;

describe('a texted connect link belongs to the family it was minted for', () => {
  let db: TestDb;
  let sender: FakeOtpSender;
  const readIntent = vi.fn<ReplyIntentReader['read']>();
  const readOptOut = vi.fn();
  let limited = false;

  beforeAll(async () => {
    db = await createTestDb();
    h.database = db.database;
    setRateLimiterForTesting(undefined);
  });

  afterAll(async () => {
    setRateLimiterForTesting(undefined);
    await db.close();
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: START });
    vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
    vi.stubEnv('APP_URL', APP);
    vi.stubEnv('AUTH_SECRET', 'connect-link-family-test-secret');
    vi.stubEnv('GOOGLE_OAUTH_CLIENT_ID', 'test-client-id');
    vi.stubEnv('GOOGLE_OAUTH_CLIENT_SECRET', 'test-client-secret');
    vi.stubEnv('GOOGLE_WRITE_SCOPES_ENABLED', 'false');
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
    vi.stubEnv('CONNECT_LINK_CODE_ENABLED', 'true');
    vi.stubEnv('CONNECT_LINK_FAMILY_ENABLED', 'true');
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    sender = new FakeOtpSender();
    h.sender = sender;
    h.session = null;
    seq += 1;
    h.ip = `203.0.113.${seq}`;
    for (const spy of [h.freshLink, h.receipt, h.exchange, h.backfill, h.watch]) spy.mockReset();
    h.readMailboxOrCalendar.mockReset();
    h.linq.mockReset();
    h.linq.mockImplementation(async (input: { chatId?: string }) => {
      seq += 1;
      return { providerMessageId: `out-${seq}`, chatId: input.chatId ?? null };
    });
    setSharedSpokenLineWriter({ write: async ({ purpose }) => `[${purpose}]` });
    readIntent.mockReset();
    readOptOut.mockReset();
    readOptOut.mockResolvedValue({ intent: 'none', confirmation: null });
    readIntent.mockImplementation(async ({ reply }) => ({
      intent: reply === YES ? 'assent' : reply === NO ? 'decline' : 'ambiguous',
      verbatim: reply,
      interpretation: 'scripted',
      candidateRefusal: null,
    }));
    h.freshLink.mockResolvedValue('sent');
    h.receipt.mockResolvedValue({ status: 'sent', channelMessageId: 'row' });
    h.backfill.mockResolvedValue({ outcome: 'off' });
    h.watch.mockResolvedValue({ outcome: 'off' });
    h.readMailboxOrCalendar.mockResolvedValue({ read: 'ok', calendar: [], email: [] });
  });

  afterEach(() => {
    setSharedSpokenLineWriter(null);
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function seedParent(): Promise<Parent> {
    const area = AREA_CODES[Math.floor(seated / 100)];
    if (!area) throw new Error('out of test phone numbers');
    const phone = `+1${area}555${String(100 + (seated % 100)).padStart(4, '0')}`;
    seated += 1;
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

  /** A second household this parent also holds a parent seat in. */
  async function seatInAnotherFamily(parent: Parent): Promise<string> {
    const { familyId } = await seedFamily(db.database);
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId, userId: parent.userId, role: 'co_parent' });
    return familyId;
  }

  function linkFrom(url: string, to: Target, tokenId: string): Link {
    const token = new URL(url).searchParams.get('t');
    if (!token) throw new Error('expected a token in the link');
    return { token, tokenId, to };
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

  async function mint(parent: Parent, to: Target, familyId = parent.familyId): Promise<Link> {
    const ask = { familyId, parentUserId: parent.userId, now: new Date() };
    let url: string;
    if (to === 'google') {
      const minted = await offerGoogleBundleLink(db.database, ask);
      if (minted.status !== 'minted') throw new Error(minted.status);
      url = minted.url;
    } else {
      const minted = await offerConnectorLinks(db.database, { ...ask, providers: [to] });
      if (minted.status !== 'minted') throw new Error(minted.status);
      url = minted.urls[0];
    }
    const [tokenId] = await openLinkIds(parent.userId);
    if (!tokenId) throw new Error('expected an open link');
    return linkFrom(url, to, tokenId);
  }

  /** A link minted before the column existed. */
  async function mintBeforeDeploy(parent: Parent, to: Target): Promise<Link> {
    const link = await mint(parent, to);
    await db.database
      .update(schema.channelSigninTokens)
      .set({ familyId: null })
      .where(eq(schema.channelSigninTokens.id, link.tokenId));
    return link;
  }

  async function tap(link: Link, code?: string) {
    const form = new FormData();
    if (code) form.set('code', code);
    try {
      return {
        state: await redeemChannelLinkAction(link.token, link.to, { status: 'idle' }, form),
      };
    } catch (err) {
      if (err instanceof h.Redirected) return { redirect: err.url };
      throw err;
    }
  }

  function openDoor(link: Link, query = `?from=text&link=${link.tokenId}`) {
    const req = new Request(
      `${APP}/api/integrations/${link.to}/connect${query}`,
    ) as unknown as NextRequest;
    return link.to === 'google'
      ? bundleConnectRoute(req)
      : connectRoute(req, { params: Promise.resolve({ provider: link.to }) });
  }

  function location(res: Response): URL {
    return new URL(res.headers.get('location') ?? '');
  }

  async function consentState(link: Link): Promise<string> {
    const google = location(await openDoor(link));
    expect(google.host).toBe('accounts.google.com');
    const state = google.searchParams.get('state');
    if (!state) throw new Error('expected a signed state');
    return state;
  }

  async function returnFromGoogle(
    link: Link,
    state: string,
    answer: 'allow' | 'deny' = 'allow',
    code = 'google-code',
  ) {
    h.exchange.mockResolvedValue({ accessToken: 'ya29.x', scope: SCOPES[link.to] });
    const query = new URLSearchParams(
      answer === 'allow' ? { code, state } : { error: 'access_denied', state },
    );
    const res = await callbackRoute(
      new Request(`${APP}/api/integrations/callback?${query}`) as unknown as NextRequest,
    );
    return location(res).searchParams.get('status');
  }

  function intakeDeps(): IntakeDeps {
    return {
      transport: { send: async () => ({ providerMessageId: 'reply' }) },
      threadMessage: async () => 'conversation',
      limiter: { check: async () => ({ allowed: !limited, retryAfterSeconds: 0 }) },
      optOutReader: { read: readOptOut },
      intentReader: { read: readIntent },
      openQuestions: async () => [],
    } as unknown as IntakeDeps;
  }

  /** One text from this parent, through the real intake machine. */
  async function say(
    parent: Parent,
    body: string,
    from: Partial<Parameters<typeof handleInboundSms>[1]> = {},
  ) {
    seq += 1;
    // A reply is later than the text it answers, and Linq says when it was sent.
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
        ...from,
      },
      intakeDeps(),
    );
  }

  /** The consent waits; their own yes is what connects. */
  async function returnAndConfirm(parent: Parent, link: Link, state: string) {
    expect(await returnFromGoogle(link, state)).toBe('confirm');
    const outcome = await say(parent, YES);
    expect(outcome).toEqual({ status: 'google_connect_answered', spoke: true });
  }

  /** The purposes texted to the parent's own thread, in order. */
  function texted(): string[] {
    return h.linq.mock.calls.map(([input]) => input.body ?? input.text);
  }

  async function auditVerbs(tokenId: string): Promise<string[]> {
    const rows = await db.database
      .select({
        verb: schema.auditLog.actionTaken,
        audience: schema.auditLog.audience,
        actor: schema.auditLog.actor,
      })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.targetId, tokenId));
    const ours = rows.filter((row) => row.verb.startsWith('google_connect_'));
    expect(ours.every((row) => row.audience !== null && row.audience === row.actor)).toBe(true);
    return ours.map((row) => row.verb);
  }

  /** The links whose Google code still waits. */
  async function heldCodes(parent: Parent): Promise<string[]> {
    const rows = await db.database
      .select({ id: schema.channelSigninTokens.id })
      .from(schema.channelSigninTokens)
      .where(
        and(
          eq(schema.channelSigninTokens.userId, parent.userId),
          isNotNull(schema.channelSigninTokens.heldCodeEncrypted),
        ),
      );
    return rows.map((row) => row.id);
  }

  /** The links of one message, each with its own Google consent at the end of it. */
  async function mintPair(parent: Parent, to: readonly [Target, Target], familyId?: string) {
    const links: Link[] = [];
    for (const [n, target] of to.entries()) {
      const before = new Set(await openLinkIds(parent.userId));
      const ask = {
        familyId: n === 1 && familyId ? familyId : parent.familyId,
        parentUserId: parent.userId,
        now: new Date(),
        invalidatePrior: n === 0,
      };
      const minted =
        target === 'google'
          ? await offerGoogleBundleLink(db.database, ask)
          : await offerConnectorLinks(db.database, { ...ask, providers: [target] });
      if (minted.status !== 'minted') throw new Error(minted.status);
      const url = 'url' in minted ? minted.url : minted.urls[0];
      const tokenId = (await openLinkIds(parent.userId)).find((id) => !before.has(id)) ?? '';
      links.push(linkFrom(url, target, tokenId));
    }
    return links as [Link, Link];
  }

  /** One of them, up to the moment Google's answer is about to come back. */
  async function atGoogle(link: Link): Promise<string> {
    vi.setSystemTime(new Date(Date.now() + COOLDOWN_PASSED_MS));
    await confirmInThread(link);
    return consentState(link);
  }

  function lastCode(): string {
    const code = sender.sent.at(-1)?.code;
    if (!code) throw new Error('no code was sent');
    return code;
  }

  async function confirmInThread(link: Link) {
    await tap(link);
    const opened = await tap(link, lastCode());
    expect(opened.redirect).toBe(
      `/api/integrations/${link.to}/connect?from=text&link=${link.tokenId}`,
    );
  }

  async function connected(familyId: string, userId?: string): Promise<string[]> {
    const rows = await db.database
      .select({ provider: schema.integrations.provider })
      .from(schema.integrations)
      .where(
        and(
          eq(schema.integrations.familyId, familyId),
          userId ? eq(schema.integrations.userId, userId) : isNotNull(schema.integrations.userId),
        ),
      );
    return rows.map((row) => row.provider).sort();
  }

  /** Nothing at Google was spent, nothing stored, nothing read, and no text but the code. */
  async function expectNothingHappened(familyIds: string[]) {
    expect(h.exchange).not.toHaveBeenCalled();
    for (const familyId of familyIds) expect(await connected(familyId)).toEqual([]);
    expect(h.readMailboxOrCalendar).not.toHaveBeenCalled();
    expect(h.backfill).not.toHaveBeenCalled();
    expect(h.watch).not.toHaveBeenCalled();
    expect(h.receipt).not.toHaveBeenCalled();
    expect(h.freshLink).not.toHaveBeenCalled();
    expect(texted()).toEqual([]);
  }

  function refusals(): unknown[] {
    return vi
      .mocked(console.info)
      .mock.calls.map(([first]) => (first as { refused?: unknown } | undefined)?.refused)
      .filter(Boolean);
  }

  async function expectDoorRefuses(link: Link, query?: string) {
    const refused = location(await openDoor(link, query));
    expect(`${refused.origin}${refused.pathname}`).toBe(`${APP}/connected`);
    expect(refused.searchParams.get('status')).toBe('invalid');
    expect(refused.searchParams.get('provider')).toBe(link.to);
  }

  describe('the parent opening their own link', () => {
    it.each(TARGETS)('connects the family it was minted for (%s)', async (to) => {
      const parent = await seedParent();
      const link = await mint(parent, to);

      await confirmInThread(link);
      await returnAndConfirm(parent, link, await consentState(link));

      expect(await connected(parent.familyId, parent.userId)).toEqual(ROWS[to]);
      expect(h.receipt).toHaveBeenCalledTimes(1);
      expect(h.receipt.mock.calls[0]?.[1]).toMatchObject({
        familyId: parent.familyId,
        parentUserId: parent.userId,
      });
      expect(h.readMailboxOrCalendar).toHaveBeenCalledTimes(ROWS[to].length);
      expect(await openLinkIds(parent.userId)).toEqual([]);
    });

    it.each(TARGETS.flatMap((to) => [[to, 'first'] as const, [to, 'second'] as const]))(
      'connects that family and not their other one (%s, the %s family)',
      async (to, which) => {
        const parent = await seedParent();
        const second = await seatInAnotherFamily(parent);
        const [mine, other] =
          which === 'first' ? [parent.familyId, second] : [second, parent.familyId];
        const link = await mint(parent, to, mine);

        await confirmInThread(link);
        await returnAndConfirm(parent, link, await consentState(link));

        expect(await connected(mine, parent.userId)).toEqual(ROWS[to]);
        expect(await connected(other)).toEqual([]);
        expect(h.receipt.mock.calls.map(([, args]) => args.familyId)).toEqual([mine]);
        const audit = await db.database
          .select({ familyId: schema.auditLog.familyId })
          .from(schema.auditLog)
          .where(eq(schema.auditLog.targetId, link.tokenId));
        expect([...new Set(audit.map((row) => row.familyId))]).toEqual([mine]);
      },
    );

    it('asks for the code even in a browser already signed in, once per link', async () => {
      const parent = await seedParent();
      const link = await mint(parent, 'gcal');
      h.session = { user: { id: parent.externalAuthId } };

      expect((await tap(link)).state).toEqual({ status: 'code', message: null });
      expect(sender.sent.map((row) => row.phoneE164)).toEqual([parent.phone]);
      expect((await tap(link, lastCode())).redirect).toContain('/gcal/connect');

      // They close Google's screen and tap the same link again.
      expect((await tap(link)).redirect).toContain(`link=${link.tokenId}`);
      expect(sender.sent).toHaveLength(1);
      await returnAndConfirm(parent, link, await consentState(link));
    });

    it('declining at Google earns one fresh link for that family, and only one', async () => {
      const parent = await seedParent();
      const second = await seatInAnotherFamily(parent);
      for (const to of TARGETS) {
        vi.setSystemTime(new Date(Date.now() + COOLDOWN_PASSED_MS));
        h.freshLink.mockClear();
        const link = await mint(parent, to, second);
        await confirmInThread(link);
        const state = await consentState(link);

        expect(await returnFromGoogle(link, state, 'deny')).toBe('denied');
        expect(await returnFromGoogle(link, state, 'deny')).toBe('invalid');

        expect(h.freshLink.mock.calls.map(([, args]) => args)).toEqual([
          expect.objectContaining({ familyId: second, parentUserId: parent.userId, provider: to }),
        ]);
      }
      expect(h.exchange).not.toHaveBeenCalled();
    });
  });

  describe.each(TARGETS)('a dead link (%s)', (to) => {
    it("in anyone else's hands texts nobody, however often, and leaves an open consent alone", async () => {
      const parent = await seedParent();
      const other = await seedParent();
      const dead = await mint(parent, to);
      vi.setSystemTime(new Date(Date.now() + LINK_EXPIRED_MS));
      const live = await mint(parent, to);
      await confirmInThread(live);
      const state = await consentState(live);
      const codes = sender.sent.length;

      for (const session of [null, { user: { id: other.externalAuthId } }]) {
        h.session = session;
        for (let n = 0; n < 4; n += 1) expect((await tap(dead)).state).toEqual(EXPIRED);
      }

      await expectNothingHappened([parent.familyId]);
      expect(sender.sent).toHaveLength(codes);
      expect(await openLinkIds(parent.userId)).toEqual([live.tokenId]);
      h.session = { user: { id: parent.externalAuthId } };
      await returnAndConfirm(parent, live, state);
    });

    it('in their own signed-in browser earns a fresh one, for its own family', async () => {
      const parent = await seedParent();
      const second = await seatInAnotherFamily(parent);
      const link = await mint(parent, to, second);
      vi.setSystemTime(new Date(Date.now() + LINK_EXPIRED_MS));
      h.session = { user: { id: parent.externalAuthId } };

      expect((await tap(link)).state).toMatchObject({
        status: 'error',
        message: expect.stringContaining('A fresh one is in your texts.'),
      });

      expect(h.freshLink.mock.calls.map(([, args]) => args)).toEqual([
        expect.objectContaining({ familyId: second, parentUserId: parent.userId, provider: to }),
      ]);
      expect(sender.sent).toEqual([]);
      expect(await connected(second)).toEqual([]);
    });

    it('in their own browser earns that one and no more', async () => {
      const parent = await seedParent();
      const link = await mint(parent, to);
      vi.setSystemTime(new Date(Date.now() + LINK_EXPIRED_MS));
      h.session = { user: { id: parent.externalAuthId } };

      await Promise.all([tap(link), tap(link), tap(link)]);

      expect((await tap(link)).state).toEqual(EXPIRED);
      expect(h.freshLink).toHaveBeenCalledTimes(1);
    });
  });

  describe.each(TARGETS)('a forwarded link (%s)', (to) => {
    it('ends with nothing connected, nothing synced and nothing texted', async () => {
      const parent = await seedParent();
      const link = await mint(parent, to);

      expect((await tap(link)).state).toEqual({ status: 'code', message: null });
      expect((await tap(link, '000000')).redirect).toBeUndefined();

      expect((await openDoor(link)).status).toBe(401);
      await expectNothingHappened([parent.familyId]);
      // The code is the one text, and it is in the parent's own thread.
      expect(sender.sent.map((row) => row.phoneE164)).toEqual([parent.phone]);
    });

    it('does the same in a browser signed in as another parent of the family', async () => {
      const parent = await seedParent();
      const other = await seedParent();
      await db.database
        .insert(schema.familyMembers)
        .values({ familyId: parent.familyId, userId: other.userId, role: 'co_parent' });
      const link = await mint(parent, to);
      h.session = { user: { id: other.externalAuthId } };

      expect((await tap(link)).redirect).toBeUndefined();
      await expectDoorRefuses(link);

      await expectNothingHappened([parent.familyId, other.familyId]);
    });

    it('does the same in a browser left signed in as the parent', async () => {
      const parent = await seedParent();
      const link = await mint(parent, to);
      h.session = { user: { id: parent.externalAuthId } };

      expect((await tap(link)).redirect).toBeUndefined();
      await expectDoorRefuses(link);
      await expectDoorRefuses(link, '?from=text');

      await expectNothingHappened([parent.familyId]);
      expect(refusals()).toEqual(['not_confirmed', 'no_link']);
      // Positive control: the same link opens once its code is typed.
      expect((await tap(link, lastCode())).redirect).toContain(`link=${link.tokenId}`);
      await returnAndConfirm(parent, link, await consentState(link));
    });

    it('does the same when someone else finishes a consent the parent started', async () => {
      const parent = await seedParent();
      const other = await seedParent();
      const link = await mint(parent, to);
      await confirmInThread(link);
      const state = await consentState(link);

      for (const session of [{ user: { id: other.externalAuthId } }, null]) {
        h.session = session;
        expect(await returnFromGoogle(link, state)).toBe('invalid');
        expect(await returnFromGoogle(link, state, 'deny')).toBe('invalid');
      }
      await expectNothingHappened([parent.familyId, other.familyId]);

      // Refusing them did not cost the parent their link.
      h.session = { user: { id: parent.externalAuthId } };
      await returnAndConfirm(parent, link, state);
    });
  });

  describe.each(TARGETS)('the consent waits for their own word in their own thread (%s)', (to) => {
    async function heldConsent() {
      const parent = await seedParent();
      const link = await mint(parent, to);
      await confirmInThread(link);
      expect(await returnFromGoogle(link, await consentState(link))).toBe('confirm');
      return { parent, link };
    }

    function expectNothingBegan() {
      expect(h.exchange).not.toHaveBeenCalled();
      expect(h.readMailboxOrCalendar).not.toHaveBeenCalled();
      expect(h.backfill).not.toHaveBeenCalled();
      expect(h.watch).not.toHaveBeenCalled();
      expect(h.receipt).not.toHaveBeenCalled();
      expect(h.freshLink).not.toHaveBeenCalled();
    }

    it('before it, one question to their own number and nothing else', async () => {
      const { parent, link } = await heldConsent();

      expectNothingBegan();
      expect(await connected(parent.familyId)).toEqual([]);
      expect(h.linq.mock.calls.map(([input]) => input)).toEqual([
        expect.objectContaining({
          door: 'phone',
          to: parent.phone,
          body: '[google_connect_confirm]',
        }),
      ]);
      const [row] = await db.database
        .select({ code: schema.channelSigninTokens.heldCodeEncrypted })
        .from(schema.channelSigninTokens)
        .where(eq(schema.channelSigninTokens.id, link.tokenId));
      expect(row?.code).toEqual(expect.any(String));
      expect(row?.code).not.toContain('google-code');
      expect(await auditVerbs(link.tokenId)).toEqual(['google_connect_held']);
    });

    it('their yes is read against that question and exchanges that code, once', async () => {
      const { parent, link } = await heldConsent();

      expect(await say(parent, YES)).toEqual({ status: 'google_connect_answered', spoke: true });
      expect(readIntent.mock.calls.map(([input]) => input)).toEqual([
        {
          question: '[google_connect_confirm]',
          reply: YES,
          origin: { kind: 'parent_text' },
          addendum: 'google-connect-intent',
        },
      ]);
      expect(h.exchange.mock.calls.map(([input]) => input.code)).toEqual(['google-code']);
      expect(await connected(parent.familyId, parent.userId)).toEqual(ROWS[to]);
      expect(await auditVerbs(link.tokenId)).toEqual([
        'google_connect_held',
        'google_connect_confirmed',
      ]);

      expect((await say(parent, YES)).status).not.toBe('google_connect_answered');
      expect(h.exchange).toHaveBeenCalledTimes(1);
      expect(h.receipt).toHaveBeenCalledTimes(1);
    });

    it('two yeses at once, and the same yes delivered twice, connect once', async () => {
      const { parent } = await heldConsent();

      await Promise.all([
        say(parent, YES, { providerId: `resent-${parent.userId}` }),
        say(parent, YES, { providerId: `resent-${parent.userId}` }),
        say(parent, YES),
        say(parent, YES),
      ]);
      const later = await say(parent, YES, { providerId: `resent-${parent.userId}` });

      expect(later).toEqual({ status: 'duplicate' });
      expect(h.exchange).toHaveBeenCalledTimes(1);
      expect(h.receipt).toHaveBeenCalledTimes(1);
      expect(await connected(parent.familyId)).toEqual(ROWS[to]);
    });

    it('their no connects nothing, says so, and a later yes finds nothing', async () => {
      const { parent, link } = await heldConsent();

      expect(await say(parent, NO)).toEqual({ status: 'google_connect_answered', spoke: true });
      await say(parent, YES);

      expectNothingBegan();
      expect(await connected(parent.familyId)).toEqual([]);
      expect(texted()).toEqual(['[google_connect_confirm]', '[google_connect_left_out]']);
      expect(await auditVerbs(link.tokenId)).toEqual([
        'google_connect_held',
        'google_connect_declined',
      ]);
    });

    it('a reply that is neither, or that could not be read, connects nothing', async () => {
      const { parent } = await heldConsent();

      expect((await say(parent, 'what is this?')).status).toBe('ignored');
      expect(readIntent).toHaveBeenCalledTimes(1);
      const { parent: unread } = await heldConsent();
      readIntent.mockRejectedValueOnce(new Error('model down'));
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      expect((await say(unread, YES)).status).toBe('ignored');
      expect(readIntent).toHaveBeenCalledTimes(2);

      expectNothingBegan();
    });

    it('another parent of the family cannot answer for them', async () => {
      const { parent } = await heldConsent();
      const other = await seedParent();
      await db.database
        .insert(schema.familyMembers)
        .values({ familyId: parent.familyId, userId: other.userId, role: 'co_parent' });

      await say(other, YES);

      expect(readIntent).not.toHaveBeenCalled();
      expectNothingBegan();
      await say(parent, YES);
      expect(await connected(parent.familyId, parent.userId)).toEqual(ROWS[to]);
    });

    it('a yes in the middle of the onboarding walk answers it', async () => {
      const { parent } = await heldConsent();
      await createSession(db.database, {
        phoneE164: parent.phone,
        state: 'awaiting_cold_start',
        sourceCode: null,
      });

      expect(await say(parent, YES)).toEqual({ status: 'google_connect_answered', spoke: true });

      expect(await connected(parent.familyId, parent.userId)).toEqual(ROWS[to]);
    });

    it.each([
      ['a stop', { intent: 'stop', confirmation: null }],
      ['a text the opt-out read could not read', null],
    ])('%s answers nothing', async (what, reading) => {
      const { parent } = await heldConsent();
      readOptOut.mockResolvedValueOnce(reading);

      // What each of those turns becomes is its own path's test; here, only that it is not a yes.
      // Its own words: the opt-out read is cached by text.
      await say(parent, `${YES} (${what}, ${to})`).catch(() => undefined);

      expect(readOptOut).toHaveBeenCalledTimes(1);
      expect(readIntent).not.toHaveBeenCalled();
      expectNothingBegan();
      expect(await connected(parent.familyId)).toEqual([]);
    });

    it('a yes in a group is not their own thread', async () => {
      const { parent } = await heldConsent();

      await say(parent, YES, { isGroup: true, chatId: 'family-group', transport: 'imessage' });

      expect(readIntent).not.toHaveBeenCalled();
      expectNothingBegan();
      await say(parent, YES);
      expect(await connected(parent.familyId, parent.userId)).toEqual(ROWS[to]);
    });

    it('a yes sent before the question, or after Hale said something else, is not its answer', async () => {
      const { parent: early } = await heldConsent();
      await say(early, YES, { sentAt: new Date(Date.now() - 1_000) });

      const { parent } = await heldConsent();
      await db.database.insert(schema.channelMessages).values({
        familyId: parent.familyId,
        parentUserId: parent.userId,
        channel: 'sms',
        direction: 'out',
        category: 'reply',
        status: 'sent',
        providerMessageId: `said-${parent.userId}`,
        sentAt: new Date(),
      });
      await say(parent, YES);

      expect(readIntent).not.toHaveBeenCalled();
      expectNothingBegan();
      // Positive control: the same question, with neither.
      const { parent: plain } = await heldConsent();
      await say(plain, YES);
      expect(readIntent).toHaveBeenCalledTimes(1);
    });

    it.each([
      [1_000, false],
      [4_999, false],
      [5_000, false],
      [5_001, true],
    ])(
      'a yes sent %i ms after the question was handed to Linq, which took it at 5000, answers: %s',
      async (at, answers) => {
        const parent = await seedParent();
        const link = await mint(parent, to);
        await confirmInThread(link);
        const state = await consentState(link);
        const claimedAt = Date.now();
        h.linq.mockImplementationOnce(async () => {
          vi.setSystemTime(new Date(claimedAt + 5_000));
          return { providerMessageId: 'out-slow', chatId: null };
        });
        expect(await returnFromGoogle(link, state)).toBe('confirm');

        await say(parent, YES, {
          receivedAt: new Date(claimedAt + at),
          sentAt: new Date(claimedAt + at),
        });

        expect(readIntent).toHaveBeenCalledTimes(answers ? 1 : 0);
        expect(h.exchange).toHaveBeenCalledTimes(answers ? 1 : 0);
        expect(await connected(parent.familyId)).toEqual(answers ? ROWS[to] : []);
      },
    );

    it.each([null, undefined])(
      'a yes with no sent time of its own (%s) is not its answer',
      async (sentAt) => {
        const { parent } = await heldConsent();
        const { parent: dated } = await heldConsent();

        await say(parent, YES, { sentAt });
        expect(readIntent).not.toHaveBeenCalled();
        expectNothingBegan();

        await say(dated, YES);
        expect(await connected(dated.familyId, dated.userId)).toEqual(ROWS[to]);
      },
    );

    /** Every way a row can end, written as another Hale text in this parent's thread. */
    async function anotherText(
      parent: Parent,
      row: Partial<typeof schema.channelMessages.$inferInsert>,
    ) {
      await db.database.insert(schema.channelMessages).values({
        familyId: parent.familyId,
        parentUserId: parent.userId,
        channel: 'sms',
        direction: 'out',
        category: 'reminder',
        status: 'failed',
        ...row,
      });
    }

    it.each([
      ['is on its way', { errorCode: 'send_in_flight' }, 0],
      ['timed out', { errorCode: 'unconfirmed:timeout' }, 0],
      ['timed out on a retry', { errorCode: 'unconfirmed:timeout:retry:1' }, 0],
      ['failed in a way that proves nothing', { errorCode: 'timeout' }, 0],
      ['is queued', { status: 'queued' as const }, 0],
      ['began before the question and is still on its way', { errorCode: 'send_in_flight' }, 60],
      ['began before the question and timed out', { errorCode: 'unconfirmed:network' }, 60],
      [
        'was written as sent before Linq had answered',
        {
          status: 'sent' as const,
          sentAt: START,
          sendRecordedAt: new Date(START.getTime() - 7_000),
        },
        7,
      ],
    ])('another text that %s retires the question', async (_what, row, secondsBefore) => {
      const { parent } = await heldConsent();
      await anotherText(parent, {
        ...row,
        createdAt: new Date(Date.now() - secondsBefore * 1_000),
      });

      await say(parent, YES);

      expect(readIntent).not.toHaveBeenCalled();
      expectNothingBegan();
      expect(await connected(parent.familyId)).toEqual([]);
    });

    it('another text with no chat of its own retires a question asked in a chat', async () => {
      const { parent } = await heldConsent();
      await db.database
        .update(schema.channelMessages)
        .set({ providerChatId: 'own-chat' })
        .where(eq(schema.channelMessages.parentUserId, parent.userId));
      await anotherText(parent, { errorCode: 'send_in_flight', createdAt: new Date() });

      await say(parent, YES, { transport: 'imessage', chatId: 'own-chat' });

      expect(readIntent).not.toHaveBeenCalled();
      expectNothingBegan();
    });

    it.each([
      ['was never sent', { status: 'suppressed_quiet_hours' as const }, 0],
      ['was a question given up before it left', { errorCode: 'overtaken' }, 0],
      ['crashed long before the question', { errorCode: 'send_in_flight' }, 301],
      ['was refused before the question', { errorCode: 'http_400' }, 1],
      [
        'was taken by Linq just before it',
        {
          status: 'sent' as const,
          providerMessageId: 'taken',
          sentAt: START,
          sendRecordedAt: new Date(START.getTime() - 1_000),
        },
        0,
      ],
      [
        'was written as sent long before it',
        {
          status: 'sent' as const,
          sentAt: START,
          sendRecordedAt: new Date(START.getTime() - 301_000),
        },
        301,
      ],
      ['is in another chat', { errorCode: 'send_in_flight', providerChatId: 'family-group' }, 0],
    ])('another text that %s leaves the question standing', async (what, row, secondsBefore) => {
      const { parent } = await heldConsent();
      if (what === 'is in another chat') {
        await db.database
          .update(schema.channelMessages)
          .set({ providerChatId: 'own-chat' })
          .where(eq(schema.channelMessages.parentUserId, parent.userId));
      }
      await anotherText(parent, {
        ...row,
        createdAt: new Date(Date.now() - secondsBefore * 1_000),
      });

      await say(parent, YES, { transport: 'imessage', chatId: 'own-chat' });

      expect(await connected(parent.familyId, parent.userId)).toEqual(ROWS[to]);
    });

    it('a question Linq took and Hale has not recorded yet has no answer', async () => {
      const { parent } = await heldConsent();
      const [asked] = await db.database
        .update(schema.channelMessages)
        .set({ sendRecordedAt: null, status: 'failed', errorCode: 'send_in_flight' })
        .where(
          and(
            eq(schema.channelMessages.parentUserId, parent.userId),
            eq(schema.channelMessages.templateKey, 'connector:confirm'),
          ),
        )
        .returning({ id: schema.channelMessages.id });

      const early = { providerId: `early-${parent.userId}` };
      await say(parent, YES, early);
      expect(readIntent).not.toHaveBeenCalled();
      expectNothingBegan();

      // The same text again, once the question is on the books, is the control.
      await db.database
        .update(schema.channelMessages)
        .set({ sendRecordedAt: new Date(), status: 'sent', errorCode: null })
        .where(eq(schema.channelMessages.id, asked?.id ?? ''));
      await say(parent, YES, early);
      expect(await connected(parent.familyId, parent.userId)).toEqual(ROWS[to]);
    });

    it('asking for another link drops the consent that waited', async () => {
      const { parent, link } = await heldConsent();

      await mint(parent, to);
      await say(parent, YES);

      expect(readIntent).not.toHaveBeenCalled();
      expectNothingBegan();
      expect(await heldCodes(parent)).toEqual([]);
      expect(await auditVerbs(link.tokenId)).toEqual(['google_connect_held']);
    });

    it('the rest of the same ask does not', async () => {
      const { parent } = await heldConsent();

      await offerConnectorLinks(db.database, {
        familyId: parent.familyId,
        parentUserId: parent.userId,
        providers: ['gmail'],
        invalidatePrior: false,
        now: new Date(),
      });
      await say(parent, YES);

      expect(await connected(parent.familyId, parent.userId)).toEqual(ROWS[to]);
    });

    it.each([
      [
        'the family asked to be erased',
        'erasure_scheduled',
        (parent: Parent) =>
          db.database
            .update(schema.families)
            .set({ scheduledDeletionAt: new Date() })
            .where(eq(schema.families.id, parent.familyId)),
      ],
      [
        'an operator hold is standing on their number',
        'held',
        (parent: Parent) =>
          db.database.insert(schema.optOutHeldMessages).values({
            phoneHash: phoneBlindIndex(parent.phone),
            providerMessageId: `held-${parent.userId}`,
            heldAt: new Date(),
            nextReadAt: new Date(),
            kind: 'id_collision',
          }),
      ],
    ])('a yes after %s connects nothing', async (_what, reason, change) => {
      const { parent } = await heldConsent();
      // The model is still reading the yes when it happens, so every earlier check passed.
      readIntent.mockImplementationOnce(async ({ reply }) => {
        await change(parent);
        return { intent: 'assent', verbatim: reply, interpretation: 'x', candidateRefusal: null };
      });

      expect(await say(parent, YES)).toEqual({ status: 'google_connect_answered', spoke: false });

      expectNothingBegan();
      expect(await connected(parent.familyId)).toEqual([]);
      expect(await heldCodes(parent)).toEqual([]);
      expect(refusals()).toEqual([reason]);
    });

    it('a yes after Google stops honouring the code earns a fresh link, and connects nothing', async () => {
      const { parent } = await heldConsent();
      vi.setSystemTime(new Date(Date.now() + 10 * 60_000 + 1_000));

      expect(await say(parent, YES)).toEqual({ status: 'google_connect_answered', spoke: true });

      expect(h.exchange).not.toHaveBeenCalled();
      expect(h.freshLink.mock.calls.map(([, args]) => args)).toEqual([
        expect.objectContaining({
          familyId: parent.familyId,
          parentUserId: parent.userId,
          provider: to,
        }),
      ]);
      expect(await connected(parent.familyId)).toEqual([]);
    });

    it('a parent seat that ended while it waited connects nothing', async () => {
      const { parent } = await heldConsent();
      await db.database
        .update(schema.familyMembers)
        .set({ role: 'grandparent' })
        .where(eq(schema.familyMembers.userId, parent.userId));

      expect(await say(parent, YES)).toEqual({ status: 'google_connect_answered', spoke: false });

      expectNothingBegan();
      expect(refusals()).toEqual(['no_parent_seat']);
    });

    it("the other parent's Google account is refused and said so", async () => {
      const { parent } = await heldConsent();
      const other = await seedParent();
      await db.database.insert(schema.integrations).values({
        familyId: parent.familyId,
        userId: other.userId,
        provider: 'gcal',
        status: 'active',
        oauthTokensEncrypted: 'sealed',
        googleAccountKey: googleAccountBlindIndex('google-account'),
      });

      expect(await say(parent, YES)).toEqual({ status: 'google_connect_answered', spoke: true });

      expect(await connected(parent.familyId, parent.userId)).toEqual([]);
      expect(texted()).toEqual(['[google_connect_confirm]', '[google_connect_other_parent]']);
      expect(h.receipt).not.toHaveBeenCalled();
    });

    it.each([
      ['the model wrote nothing', () => setSharedSpokenLineWriter({ write: async () => null })],
      ['Linq refused it', () => h.linq.mockRejectedValue(new LinqSendError('down', 500, true))],
    ])('when the question cannot be asked (%s), nothing waits for a yes', async (_why, breakIt) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const parent = await seedParent();
      const link = await mint(parent, to);
      await confirmInThread(link);
      const state = await consentState(link);
      breakIt();

      expect(await returnFromGoogle(link, state)).toBe('error');
      await say(parent, YES);

      expect(readIntent).not.toHaveBeenCalled();
      expectNothingBegan();
      const [row] = await db.database
        .select({ code: schema.channelSigninTokens.heldCodeEncrypted })
        .from(schema.channelSigninTokens)
        .where(eq(schema.channelSigninTokens.id, link.tokenId));
      expect(row?.code).toBeNull();
    });

    it.each([
      ['own-chat', true],
      ['another-chat', false],
    ])('asked in their 1:1 iMessage chat, a yes in %s answers it: %s', async (chatId, answers) => {
      const parent = await seedParent();
      await db.database.insert(schema.channelMessages).values({
        familyId: parent.familyId,
        parentUserId: parent.userId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        status: 'delivered',
        providerMessageId: `seed-${parent.userId}`,
        providerChatId: 'own-chat',
        inGroup: false,
        sentAt: new Date(),
      });
      const link = await mint(parent, to);
      await confirmInThread(link);
      expect(await returnFromGoogle(link, await consentState(link))).toBe('confirm');
      expect(h.linq.mock.calls.map(([input]) => [input.door, input.chatId])).toEqual([
        ['imessage', 'own-chat'],
      ]);

      await say(parent, YES, { transport: 'imessage', chatId });

      expect(readIntent).toHaveBeenCalledTimes(answers ? 1 : 0);
      expect(h.exchange).toHaveBeenCalledTimes(answers ? 1 : 0);
      expect(await connected(parent.familyId, parent.userId)).toEqual(answers ? ROWS[to] : []);
    });
  });

  it('a Calendar consent and a Gmail one in a row are asked about together, and one yes answers both', async () => {
    const parent = await seedParent();
    const minted = await offerConnectorLinks(db.database, {
      familyId: parent.familyId,
      parentUserId: parent.userId,
      providers: ['gcal', 'gmail'],
      now: new Date(),
    });
    if (minted.status !== 'minted') throw new Error(minted.status);
    const asked: unknown[] = [];
    setSharedSpokenLineWriter({
      write: async (request) => {
        asked.push(request.facts?.services);
        return `[${request.purpose}]`;
      },
    });
    for (const [n, to] of (['gcal', 'gmail'] as const).entries()) {
      vi.setSystemTime(new Date(Date.now() + COOLDOWN_PASSED_MS));
      const link = linkFrom(minted.urls[n] ?? '', to, '');
      await tap(link);
      const opened = await tap(link, lastCode());
      link.tokenId = new URL(opened.redirect ?? '', APP).searchParams.get('link') ?? '';
      expect(await returnFromGoogle(link, await consentState(link))).toBe('confirm');
    }
    expect(asked).toEqual(['Google Calendar', 'Google Calendar, Gmail']);
    h.exchange.mockResolvedValueOnce({ accessToken: 'ya29.c', scope: SCOPES.gcal });

    expect(await say(parent, YES)).toEqual({ status: 'google_connect_answered', spoke: true });

    expect(await connected(parent.familyId, parent.userId)).toEqual(['gcal', 'gmail']);
  });

  function codesExchanged(): unknown[] {
    return h.exchange.mock.calls.map(([input]) => input.code);
  }

  const OVERLAPPING = TARGETS.flatMap((first) =>
    TARGETS.map((second) => [first, second] as const),
  ).filter(([first, second]) => ROWS[first].some((row) => ROWS[second].includes(row)));

  describe.each(OVERLAPPING)(
    'a second consent for the same service (%s, then %s)',
    (first, second) => {
      it('drops the first, and one yes exchanges the second alone', async () => {
        const parent = await seedParent();
        const [earlier, later] = await mintPair(parent, [first, second]);
        await returnFromGoogle(earlier, await atGoogle(earlier), 'allow', 'earlier-code');
        // Positive control: the earlier consent was waiting, and a yes would have taken it.
        expect(await heldCodes(parent)).toEqual([earlier.tokenId]);
        const asked: unknown[] = [];
        setSharedSpokenLineWriter({
          write: async (request) => {
            asked.push(request.facts?.services);
            return `[${request.purpose}]`;
          },
        });

        expect(await returnFromGoogle(later, await atGoogle(later), 'allow', 'later-code')).toBe(
          'confirm',
        );

        expect(await heldCodes(parent)).toEqual([later.tokenId]);
        expect(asked).toEqual([
          { gcal: 'Google Calendar', gmail: 'Gmail', google: 'Gmail, Google Calendar' }[second],
        ]);
        expect(await say(parent, YES)).toEqual({ status: 'google_connect_answered', spoke: true });
        expect(codesExchanged()).toEqual(['later-code']);
        expect(await connected(parent.familyId, parent.userId)).toEqual(ROWS[second]);
        expect(await auditVerbs(earlier.tokenId)).toEqual(['google_connect_held']);
      });

      it.each([
        ['timed out', () => h.linq.mockRejectedValue(new LinqSendError('timeout', 0, false))],
        ['was refused', () => h.linq.mockRejectedValue(new LinqSendError('linq_400', 400, true))],
        ['was not written', () => setSharedSpokenLineWriter({ write: async () => null })],
      ])('when its question %s, a yes connects neither', async (_what, breakIt) => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const parent = await seedParent();
        const [earlier, later] = await mintPair(parent, [first, second]);
        await returnFromGoogle(earlier, await atGoogle(earlier), 'allow', 'earlier-code');
        expect(await heldCodes(parent)).toEqual([earlier.tokenId]);
        const state = await atGoogle(later);
        breakIt();

        expect(await returnFromGoogle(later, state, 'allow', 'later-code')).toBe('error');
        await say(parent, YES);

        expect(await heldCodes(parent)).toEqual([]);
        expect(readIntent).not.toHaveBeenCalled();
        expect(h.exchange).not.toHaveBeenCalled();
      });

      it('for another family of theirs drops the first too', async () => {
        const parent = await seedParent();
        const otherFamily = await seatInAnotherFamily(parent);
        const [earlier, later] = await mintPair(parent, [first, second], otherFamily);
        await returnFromGoogle(earlier, await atGoogle(earlier), 'allow', 'earlier-code');
        expect(await heldCodes(parent)).toEqual([earlier.tokenId]);

        await returnFromGoogle(later, await atGoogle(later), 'allow', 'later-code');
        expect(await heldCodes(parent)).toEqual([later.tokenId]);
        await say(parent, YES);

        expect(codesExchanged()).toEqual(['later-code']);
        expect(await connected(parent.familyId)).toEqual([]);
        expect(await connected(otherFamily, parent.userId)).toEqual(ROWS[second]);
      });
    },
  );

  describe('a Gmail consent after a Calendar one that still waits', () => {
    async function calendarWaits() {
      const parent = await seedParent();
      const [calendar, mail] = await mintPair(parent, ['gcal', 'gmail']);
      await returnFromGoogle(calendar, await atGoogle(calendar), 'allow', 'calendar-code');
      return { parent, calendar, mail, state: await atGoogle(mail) };
    }

    it('keeps it, and one yes exchanges one code for each', async () => {
      const { parent, calendar, mail, state } = await calendarWaits();

      expect(await returnFromGoogle(mail, state, 'allow', 'mail-code')).toBe('confirm');

      expect((await heldCodes(parent)).sort()).toEqual([calendar.tokenId, mail.tokenId].sort());
      await say(parent, YES);
      expect(codesExchanged().sort()).toEqual(['calendar-code', 'mail-code']);
    });

    it('drops it when it belongs to another family of theirs', async () => {
      const parent = await seedParent();
      const otherFamily = await seatInAnotherFamily(parent);
      const [calendar, mail] = await mintPair(parent, ['gcal', 'gmail'], otherFamily);
      await returnFromGoogle(calendar, await atGoogle(calendar), 'allow', 'calendar-code');
      expect(await heldCodes(parent)).toEqual([calendar.tokenId]);

      await returnFromGoogle(mail, await atGoogle(mail), 'allow', 'mail-code');

      expect(await heldCodes(parent)).toEqual([mail.tokenId]);
      await say(parent, YES);
      expect(codesExchanged()).toEqual(['mail-code']);
      expect(await connected(parent.familyId)).toEqual([]);
      expect(await connected(otherFamily, parent.userId)).toEqual(['gmail']);
    });

    it('drops it once Google no longer honours it', async () => {
      const { parent, calendar, mail, state } = await calendarWaits();
      expect(await heldCodes(parent)).toEqual([calendar.tokenId]);
      await db.database
        .update(schema.channelSigninTokens)
        .set({ heldAt: new Date(Date.now() - 10 * 60_000 - 1_000) })
        .where(eq(schema.channelSigninTokens.id, calendar.tokenId));

      await returnFromGoogle(mail, state, 'allow', 'mail-code');

      expect(await heldCodes(parent)).toEqual([mail.tokenId]);
    });

    it('when the second question timed out, a yes connects neither', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const { parent, mail, state } = await calendarWaits();
      h.linq.mockRejectedValueOnce(new LinqSendError('timeout', 0, false));

      expect(await returnFromGoogle(mail, state)).toBe('error');
      await say(parent, YES);

      expect(await heldCodes(parent)).toEqual([]);
      expect(readIntent).not.toHaveBeenCalled();
      expect(h.exchange).not.toHaveBeenCalled();
    });

    it('when the second question could not be bound to them, a yes connects neither', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const { parent, mail, state } = await calendarWaits();
      h.linq.mockImplementationOnce(async () => {
        vi.stubEnv('APP_ENCRYPTION_KEY', '');
        return { providerMessageId: 'out-unbound', chatId: null };
      });

      const status = await returnFromGoogle(mail, state);
      vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
      await say(parent, YES);

      expect(status).toBe('error');
      expect(await heldCodes(parent)).toEqual([]);
      expect(readIntent).not.toHaveBeenCalled();
      expect(h.exchange).not.toHaveBeenCalled();
    });

    it.each([
      ['not written', () => setSharedSpokenLineWriter({ write: async () => null })],
      ['refused', () => h.linq.mockRejectedValue(new LinqSendError('linq_400', 400, true))],
    ])(
      'when the second question was %s, the reply the first one got is not given back',
      async (_what, breakIt) => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { parent, calendar, mail, state } = await calendarWaits();
        expect(await heldCodes(parent)).toEqual([calendar.tokenId]);
        await say(parent, 'what is on this saturday');
        readIntent.mockClear();
        breakIt();

        expect(await returnFromGoogle(mail, state, 'allow', 'mail-code')).toBe('error');
        await say(parent, YES);

        expect(await heldCodes(parent)).toEqual([]);
        expect(readIntent).not.toHaveBeenCalled();
        expect(h.exchange).not.toHaveBeenCalled();
      },
    );

    it('when it is asked, its own first reply answers for both', async () => {
      const { parent, mail, state } = await calendarWaits();
      await say(parent, 'what is on this saturday');

      expect(await returnFromGoogle(mail, state, 'allow', 'mail-code')).toBe('confirm');
      await say(parent, YES);

      expect(codesExchanged().sort()).toEqual(['calendar-code', 'mail-code']);
    });

    it.each(['written', 'sent'])(
      'a yes while the second question is being %s takes nothing, and a later one takes nothing too',
      async (moment) => {
        const { parent, mail, state } = await calendarWaits();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        setSharedSpokenLineWriter({
          write: async ({ purpose }) => {
            if (moment === 'written') await say(parent, YES);
            return `[${purpose}]`;
          },
        });
        h.linq.mockImplementationOnce(async () => {
          if (moment === 'sent') await say(parent, YES);
          return { providerMessageId: 'out-second', chatId: null };
        });

        expect(await returnFromGoogle(mail, state)).toBe(
          { written: 'error', sent: 'confirm' }[moment],
        );
        await say(parent, YES);

        expect(readIntent).not.toHaveBeenCalled();
        expect(h.exchange).not.toHaveBeenCalled();
      },
    );

    it('a consent whose question was never asked stops holding the first up once it is dead', async () => {
      const { parent, calendar, mail, state } = await calendarWaits();
      await returnFromGoogle(mail, state, 'allow', 'mail-code');
      const tokens = schema.channelSigninTokens;
      const [first] = await db.database
        .select({ askId: schema.channelMessages.id })
        .from(schema.channelMessages)
        .where(eq(schema.channelMessages.dedupeKey, `connector:confirm:${calendar.tokenId}`));
      // As a crash before the second question left it.
      await db.database
        .delete(schema.channelMessages)
        .where(eq(schema.channelMessages.dedupeKey, `connector:confirm:${mail.tokenId}`));
      await db.database
        .update(tokens)
        .set({ heldAskId: first?.askId })
        .where(eq(tokens.id, calendar.tokenId));
      await db.database
        .update(tokens)
        .set({ heldAskId: null, heldAskEncrypted: null })
        .where(eq(tokens.id, mail.tokenId));

      const text = { providerId: `twice-${parent.userId}` };
      await say(parent, YES, text);
      expect(readIntent).not.toHaveBeenCalled();

      vi.setSystemTime(new Date(Date.now() + 10 * 60_000 + 1_000));
      expect(await say(parent, YES, text)).toEqual({
        status: 'google_connect_answered',
        spoke: true,
      });
      expect(h.exchange).not.toHaveBeenCalled();
      expect(h.freshLink).toHaveBeenCalledTimes(1);
    });
  });

  it('when both have died at Google, a yes earns one text with a fresh link for each', async () => {
    const parent = await seedParent();
    const [calendar, mail] = await mintPair(parent, ['gcal', 'gmail']);
    await returnFromGoogle(calendar, await atGoogle(calendar));
    await returnFromGoogle(mail, await atGoogle(mail));
    vi.setSystemTime(new Date(Date.now() + 10 * 60_000 + 1_000));

    expect(await say(parent, YES)).toEqual({ status: 'google_connect_answered', spoke: true });

    expect(h.exchange).not.toHaveBeenCalled();
    expect(h.freshLink.mock.calls.map(([, args]) => args)).toEqual([
      expect.objectContaining({
        familyId: parent.familyId,
        parentUserId: parent.userId,
        provider: 'both',
      }),
    ]);
  });

  describe("through Linq's door", () => {
    const SIGNING_KEY = Buffer.alloc(32, 9);

    /** One signed webhook, as Linq posts a parent's text in their own chat. */
    async function post(parent: Parent, sentAt: string | undefined, text = YES) {
      seq += 1;
      const now = new Date();
      const body = JSON.stringify({
        api_version: 'v3',
        webhook_version: '2026-02-03',
        event_type: 'message.received',
        event_id: `evt-${seq}`,
        created_at: now.toISOString(),
        data: {
          chat: { id: 'own-chat', is_group: false },
          id: `linq-${seq}`,
          direction: 'inbound',
          sender_handle: { handle: parent.phone, is_me: false },
          parts: [{ type: 'text', value: text }],
          sent_at: sentAt,
          service: 'iMessage',
        },
      });
      const stamp = String(Math.floor(now.getTime() / 1000));
      const mac = createHmac('sha256', SIGNING_KEY)
        .update(`evt-${seq}.${stamp}.${body}`)
        .digest('base64');
      const quiet = () => undefined;
      await handleLinqInboundRequest(
        new Request(`${APP}/api/channels/linq/inbound?version=2026-02-03`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'webhook-id': `evt-${seq}`,
            'webhook-timestamp': stamp,
            'webhook-signature': `v1,${mac}`,
          },
          body,
        }),
        {
          database: db.database,
          intake: intakeDeps,
          enqueue: async () => undefined,
          log: { info: quiet, warn: quiet, error: quiet },
          countOutcome: async () => undefined,
          now: () => now,
          markRead: async () => ({ status: 'accepted' }),
          sendGroupText: async () => ({ providerMessageId: 'group' }),
        } as unknown as Parameters<typeof handleLinqInboundRequest>[1],
      );
    }

    async function askedInOwnChat() {
      vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
      vi.stubEnv('LINQ_WEBHOOK_SECRET', `whsec_${SIGNING_KEY.toString('base64')}`);
      vi.stubEnv('APP_URL', APP);
      const parent = await seedParent();
      const link = await mint(parent, 'gcal');
      await confirmInThread(link);
      await returnFromGoogle(link, await consentState(link));
      const asked = Date.now();
      await db.database
        .update(schema.channelMessages)
        .set({ providerChatId: 'own-chat' })
        .where(eq(schema.channelMessages.parentUserId, parent.userId));
      vi.setSystemTime(new Date(asked + 60_000));
      return { parent, asked };
    }

    it.each([
      ['none', null, []],
      ['before the question', -1_000, []],
      ['after it', 30_000, ['gcal']],
    ])(
      'the sent time a yes is judged by is the one Linq gives (%s), never the clock it arrived at',
      async (_when, offset, rows) => {
        const { parent, asked } = await askedInOwnChat();

        await post(parent, offset === null ? undefined : new Date(asked + offset).toISOString());

        expect(readIntent).toHaveBeenCalledTimes(rows.length);
        expect(await connected(parent.familyId, parent.userId)).toEqual(rows);
      },
    );

    it("a text the door answers itself takes the question's one reply", async () => {
      const { parent, asked } = await askedInOwnChat();

      await post(parent, new Date(asked + 30_000).toISOString(), LINQ_GROUP_TRIGGER_PHRASE.en);
      expect(readOptOut).not.toHaveBeenCalled();
      // Whatever it answered, as if nothing were on the books.
      await db.database
        .delete(schema.channelMessages)
        .where(
          and(
            eq(schema.channelMessages.parentUserId, parent.userId),
            ne(schema.channelMessages.templateKey, 'connector:confirm'),
          ),
        );
      await post(parent, new Date(asked + 40_000).toISOString());

      expect(readIntent).not.toHaveBeenCalled();
      expect(await connected(parent.familyId, parent.userId)).toEqual([]);
    });
  });

  describe('a Google question gets one reply', () => {
    async function heldConsent() {
      const parent = await seedParent();
      const link = await mint(parent, 'gcal');
      await confirmInThread(link);
      expect(await returnFromGoogle(link, await consentState(link))).toBe('confirm');
      return { parent, link };
    }

    async function expectYesConnectsNothing(parent: Parent) {
      readIntent.mockClear();
      expect((await say(parent, YES).catch(() => null))?.status).not.toBe(
        'google_connect_answered',
      );
      expect(readIntent).not.toHaveBeenCalled();
      expect(h.exchange).not.toHaveBeenCalled();
      expect(await connected(parent.familyId)).toEqual([]);
    }

    async function outRows(parent: Parent): Promise<(string | null)[]> {
      const rows = await db.database
        .select({ template: schema.channelMessages.templateKey })
        .from(schema.channelMessages)
        .where(
          and(
            eq(schema.channelMessages.parentUserId, parent.userId),
            eq(schema.channelMessages.direction, 'out'),
          ),
        );
      return rows.map((row) => row.template);
    }

    /** One text of theirs through the machine, left for the coach. */
    async function textsCoach(parent: Parent) {
      const body = 'what is on this saturday';
      expect(await say(parent, body, { providerId: `asked-${parent.userId}` })).toMatchObject({
        status: 'ignored',
        reason: 'no_open_conversation',
      });
      const [row] = await db.database
        .insert(schema.channelMessages)
        .values({
          familyId: parent.familyId,
          parentUserId: parent.userId,
          channel: 'sms',
          direction: 'in',
          category: 'reply',
          status: 'delivered',
          providerMessageId: `asked-${parent.userId}`,
          inGroup: false,
          body,
          sentAt: new Date(),
        })
        .returning({ id: schema.channelMessages.id });
      return {
        family_id: parent.familyId,
        parent_user_id: parent.userId,
        channel_message_id: row?.id ?? '',
        provider_message_id: `asked-${parent.userId}`,
        received_at: new Date().toISOString(),
        in_group: false,
      };
    }

    /** The real router and its coach, over that text. */
    function coachAnswers(
      asked: Awaited<ReturnType<typeof textsCoach>>,
      send: ReplyTransport['send'],
    ) {
      const deps = coachRouterDeps(db.database, send, 'Want me to add swim on Saturday?');
      return routeChannelMessage(deps, asked);
    }

    async function coachTurn(parent: Parent, send: ReplyTransport['send']) {
      return coachAnswers(await textsCoach(parent), send);
    }

    it.each(
      ['true', ''].flatMap((receipts) =>
        [new LinqSendError('timeout', 0, false), new LinqSendError('http_503', 503, false)].map(
          (err) => [receipts, err] as const,
        ),
      ),
    )(
      "a yes to the coach's own question is not its answer, though Linq never confirmed that one (receipts '%s', %s)",
      async (receipts, err) => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.stubEnv('PARENT_SEND_RECEIPT_ENABLED', receipts);
        const { parent } = await heldConsent();
        const send = vi.fn().mockRejectedValue(err);

        await coachTurn(parent, send).catch(() => undefined);

        expect(send.mock.calls.map(([input]) => input.body)).toContain(
          'Want me to add swim on Saturday?',
        );
        // The premise: nothing on the books says the coach spoke.
        expect(await outRows(parent)).toEqual(['connector:confirm']);
        await expectYesConnectsNothing(parent);
      },
    );

    it('nor when Linq took it', async () => {
      const { parent } = await heldConsent();
      const send = vi.fn().mockResolvedValue({ providerMessageId: 'coach-1', channel: 'sms' });

      await coachTurn(parent, send);

      expect(await outRows(parent)).toHaveLength(2);
      await expectYesConnectsNothing(parent);
    });

    it('positive control: with no other text between, the same yes connects', async () => {
      const { parent } = await heldConsent();

      expect(await say(parent, YES)).toEqual({ status: 'google_connect_answered', spoke: true });

      expect(await connected(parent.familyId)).toEqual(['gcal']);
    });

    it.each<[string, () => unknown, Partial<Parameters<typeof handleInboundSms>[1]>, boolean?]>([
      ['neither yes nor no', () => undefined, {}],
      [
        'one the reader could not read',
        () => readIntent.mockRejectedValueOnce(new Error('down')),
        {},
      ],
      ['one sent before it', () => undefined, { sentAt: new Date(START.getTime() - 1_000) }],
      ['one with no sent time', () => undefined, { sentAt: null }],
      ['one the opt-out read could not read', () => readOptOut.mockResolvedValueOnce(null), {}],
      [
        'a crisis',
        () => readOptOut.mockResolvedValueOnce({ intent: 'crisis', confirmation: null }),
        {},
      ],
      ['one over the rate limit', () => undefined, {}, false],
      [
        'one from a chat that did not say what it is',
        () => undefined,
        { isGroup: undefined, transport: 'imessage', chatId: 'unknown' },
      ],
    ])('a first reply that is %s takes its one reply', async (what, arrange, from, allowed) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const { parent } = await heldConsent();
      arrange();
      limited = allowed === false;

      const first = await say(parent, `hm (${what})`, from).catch(() => null);
      limited = false;

      expect(first?.status).not.toBe('google_connect_answered');
      await expectYesConnectsNothing(parent);
    });

    it.each([
      ['was written', 'intake', 1],
      ['was not written', 'intake_unsent', 0],
    ])(
      'a no whose answer %s reaches the door as %s, and is not handed to the coach',
      async (what, outcome, texts) => {
        const { parent, link } = await heldConsent();
        h.linq.mockClear();
        if (what === 'was not written') setSharedSpokenLineWriter({ write: async () => null });
        const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        const enqueue = vi.fn();
        const sentAt = new Date(Date.now() + 1_000);
        const providerId = `no-${parent.userId}`;

        const routed = await routeInboundText(
          { database: db.database, intake: intakeDeps, enqueue, log, countOutcome: async () => {} },
          {
            from: parent.phone,
            body: NO,
            providerId,
            receivedAt: sentAt,
            sentAt,
            isGroup: false,
          },
        );

        expect(routed).toBe(outcome);
        expect(texted()).toHaveLength(texts);
        expect(await auditVerbs(link.tokenId)).toContain('google_connect_declined');
        expect(enqueue).not.toHaveBeenCalled();
        const unsent = log.error.mock.calls.filter(
          ([facts]) => facts.providerMessageId === providerId,
        );
        expect(unsent).toHaveLength(1 - texts);
      },
    );

    it.each([
      ['their text in a group', { isGroup: true, transport: 'imessage', chatId: 'family' }],
      ['the other parent', null],
    ] as const)('%s does not take it', async (_who, group) => {
      const { parent } = await heldConsent();
      const other = await seedParent();
      await db.database
        .insert(schema.familyMembers)
        .values({ familyId: parent.familyId, userId: other.userId, role: 'co_parent' });

      await say(group ? parent : other, 'hm', group ?? {}).catch(() => null);

      expect(await say(parent, YES)).toEqual({ status: 'google_connect_answered', spoke: true });
    });

    it('the reply it got can be delivered again after the process died on it', async () => {
      const { parent } = await heldConsent();
      readIntent.mockRejectedValueOnce(new Error('the process died'));
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await say(parent, YES, { providerId: `again-${parent.userId}` });
      expect(h.exchange).not.toHaveBeenCalled();

      expect(await say(parent, YES, { providerId: `again-${parent.userId}` })).toEqual({
        status: 'google_connect_answered',
        spoke: true,
      });
      expect(h.exchange).toHaveBeenCalledTimes(1);
    });

    it('a text of theirs while it is being written leaves it unasked', async () => {
      const parent = await seedParent();
      const link = await mint(parent, 'gcal');
      await confirmInThread(link);
      const state = await consentState(link);
      setSharedSpokenLineWriter({
        write: async ({ purpose }) => {
          await say(parent, 'what is on this saturday');
          return `[${purpose}]`;
        },
      });

      expect(await returnFromGoogle(link, state)).toBe('error');

      expect(texted()).toEqual([]);
      expect(await heldCodes(parent)).toEqual([]);
    });

    it('one that was not asked does not stand in the way of the next', async () => {
      const parent = await seedParent();
      const [calendar, mail] = await mintPair(parent, ['gcal', 'gmail']);
      const state = await atGoogle(calendar);
      setSharedSpokenLineWriter({
        write: async ({ purpose }) => {
          await say(parent, 'what is on this saturday');
          return `[${purpose}]`;
        },
      });
      expect(await returnFromGoogle(calendar, state)).toBe('error');
      setSharedSpokenLineWriter({ write: async ({ purpose }) => `[${purpose}]` });

      expect(await returnFromGoogle(mail, await atGoogle(mail))).toBe('confirm');
      expect(await say(parent, YES)).toEqual({ status: 'google_connect_answered', spoke: true });

      expect(await connected(parent.familyId)).toEqual(['gmail']);
    });

    it('a text of theirs while it is on its way leaves it unanswerable', async () => {
      const parent = await seedParent();
      const link = await mint(parent, 'gcal');
      await confirmInThread(link);
      const state = await consentState(link);
      h.linq.mockImplementationOnce(async () => {
        await say(parent, 'what is on this saturday');
        return { providerMessageId: 'out-overtaken', chatId: null };
      });

      expect(await returnFromGoogle(link, state)).toBe('confirm');

      await expectYesConnectsNothing(parent);
    });

    describe('anything else Hale sends them', () => {
      const body = 'Want me to add swim on Saturday?';
      /** Linq's 2xx, in both its shapes: a new chat and a message into one. */
      const accepted = () => {
        seq += 1;
        const message = { id: `taken-${seq}` };
        return Response.json({ message, chat: { id: 'new-chat', message } });
      };
      const answers: Record<string, typeof fetch> = {
        'takes it': async () => accepted(),
        'times out': () => Promise.reject(Object.assign(new Error('x'), { name: 'AbortError' })),
        'answers 503': async () => new Response('{}', { status: 503 }),
        'answers 429': async () => new Response('{}', { status: 429 }),
        'answers without a message id': async () => new Response('{}', { status: 200 }),
        'refuses it': async () => new Response('{}', { status: 400 }),
      };
      const takes = answers['takes it'] as typeof fetch;

      beforeEach(() => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
        vi.stubEnv('LINQ_FROM_E164', '+14165550199');
        vi.stubEnv('LINQ_VOICE_MEMOS_ENABLED', 'true');
      });

      /** Hale's own production door, with Linq's answer scripted. */
      const unprompted = (to: string, fetch: typeof globalThis.fetch): Promise<unknown> =>
        createOutboundTransport({ fetch })
          .send({ to, body })
          .catch((err: unknown) => err);

      async function inChat(parent: Parent, chatId: string, inGroup = false) {
        await db.database.insert(schema.channelMessages).values({
          familyId: parent.familyId,
          parentUserId: parent.userId,
          channel: 'imessage',
          direction: 'in',
          category: 'reply',
          status: 'delivered',
          providerMessageId: `in-${chatId}-${parent.userId}`,
          providerChatId: chatId,
          inGroup,
          sentAt: new Date(START.getTime() - 60_000),
        });
      }

      /** The database refuses the next `times` updates. */
      function updatesFail(times: number) {
        let left = times;
        h.database = new Proxy(db.database, {
          get(target, key) {
            if (key === 'update' && left > 0) {
              left -= 1;
              throw new Error('down');
            }
            const value = Reflect.get(target, key);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      }

      afterEach(() => {
        h.database = db.database;
        vi.unstubAllGlobals();
      });

      it.each(
        Object.entries(answers).flatMap(([answer, fetch]) => [
          [answer, 'on', fetch] as const,
          [answer, 'off', fetch] as const,
        ]),
      )(
        'a yes while the coach answers a text from before the consent is not its answer (Linq %s, receipts %s)',
        async (_answer, receipts, answer) => {
          vi.spyOn(console, 'error').mockImplementation(() => undefined);
          vi.stubEnv('PARENT_SEND_RECEIPT_ENABLED', receipts === 'on' ? 'true' : '');
          const parent = await seedParent();
          const link = await mint(parent, 'gcal');
          await confirmInThread(link);
          const state = await consentState(link);
          const asked = await textsCoach(parent);
          expect(await returnFromGoogle(link, state)).toBe('confirm');
          const inFlight = vi.fn<typeof fetch>(async (...request) => {
            await say(parent, YES).catch(() => undefined);
            return answer(...request);
          });

          await coachAnswers(asked, async (input) => {
            const transport = createOutboundTransport({ fetch: inFlight });
            const sent = await transport.send({ to: parent.phone, body: input.body });
            return { providerMessageId: sent.providerMessageId, channel: 'sms' };
          }).catch(() => undefined);

          expect(inFlight).toHaveBeenCalled();
          expect(h.exchange).not.toHaveBeenCalled();
          await expectYesConnectsNothing(parent);
        },
      );

      it.each(Object.entries(answers))(
        'ends what waits before it leaves (Linq %s)',
        async (_what, answer) => {
          const { parent, link } = await heldConsent();
          expect(await heldCodes(parent)).toEqual([link.tokenId]);
          const waiting: string[][] = [];

          await unprompted(parent.phone, async (...request) => {
            waiting.push(await heldCodes(parent));
            return answer(...request);
          });

          expect(waiting).toEqual([[]]);
          await expectYesConnectsNothing(parent);
        },
      );

      const intoChat: [string, (chatId: string, fetch: typeof globalThis.fetch) => unknown][] = [
        ['a text', (chatId, fetch) => sendLinqChatMessage({ chatId, text: body, fetch })],
        [
          'a text that carries any other mark',
          (chatId, fetch) =>
            sendLinqChatMessage({
              chatId,
              text: body,
              heldQuestion: Symbol('held question') as unknown as HeldQuestion,
              fetch,
            }),
        ],
        [
          'a reply',
          (chatId, fetch) => createChatReplyTransport({ chatId, fetch }).send({ to: '', body }),
        ],
        [
          'a reply with the mark on it',
          (chatId, fetch) =>
            createChatReplyTransport({ chatId, fetch }).send({
              to: '',
              body,
              heldQuestion: HELD_QUESTION,
            }),
        ],
        [
          'a location request',
          (chatId, fetch) =>
            createChatReplyTransport({ chatId, fetch }).requestLocation?.({ chatId }),
        ],
        [
          'a voice memo',
          (chatId, fetch) => sendLinqVoiceMemo({ chatId, audio: { attachmentId: 'memo' }, fetch }),
        ],
        [
          'a poll',
          (chatId, fetch) => sendLinqPoll({ chatId, options: ['swim', 'skating'], fetch }),
        ],
        [
          'an edit',
          (chatId, fetch) =>
            applyLinqEdit({
              decider: {
                decide: async () => ({ edit: { messageId: 'm', partIndex: 0, text: body } }),
              },
              database: db.database,
              familyId: randomUUID(),
              parentUserId: randomUUID(),
              conversationId: randomUUID(),
              chatId,
              now: START,
              read: { audience: 'direct', parentText: 'ok', followUp: body },
              candidates: [
                {
                  messageId: 'm',
                  partIndex: 0,
                  text: 'before',
                  sentAt: START.toISOString(),
                  editsUsed: 0,
                  channelMessageId: randomUUID(),
                },
              ],
              fetch,
            }),
        ],
        [
          'a link preview',
          (chatId, fetch) =>
            sendLinqParts({ chatId, parts: [{ type: 'link', value: APP }], fetch }),
        ],
      ];

      it.each(intoChat)('ends it for %s into their own chat, and no other', async (what, send) => {
        const { parent, link } = await heldConsent();
        const { parent: other, link: theirs } = await heldConsent();
        const [own, group, elsewhere] = [`own ${what}`, `group ${what}`, `elsewhere ${what}`];
        await inChat(parent, own);
        await inChat(parent, group, true);
        const waiting: string[][] = [];
        const fetch = async (...request: Parameters<typeof globalThis.fetch>) => {
          waiting.push(await heldCodes(parent));
          return takes(...request);
        };

        for (const chatId of [elsewhere, group, own]) {
          await Promise.resolve(send(chatId, fetch)).catch(() => undefined);
        }

        expect(waiting).toEqual([[link.tokenId], [link.tokenId], []]);
        expect(await heldCodes(other)).toEqual([theirs.tokenId]);
      });

      it('ends it in a chat only the question itself is known from', async () => {
        h.linq.mockImplementation(async () => ({
          providerMessageId: 'asked-in-a-new-chat',
          transport: 'imessage',
          chatId: 'opened by the question',
        }));
        const { parent } = await heldConsent();

        await sendLinqChatMessage({ chatId: 'opened by the question', text: body, fetch: takes });

        expect(await heldCodes(parent)).toEqual([]);
      });

      it('ends it for an image to their number', async () => {
        const { parent } = await heldConsent();
        const fetch = vi.fn<typeof globalThis.fetch>(takes);

        await createOutboundTransport({ fetch })
          .sendImage?.({ to: parent.phone, png: new Uint8Array(), filename: 'week.png' })
          .catch(() => undefined);

        expect(fetch).toHaveBeenCalled();
        expect(await heldCodes(parent)).toEqual([]);
      });

      it.each([
        ['typing', startLinqTyping],
        ['no longer typing', stopLinqTyping],
        ['having read theirs', markLinqChatRead],
      ])('%s is nothing sent', async (what, send) => {
        const { parent, link } = await heldConsent();
        await inChat(parent, `own ${what}`);

        await send({ chatId: `own ${what}`, fetch: takes });

        expect(await heldCodes(parent)).toEqual([link.tokenId]);
      });

      it.each([
        ['off', [408, 400], 2],
        ['on', [408, 400], 1],
      ] as const)(
        'ends it whatever the last answer of several was (receipts %s)',
        async (receipts, statuses, calls) => {
          vi.stubEnv('PARENT_SEND_RECEIPT_ENABLED', receipts === 'on' ? 'true' : '');
          vi.stubEnv('ONE_LINQ_KEY_PER_MESSAGE_ENABLED', '');
          const { parent } = await heldConsent();
          const own = `threaded ${receipts}`;
          await inChat(parent, own);
          const left = [...statuses];
          const fetch = vi.fn(async () => new Response('{}', { status: left.shift() }));

          await sendLinqChatMessage({
            chatId: own,
            text: body,
            replyTo: { messageId: 'theirs' },
            fetch,
          }).catch(() => undefined);

          expect(fetch).toHaveBeenCalledTimes(calls);
          expect(await heldCodes(parent)).toEqual([]);
          await expectYesConnectsNothing(parent);
        },
      );

      it.each([
        ['was not taken', () => new Response('{}', { status: 503 })],
        ['was taken', () => accepted()],
      ])('ends one that came back while it was on its way and %s', async (_what, answer) => {
        const parent = await seedParent();
        const link = await mint(parent, 'gcal');
        await confirmInThread(link);
        const state = await consentState(link);

        await unprompted(parent.phone, async () => {
          expect(await returnFromGoogle(link, state)).toBe('confirm');
          return answer();
        });

        await expectYesConnectsNothing(parent);
      });

      it('positive control: a group opened with them in it leaves it standing', async () => {
        const { parent } = await heldConsent();

        await createLinqChat({
          from: '+14165550199',
          to: [parent.phone, '+14165550198'],
          text: body,
          fetch: takes,
        });

        expect(await say(parent, YES)).toEqual({ status: 'google_connect_answered', spoke: true });
      });

      it('a code texted for their other link ends it too', async () => {
        const { parent } = await heldConsent();
        const door = createOutboundTransport({ fetch: takes });

        await createOtpSender({
          sendSms: async (to, text) => {
            await door.send({ to, body: text });
          },
        }).sendCode({ phoneE164: parent.phone, code: '123456' });

        expect(await heldCodes(parent)).toEqual([]);
      });

      it('a question still being asked in that chat is not asked', async () => {
        const { parent: other, link: theirs } = await heldConsent();
        h.linq.mockClear();
        const parent = await seedParent();
        await inChat(parent, 'own-chat-2');
        const link = await mint(parent, 'gcal');
        await confirmInThread(link);
        const state = await consentState(link);
        setSharedSpokenLineWriter({
          write: async ({ purpose }) => {
            await createChatReplyTransport({ chatId: 'own-chat-2', fetch: takes }).send({
              to: parent.phone,
              body,
            });
            return `[${purpose}]`;
          },
        });

        expect(await returnFromGoogle(link, state)).toBe('error');
        expect(texted()).toEqual([]);
        expect(await heldCodes(parent)).toEqual([]);
        expect(await heldCodes(other)).toEqual([theirs.tokenId]);
      });

      it.each([
        ['number', null, '[google_connect_confirm]'],
        ['own chat', 'own-chat-3', '[google_connect_confirm]'],
        ['number, where Linq takes no link', null, '[google_connect_confirm] https://x.test'],
      ])(
        'positive control: the question itself goes out that door to their %s, and its yes connects',
        async (_where, chatId, question) => {
          const real = await vi.importActual<
            typeof import('~/lib/channel/connect/connected-notice')
          >('~/lib/channel/connect/connected-notice');
          const posted: string[] = [];
          vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
            if (init?.method === 'GET') return Response.json({ chats: [] });
            posted.push(String(init?.body));
            return accepted();
          });
          h.linq.mockImplementation(({ door, ...input }) => {
            const ports = real.defaultConnectedNoticePorts();
            return door === 'phone' ? ports.transport.send(input) : ports.imessage?.(input);
          });
          setSharedSpokenLineWriter({
            write: async ({ purpose }) =>
              purpose === 'google_connect_confirm' ? question : `[${purpose}]`,
          });
          const parent = await seedParent();
          if (chatId) await inChat(parent, chatId);
          const link = await mint(parent, 'gcal');
          await confirmInThread(link);

          expect(await returnFromGoogle(link, await consentState(link))).toBe('confirm');
          expect(posted).toHaveLength(1);
          const thread = { transport: 'imessage', chatId: chatId ?? 'new-chat' } as const;
          expect(await say(parent, YES, thread)).toEqual({
            status: 'google_connect_answered',
            spoke: true,
          });
          expect(await connected(parent.familyId)).toEqual(['gcal']);
        },
      );

      it('the question carries the mark, and what Hale says to its reply does not', async () => {
        const { parent } = await heldConsent();
        await say(parent, NO);

        expect(h.linq.mock.calls.map(([input]) => [input.body, input.heldQuestion])).toEqual([
          ['[google_connect_confirm]', HELD_QUESTION],
          ['[google_connect_left_out]', undefined],
        ]);
      });

      it('the mark is set where the question is sent and nowhere else', () => {
        const named = execFileSync('git', ['grep', '-l', '-w', 'HELD_QUESTION', '--', '*.ts'], {
          encoding: 'utf8',
        });
        expect(named.trim().split('\n').sort()).toEqual([
          'lib/auth/connect-link-family.pglite.test.ts',
          'lib/integrations/held-connect.ts',
          'lib/integrations/held-reply.ts',
        ]);
      });

      it('positive control: one to someone else leaves it standing', async () => {
        const { parent } = await heldConsent();

        await unprompted((await seedParent()).phone, takes);

        expect(await say(parent, YES)).toEqual({ status: 'google_connect_answered', spoke: true });
      });

      it('with the flag off asks the database nothing', async () => {
        const { parent, link } = await heldConsent();
        vi.stubEnv('CONNECT_LINK_FAMILY_ENABLED', '');
        h.database = new Proxy(db.database, {
          get() {
            throw new Error('asked');
          },
        });

        expect(await unprompted(parent.phone, takes)).not.toBeInstanceOf(Error);

        expect(await heldCodes(parent)).toEqual([link.tokenId]);
      });

      it('does not leave while what waits cannot be ended, and a retry of it does', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { parent, link } = await heldConsent();
        const fetch = vi.fn<typeof globalThis.fetch>(takes);
        updatesFail(2);

        const refused = await unprompted(parent.phone, fetch);

        expect(refused).toMatchObject({
          name: 'LinqSendError',
          code: HELD_CONSENT_UNENDED,
          permanent: false,
        });
        expect(fetch).not.toHaveBeenCalled();
        expect(await heldCodes(parent)).toEqual([link.tokenId]);
        // A sender that claims its row first lets go of it, and keeps one Linq refused.
        expect(failedSendPatch(readSendRefusal(refused)?.code ?? '')).toEqual({
          status: 'failed',
          errorCode: HELD_CONSENT_UNENDED,
          dedupeKey: null,
        });
        expect(failedSendPatch('http_503')).not.toHaveProperty('dedupeKey');

        expect(await unprompted(parent.phone, fetch)).not.toBeInstanceOf(Error);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(await heldCodes(parent)).toEqual([]);
      });

      it.each(['on', 'off'])(
        "the coach's reply that could not leave goes out when its turn runs again (receipts %s)",
        async (receipts) => {
          vi.spyOn(console, 'error').mockImplementation(() => undefined);
          vi.stubEnv('PARENT_SEND_RECEIPT_ENABLED', receipts === 'on' ? 'true' : '');
          const parent = await seedParent();
          const asked = await textsCoach(parent);
          const fetch = vi.fn<typeof globalThis.fetch>(takes);
          const turn = (failing: number) =>
            coachAnswers(asked, async (input) => {
              updatesFail(failing);
              const door = createOutboundTransport({ fetch });
              const sent = await door
                .send({ to: parent.phone, body: input.body })
                .finally(() => updatesFail(0));
              return { providerMessageId: sent.providerMessageId, channel: 'sms' };
            });

          await expect(turn(2)).rejects.toThrow(HELD_CONSENT_UNENDED);
          expect(fetch).not.toHaveBeenCalled();

          expect(await turn(0)).toMatchObject({ status: 'agent_replied' });
          expect(fetch).toHaveBeenCalledTimes(1);
        },
      );

      it('one failed update costs no text', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { parent } = await heldConsent();
        const fetch = vi.fn<typeof globalThis.fetch>(takes);
        updatesFail(1);

        expect(await unprompted(parent.phone, fetch)).not.toBeInstanceOf(Error);

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(await heldCodes(parent)).toEqual([]);
      });

      it('a text that failed reports its own failure, whatever the database says then', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { parent } = await heldConsent();

        const err = await unprompted(parent.phone, async () => {
          h.database = null;
          return new Response('{}', { status: 503 });
        });

        expect(err).toMatchObject({ name: 'LinqSendError', code: 'http_503' });
      });
    });

    describe('what Hale has on its way when it is asked', () => {
      type Row = Partial<typeof schema.channelMessages.$inferInsert>;
      const ago = (seconds: number) => new Date(START.getTime() - seconds * 1_000);
      const recorded = (seconds: number, row: Row = {}): Row => ({
        status: 'sent',
        sentAt: START,
        sendRecordedAt: ago(seconds),
        createdAt: ago(3_600),
        ...row,
      });

      async function askedBeside(row: Row, ownChat = false) {
        const parent = await seedParent();
        if (ownChat) {
          await db.database.insert(schema.channelMessages).values({
            familyId: parent.familyId,
            parentUserId: parent.userId,
            channel: 'imessage',
            direction: 'in',
            category: 'reply',
            status: 'delivered',
            providerMessageId: `seed-${parent.userId}`,
            providerChatId: 'own-chat',
            inGroup: false,
            sentAt: ago(60),
          });
        }
        await db.database.insert(schema.channelMessages).values({
          familyId: parent.familyId,
          parentUserId: parent.userId,
          channel: 'sms',
          direction: 'out',
          category: 'reminder',
          status: 'failed',
          ...row,
        });
        const link = await mint(parent, 'gcal');
        await confirmInThread(link);
        return { parent, status: await returnFromGoogle(link, await consentState(link)) };
      }

      it.each<[string, Row, boolean?]>([
        ['on its way', { errorCode: 'send_in_flight', createdAt: ago(60) }],
        ['on its way as a retry', { errorCode: 'send_in_flight:retry:1', createdAt: ago(60) }],
        ['unconfirmed', { errorCode: 'unconfirmed:network', createdAt: ago(60) }],
        ['timed out', { errorCode: 'timeout', createdAt: ago(60) }],
        ['answered by a 5xx', { errorCode: 'http_503', createdAt: ago(60) }],
        ["answered by a 5xx with Linq's own code", { errorCode: '3007', createdAt: ago(60) }],
        ['answered by a 408', { errorCode: 'http_408', createdAt: ago(60) }],
        ['answered by a 409', { errorCode: 'http_409', createdAt: ago(60) }],
        ['answered by a 429', { errorCode: 'http_429', createdAt: ago(60) }],
        ['failed for no known reason', { errorCode: 'unknown', createdAt: ago(60) }],
        ['out of tries', { errorCode: 'send_retries_exhausted', createdAt: ago(60) }],
        ['failed with no reason written', { createdAt: ago(60) }],
        ['queued', { status: 'queued', createdAt: ago(60) }],
        ['written as sent, with no id of Linq', recorded(60)],
        ['written as sent 5 minutes ago, with no id of Linq', recorded(300)],
        [
          'in their own chat',
          { errorCode: 'send_in_flight', providerChatId: 'own-chat', createdAt: ago(60) },
          true,
        ],
        ['in no chat of its own', { errorCode: 'send_in_flight', createdAt: ago(60) }, true],
      ])('a text that is %s keeps it from being asked', async (_what, row, ownChat) => {
        const { parent, status } = await askedBeside(row, ownChat);

        expect(status).toBe('error');
        expect(texted()).toEqual([]);
        expect(await heldCodes(parent)).toEqual([]);
        // Whenever that text lands, no yes to it can mean Google.
        await db.database
          .update(schema.channelMessages)
          .set({ status: 'sent', errorCode: null, providerMessageId: `late-${parent.userId}` })
          .where(
            and(
              eq(schema.channelMessages.parentUserId, parent.userId),
              eq(schema.channelMessages.category, 'reminder'),
            ),
          );
        await expectYesConnectsNothing(parent);
      });

      it.each<[string, Row, boolean?]>([
        ['was never sent', { status: 'suppressed_quiet_hours', createdAt: ago(1) }],
        ['crashed over 5 minutes ago', { errorCode: 'send_in_flight', createdAt: ago(301) }],
        ...['http_400', 'http_401', 'http_403', 'http_404', 'http_422'].map(
          (errorCode): [string, Row] => [`got ${errorCode}`, { errorCode, createdAt: ago(1) }],
        ),
        ['had nowhere to go', { errorCode: 'no_send_target', createdAt: ago(1) }],
        ['did not leave', { errorCode: HELD_CONSENT_UNENDED, createdAt: ago(1) }],
        ['had no door to go by', { errorCode: 'not_configured', createdAt: ago(1) }],
        [
          'was refused after it was written as sent',
          recorded(1, { status: 'failed', errorCode: 'http_400' }),
        ],
        ['Linq took', recorded(1, { providerMessageId: 'taken-1' })],
        ['was written as sent over 5 minutes ago', recorded(301)],
        [
          'is in another chat',
          { errorCode: 'send_in_flight', providerChatId: 'family-group', createdAt: ago(1) },
          true,
        ],
      ])('a text that %s does not', async (_what, row, ownChat) => {
        const { parent, status } = await askedBeside(row, ownChat);

        expect(status).toBe('confirm');
        const from = ownChat ? ({ transport: 'imessage', chatId: 'own-chat' } as const) : {};
        await say(parent, YES, from);
        expect(await connected(parent.familyId)).toEqual(['gcal']);
      });

      it.each<[string, Row]>([
        ['written as sent first', { status: 'sent', sentAt: START }],
        ['claimed first', { status: 'failed', errorCode: 'send_in_flight' }],
      ])(
        'a text %s while the question is on its way retires it, landed or not',
        async (_what, row) => {
          const parent = await seedParent();
          const link = await mint(parent, 'gcal');
          await confirmInThread(link);
          const state = await consentState(link);
          h.linq.mockImplementationOnce(async () => {
            await db.database.insert(schema.channelMessages).values({
              familyId: parent.familyId,
              parentUserId: parent.userId,
              channel: 'sms',
              direction: 'out',
              category: 'reminder',
              createdAt: new Date(),
              ...row,
            } as typeof schema.channelMessages.$inferInsert);
            vi.setSystemTime(new Date(Date.now() + 1_000));
            return { providerMessageId: 'out-beside', chatId: null };
          });
          expect(await returnFromGoogle(link, state)).toBe('confirm');
          await db.database
            .update(schema.channelMessages)
            .set({ status: 'sent', errorCode: null, providerMessageId: `late-${parent.userId}` })
            .where(
              and(
                eq(schema.channelMessages.parentUserId, parent.userId),
                eq(schema.channelMessages.category, 'reminder'),
              ),
            );

          await expectYesConnectsNothing(parent);
        },
      );
    });

    it('a text recorded on the same tick as the question retires it', async () => {
      const { parent } = await heldConsent();
      const [asked] = await db.database
        .select({ at: schema.channelMessages.sendRecordedAt })
        .from(schema.channelMessages)
        .where(
          and(
            eq(schema.channelMessages.parentUserId, parent.userId),
            eq(schema.channelMessages.templateKey, 'connector:confirm'),
          ),
        );
      await db.database.insert(schema.channelMessages).values({
        familyId: parent.familyId,
        parentUserId: parent.userId,
        channel: 'sms',
        direction: 'out',
        category: 'reminder',
        status: 'sent',
        providerMessageId: `tick-${parent.userId}`,
        createdAt: new Date(START.getTime() - 60_000),
        sentAt: START,
        sendRecordedAt: asked?.at,
      });

      await expectYesConnectsNothing(parent);
    });

    it('a consent that comes back while a yes is being read is no part of it', async () => {
      const parent = await seedParent();
      const [calendar, mail] = await mintPair(parent, ['gcal', 'gmail']);
      await returnFromGoogle(calendar, await atGoogle(calendar), 'allow', 'calendar-code');
      const state = await atGoogle(mail);
      readIntent.mockImplementationOnce(async ({ reply }) => {
        expect(await returnFromGoogle(mail, state, 'allow', 'mail-code')).toBe('confirm');
        return { intent: 'assent', verbatim: reply, interpretation: 'x', candidateRefusal: null };
      });

      expect(await say(parent, YES)).toEqual({ status: 'google_connect_answered', spoke: false });

      expect(h.exchange).not.toHaveBeenCalled();
      expect((await heldCodes(parent)).sort()).toEqual([calendar.tokenId, mail.tokenId].sort());
      // Positive control: the question that names both is answered by the next yes.
      await say(parent, YES);
      expect(h.exchange.mock.calls.map(([input]) => input.code).sort()).toEqual([
        'calendar-code',
        'mail-code',
      ]);
    });

    it('nor does that yes take the first while the question about both is being written', async () => {
      const parent = await seedParent();
      const [calendar, mail] = await mintPair(parent, ['gcal', 'gmail']);
      await returnFromGoogle(calendar, await atGoogle(calendar), 'allow', 'calendar-code');
      const state = await atGoogle(mail);
      let write = (_line: string) => {};
      const written = new Promise<string>((resolve) => {
        write = resolve;
      });
      let returning: Promise<string | null> | undefined;
      readIntent.mockImplementationOnce(async ({ reply }) => {
        await new Promise<void>((writing) => {
          setSharedSpokenLineWriter({
            write: () => {
              writing();
              return written;
            },
          });
          returning = returnFromGoogle(mail, state, 'allow', 'mail-code');
        });
        return { intent: 'assent', verbatim: reply, interpretation: 'x', candidateRefusal: null };
      });

      expect(await say(parent, YES)).toEqual({ status: 'google_connect_answered', spoke: false });
      expect(h.exchange).not.toHaveBeenCalled();
      write('[google_connect_confirm]');

      expect(await returning).toBe('confirm');
      expect((await heldCodes(parent)).sort()).toEqual([calendar.tokenId, mail.tokenId].sort());
    });

    it('a dead consent no question was asked about is no part of a yes', async () => {
      const parent = await seedParent();
      const [calendar, mail] = await mintPair(parent, ['gcal', 'gmail']);
      await returnFromGoogle(calendar, await atGoogle(calendar), 'allow', 'calendar-code');
      // As a crash before its question left it.
      await db.database
        .update(schema.channelSigninTokens)
        .set({
          heldCodeEncrypted: encryptString('mail-code'),
          heldProvider: 'gmail',
          heldAt: new Date(Date.now() - 10 * 60_000 - 1_000),
        })
        .where(eq(schema.channelSigninTokens.id, mail.tokenId));

      expect(await say(parent, YES)).toEqual({ status: 'google_connect_answered', spoke: true });

      expect(h.exchange.mock.calls.map(([input]) => input.code)).toEqual(['calendar-code']);
      expect(h.freshLink).not.toHaveBeenCalled();
      expect(await heldCodes(parent)).toEqual([mail.tokenId]);
    });

    it('nor is one left on an older question', async () => {
      const parent = await seedParent();
      const [older] = await db.database
        .insert(schema.channelMessages)
        .values({
          familyId: parent.familyId,
          parentUserId: parent.userId,
          channel: 'sms',
          direction: 'out',
          category: 'reply',
          templateKey: 'connector:confirm',
          status: 'sent',
          providerMessageId: `older-${parent.userId}`,
          createdAt: new Date(START.getTime() - 660_000),
          sentAt: new Date(START.getTime() - 660_000),
          sendRecordedAt: new Date(START.getTime() - 660_000),
        })
        .returning({ id: schema.channelMessages.id });
      const [calendar, mail] = await mintPair(parent, ['gcal', 'gmail']);
      await returnFromGoogle(calendar, await atGoogle(calendar), 'allow', 'calendar-code');
      await db.database
        .update(schema.channelSigninTokens)
        .set({
          heldCodeEncrypted: encryptString('mail-code'),
          heldProvider: 'gmail',
          heldAskId: older?.id,
          heldAskEncrypted: encryptString('older'),
          heldAt: new Date(Date.now() - 10 * 60_000 - 1_000),
        })
        .where(eq(schema.channelSigninTokens.id, mail.tokenId));

      expect(await say(parent, YES)).toEqual({ status: 'google_connect_answered', spoke: true });

      expect(readIntent.mock.calls.map(([input]) => input.question)).toEqual([
        '[google_connect_confirm]',
      ]);
      expect(h.exchange.mock.calls.map(([input]) => input.code)).toEqual(['calendar-code']);
    });

    it('a question is not asked when a text of theirs took one of the consents it names', async () => {
      const parent = await seedParent();
      const [calendar, mail] = await mintPair(parent, ['gcal', 'gmail']);
      await returnFromGoogle(calendar, await atGoogle(calendar), 'allow', 'calendar-code');
      const state = await atGoogle(mail);
      setSharedSpokenLineWriter({
        write: async ({ purpose }) => {
          await db.database
            .update(schema.channelSigninTokens)
            .set({ heldReplyId: 'a text that raced the hold' })
            .where(eq(schema.channelSigninTokens.id, calendar.tokenId));
          return `[${purpose}]`;
        },
      });

      expect(await returnFromGoogle(mail, state, 'allow', 'mail-code')).toBe('error');

      expect(texted()).toEqual(['[google_connect_confirm]']);
      expect(await heldCodes(parent)).toEqual([]);
    });

    it("another parent's waiting consent is not dropped by this one's", async () => {
      const { parent: other, link: theirs } = await heldConsent();
      const parent = await seedParent();
      await db.database
        .insert(schema.familyMembers)
        .values({ familyId: other.familyId, userId: parent.userId, role: 'co_parent' });

      const link = await mint(parent, 'gcal', other.familyId);
      vi.setSystemTime(new Date(Date.now() + COOLDOWN_PASSED_MS));
      await confirmInThread(link);
      expect(await returnFromGoogle(link, await consentState(link))).toBe('confirm');

      expect(await heldCodes(other)).toEqual([theirs.tokenId]);
      expect(await heldCodes(parent)).toEqual([link.tokenId]);
      expect(await say(other, YES)).toEqual({ status: 'google_connect_answered', spoke: true });
      expect(await heldCodes(parent)).toEqual([link.tokenId]);
    });

    it("another parent's used reply is not given back by this one's consent", async () => {
      const { parent: other } = await heldConsent();
      await say(other, 'what is on this saturday');

      await heldConsent();

      await expectYesConnectsNothing(other);
    });

    it('a yes takes rows of its own parent alone', async () => {
      const { parent: other, link: theirs } = await heldConsent();
      const { parent, link } = await heldConsent();
      const tokens = schema.channelSigninTokens;
      const [mine] = await db.database.select().from(tokens).where(eq(tokens.id, link.tokenId));
      await db.database
        .update(tokens)
        .set({ heldAskId: mine?.heldAskId, heldReplyId: `theirs-${other.userId}` })
        .where(eq(tokens.id, theirs.tokenId));

      await say(parent, YES, { providerId: `theirs-${other.userId}` });

      expect(await connected(parent.familyId)).toEqual(['gcal']);
      expect(await heldCodes(other)).toEqual([theirs.tokenId]);
    });

    it('nothing of the reply stays on a settled link', async () => {
      const { parent, link } = await heldConsent();
      const reply = async () =>
        (
          await db.database
            .select({ id: schema.channelSigninTokens.heldReplyId })
            .from(schema.channelSigninTokens)
            .where(eq(schema.channelSigninTokens.id, link.tokenId))
        )[0]?.id;
      readIntent.mockImplementationOnce(async () => {
        expect(await reply()).toBe(`reply-${parent.userId}`);
        return { intent: 'assent', verbatim: YES, interpretation: 'x', candidateRefusal: null };
      });

      await say(parent, YES, { providerId: `reply-${parent.userId}` });

      expect(await connected(parent.familyId)).toEqual(['gcal']);
      expect(await reply()).toBeNull();
    });
  });

  it('a code typed for one link opens that link and not its sibling', async () => {
    const parent = await seedParent();
    const minted = await offerConnectorLinks(db.database, {
      familyId: parent.familyId,
      parentUserId: parent.userId,
      providers: ['gcal', 'gmail'],
      now: new Date(),
    });
    if (minted.status !== 'minted') throw new Error(minted.status);
    const calendar = linkFrom(minted.urls[0], 'gcal', '');
    await tap(calendar);
    const opened = await tap(calendar, lastCode());
    const calendarId = new URL(opened.redirect ?? '', APP).searchParams.get('link') ?? '';
    const mailId = (await openLinkIds(parent.userId)).find((id) => id !== calendarId) ?? '';

    await expectDoorRefuses({ ...calendar, to: 'gmail', tokenId: mailId });
    await consentState({ ...calendar, tokenId: calendarId });
  });

  it.each(TARGETS)('a confirmed link opens nothing for another parent (%s)', async (to) => {
    const parent = await seedParent();
    const other = await seedParent();
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId: parent.familyId, userId: other.userId, role: 'co_parent' });
    const link = await mint(parent, to);
    await confirmInThread(link);
    h.session = { user: { id: other.externalAuthId } };

    await expectDoorRefuses(link);

    expect(refusals()).toEqual(['not_usable']);
    await expectNothingHappened([parent.familyId, other.familyId]);
  });

  it.each(TARGETS)('a consent stays with the family it started for (%s)', async (to) => {
    const parent = await seedParent();
    const link = await mintBeforeDeploy(parent, to);
    await confirmInThread(link);
    const state = await consentState(link);
    const second = await seatInAnotherFamily(parent);
    await db.database
      .delete(schema.familyMembers)
      .where(
        and(
          eq(schema.familyMembers.familyId, parent.familyId),
          eq(schema.familyMembers.userId, parent.userId),
        ),
      );

    expect(await returnFromGoogle(link, state)).toBe('invalid');

    expect(refusals()).toEqual(['other_family']);
    await expectNothingHappened([parent.familyId, second]);
  });

  describe('the parent seat in that family', () => {
    const changes: Array<[string, (parent: Parent) => Promise<unknown>]> = [
      [
        'is gone',
        (parent) =>
          db.database
            .delete(schema.familyMembers)
            .where(
              and(
                eq(schema.familyMembers.familyId, parent.familyId),
                eq(schema.familyMembers.userId, parent.userId),
              ),
            ),
      ],
      [
        'is no longer a parent seat',
        (parent) =>
          db.database
            .update(schema.familyMembers)
            .set({ role: 'grandparent' })
            .where(
              and(
                eq(schema.familyMembers.familyId, parent.familyId),
                eq(schema.familyMembers.userId, parent.userId),
              ),
            ),
      ],
    ];
    const cases = TARGETS.flatMap((to) => changes.map(([name, change]) => ({ to, name, change })));

    it.each(cases)('$name at the tap: no code, no consent ($to)', async ({ to, change }) => {
      const parent = await seedParent();
      const second = await seatInAnotherFamily(parent);
      const link = await mint(parent, to);
      await change(parent);

      expect((await tap(link)).state).toEqual(EXPIRED);

      expect(sender.sent).toEqual([]);
      h.session = { user: { id: parent.externalAuthId } };
      await expectDoorRefuses(link);
      await expectNothingHappened([parent.familyId, second]);
    });

    it.each(cases)('$name at the callback: nothing is stored ($to)', async ({ to, change }) => {
      const parent = await seedParent();
      const second = await seatInAnotherFamily(parent);
      const link = await mint(parent, to);
      await confirmInThread(link);
      const state = await consentState(link);
      await change(parent);

      expect(await returnFromGoogle(link, state)).toBe('invalid');

      await expectNothingHappened([parent.familyId, second]);
      expect(refusals()).toEqual(['no_parent_seat']);
    });
  });

  describe('a link minted before the family was stored', () => {
    it.each(TARGETS)('still connects the only family the parent has (%s)', async (to) => {
      const parent = await seedParent();
      const link = await mintBeforeDeploy(parent, to);

      await confirmInThread(link);

      await returnAndConfirm(parent, link, await consentState(link));
      expect(await connected(parent.familyId, parent.userId)).toEqual(ROWS[to]);
    });

    it.each(TARGETS)('is refused for a parent with two families (%s)', async (to) => {
      const parent = await seedParent();
      const second = await seatInAnotherFamily(parent);
      const link = await mintBeforeDeploy(parent, to);

      expect((await tap(link)).state).toEqual(EXPIRED);
      h.session = { user: { id: parent.externalAuthId } };
      await expectDoorRefuses(link);

      expect(sender.sent).toEqual([]);
      await expectNothingHappened([parent.familyId, second]);
      expect(refusals()).toEqual(['ambiguous_family', 'ambiguous_family']);
    });

    it.each(TARGETS)('counts parent seats only: a caregiver seat is no family (%s)', async (to) => {
      const parent = await seedParent();
      const cared = await seatInAnotherFamily(parent);
      await db.database
        .update(schema.familyMembers)
        .set({ role: 'grandparent' })
        .where(
          and(
            eq(schema.familyMembers.familyId, cared),
            eq(schema.familyMembers.userId, parent.userId),
          ),
        );
      const link = await mintBeforeDeploy(parent, to);

      await confirmInThread(link);

      await returnAndConfirm(parent, link, await consentState(link));
      expect(await connected(parent.familyId, parent.userId)).toEqual(ROWS[to]);
      expect(await connected(cared)).toEqual([]);
    });
  });

  describe.each(TARGETS)('a retry or a double tap (%s)', (to) => {
    it('the same return from Google, twice at once, connects once', async () => {
      const parent = await seedParent();
      const link = await mint(parent, to);
      await confirmInThread(link);
      const state = await consentState(link);

      const statuses = await Promise.all([
        returnFromGoogle(link, state),
        returnFromGoogle(link, state),
      ]);

      expect(statuses.sort()).toEqual(['confirm', 'invalid']);
      expect(texted()).toEqual(['[google_connect_confirm]']);
      await say(parent, YES);
      expect(h.exchange).toHaveBeenCalledTimes(1);
      expect(h.receipt).toHaveBeenCalledTimes(1);
      expect(await connected(parent.familyId)).toEqual(ROWS[to]);
      const connects = await db.database
        .select()
        .from(schema.auditLog)
        .where(
          and(
            eq(schema.auditLog.familyId, parent.familyId),
            eq(schema.auditLog.actionTaken, 'integration_connected'),
          ),
        );
      expect(connects).toHaveLength(ROWS[to].length);
    });

    it('two consent screens opened from one link connect once', async () => {
      const parent = await seedParent();
      const link = await mint(parent, to);
      await confirmInThread(link);
      const first = await consentState(link);
      const second = await consentState(link);

      await returnAndConfirm(parent, link, first);
      expect(await returnFromGoogle(link, second)).toBe('invalid');

      expect(h.exchange).toHaveBeenCalledTimes(1);
      expect(h.receipt).toHaveBeenCalledTimes(1);
      await expectDoorRefuses(link);
    });
  });

  describe('turning the flag on', () => {
    it.each(TARGETS)('refuses a consent that started without its code (%s)', async (to) => {
      const parent = await seedParent();
      const link = await mint(parent, to);
      h.session = { user: { id: parent.externalAuthId } };
      vi.stubEnv('CONNECT_LINK_FAMILY_ENABLED', '');
      const state = await consentState(link);
      vi.stubEnv('CONNECT_LINK_FAMILY_ENABLED', 'true');

      expect(await returnFromGoogle(link, state)).toBe('invalid');

      await expectNothingHappened([parent.familyId]);
      expect(refusals()).toEqual(['not_confirmed']);
    });

    it.each(['CONNECT_LINK_FAMILY_ENABLED', 'CONNECT_LINK_CODE_ENABLED'])(
      'turned off again (%s) while a consent waits, a yes is an ordinary turn',
      async (env) => {
        const parent = await seedParent();
        const link = await mint(parent, 'google');
        await confirmInThread(link);
        expect(await returnFromGoogle(link, await consentState(link))).toBe('confirm');

        vi.stubEnv(env, '');
        expect((await say(parent, YES)).status).toBe('ignored');

        expect(readIntent).not.toHaveBeenCalled();
        expect(h.exchange).not.toHaveBeenCalled();
      },
    );

    it('leaves the Settings connect alone', async () => {
      const parent = await seedParent();
      h.session = { user: { id: parent.externalAuthId } };
      const settings: Link = { token: '', tokenId: '', to: 'gcal' };
      const google = location(await openDoor(settings, ''));
      expect(google.host).toBe('accounts.google.com');
      h.exchange.mockResolvedValue({ accessToken: 'ya29.x', scope: SCOPES.gcal });

      const res = await callbackRoute(
        new Request(
          `${APP}/api/integrations/callback?${new URLSearchParams({
            code: 'google-code',
            state: google.searchParams.get('state') ?? '',
          })}`,
        ) as unknown as NextRequest,
      );

      expect(location(res).search).toBe('?connect=gcal');
      expect(await connected(parent.familyId, parent.userId)).toEqual(['gcal']);
    });
  });

  describe.each([
    ['CONNECT_LINK_FAMILY_ENABLED', ''],
    ['CONNECT_LINK_FAMILY_ENABLED', 'true\n'],
    ['CONNECT_LINK_FAMILY_ENABLED', 'TRUE'],
    ['CONNECT_LINK_CODE_ENABLED', ''],
  ])('off: %s=%j', (env, value) => {
    beforeEach(() => vi.stubEnv(env, value));

    it.each(TARGETS)('a signed-in parent goes straight on, with no code (%s)', async (to) => {
      const parent = await seedParent();
      const link = await mint(parent, to);
      h.session = { user: { id: parent.externalAuthId } };

      expect((await tap(link)).redirect).toBe(
        `/api/integrations/${to}/connect?from=text&link=${link.tokenId}`,
      );
      expect(sender.sent).toEqual([]);
      expect(await returnFromGoogle(link, await consentState(link))).toBe('ok');
      expect(await connected(parent.familyId, parent.userId)).toEqual(ROWS[to]);
      expect(h.receipt).toHaveBeenCalledTimes(1);
      expect(texted()).toEqual([]);
      const [row] = await db.database
        .select({ confirmedAt: schema.channelSigninTokens.confirmedAt })
        .from(schema.channelSigninTokens)
        .where(eq(schema.channelSigninTokens.id, link.tokenId));
      expect(row?.confirmedAt).toBeNull();
    });

    it.each(TARGETS)('a dead link still texts a fresh one (%s)', async (to) => {
      const parent = await seedParent();
      const link = await mint(parent, to);
      vi.setSystemTime(new Date(Date.now() + LINK_EXPIRED_MS));

      await tap(link);

      expect(h.freshLink).toHaveBeenCalledTimes(1);
    });

    it('a Calendar consent still starts with no link bound to it', async () => {
      const parent = await seedParent();
      const link = await mint(parent, 'gcal');
      h.session = { user: { id: parent.externalAuthId } };

      const google = location(await openDoor(link, '?from=text'));

      expect(google.host).toBe('accounts.google.com');
    });

    it('someone else finishing a Calendar consent still earns the parent a fresh link', async () => {
      const parent = await seedParent();
      const other = await seedParent();
      const link = await mint(parent, 'gcal');
      h.session = { user: { id: parent.externalAuthId } };
      const state = await consentState(link);
      h.session = { user: { id: other.externalAuthId } };

      expect(await returnFromGoogle(link, state)).toBe('invalid');

      expect(h.freshLink).toHaveBeenCalledTimes(1);
      expect(h.exchange).not.toHaveBeenCalled();
    });
  });
});
