import { randomUUID } from 'node:crypto';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { recordWatchConsent } from '~/lib/channel/intake/watch-consent';
import { nudgeFactSlots } from '~/lib/channel/nudge/nudge-voice';
import {
  type NudgeModelOnlyDeps,
  type NudgeRunDeps,
  defaultNudgeRunDeps,
  runNudgeCron,
} from '~/lib/channel/nudge/run';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { activityFollowupAskDedupeKey } from './ask-open';
import { type FollowupSweepDeps, defaultFollowupSweepDeps, runFollowupSweep } from './run';

/**
 * What a household how-it-went line may hold, over real Postgres and both real sweeps: the
 * shipped fold, reader, target lookup, gate and ledger. The audience rule is answered open so
 * the household chat is the target and provenance alone decides; only the Linq wire and the
 * weather are faked.
 */
vi.mock('~/lib/channel/linq/group-audience', async (importOriginal) => ({
  ...(await importOriginal<typeof import('~/lib/channel/linq/group-audience')>()),
  groupAudienceAllows: async () => ({ allowed: true, reason: 'in_scope' }),
}));

const KEY = Buffer.alloc(32, 7).toString('base64');
const TZ = 'America/Toronto';
const AREA = 'L4C';
/** Friday 10:00 in Toronto, the family's nudge slot. */
const NOW = new Date('2026-07-31T14:00:00.000Z');
const YESTERDAY = new Date('2026-07-30T13:00:00.000Z');
const CHAT = 'chat-household';
const PRIMARY_PHONE = '+14165550101';
const COPARENT_PHONE = '+14165550102';
const CONTROL = 'Soccer practice';
const CONTROL_LINE = 'Ana, how did Soccer practice go? One line is plenty.';

let db: TestDb;
let familyId: string;
let primaryUserId: string;
let coParentUserId: string;
let groupTexts: string[];

beforeAll(async () => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec('truncate table families, users cascade');
  vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
  vi.stubEnv('F14_ENABLED', 'true');
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('LINQ_GROUP_COPARENT', 'on');
  vi.stubEnv('FOLLOWUP_ASKS_ENABLED', 'true');
  // With every default-off flag on (CI's advisory job) these stop or reroute the send before
  // the group bubble is built. Off here, so what the bubble holds is what the test sees.
  vi.stubEnv('PROACTIVE_SENDS_PAUSED', 'false');
  vi.stubEnv('PROACTIVE_CADENCE', 'off');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});

  groupTexts = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (!String(url).endsWith(`/chats/${CHAT}/messages`)) throw new Error('unexpected wire call');
      const body = JSON.parse(String(init?.body)) as { message: { parts: { value: string }[] } };
      groupTexts.push(body.message.parts.map((part) => part.value).join(''));
      return Response.json({ message: { id: randomUUID() } }, { status: 201 });
    }),
  );

  const [family] = await db.database
    .insert(schema.families)
    .values({
      displayName: 'Two parents',
      provinceOrState: 'ON',
      onboardingStage: 'sms_active',
      linqGroupChatId: CHAT,
    })
    .returning({ id: schema.families.id });
  familyId = family?.id as string;
  primaryUserId = await seat('Ana', 'primary_parent', PRIMARY_PHONE);
  coParentUserId = await seat('Ben', 'co_parent', COPARENT_PHONE);
  await db.database.insert(schema.children).values({
    familyId,
    name: 'Maya',
    dateOfBirth: '2023-07-31',
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  process.env.APP_ENCRYPTION_KEY = KEY;
});

async function seat(
  name: string,
  role: 'primary_parent' | 'co_parent',
  phone: string,
): Promise<string> {
  const [user] = await db.database
    .insert(schema.users)
    .values({ externalAuthId: `sms:${name}`, name, timezone: TZ })
    .returning({ id: schema.users.id });
  const userId = user?.id as string;
  await db.database.insert(schema.familyMembers).values({ familyId, userId, role });
  await db.database.insert(schema.parentChannels).values({
    userId,
    familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: NOW,
  });
  await recordWatchConsent(
    db.database,
    {
      familyId,
      userId,
      granted: true,
      verbatimReply: 'yes',
      interpretation: 'the parent said yes to being watched',
      channelMessageId: null,
    },
    NOW,
  );
  return userId;
}

/** A provider's receipt in one parent's mailbox, written down as a booking. */
async function booking(
  parentUserId: string,
  title: string,
  eventId: string | null = null,
): Promise<string> {
  const [alert] = await db.database
    .insert(schema.channelMessages)
    .values({
      familyId,
      parentUserId,
      channel: 'sms',
      direction: 'out',
      category: 'email_alert',
      templateKey: 'connector:email_alert',
      status: 'sent',
      sentAt: new Date('2026-07-20T15:00:00.000Z'),
    })
    .returning({ id: schema.channelMessages.id });
  const [row] = await db.database
    .insert(schema.activityBookings)
    .values({
      familyId,
      parentUserId,
      integrationId: randomUUID(),
      messageId: randomUUID(),
      providerHost: 'recreation.brookfield.example.ca',
      title,
      firstSessionAt: YESTERDAY,
      eventId,
      channelMessageId: alert?.id as string,
    })
    .returning({ id: schema.activityBookings.id });
  return row?.id as string;
}

/** A row Hale placed; `source` is where the event its action was drafted from came from. */
async function placement(
  title: string,
  options: { source?: string; childId?: string; sensitive?: boolean } = {},
): Promise<string> {
  let placedByActionId: string | null = null;
  if (options.source) {
    const [event] = await db.database
      .insert(schema.events)
      .values({
        familyId,
        source: options.source,
        eventType: 'activity',
        dedupHash: randomUUID(),
        status: 'drafted',
      })
      .returning({ id: schema.events.id });
    const [action] = await db.database
      .insert(schema.actions)
      .values({
        eventId: event?.id as string,
        familyId,
        actionType: 'calendar_add',
        payload: {},
      })
      .returning({ id: schema.actions.id });
    placedByActionId = action?.id as string;
  }
  const [row] = await db.database
    .insert(schema.familyEvents)
    .values({
      familyId,
      title,
      startsAt: YESTERDAY,
      source: 'placement',
      childId: options.childId ?? null,
      sensitive: options.sensitive ?? false,
      placedByActionId,
    })
    .returning({ id: schema.familyEvents.id });
  return row?.id as string;
}

async function teen(): Promise<string> {
  const [row] = await db.database
    .insert(schema.children)
    .values({ familyId, name: 'Robin', dateOfBirth: '2011-03-04' })
    .returning({ id: schema.children.id });
  return row?.id as string;
}

/** Production's nudge deps, the fold among them; only what makes one nudge due is fixed. */
function nudgeDeps(transport: FakeTransport): NudgeRunDeps {
  return {
    ...defaultNudgeRunDeps(),
    selectFamilies: async () => [
      {
        familyId,
        parentUserId: primaryUserId,
        areaCoarse: AREA,
        timeZone: TZ,
        provisionedAt: new Date('2026-07-29T14:00:00.000Z'),
      },
    ],
    loadCandidates: async () => [
      {
        id: 'cand-1',
        title: 'Library story time',
        venueName: 'Richmond Hill Library',
        ageRange: null,
        priceLevel: 'free',
        indoorOutdoor: 'indoor',
        eventDate: null,
        seasons: null,
        childId: null,
        confidence: 0.8,
        source: null,
        sourceUrl: null,
        access: null,
        whenLabel: null,
      },
    ],
    recordActivityOffers: async () => [],
    loadWindows: async () => [],
    weather: {
      getDailyOutlook: async () => [
        { date: '2026-08-01', precipitationChancePct: 95, highTempC: 18 },
        { date: '2026-08-02', precipitationChancePct: 95, highTempC: 18 },
      ],
    },
    transport,
    client: null,
  };
}

/** The decision's facts, joined, standing in for the model so the bubble is what is under test. */
const factsAsWords: NudgeModelOnlyDeps = {
  composeMessage: async (nudge) => {
    if (nudge.kind === 'weekday_care' || nudge.kind === 'empty_saturday') {
      return { unwritten: 'no_client' };
    }
    return { message: nudgeFactSlots(nudge).join(' ') };
  },
  page: async () => 'paged',
  countAskFailures: async () => 0,
};

async function weeklyBubble(): Promise<string> {
  const transport = new FakeTransport();
  const result = await runNudgeCron(db.database, nudgeDeps(transport), NOW, factsAsWords);
  expect(result).toMatchObject({ sent: 1, failed: 0 });
  expect(transport.sent).toEqual([]);
  expect(groupTexts).toHaveLength(1);
  return groupTexts[0] as string;
}

async function claimedAsks(): Promise<(string | null)[]> {
  const rows = await db.database
    .select({ dedupeKey: schema.channelMessages.dedupeKey })
    .from(schema.channelMessages)
    .where(eq(schema.channelMessages.templateKey, 'followup:activity'));
  return rows.map((row) => row.dedupeKey);
}

const howItWentLines = (bubble: string) =>
  bubble.split('\n').filter((line) => line.includes('One line is plenty.'));

describe('the weekly group bubble', () => {
  it('asks the household how a placement went, and claims that ask', async () => {
    const id = await placement(CONTROL);

    expect(howItWentLines(await weeklyBubble())).toEqual([CONTROL_LINE]);
    expect(await claimedAsks()).toEqual([activityFollowupAskDedupeKey(id)]);
  });

  it.each([
    ['the other parent’s', 'Swim Level 2', () => coParentUserId],
    ['the addressed parent’s own', 'Pottery for kids', () => primaryUserId],
    ['a teen’s', 'Robin driving lessons', () => coParentUserId],
    ['a health', 'Dental cleaning', () => coParentUserId],
  ])('never names %s booking, and leaves its ask unspent', async (_which, title, owner) => {
    const id = await placement(CONTROL);
    await teen();
    await booking(owner(), title);

    const bubble = await weeklyBubble();

    expect(howItWentLines(bubble)).toEqual([CONTROL_LINE]);
    expect(bubble).not.toContain(title);
    expect(await claimedAsks()).toEqual([activityFollowupAskDedupeKey(id)]);
  });

  it('sends the bubble with no how-it-went line when a booking is all there is', async () => {
    await booking(coParentUserId, 'Swim Level 2');

    const bubble = await weeklyBubble();

    expect(bubble).toContain('Library story time');
    expect(howItWentLines(bubble)).toEqual([]);
    expect(await claimedAsks()).toEqual([]);
  });

  it('does not let bookings use up the three lines a placement would have had', async () => {
    for (const title of ['Swim Level 2', 'Pottery for kids', 'Chess club']) {
      await booking(coParentUserId, title);
    }
    await placement(CONTROL);

    expect(howItWentLines(await weeklyBubble())).toEqual([CONTROL_LINE]);
  });

  it.each(['gmail', 'gcal', 'email_forward'])(
    'never names a placement drafted from %s',
    async (source) => {
      await placement('Swim Level 2', { source });
      await placement(CONTROL);

      const bubble = await weeklyBubble();

      expect(howItWentLines(bubble)).toEqual([CONTROL_LINE]);
      expect(bubble).not.toContain('Swim');
    },
  );

  it.each(['channel_sms', 'village', 'ask_hale', 'mcp', 'registration_sweep'])(
    'still asks about a placement drafted from %s',
    async (source) => {
      await placement(CONTROL, { source });

      expect(howItWentLines(await weeklyBubble())).toEqual([CONTROL_LINE]);
    },
  );

  it('still asks about a placement a receipt was later matched to', async () => {
    const id = await placement(CONTROL, { source: 'channel_sms' });
    await booking(coParentUserId, CONTROL, id);

    expect(howItWentLines(await weeklyBubble())).toEqual([CONTROL_LINE]);
  });

  it('still holds back a teen’s placement and a health one', async () => {
    await placement('Robin driving lessons', { childId: await teen() });
    await placement('Dental cleaning', { sensitive: true });
    await placement(CONTROL);

    expect(howItWentLines(await weeklyBubble())).toEqual([CONTROL_LINE]);
  });
});

describe('the follow-up ask, in a household with a group', () => {
  async function ask(): Promise<FakeTransport> {
    const transport = new FakeTransport();
    const deps: FollowupSweepDeps = { ...defaultFollowupSweepDeps(), transport };
    const result = await runFollowupSweep(db.database, deps, NOW);
    expect(result).toMatchObject({ activityAsked: 1, failed: 0 });
    return transport;
  }

  it('asks about a booking 1:1, in the thread of the parent whose mail it came from', async () => {
    await booking(coParentUserId, 'Swim Level 2');

    const transport = await ask();

    expect(groupTexts).toEqual([]);
    expect(transport.sent.map((sent) => sent.to)).toEqual([COPARENT_PHONE]);
    expect(transport.sent[0]?.body).toContain('Swim Level 2');
  });

  it('asks about a placement drafted from a mailbox 1:1', async () => {
    await placement('Swim Level 2', { source: 'gmail' });

    const transport = await ask();

    expect(groupTexts).toEqual([]);
    expect(transport.sent.map((sent) => sent.to)).toEqual([PRIMARY_PHONE]);
  });

  it('still asks about a household placement in the group', async () => {
    await placement(CONTROL);

    const transport = await ask();

    expect(groupTexts).toHaveLength(1);
    expect(groupTexts[0]).toContain(CONTROL_LINE);
    expect(transport.sent).toEqual([]);
  });
});
