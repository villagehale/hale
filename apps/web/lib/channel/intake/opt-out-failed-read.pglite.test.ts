import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type InboundRouteDeps, routeInboundText } from '~/lib/channel/inbound-route';
import { WATCH_CONSENT_SCOPE } from '~/lib/channel/intake/watch-consent';
import { assertProactiveSendAllowed, buildOutboundGatePorts } from '~/lib/channel/outbound-gate';
import { threadIfParent } from '~/lib/channel/thread';
import type { SaidLineWriter } from '~/lib/channel/voice/said-line';
import { POLICY_VERSION } from '~/lib/consent';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { failurePageCrisisPager, pageFailureAlerts } from '~/lib/monitoring/failure-page';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { createTestDb, seedFamily } from '~/lib/testing/pglite';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeRadar,
  fakeSilentAnswerComposer,
} from './fakes';
import type { IntakeDeps } from './machine';
import { isSenderHeld } from './opt-out-hold';
import type { OptOutReader, OptOutReading } from './opt-out-reader';
import { type OptOutRecoveryDeps, recoverHeldOptOutReads } from './opt-out-recovery';
import { scriptedFriendVoice } from './scripted-friend-voice.fixture';
import { createSession, saveSession } from './session';
import { runSittingReminderCron } from './sitting-reminder';
import { FakeTransport } from './transport';

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+15555550190';
const SITTING_PHONE = '+15555550191';
const NOW = new Date('2026-11-17T15:00:00.000Z');
const MORNING = new Date('2026-10-21T12:00:00.000Z');
const PREVIOUS_AFTERNOON = new Date('2026-10-20T15:00:00.000Z');
const WEBHOOK = 'https://hooks.slack.test/ops';
const NONE: OptOutReading = { intent: 'none', confirmation: '', language: 'en' };

const STOP_WORDS = [
  ['en', 'stop texting me'],
  ['zh', '请不要再给我发短信了'],
  ['ar', 'من فضلك توقف عن مراسلتي'],
] as const;

function stubWebhook(): string[] {
  const posted: string[] = [];
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.stubEnv('OPS_SLACK_WEBHOOK_URL', WEBHOOK);
  vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
    if (url === WEBHOOK) posted.push(JSON.parse(init?.body ?? '{}').text as string);
    return new Response('ok', { status: 200 });
  });
  return posted;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function parentDb(phone = PHONE) {
  process.env.APP_ENCRYPTION_KEY = KEY;
  const db = await createTestDb();
  const family = await seedFamily(db.database, 'Opt Out Family');
  await db.database.insert(schema.parentChannels).values({
    userId: family.parentUserId,
    familyId: family.familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: NOW,
  });
  return { db, family, phone };
}

function routeDeps(
  database: Awaited<ReturnType<typeof createTestDb>>['database'],
  reading: () => OptOutReading | null,
  seen: string[] = [],
): {
  deps: InboundRouteDeps;
  jobs: { opt_out_unread?: boolean }[];
  transport: FakeTransport;
} {
  const transport = new FakeTransport();
  const jobs: { opt_out_unread?: boolean }[] = [];
  const intake: IntakeDeps = {
    transport,
    threadMessage: async () => 'conv-1',
    openQuestions: fakeNoOpenQuestions,
    extractor: new FakeExtractor([{ children: [], postalCode: null }]),
    intentReader: new FakeIntentReader([]),
    radar: fakeRadar,
    answerComposer: fakeSilentAnswerComposer,
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => NOW.getTime()),
    friendVoice: scriptedFriendVoice,
    optOutReader: {
      read: async ({ text }) => {
        seen.push(text);
        return reading();
      },
    },
    now: NOW,
  };
  const deps: InboundRouteDeps = {
    database,
    intake: () => intake,
    enqueue: async (job) => {
      jobs.push(job);
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    countOutcome: async () => {},
    now: () => NOW,
  };
  return { deps, jobs, transport };
}

const unusedWriter: SaidLineWriter = {
  write: async () => {
    throw new Error('this retry is not a crisis');
  },
};

function recoveryDeps(
  database: Awaited<ReturnType<typeof createTestDb>>['database'],
  reader: OptOutReader,
): OptOutRecoveryDeps {
  return {
    reader,
    transport: new FakeTransport(),
    saidLine: unusedWriter,
    threadMessage: threadIfParent,
    crisisPager: failurePageCrisisPager(database, { now: NOW, post: async () => 'sent' }),
    preflight: async () => ({ proceed: true, health: null }),
    now: NOW,
  };
}

async function revokedAt(
  database: Awaited<ReturnType<typeof createTestDb>>['database'],
  userId: string,
): Promise<Date | null> {
  const [row] = await database
    .select({ revokedAt: schema.parentChannels.revokedAt })
    .from(schema.parentChannels)
    .where(eq(schema.parentChannels.userId, userId));
  return row?.revokedAt ?? null;
}

describe('VIL-931 a failed opt-out read', () => {
  it('creates no hold, and a registration reminder and a sitting reminder still go out', async () => {
    const posted = stubWebhook();
    const errors: unknown[][] = [];
    vi.spyOn(console, 'error').mockImplementation((...args) => {
      errors.push(args);
    });
    const { db, family } = await parentDb();
    try {
      const route = routeDeps(db.database, () => null);
      const inbound = route.transport.inbound(PHONE, 'what is on for the kids', {
        providerId: 'pm-failed',
        receivedAt: NOW,
      });

      expect(await routeInboundText(route.deps, inbound)).toBe('handed_off');
      expect(route.jobs).toHaveLength(1);
      expect(route.jobs[0]?.opt_out_unread).toBe(true);
      expect(await isSenderHeld(db.database, phoneBlindIndex(PHONE))).toBe(false);
      expect(await revokedAt(db.database, family.parentUserId)).toBeNull();
      const [queued] = await db.database.select().from(schema.optOutHeldMessages);
      expect(queued).toMatchObject({ providerMessageId: 'pm-failed', kind: 'message' });

      await db.database.insert(schema.consentRecords).values({
        userId: family.parentUserId,
        familyId: family.familyId,
        consentType: 'proactive_watch',
        granted: true,
        consentScope: WATCH_CONSENT_SCOPE,
        policyVersion: POLICY_VERSION,
        evidence: { verbatimReply: 'yes please' },
      });
      expect(
        await assertProactiveSendAllowed(
          {
            familyId: family.familyId,
            parentUserId: family.parentUserId,
            kind: 'registration_sequence',
            now: NOW,
          },
          buildOutboundGatePorts(db.database),
        ),
      ).toMatchObject({ allowed: true });

      const session = await createSession(db.database, {
        phoneE164: SITTING_PHONE,
        state: 'awaiting_details',
        sourceCode: null,
      });
      await saveSession(
        db.database,
        session,
        {
          firstTouch: {
            language: 'en',
            place: {
              kind: 'postal',
              areaCoarse: 'K2P',
              postalCode: null,
              municipality: null,
              city: null,
            },
            locationRequest: null,
          },
          transcript: [
            {
              direction: 'in',
              body: 'is this the right number',
              providerId: 'pm-sit',
              at: PREVIOUS_AFTERNOON.toISOString(),
            },
          ],
          lastProviderId: 'pm-sit',
        },
        PREVIOUS_AFTERNOON,
      );
      await db.database
        .update(schema.smsIntakeSessions)
        .set({ createdAt: PREVIOUS_AFTERNOON })
        .where(eq(schema.smsIntakeSessions.id, session.id));
      await db.database.insert(schema.optOutHeldMessages).values({
        providerMessageId: 'pm-sit',
        phoneHash: phoneBlindIndex(SITTING_PHONE),
        heldAt: PREVIOUS_AFTERNOON,
        nextReadAt: PREVIOUS_AFTERNOON,
        kind: 'message',
      });
      const sitting = new FakeTransport();
      const reminded = await runSittingReminderCron(
        db.database,
        { transport: sitting, friendVoice: scriptedFriendVoice },
        MORNING,
      );
      expect(reminded.optOutHeld).toBeUndefined();
      expect(reminded.sent).toBe(1);
      expect(sitting.sent[0]?.to).toBe(SITTING_PHONE);

      expect(posted.join('')).not.toContain('opt_out_unread');
      expect(JSON.stringify(errors)).not.toContain('opt_out_unread');
      const audits = await db.database
        .select({ action: schema.auditLog.actionTaken })
        .from(schema.auditLog);
      expect(audits.map((row) => row.action)).not.toContain('opt_out_unread_held');
    } finally {
      await db.close();
    }
  }, 30_000);

  it('after a failed read, a successful retry proceeds normally', async () => {
    const { db, family } = await parentDb();
    try {
      let reading: OptOutReading | null = null;
      const route = routeDeps(db.database, () => reading);
      const first = route.transport.inbound(PHONE, 'hello from a new family', {
        providerId: 'pm-1',
        receivedAt: NOW,
      });
      expect(await routeInboundText(route.deps, first)).toBe('handed_off');
      expect(await isSenderHeld(db.database, phoneBlindIndex(PHONE))).toBe(false);

      const swept = await recoverHeldOptOutReads(
        db.database,
        recoveryDeps(db.database, { read: async () => NONE }),
      );
      expect(swept.outcomes.read_not_stop).toBe(1);
      expect(await db.database.select().from(schema.optOutHeldMessages)).toEqual([]);
      expect(await revokedAt(db.database, family.parentUserId)).toBeNull();

      reading = NONE;
      const later = route.transport.inbound(PHONE, 'what is on this week', {
        providerId: 'pm-2',
        receivedAt: NOW,
      });
      expect(await routeInboundText(route.deps, later)).toBe('handed_off');
      expect(route.jobs).toHaveLength(2);
      expect(route.jobs[1]?.opt_out_unread).toBe(false);
      expect(await isSenderHeld(db.database, phoneBlindIndex(PHONE))).toBe(false);
      expect(await db.database.select().from(schema.optOutHeldMessages)).toEqual([]);
    } finally {
      await db.close();
    }
  }, 30_000);

  it('an intake row the old hold stored is handed to the coach once the re-read is ordinary', async () => {
    const { db, family } = await parentDb();
    try {
      await db.database.insert(schema.channelMessages).values({
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        channel: 'sms',
        direction: 'in',
        category: 'intake',
        status: 'delivered',
        providerMessageId: 'pm-old',
        body: 'hello from before',
        optOutUnread: true,
        sentAt: NOW,
      });
      await db.database.insert(schema.optOutHeldMessages).values({
        providerMessageId: 'pm-old',
        phoneHash: phoneBlindIndex(PHONE),
        heldAt: NOW,
        nextReadAt: NOW,
        kind: 'message',
      });

      const swept = await recoverHeldOptOutReads(
        db.database,
        recoveryDeps(db.database, { read: async () => NONE }),
      );
      expect(swept.outcomes.read_not_stop).toBe(1);
      const [row] = await db.database
        .select({
          category: schema.channelMessages.category,
          unread: schema.channelMessages.optOutUnread,
        })
        .from(schema.channelMessages)
        .where(eq(schema.channelMessages.providerMessageId, 'pm-old'));
      expect(row).toEqual({ category: 'reply', unread: false });
      expect(await isSenderHeld(db.database, phoneBlindIndex(PHONE))).toBe(false);
    } finally {
      await db.close();
    }
  }, 30_000);

  it.each(STOP_WORDS)(
    'a real opt-out in %s stops at once, and a failed read of the same words does not',
    async (language, words) => {
      const { db, family } = await parentDb();
      try {
        const seen: string[] = [];
        const unread = routeDeps(db.database, () => null, seen);
        expect(
          await routeInboundText(
            unread.deps,
            unread.transport.inbound(PHONE, words, { providerId: 'pm-unread', receivedAt: NOW }),
          ),
        ).toBe('handed_off');
        expect(seen).toEqual([words]);
        expect(await revokedAt(db.database, family.parentUserId)).toBeNull();
        expect(await isSenderHeld(db.database, phoneBlindIndex(PHONE))).toBe(false);

        const stopping = routeDeps(
          db.database,
          () => ({ intent: 'stop', confirmation: 'model wrote this', language }),
          seen,
        );
        expect(
          await routeInboundText(
            stopping.deps,
            stopping.transport.inbound(PHONE, words, { providerId: 'pm-stop', receivedAt: NOW }),
          ),
        ).toBe('intake');
        expect(seen).toEqual([words, words]);
        expect(stopping.transport.bodies()).toEqual(['model wrote this']);
        expect(await revokedAt(db.database, family.parentUserId)).not.toBeNull();
      } finally {
        await db.close();
      }
    },
    30_000,
  );

  it('pages nobody when the opt-out read fails', async () => {
    const posted = stubWebhook();
    const errors: unknown[][] = [];
    vi.spyOn(console, 'error').mockImplementation((...args) => {
      errors.push(args);
    });
    const { db } = await parentDb();
    try {
      const route = routeDeps(db.database, () => null);
      expect(
        await routeInboundText(
          route.deps,
          route.transport.inbound(PHONE, 'please stop texting me', {
            providerId: 'pm-page',
            receivedAt: NOW,
          }),
        ),
      ).toBe('handed_off');
      await pageFailureAlerts(db.database, {
        post: async (text) => {
          posted.push(text);
          return 'sent';
        },
        now: NOW,
      });
      await db.database.insert(schema.optOutReadHolds).values({
        phoneHash: phoneBlindIndex(PHONE),
        heldAt: NOW,
      });
      await pageFailureAlerts(db.database, {
        post: async (text) => {
          posted.push(text);
          return 'sent';
        },
        now: new Date(NOW.getTime() + 3_600_000),
      });

      expect(posted.join('')).not.toContain('opt_out_unread');
      expect(posted.join('')).not.toContain('opt-out reads held');
      expect(JSON.stringify(errors)).not.toContain('opt_out_unread');
      expect(JSON.stringify(errors)).not.toContain('paging #ops');
    } finally {
      await db.close();
    }
  }, 30_000);

  it('logs a malformed door read when the reader returns null', async () => {
    const logs: unknown[][] = [];
    vi.spyOn(console, 'info').mockImplementation((...args) => {
      logs.push(args);
    });
    const { db } = await parentDb();
    try {
      const route = routeDeps(db.database, () => null);
      expect(
        await routeInboundText(
          route.deps,
          route.transport.inbound(PHONE, 'yes, sign Ada up, door-malformed', {
            providerId: 'pm-malformed',
            receivedAt: NOW,
          }),
        ),
      ).toBe('handed_off');
      expect(logs).toContainEqual([
        expect.objectContaining({ fail: 'malformed' }),
        'intake: opt-out read',
      ]);
    } finally {
      await db.close();
    }
  }, 30_000);

  it('logs a slow door read when the reader misses the 3s budget', async () => {
    const logs: unknown[][] = [];
    vi.spyOn(console, 'info').mockImplementation((...args) => {
      logs.push(args);
    });
    const { db } = await parentDb();
    try {
      const transport = new FakeTransport();
      const jobs: { opt_out_unread?: boolean }[] = [];
      const intake: IntakeDeps = {
        transport,
        threadMessage: async () => 'conv-1',
        openQuestions: fakeNoOpenQuestions,
        extractor: new FakeExtractor([{ children: [], postalCode: null }]),
        intentReader: new FakeIntentReader([]),
        radar: fakeRadar,
        answerComposer: fakeSilentAnswerComposer,
        identityAsk: new FakeIdentityAsk(),
        limiter: new FakeRateLimiter(() => NOW.getTime()),
        friendVoice: scriptedFriendVoice,
        optOutReader: { read: () => new Promise(() => {}) },
        now: NOW,
      };
      const deps: InboundRouteDeps = {
        database: db.database,
        intake: () => intake,
        enqueue: async (job) => {
          jobs.push(job);
        },
        log: { info: () => {}, warn: () => {}, error: () => {} },
        countOutcome: async () => {},
        now: () => NOW,
      };
      expect(
        await routeInboundText(
          deps,
          transport.inbound(PHONE, 'yes, sign Ada up, door-slow', {
            providerId: 'pm-slow',
            receivedAt: NOW,
          }),
        ),
      ).toBe('handed_off');
      expect(jobs[0]?.opt_out_unread).toBe(true);
      expect(logs).toContainEqual([
        expect.objectContaining({ fail: 'slow' }),
        'intake: opt-out read',
      ]);
    } finally {
      await db.close();
    }
  }, 30_000);
});
