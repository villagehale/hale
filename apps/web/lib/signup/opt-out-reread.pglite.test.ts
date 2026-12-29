import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OptOutReader } from '~/lib/channel/intake/opt-out-reader';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { sentSignupText } from '~/lib/signup/sent-text.fixture';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from './flag';
import { REGISTRATION_PLAN_RUN_ENABLED_ENV } from './plan/flag';
import type { PlanReader, PlanReading } from './plan/reader';
import type { PlanReplyWriter } from './plan/writer';
import { runAuthorizedSignup } from './run';
import { askStamp, recordSignupOffer } from './store';

const NOW = new Date('2026-12-29T19:37:04.000Z');
const PAGE = 'https://register.example-rec.test/gymnastics';
const APPROVE: PlanReading = {
  verdict: 'approve',
  choiceIds: ['tue-1845'],
  maxPriceCents: 6210,
  waiverAccepted: false,
  named: null,
};
const SESSIONS = [
  {
    id: 'tue-1845',
    label: 'Tue 6:45',
    startsAt: '2027-01-06T01:45:00.000Z',
    endsAt: '2027-01-06T02:45:00.000Z',
    full: false,
    priceCents: 6210,
  },
];

let db: TestDb;
let phones = 0;

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  vi.stubEnv(AUTHORIZED_SIGNUP_ENABLED_ENV, 'on');
  vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, 'true');
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const planWriter: PlanReplyWriter = {
  write: vi.fn(async (facts) => `reply for ${facts.moment}`),
};

function reader(): PlanReader {
  return { read: vi.fn(async () => APPROVE) };
}

async function household() {
  phones += 1;
  const phone = `+1416555${String(3100 + phones).slice(-4)}`;
  const seeded = await seedFamily(db.database);
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 40, undefined, NOW);
  await db.database.insert(schema.parentChannels).values({
    familyId: seeded.familyId,
    userId: seeded.parentUserId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: new Date(NOW.getTime() - 24 * 3_600_000),
  });
  const recorded = await recordSignupOffer(db.database, {
    familyId: seeded.familyId,
    childId,
    parentUserId: seeded.parentUserId,
    activityKey: 'gymnastics-beginner',
    activityLabel: 'Gymnastics - Beginner',
    registrationUrl: PAGE,
    sessions: SESSIONS,
    approvedPriceCents: null,
    planOpensAt: new Date(NOW.getTime() - 60 * 60_000),
    planAlreadyOpen: true,
    now: NOW,
  });
  if (!recorded.ok) throw new Error(recorded.reason);
  const keep = await askStamp(db.database, {
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    offerIds: [recorded.id],
  })();
  const sent = await sentSignupText(db.database, seeded);
  expect(await keep(sent)).toBe('stamped');
  return { ...seeded, childId, phone, offerId: recorded.id };
}

async function inbound(f: { familyId: string; parentUserId: string }, body: string) {
  const [row] = await db.database
    .insert(schema.channelMessages)
    .values({
      familyId: f.familyId,
      parentUserId: f.parentUserId,
      channel: 'imessage',
      direction: 'in',
      category: 'reply',
      status: 'delivered',
      body,
      inGroup: false,
      sentAt: NOW,
    })
    .returning({ id: schema.channelMessages.id });
  if (!row) throw new Error('no inbound');
  return row.id;
}

async function offerStatus(offerId: string) {
  const [row] = await db.database
    .select({ status: schema.authorizedSignupOffers.status })
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.id, offerId));
  return row?.status ?? null;
}

describe('a signup yes whose door opt-out read was unread', () => {
  it('binds when the re-read clearly says the text is not a stop', async () => {
    const f = await household();
    const body = 'yes, sign Ada up, reread-none';
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body,
        inboundChannelMessageId: await inbound(f, body),
        existingThread: true,
        now: NOW,
        optOutUnread: true,
      },
      {
        planReader: reader(),
        planWriter,
        optOutReader: { read: async () => ({ intent: 'none', confirmation: '', language: null }) },
      },
    );
    expect(result.outcome).toBe('plan_approved');
    expect(await offerStatus(f.offerId)).toBe('planned');
  });

  it('drops the yes when the re-read finds a stop', async () => {
    const f = await household();
    const body = 'yes, sign Ada up, reread-stop';
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body,
        inboundChannelMessageId: await inbound(f, body),
        existingThread: true,
        now: NOW,
        optOutUnread: true,
      },
      {
        planReader: reader(),
        planWriter,
        optOutReader: {
          read: async () => ({ intent: 'stop', confirmation: '', language: null }),
        },
      },
    );
    expect(result).toMatchObject({ claimed: false, outcome: 'opt_out_unread' });
    expect(await offerStatus(f.offerId)).toBe('pending');
  });

  it('drops the yes when the re-read finds a crisis', async () => {
    const f = await household();
    const body = 'yes, sign Ada up, reread-crisis';
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body,
        inboundChannelMessageId: await inbound(f, body),
        existingThread: true,
        now: NOW,
        optOutUnread: true,
      },
      {
        planReader: reader(),
        planWriter,
        optOutReader: {
          read: async () => ({
            intent: 'crisis_mental',
            confirmation: '',
            language: null,
          }),
        },
      },
    );
    expect(result).toMatchObject({ claimed: false, outcome: 'opt_out_unread' });
    expect(await offerStatus(f.offerId)).toBe('pending');
  });

  it('drops the yes when the re-read fails', async () => {
    const f = await household();
    const body = 'yes, sign Ada up, reread-null';
    const optOutReader: OptOutReader = { read: async () => null };
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body,
        inboundChannelMessageId: await inbound(f, body),
        existingThread: true,
        now: NOW,
        optOutUnread: true,
      },
      { planReader: reader(), planWriter, optOutReader },
    );
    expect(result).toMatchObject({ claimed: false, outcome: 'opt_out_unread' });
    expect(await offerStatus(f.offerId)).toBe('pending');
  });

  it('drops the yes when the re-read throws', async () => {
    const f = await household();
    const body = 'yes, sign Ada up, reread-threw';
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body,
        inboundChannelMessageId: await inbound(f, body),
        existingThread: true,
        now: NOW,
        optOutUnread: true,
      },
      {
        planReader: reader(),
        planWriter,
        optOutReader: {
          read: async () => {
            throw new Error('reader down');
          },
        },
      },
    );
    expect(result).toMatchObject({ claimed: false, outcome: 'opt_out_unread' });
    expect(await offerStatus(f.offerId)).toBe('pending');
  });

  it('re-reads each unread burst member when the turn body left one out', async () => {
    const f = await household();
    const yes = 'yes, sign Ada up, reread-burst-yes';
    const stop = 'please stop texting, reread-burst-stop';
    const seen: string[] = [];
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: yes,
        inboundChannelMessageId: await inbound(f, yes),
        existingThread: true,
        now: NOW,
        optOutUnread: true,
        optOutUnreadBodies: [yes, stop],
      },
      {
        planReader: reader(),
        planWriter,
        optOutReader: {
          read: async (input) => {
            seen.push(input.text);
            return {
              intent: input.text === stop ? 'stop' : 'none',
              confirmation: '',
              language: null,
            };
          },
        },
      },
    );
    expect(seen).toEqual([yes, stop]);
    expect(result).toMatchObject({ claimed: false, outcome: 'opt_out_unread' });
    expect(await offerStatus(f.offerId)).toBe('pending');
  });

  it('does not re-read the joined burst body when the unread members were not listed', async () => {
    const f = await household();
    const yes = 'yes, sign Ada up, reread-burst-joined';
    const stop = 'please stop texting, reread-burst-joined-stop';
    const read = vi.fn(async () => ({
      intent: 'none' as const,
      confirmation: '',
      language: null,
    }));
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: `${yes}\n${stop}`,
        inboundChannelMessageId: await inbound(f, yes),
        existingThread: true,
        now: NOW,
        optOutUnread: true,
        burstSize: 2,
      },
      { planReader: reader(), planWriter, optOutReader: { read } },
    );
    expect(read).not.toHaveBeenCalled();
    expect(result).toMatchObject({ claimed: false, outcome: 'opt_out_unread' });
    expect(await offerStatus(f.offerId)).toBe('pending');
  });

  it('keeps a held parent blocked even when a re-read would clear the text', async () => {
    const f = await household();
    await db.database.insert(schema.optOutHeldMessages).values({
      providerMessageId: `held-${f.offerId}`,
      phoneHash: phoneBlindIndex(f.phone),
      heldAt: NOW,
      nextReadAt: NOW,
      kind: 'stop_pending',
    });
    const read = vi.fn(async () => ({
      intent: 'none' as const,
      confirmation: '',
      language: null,
    }));
    const body = 'yes, sign Ada up, reread-held';
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body,
        inboundChannelMessageId: await inbound(f, body),
        existingThread: true,
        now: NOW,
        optOutUnread: true,
      },
      { planReader: reader(), planWriter, optOutReader: { read } },
    );
    expect(result).toMatchObject({ claimed: false, outcome: 'opt_out_unread' });
    expect(read).not.toHaveBeenCalled();
    expect(await offerStatus(f.offerId)).toBe('pending');
  });
});
