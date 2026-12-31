import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parentSmsOutboundViolations } from '~/lib/channel/parent-sms-outbound-guard.fixture';
import { urlOwnBubbles } from '~/lib/channel/url-own-bubble';
import { loadCronSkill } from '~/lib/cron/skill';
import { sentSignupText } from '~/lib/signup/sent-text.fixture';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from '../flag';
import { runAuthorizedSignup } from '../run';
import { askStamp, recordSignupOffer } from '../store';
import { REGISTRATION_PLAN_RUN_ENABLED_ENV } from './flag';
import type { PlanReader } from './reader';
import {
  type PlanReplyFacts,
  type PlanReplyWriter,
  SIGNUP_PLAN_REPLY_SKILL,
  planReplySystem,
  planReplyUserMessage,
} from './writer';

/**
 * Prod 2026-12-30 17:52:26 HST. COACH_KNOWN_FIND_SIGNUP_ENABLED was off and
 * URL_OWN_BUBBLE_ENABLED was on. The parent took the plan back and asked for
 * the registration page. The plan-reply writer, moment declined, wrote
 * "Here's the link to the registration page." Code attached no URL.
 */

const NOW = new Date('2026-12-31T03:52:26.000Z');
const OPENS = new Date('2027-01-04T22:00:00.000Z');
/** Ultra Swim 1 catalog page Hale held for this dummy family. */
const REGISTRATION =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/ultra-swim-1/200752?locale=en-US';
const PARENT = "I'd rather register myself, please just send me the registration page link.";
const WRITTEN = "No problem, I won't register Ada. Here's the link to the registration page.";

describe('a declined take-back that asks for the registration page', () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.close();
  });
  beforeEach(() => {
    vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, 'true');
    vi.stubEnv(AUTHORIZED_SIGNUP_ENABLED_ENV, 'on');
    vi.stubEnv('COACH_KNOWN_FIND_SIGNUP_ENABLED', '');
    vi.stubEnv('URL_OWN_BUBBLE_ENABLED', 'true');
    vi.stubEnv('PAYMENT_HANDOFF_ENABLED', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('sends the class registration page with the declined reply', async () => {
    const seeded = await seedFamily(db.database);
    const childId = await seedChild(db.database, seeded.familyId, 'Ada', 78, undefined, NOW);
    const offer = await recordSignupOffer(db.database, {
      familyId: seeded.familyId,
      childId,
      parentUserId: seeded.parentUserId,
      activityKey: 'ultra-swim-1',
      activityLabel: 'Ultra Swim 1',
      registrationUrl: REGISTRATION,
      sessions: [
        {
          id: '200752-mon-1700',
          label: 'Mon 5:00-5:30pm, Jan 4-Mar 8',
          startsAt: '2027-01-04T22:00:00.000Z',
          endsAt: '2027-01-04T22:30:00.000Z',
          full: false,
          priceCents: 10688,
        },
      ],
      approvedPriceCents: null,
      planOpensAt: OPENS,
      now: new Date(NOW.getTime() - 60 * 60_000),
    });
    if (!offer.ok) throw new Error(offer.reason);
    const keep = await askStamp(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      offerIds: [offer.id],
    })();
    expect(
      await keep(
        await sentSignupText(db.database, {
          familyId: seeded.familyId,
          parentUserId: seeded.parentUserId,
        }),
      ),
    ).toBe('stamped');

    const [inbound] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        status: 'delivered',
        body: PARENT,
        inGroup: false,
        sentAt: NOW,
      })
      .returning({ id: schema.channelMessages.id });
    if (!inbound) throw new Error('no inbound row');

    const planReader: PlanReader = {
      read: vi.fn(async () => ({ verdict: 'take_back' as const, named: null })),
    };
    const planWriter: PlanReplyWriter = {
      write: vi.fn(async () => WRITTEN),
    };

    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: PARENT,
        inboundChannelMessageId: inbound.id,
        existingThread: true,
        now: NOW,
      },
      { planReader, planWriter },
    );

    expect(result.outcome).toBe('plan_declined');
    expect(result.reply).toContain(WRITTEN);
    expect(result.reply).toContain(REGISTRATION);
    const bubbles = urlOwnBubbles(result.reply ?? '');
    expect(bubbles).toContain(REGISTRATION);
    expect(parentSmsOutboundViolations(bubbles, { urlOwnBubble: true })).toEqual([]);
  });

  it('attaches only the page of the class being taken back', async () => {
    const seeded = await seedFamily(db.database);
    const childId = await seedChild(db.database, seeded.familyId, 'Ada', 78, undefined, NOW);
    const olderUrl =
      'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/205038';
    const newerUrl =
      'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/219213';
    const older = await recordSignupOffer(db.database, {
      familyId: seeded.familyId,
      childId,
      parentUserId: seeded.parentUserId,
      activityKey: 'gymnastics-beginner',
      activityLabel: 'Gymnastics - Beginner',
      registrationUrl: olderUrl,
      sessions: [
        {
          id: '205038-tue-1845',
          label: 'Tue 6:45pm',
          startsAt: '2027-01-06T23:45:00.000Z',
          endsAt: '2027-01-07T00:30:00.000Z',
          full: false,
          priceCents: 0,
        },
      ],
      approvedPriceCents: null,
      planOpensAt: OPENS,
      now: new Date(NOW.getTime() - 2 * 60 * 60_000),
    });
    if (!older.ok) throw new Error(older.reason);
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({ status: 'handed_back' })
      .where(eq(schema.authorizedSignupOffers.id, older.id));
    const newer = await recordSignupOffer(db.database, {
      familyId: seeded.familyId,
      childId,
      parentUserId: seeded.parentUserId,
      activityKey: 'young-artist',
      activityLabel: 'Young Artist',
      registrationUrl: newerUrl,
      sessions: [
        {
          id: '219213-sat-1000',
          label: 'Sat 10:00am',
          startsAt: '2027-01-09T15:00:00.000Z',
          endsAt: '2027-01-09T16:00:00.000Z',
          full: false,
          priceCents: 0,
        },
      ],
      approvedPriceCents: null,
      planOpensAt: OPENS,
      now: new Date(NOW.getTime() - 60 * 60_000),
    });
    if (!newer.ok) throw new Error(newer.reason);
    const keepOlder = await askStamp(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      offerIds: [older.id],
    })();
    expect(
      await keepOlder(
        await sentSignupText(db.database, {
          familyId: seeded.familyId,
          parentUserId: seeded.parentUserId,
        }),
      ),
    ).toBe('stamped');
    const keepNewer = await askStamp(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      offerIds: [newer.id],
    })();
    expect(
      await keepNewer(
        await sentSignupText(db.database, {
          familyId: seeded.familyId,
          parentUserId: seeded.parentUserId,
        }),
      ),
    ).toBe('stamped');

    const [inbound] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        status: 'delivered',
        body: PARENT,
        inGroup: false,
        sentAt: NOW,
      })
      .returning({ id: schema.channelMessages.id });
    if (!inbound) throw new Error('no inbound row');

    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: PARENT,
        inboundChannelMessageId: inbound.id,
        existingThread: true,
        now: NOW,
      },
      {
        planReader: { read: vi.fn(async () => ({ verdict: 'take_back' as const, named: null })) },
        planWriter: { write: vi.fn(async () => WRITTEN) },
      },
    );

    expect(result.outcome).toBe('plan_declined');
    expect(result.reply).toContain(newerUrl);
    expect(result.reply).not.toContain(olderUrl);
  });

  it('names nothing and attaches no page when the take-back is in the group', async () => {
    const seeded = await seedFamily(db.database);
    const childId = await seedChild(db.database, seeded.familyId, 'Ada', 78, undefined, NOW);
    const offer = await recordSignupOffer(db.database, {
      familyId: seeded.familyId,
      childId,
      parentUserId: seeded.parentUserId,
      activityKey: 'ultra-swim-1',
      activityLabel: 'Ultra Swim 1',
      registrationUrl: REGISTRATION,
      sessions: [
        {
          id: '200752-mon-1700',
          label: 'Mon 5:00-5:30pm, Jan 4-Mar 8',
          startsAt: '2027-01-04T22:00:00.000Z',
          endsAt: '2027-01-04T22:30:00.000Z',
          full: false,
          priceCents: 10688,
        },
      ],
      approvedPriceCents: null,
      planOpensAt: OPENS,
      now: new Date(NOW.getTime() - 60 * 60_000),
    });
    if (!offer.ok) throw new Error(offer.reason);
    const keep = await askStamp(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      offerIds: [offer.id],
    })();
    expect(
      await keep(
        await sentSignupText(db.database, {
          familyId: seeded.familyId,
          parentUserId: seeded.parentUserId,
        }),
      ),
    ).toBe('stamped');

    const body = 'cancel Ultra Swim 1';
    const [inbound] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        status: 'delivered',
        body,
        inGroup: true,
        sentAt: NOW,
      })
      .returning({ id: schema.channelMessages.id });
    if (!inbound) throw new Error('no inbound row');

    const written: PlanReplyFacts[] = [];
    const takeBackReader: PlanReader = {
      read: vi.fn(async () => ({ verdict: 'take_back' as const, named: 'tokens' as const })),
    };
    const planWriter: PlanReplyWriter = {
      write: vi.fn(async (facts: PlanReplyFacts) => {
        written.push(facts);
        return "I won't register Ada.";
      }),
    };

    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body,
        inboundChannelMessageId: inbound.id,
        existingThread: true,
        now: NOW,
      },
      { takeBackReader, planWriter },
    );

    expect(result.outcome).toBe('plan_declined');
    expect(result.reply).toBe("I won't register Ada.");
    expect(result.reply).not.toContain(REGISTRATION);
    expect(written.at(-1)).toMatchObject({
      moment: 'declined',
      childFirstName: null,
      sessions: [],
      linkFollows: false,
    });
    const facts = written.at(-1);
    if (!facts) throw new Error('no writer facts');
    const system = await planReplySystem(
      (await loadCronSkill(SIGNUP_PLAN_REPLY_SKILL)).instructions,
      facts,
    );
    expect(system).toContain('Hale adds no link after this text');
    expect(planReplyUserMessage(facts, null)).toContain('"linkFollows":false');
  });
});
