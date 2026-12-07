import { schema } from '@hale/db';
import { and, asc, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ASK_TIE_WINDOW_MS } from '~/lib/channel/router/open-questions';
import { pageFailureAlerts } from '~/lib/monitoring/failure-page';
import { sentSignupText } from '~/lib/signup/sent-text.fixture';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { loadLiveAsks } from './asks';
import { browserUseApi } from './browser-use/client';
import { REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV } from './browser-use/flag';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from './flag';
import { authorizedSignupHandler } from './handler';
import { BROWSER_USE_REGISTRATION_RESERVE_USD } from './run';
import {
  AskOrderUnmarked,
  BROWSER_USE_COST_FINAL_AFTER_MS,
  BROWSER_USE_COST_GIVE_UP_MS,
  BROWSER_USE_COST_READ_ATTEMPTS,
  askStamp,
  browserUseMonthSpendUsd,
  browserUseRegistrationSpendUsd,
  browserUseSessionCostReader,
  loadLastAsked,
  loadPendingOffer,
  loadPendingOffers,
  reconcileBrowserUseSpend,
  recordBrowserUseCost,
  recordSignupOffer,
  reserveBrowserUseAllowance,
} from './store';

// Invented hosts and programs only.
const NOW = new Date('2026-11-20T15:00:00.000Z');
const GYM_URL = 'https://gym.example-rec.test/register/tots';
const KICKERS_URL = 'https://kickers.example-sport.test/register/sat';
const SAME_HOST_URL = 'https://gym.example-rec.test/register/swim';
const SESSION = {
  id: 'sat-1015',
  label: 'Sat 10:15',
  startsAt: '2027-01-09T15:15:00.000Z',
  endsAt: '2027-01-09T16:00:00.000Z',
  full: false,
  priceCents: 12000,
};

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});

async function family() {
  const seeded = await seedFamily(db.database);
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 40, undefined, NOW);
  return { ...seeded, childId };
}

function record(
  f: { familyId: string; parentUserId: string; childId: string },
  url: string,
  activityLabel: string,
  minutesAfter: number,
  supersede?: readonly string[],
) {
  return recordSignupOffer(db.database, {
    familyId: f.familyId,
    childId: f.childId,
    parentUserId: f.parentUserId,
    activityKey: `act-${minutesAfter}`,
    activityLabel,
    registrationUrl: url,
    sessions: [SESSION],
    approvedPriceCents: null,
    supersede,
    now: new Date(NOW.getTime() + minutesAfter * 60_000),
  });
}

/** A second adult in the household with full parent scope. */
async function seedCoParent(familyId: string): Promise<string> {
  const [user] = await db.database
    .insert(schema.users)
    .values({ email: `co-${familyId}@example.test`, name: 'Co Parent' })
    .returning({ id: schema.users.id });
  if (!user) throw new Error('seedCoParent: users insert returned no row');
  await db.database
    .insert(schema.familyMembers)
    .values({ familyId, userId: user.id, role: 'co_parent' });
  return user.id;
}

async function statusOf(id: string) {
  const [row] = await db.database
    .select({
      status: schema.authorizedSignupOffers.status,
      label: schema.authorizedSignupOffers.activityLabel,
    })
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.id, id));
  return row;
}

async function supersededAudits(id: string) {
  const rows = await db.database
    .select({ after: schema.auditLog.after, actor: schema.auditLog.actor })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.targetId, id),
        eq(schema.auditLog.actionTaken, 'authorized_signup_step'),
      ),
    );
  return rows.filter((row) => (row.after as { step?: string }).step === 'offer_superseded');
}

describe('several signup asks at once', () => {
  it('a new ask for another program leaves the earlier ask open', async () => {
    const f = await family();
    const gym = await record(f, GYM_URL, 'Gymnastics Tots', 0);
    if (!gym.ok) throw new Error(gym.reason);
    const kickers = await record(f, KICKERS_URL, 'Little Kickers', 5);
    if (!kickers.ok) throw new Error(kickers.reason);

    expect(kickers.replaced).toEqual([]);
    expect(await statusOf(gym.id)).toEqual({ status: 'pending', label: 'Gymnastics Tots' });
    expect(await statusOf(kickers.id)).toEqual({ status: 'pending', label: 'Little Kickers' });
    expect(await supersededAudits(gym.id)).toEqual([]);
  });

  it('closes the earlier ask the parent replaced, audits it, and names it', async () => {
    const f = await family();
    const gym = await record(f, GYM_URL, 'Gymnastics Tots', 0);
    if (!gym.ok) throw new Error(gym.reason);
    const kickers = await record(f, KICKERS_URL, 'Little Kickers', 5, [gym.id]);
    if (!kickers.ok) throw new Error(kickers.reason);

    expect(await statusOf(gym.id)).toEqual({ status: 'handed_back', label: 'Gymnastics Tots' });
    expect(kickers.replaced).toEqual([
      {
        offerId: gym.id,
        activityLabel: 'Gymnastics Tots',
        providerHost: 'gym.example-rec.test',
        sessionLabels: ['Sat 10:15'],
      },
    ]);
    const audits = await supersededAudits(gym.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.actor).toBe(f.parentUserId);
    expect(audits[0]?.after).toEqual({
      step: 'offer_superseded',
      host: 'gym.example-rec.test',
      supersededBy: kickers.id,
    });
  });

  it("never closes the co-parent's ask, even when it is named", async () => {
    const f = await family();
    const coParentUserId = await seedCoParent(f.familyId);
    const theirs = await record(
      { ...f, parentUserId: coParentUserId },
      GYM_URL,
      'Gymnastics Tots',
      0,
    );
    if (!theirs.ok) throw new Error(theirs.reason);
    const mine = await record(f, KICKERS_URL, 'Little Kickers', 5, [theirs.id]);
    if (!mine.ok) throw new Error(mine.reason);

    expect(mine.replaced).toEqual([]);
    expect((await statusOf(theirs.id))?.status).toBe('pending');
    expect(await supersededAudits(theirs.id)).toEqual([]);
  });

  it('a second ask on the same site is refused unless it replaces the open one', async () => {
    const f = await family();
    const first = await record(f, GYM_URL, 'Gymnastics Tots', 0);
    if (!first.ok) throw new Error(first.reason);

    expect(await record(f, SAME_HOST_URL, 'Preschool Swim', 5)).toEqual({
      ok: false,
      reason: 'offer_exists',
    });
    expect((await statusOf(first.id))?.status).toBe('pending');

    const replacing = await record(f, SAME_HOST_URL, 'Preschool Swim', 6, [first.id]);
    expect(replacing.ok).toBe(true);
    expect((await statusOf(first.id))?.status).toBe('handed_back');
  });

  it('an approved plan is not an ask: naming it closes nothing', async () => {
    const f = await family();
    const planned = await record(f, GYM_URL, 'Gymnastics Tots', 0);
    if (!planned.ok) throw new Error(planned.reason);
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({ status: 'planned' })
      .where(eq(schema.authorizedSignupOffers.id, planned.id));

    const next = await record(f, KICKERS_URL, 'Little Kickers', 5, [planned.id]);
    if (!next.ok) throw new Error(next.reason);
    expect(next.replaced).toEqual([]);
    expect((await statusOf(planned.id))?.status).toBe('planned');
    expect(await supersededAudits(planned.id)).toEqual([]);
  });

  it("never closes another family's ask", async () => {
    const mine = await family();
    const theirs = await family();
    const other = await record(theirs, GYM_URL, 'Gymnastics Tots', 0);
    if (!other.ok) throw new Error(other.reason);
    const own = await record(mine, KICKERS_URL, 'Little Kickers', 5, [other.id]);
    if (!own.ok) throw new Error(own.reason);
    expect(own.replaced).toEqual([]);
    expect((await statusOf(other.id))?.status).toBe('pending');
  });
});

describe('loadPendingOffers', () => {
  it('lists every pending ask newest first, and loads a named one as itself', async () => {
    const f = await family();
    // Two pending asks on different hosts.
    const rows = await db.database
      .insert(schema.authorizedSignupOffers)
      .values(
        [
          { url: KICKERS_URL, host: 'kickers.example-sport.test', minutes: 5 },
          { url: GYM_URL, host: 'gym.example-rec.test', minutes: 0 },
        ].map((row) => ({
          familyId: f.familyId,
          childId: f.childId,
          parentUserId: f.parentUserId,
          activityKey: `legacy-${row.minutes}`,
          registrationUrl: row.url,
          providerHost: row.host,
          sessions: [SESSION],
          status: 'pending',
          createdAt: new Date(NOW.getTime() + row.minutes * 60_000),
          updatedAt: new Date(NOW.getTime() + row.minutes * 60_000),
        })),
      )
      .returning({
        id: schema.authorizedSignupOffers.id,
        url: schema.authorizedSignupOffers.registrationUrl,
      });
    const newest = rows.find((row) => row.url === KICKERS_URL);
    const older = rows.find((row) => row.url === GYM_URL);
    if (!newest || !older) throw new Error('rows not inserted');

    expect((await loadPendingOffers(db.database, f.familyId)).map((row) => row.id)).toEqual([
      newest.id,
      older.id,
    ]);
    // A named ask is loaded as itself, so an older plan can still be approved.
    expect((await loadPendingOffer(db.database, f.familyId, older.id))?.id).toBe(older.id);
    const stranger = await family();
    expect(await loadPendingOffers(db.database, stranger.familyId)).toEqual([]);
    expect(await loadPendingOffer(db.database, stranger.familyId, older.id)).toBeNull();
  });
});

describe('askStamp: the ask number of a send', () => {
  async function twoAsks() {
    const f = await family();
    const gym = await record(f, GYM_URL, 'Gym Tots', 0);
    const kickers = await record(f, KICKERS_URL, 'Little Kickers', 1);
    if (!gym.ok || !kickers.ok) throw new Error('set-up offers');
    return { f, gymId: gym.id, kickersId: kickers.id };
  }
  const about = (f: { familyId: string; parentUserId: string }, offerId: string) => ({
    familyId: f.familyId,
    parentUserId: f.parentUserId,
    offerIds: [offerId],
  });
  /** The ledger row of a text that went to this parent. */
  const sent = (f: { familyId: string; parentUserId: string }) => sentSignupText(db.database, f);
  /** The ask whose text reached the parent last, or why none is. */
  async function lastAskedId(f: { familyId: string; parentUserId: string }) {
    const last = await loadLastAsked(db.database, f);
    return last.status === 'asked' ? last.offerId : last.status;
  }
  async function seqOf(offerId: string) {
    const [row] = await db.database
      .select({ seq: schema.authorizedSignupOffers.lastAskedSeq })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, offerId));
    return row?.seq ?? null;
  }
  async function uncertainRow(f: { familyId: string; parentUserId: string }) {
    const [row] = await db.database
      .select()
      .from(schema.authorizedSignupAskOrderUncertain)
      .where(
        and(
          eq(schema.authorizedSignupAskOrderUncertain.familyId, f.familyId),
          eq(schema.authorizedSignupAskOrderUncertain.parentUserId, f.parentUserId),
        ),
      );
    return row ?? null;
  }
  async function failStampsOf(offerId: string) {
    await db.database.execute(sql`create or replace function store_test_fail_stamp() returns trigger as $$
      begin
        if new.id::text = current_setting('store_test.fail_offer') and new.last_asked_seq is distinct from old.last_asked_seq then
          raise exception 'store.pglite.test: the stamp fails';
        end if;
        return new;
      end $$ language plpgsql`);
    await db.database.execute(sql`select set_config('store_test.fail_offer', ${offerId}, false)`);
    await db.database.execute(
      sql`create trigger store_test_fail_stamp before update on authorized_signup_offers for each row execute function store_test_fail_stamp()`,
    );
  }
  afterEach(async () => {
    await db.database.execute(
      sql`drop trigger if exists store_test_fail_stamp on authorized_signup_offers`,
    );
    await db.database.execute(
      sql`drop trigger if exists store_test_fail_mark on authorized_signup_ask_order_uncertain`,
    );
    vi.restoreAllMocks();
  });

  async function failMarks() {
    await db.database.execute(sql`create or replace function store_test_fail_mark() returns trigger as $$
      begin
        raise exception 'store.pglite.test: the mark fails';
      end $$ language plpgsql`);
    await db.database.execute(
      sql`create trigger store_test_fail_mark before insert or update or delete on authorized_signup_ask_order_uncertain for each row execute function store_test_fail_mark()`,
    );
  }
  it('ranks asks by when their sends started', async () => {
    const { f, gymId, kickersId } = await twoAsks();
    const gymKeep = await askStamp(db.database, about(f, gymId))();
    const kickersKeep = await askStamp(db.database, about(f, kickersId))();
    // Kickers' send was accepted first; Gym's started first.
    expect(await kickersKeep(await sent(f))).toBe('stamped');
    expect(await gymKeep(await sent(f))).toBe('stamped');
    expect(await lastAskedId(f)).toBe(kickersId);
    expect(await uncertainRow(f)).toBeNull();
  });

  it('holds every bare answer while a send is out, and after one whose outcome is unknown', async () => {
    const { f, gymId, kickersId } = await twoAsks();
    await (await askStamp(db.database, about(f, gymId))())(await sent(f));
    expect(await lastAskedId(f)).toBe(gymId);

    // The send about Kickers is marked before its transport call. It never reports back
    // (a timeout after the carrier took the text, a 2xx with no id): its keep never runs.
    await askStamp(db.database, about(f, kickersId))();
    expect(await uncertainRow(f)).toMatchObject({ failures: 0 });
    expect(await lastAskedId(f)).toBe('uncertain');
    expect(await seqOf(kickersId)).toBeNull();

    // The next text about an ask that went clears it.
    expect(await (await askStamp(db.database, about(f, gymId))())(await sent(f))).toBe('stamped');
    expect(await uncertainRow(f)).toBeNull();
    expect(await lastAskedId(f)).toBe(gymId);
  });

  it('a keep clears the mark only when no send that started later is still out', async () => {
    const { f, gymId, kickersId } = await twoAsks();
    const gymKeep = await askStamp(db.database, about(f, gymId))();
    const kickersKeep = await askStamp(db.database, about(f, kickersId))();
    expect(await gymKeep(await sent(f))).toBe('stamped');
    expect(await uncertainRow(f)).not.toBeNull();
    expect(await lastAskedId(f)).toBe('uncertain');
    expect(await kickersKeep(await sent(f))).toBe('stamped');
    expect(await uncertainRow(f)).toBeNull();
    expect(await lastAskedId(f)).toBe(kickersId);
  });

  it('never lowers a number a later-started send already kept', async () => {
    const { f, gymId } = await twoAsks();
    const first = await askStamp(db.database, about(f, gymId))();
    const second = await askStamp(db.database, about(f, gymId))();
    await second(await sent(f));
    const kept = await seqOf(gymId);
    await first(await sent(f));
    expect(await seqOf(gymId)).toBe(kept);
  });

  it('fails closed when the number is not kept: the mark made before the send holds until a later one is kept', async () => {
    const { f, gymId, kickersId } = await twoAsks();
    await (await askStamp(db.database, about(f, gymId))())(await sent(f));
    expect(await lastAskedId(f)).toBe(gymId);
    const before = await askStamp(db.database, about(f, gymId))(); // started before the miss

    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await failStampsOf(kickersId);
    expect(await (await askStamp(db.database, about(f, kickersId))())(await sent(f))).toBe(
      'ask_order_uncertain',
    );
    await db.database.execute(sql`drop trigger store_test_fail_stamp on authorized_signup_offers`);
    expect(await seqOf(kickersId)).toBeNull();
    expect(await uncertainRow(f)).toMatchObject({ failures: 1 });
    expect(await lastAskedId(f)).toBe('uncertain');
    expect(errors.mock.calls.some((call) => String(call[1]).includes('URGENT'))).toBe(false);

    // A number drawn before the miss, kept after it, does not settle the order.
    expect(await before(await sent(f))).toBe('stamped');
    expect(await lastAskedId(f)).toBe('uncertain');
    // One drawn after it does.
    expect(await (await askStamp(db.database, about(f, kickersId))())(await sent(f))).toBe(
      'stamped',
    );
    expect(await uncertainRow(f)).toBeNull();
    expect(await lastAskedId(f)).toBe(kickersId);
  });

  it('holds when the keep and every write after the send fail: the mark was made before it', async () => {
    const { f, gymId, kickersId } = await twoAsks();
    await (await askStamp(db.database, about(f, gymId))())(await sent(f));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const keep = await askStamp(db.database, about(f, kickersId))();
    // The text went; now the stamp, the clear and the miss count all fail.
    await failStampsOf(kickersId);
    await failMarks();
    expect(await keep(await sent(f))).toBe('ask_order_uncertain');
    await db.database.execute(sql`drop trigger store_test_fail_stamp on authorized_signup_offers`);
    await db.database.execute(
      sql`drop trigger store_test_fail_mark on authorized_signup_ask_order_uncertain`,
    );
    expect(await seqOf(kickersId)).toBeNull();
    expect(await uncertainRow(f)).not.toBeNull();
    expect(await lastAskedId(f)).toBe('uncertain');
  });

  it('pages ops when a keep misses again before a number is kept', async () => {
    const { f, kickersId } = await twoAsks();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await failStampsOf(kickersId);
    await (await askStamp(db.database, about(f, kickersId))())(await sent(f));
    expect(errors.mock.calls.some((call) => String(call[1]).includes('URGENT'))).toBe(false);
    await (await askStamp(db.database, about(f, kickersId))())(await sent(f));
    expect(await uncertainRow(f)).toMatchObject({ failures: 2 });
    expect(
      errors.mock.calls.some((call) =>
        String(call[1]).includes('URGENT: signup_ask_order_uncertain'),
      ),
    ).toBe(true);
  });

  it('refuses the send when the mark cannot be written before it, and the order on file stands', async () => {
    const { f, gymId, kickersId } = await twoAsks();
    await (await askStamp(db.database, about(f, gymId))())(await sent(f));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await failMarks();
    await expect(askStamp(db.database, about(f, kickersId))()).rejects.toBeInstanceOf(
      AskOrderUnmarked,
    );
    await db.database.execute(
      sql`drop trigger store_test_fail_mark on authorized_signup_ask_order_uncertain`,
    );
    expect(await uncertainRow(f)).toBeNull();
    expect(await seqOf(kickersId)).toBeNull();
    expect(await lastAskedId(f)).toBe(gymId);
    expect(
      errors.mock.calls.some((call) =>
        String(call[1]).includes('URGENT: signup_ask_order_unmarked'),
      ),
    ).toBe(true);
  });
});

/**
 * VIL-302 · one newest-ask rule across lanes. The sign-up lane's newest ask takes a bare
 * answer only while Hale's last text about it is the newest of all the parent's asks, open
 * questions included (`newestAsks`); the router is handed that same text to rank.
 */
describe('the sign-up asks, ranked with the open questions', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function askedGym() {
    const f = await family();
    const gym = await record(f, GYM_URL, 'Gym Tots', 0);
    if (!gym.ok) throw new Error('set-up offer');
    const about = { familyId: f.familyId, parentUserId: f.parentUserId, offerIds: [gym.id] };
    const carried = await sentSignupText(db.database, f);
    expect(await (await askStamp(db.database, about)())(carried)).toBe('stamped');
    const last = await loadLastAsked(db.database, f);
    if (last.status !== 'asked' || last.askedAt === null) throw new Error('set-up stamp');
    return { f, gymId: gym.id, about, askedAt: last.askedAt };
  }

  it('the last-asked sign-up ask is the newest only when no open question was asked after it', async () => {
    const { f, gymId, askedAt } = await askedGym();
    const at = (ms: number) => new Date(askedAt.getTime() + ms);
    const newest = async (openQuestions: readonly { askedAt: Date | null }[]) =>
      (await loadLiveAsks(db.database, { ...f, now: NOW, openQuestions }))
        .filter((ask) => ask.place.newest)
        .map((ask) => ask.offerId);

    expect(await newest([])).toEqual([gymId]);
    expect(await newest([{ askedAt: at(-ASK_TIE_WINDOW_MS) }])).toEqual([gymId]);
    expect(await newest([{ askedAt: at(ASK_TIE_WINDOW_MS) }])).toEqual([]);
    // Inside the tie window either way, or at the same time: a tie, and no sign-up ask binds.
    expect(await newest([{ askedAt: at(-ASK_TIE_WINDOW_MS + 1) }])).toEqual([]);
    expect(await newest([{ askedAt: at(ASK_TIE_WINDOW_MS - 1) }])).toEqual([]);
    expect(await newest([{ askedAt }])).toEqual([]);
    // Recency across the lanes cannot be established: no sign-up ask binds a bare answer.
    expect(await newest([{ askedAt: at(-60_000) }, { askedAt: null }])).toEqual([]);
  });

  it('is dated by the row that carried its last text, and that time never pairs with a lower number', async () => {
    const { f, gymId, about } = await askedGym();
    const datedAt = async (id: string, at: Date) =>
      db.database
        .update(schema.channelMessages)
        .set({ sendRecordedAt: at })
        .where(eq(schema.channelMessages.id, id));
    const offer = async () => {
      const [row] = await db.database
        .select()
        .from(schema.authorizedSignupOffers)
        .where(eq(schema.authorizedSignupOffers.id, gymId));
      return row;
    };
    // Two sends about Gym overlap: the second started later and its row recorded it first;
    // the first's row recorded its send later.
    const earlier = await askStamp(db.database, about)();
    const later = await askStamp(db.database, about)();
    const laterRow = await sentSignupText(db.database, f);
    await datedAt(laterRow, new Date(NOW.getTime() + 1_000));
    expect(await later(laterRow)).toBe('stamped');
    const kept = await offer();
    const earlierRow = await sentSignupText(db.database, f);
    await datedAt(earlierRow, new Date(NOW.getTime() + 2_000));
    expect(await earlier(earlierRow)).toBe('stamped');

    expect(await offer()).toMatchObject({
      lastAskedSeq: kept?.lastAskedSeq,
      lastAskedMessageId: laterRow,
      lastAskedAt: new Date(NOW.getTime() + 1_000),
    });
    expect(await loadLastAsked(db.database, f)).toEqual({
      status: 'asked',
      offerId: gymId,
      askedAt: new Date(NOW.getTime() + 1_000),
    });
  });

  it("hands the router Hale's last text: its time, unknown while a send is out, nothing before one", async () => {
    vi.stubEnv(AUTHORIZED_SIGNUP_ENABLED_ENV, 'on');
    const handler = authorizedSignupHandler();
    const ctx = (f: { familyId: string; parentUserId: string }) => ({
      ...f,
      body: 'yes',
      now: NOW,
      openQuestions: async () => [],
      inboundChannelMessageId: null,
    });

    const unasked = await family();
    if (!(await record(unasked, GYM_URL, 'Gym Tots', 0)).ok) throw new Error('set-up offer');
    expect(await handler.offListAsks?.(db.database, ctx(unasked))).toEqual([]);

    const { f, about, askedAt } = await askedGym();
    expect(await handler.offListAsks?.(db.database, ctx(f))).toEqual([{ askedAt }]);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    await askStamp(db.database, about)();
    expect(await handler.offListAsks?.(db.database, ctx(f))).toEqual([{ askedAt: null }]);
  });
});

describe('the month cap on Browser Use registrations (VIL-870)', () => {
  const OPS_WEBHOOK = 'https://hooks.slack.test/ops-fixture';
  // Inside one Toronto month, well clear of both of its ends.
  const AT = new Date('2026-12-10T17:00:00.000Z');
  const ALLOWANCE = 6;
  const LOCK_HELD = `select count(*)::int as n from pg_locks where locktype = 'advisory' and objid = 7340025 and granted`;
  let posted: string[];
  let offerSeq = 0;

  beforeEach(async () => {
    vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, 'true');
    posted = [];
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('OPS_SLACK_WEBHOOK_URL', OPS_WEBHOOK);
    vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
      if (url === OPS_WEBHOOK) posted.push(JSON.parse(init?.body ?? '{}').text);
      return new Response('ok', { status: 200 });
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    await db.database.delete(schema.browserUseSpend);
    await db.database.update(schema.authorizedSignupOffers).set({ browserUseCostUsd: null });
    await db.database.delete(schema.rateLimits);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function anOffer() {
    const f = await family();
    offerSeq += 1;
    const stored = await record(f, GYM_URL, 'Gymnastics Tots', offerSeq);
    if (!stored.ok) throw new Error(stored.reason);
    return { familyId: f.familyId, offerId: stored.id };
  }
  type Offer = Awaited<ReturnType<typeof anOffer>>;
  const reserve = (offer: Offer, now: Date, allowanceUsd = ALLOWANCE) =>
    reserveBrowserUseAllowance(db.database, {
      ...offer,
      allowanceUsd,
      reserveUsd: BROWSER_USE_REGISTRATION_RESERVE_USD,
      now,
    });
  const settle = (offer: Offer, costUsd: string | null, now: Date, sessionId = 'bu-session-1') =>
    recordBrowserUseCost(db.database, { ...offer, sessionCostUsd: costUsd, sessionId, now });
  /** A probe's cost, written the way the ledger says to write one. */
  const probe = (usd: string, at: Date) =>
    db.exec(
      `insert into browser_use_spend (kind, cost_usd, reserved_at) values ('probe', ${usd}, '${at.toISOString()}')`,
    );
  const monthUsd = (at: Date) => browserUseMonthSpendUsd(db.database, at);
  const ledger = () =>
    db.database
      .select({
        offerId: schema.browserUseSpend.offerId,
        costUsd: schema.browserUseSpend.costUsd,
        sessionId: schema.browserUseSpend.sessionId,
        settled: sql<boolean>`${schema.browserUseSpend.settledAt} is not null`,
      })
      .from(schema.browserUseSpend)
      .orderBy(asc(schema.browserUseSpend.id));
  /** Browser Use's session cost endpoint, through the real client. */
  function costApi(answer: (sessionId: string) => Response | Promise<Response>) {
    const asked: string[] = [];
    const api = browserUseApi({
      apiKey: 'test-key',
      fetch: async (url) => {
        const sessionId = decodeURIComponent(/\/sessions\/([^/]+)\/cost$/.exec(url)?.[1] ?? '');
        asked.push(sessionId);
        return answer(sessionId);
      },
    });
    return { api, asked };
  }
  const cost = (totalCostUsd: unknown) => Response.json({ sessionId: 's', totalCostUsd });

  it.each([
    // Toronto is on daylight time at the end of July: August begins at 04:00 UTC.
    ['August, on daylight time', '2026-08-01T04:00:00.000Z'],
    // Daylight time ended in November: December begins at 05:00 UTC.
    ['December, on standard time', '2026-12-01T05:00:00.000Z'],
    // Daylight time ends at 02:00 on November 1, after the month has begun on it.
    ['November, the day daylight time ends', '2026-11-01T04:00:00.000Z'],
  ])('a month boundary resets the cap at Toronto midnight: %s', async (_name, boundary) => {
    const start = new Date(boundary);
    const before = new Date(start.getTime() - 1);
    await probe('95', before);
    expect(await reserve(await anOffer(), before)).toEqual({ ok: false, spentUsd: 95 });
    expect(await reserve(await anOffer(), start)).toEqual({ ok: true, spentUsd: 0 });
    expect(await monthUsd(before)).toBe(95);
    expect(await monthUsd(start)).toBe(ALLOWANCE);
  });

  it('a run reserved before midnight on the last day counts in that month, however late it ends', async () => {
    // November 30 at 23:58 in Toronto, and December 1 at 00:30.
    const reservedAt = new Date('2026-12-01T04:58:00.000Z');
    const endedAt = new Date('2026-12-01T05:30:00.000Z');
    const offer = await anOffer();
    await reserve(offer, reservedAt);
    await settle(offer, '0.400000', endedAt);
    expect(await monthUsd(reservedAt)).toBeCloseTo(0.4);
    expect(await monthUsd(endedAt)).toBe(0);
  });

  it('concurrent reservations never take more than the cap', async () => {
    const offers: Offer[] = [];
    for (let i = 0; i < 20; i += 1) offers.push(await anOffer());
    const results = await Promise.all(offers.map((offer) => reserve(offer, AT)));
    expect(results.filter((result) => result.ok)).toHaveLength(16);
    expect(await monthUsd(AT)).toBe(96);
  });

  it('reads the month while it holds the reserve lock, the one the all-time reserve takes', async () => {
    const held: number[] = [];
    const realTransaction = db.client.transaction.bind(db.client);
    vi.spyOn(db.client, 'transaction').mockImplementation(((
      fn: (tx: unknown) => Promise<unknown>,
    ) =>
      realTransaction((tx) =>
        fn(
          new Proxy(tx, {
            get(target, prop, receiver) {
              if (prop !== 'query') return Reflect.get(target, prop, receiver);
              return async (text: string, ...rest: unknown[]) => {
                if (/sum\(.*browser_use_spend|sum\(.*browser_use_cost_usd/s.test(text)) {
                  const locks = await target.query<{ n: number }>(LOCK_HELD);
                  held.push(locks.rows[0]?.n ?? 0);
                }
                return (target.query as (...args: unknown[]) => unknown)(text, ...rest);
              };
            },
          }),
        ),
      )) as never);
    await reserve(await anOffer(), AT);
    vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, '');
    await reserve(await anOffer(), AT);
    // Positive control: outside the reservation the lock is not held.
    expect((await db.client.query<{ n: number }>(LOCK_HELD)).rows).toEqual([{ n: 0 }]);
    expect(held).toEqual([1, 1]);
  });

  it('a session cost replaces the allowance only once it is final, and an unread one keeps it', async () => {
    const offer = await anOffer();
    await reserve(offer, AT);
    await settle(offer, null, AT, 'bu-session-live');
    // An ending that knows no session leaves the one already kept.
    await recordBrowserUseCost(db.database, {
      ...offer,
      sessionCostUsd: null,
      sessionId: null,
      now: AT,
    });
    expect(await ledger()).toEqual([
      { offerId: offer.offerId, costUsd: '6.000000', sessionId: 'bu-session-live', settled: false },
    ]);
    const answers: Response[] = [
      new Response('upstream', { status: 503 }),
      cost('NaN'),
      cost(null),
      cost('0.412000'),
    ];
    const { api, asked } = costApi(() => answers.shift() ?? cost('9.000000'));
    const early = new Date(AT.getTime() + BROWSER_USE_COST_FINAL_AFTER_MS - 60_000);
    expect(await reconcileBrowserUseSpend(db.database, { api, now: early })).toEqual({
      skipped: null,
      settled: 0,
      unread: 0,
    });
    expect(asked).toEqual([]);
    const final = new Date(AT.getTime() + BROWSER_USE_COST_FINAL_AFTER_MS);
    for (let failed = 0; failed < 3; failed += 1) {
      expect(await reconcileBrowserUseSpend(db.database, { api, now: final })).toEqual({
        skipped: null,
        settled: 0,
        unread: 1,
      });
      expect(await monthUsd(AT)).toBe(ALLOWANCE);
    }
    expect(await reconcileBrowserUseSpend(db.database, { api, now: final })).toEqual({
      skipped: null,
      settled: 1,
      unread: 0,
    });
    expect(asked).toEqual(Array(4).fill('bu-session-live'));
    expect(await monthUsd(AT)).toBeCloseTo(0.412);
    expect(await ledger()).toEqual([
      { offerId: offer.offerId, costUsd: '0.412000', sessionId: null, settled: true },
    ]);
    // The all-time reserve sums the offer column. A cron settle writes it there too.
    const [stored] = await db.database
      .select({ costUsd: schema.authorizedSignupOffers.browserUseCostUsd })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, offer.offerId));
    expect(stored?.costUsd).toBe('0.412000');
    // Read once: a later answer changes nothing.
    await reconcileBrowserUseSpend(db.database, { api, now: final });
    expect(asked).toHaveLength(4);
    expect(await monthUsd(AT)).toBeCloseTo(0.412);
  });

  it('a run that settles itself while its cost is being read keeps its own figure', async () => {
    const offer = await anOffer();
    await reserve(offer, AT);
    await settle(offer, null, AT, 'bu-session-live');
    const final = new Date(AT.getTime() + BROWSER_USE_COST_FINAL_AFTER_MS);
    const { api } = costApi(async () => {
      await settle(offer, '0.050000', final);
      return cost('9.000000');
    });
    expect(await reconcileBrowserUseSpend(db.database, { api, now: final })).toEqual({
      skipped: null,
      settled: 0,
      unread: 0,
    });
    expect(await ledger()).toEqual([
      { offerId: offer.offerId, costUsd: '0.050000', sessionId: null, settled: true },
    ]);
    const [stored] = await db.database
      .select({ costUsd: schema.authorizedSignupOffers.browserUseCostUsd })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, offer.offerId));
    expect(stored?.costUsd).toBe('0.050000');
  });

  it('a cost still unread after a week is not asked for again and keeps the allowance', async () => {
    const offer = await anOffer();
    await reserve(offer, AT);
    await settle(offer, null, AT, 'bu-session-gone');
    const { api, asked } = costApi(() => new Response('gone', { status: 404 }));
    const week = new Date(AT.getTime() + BROWSER_USE_COST_GIVE_UP_MS);
    expect(await reconcileBrowserUseSpend(db.database, { api, now: week })).toEqual({
      skipped: null,
      settled: 0,
      unread: 0,
    });
    expect(asked).toEqual([]);
    expect(await ledger()).toEqual([
      { offerId: offer.offerId, costUsd: '6.000000', sessionId: null, settled: false },
    ]);
    // Positive control: a day earlier it is still asked.
    const live = await anOffer();
    await reserve(live, AT);
    await settle(live, null, AT, 'bu-session-asked');
    await reconcileBrowserUseSpend(db.database, {
      api,
      now: new Date(week.getTime() - 24 * 60 * 60_000),
    });
    expect(asked).toEqual(['bu-session-asked']);
  });

  it('names a missing Browser Use key and reads nothing', async () => {
    const offer = await anOffer();
    await reserve(offer, AT);
    await settle(offer, null, AT, 'bu-session-live');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await reconcileBrowserUseSpend(db.database, { api: null, now: AT })).toEqual({
      skipped: 'not_configured',
    });
    expect(await monthUsd(AT)).toBe(ALLOWANCE);
  });

  it('a reservation left by a killed process costs the full allowance, for good, in its month', async () => {
    const killed = await anOffer();
    await reserve(killed, AT);
    const { api, asked } = costApi(() => cost('0.010000'));
    const monthLater = new Date(AT.getTime() + 31 * 24 * 60 * 60_000);
    await reconcileBrowserUseSpend(db.database, { api, now: monthLater });
    expect(asked).toEqual([]);
    expect(await monthUsd(AT)).toBe(ALLOWANCE);
    expect(await monthUsd(monthLater)).toBe(0);
  });

  it('an offer reserved twice keeps both reservations: a run again never lowers the first', async () => {
    const offer = await anOffer();
    await reserve(offer, AT);
    // The first run's sweep died. The plan is run again, and that run ends with its cost.
    await reserve(offer, new Date(AT.getTime() + 20 * 60_000));
    await settle(offer, '0.090000', new Date(AT.getTime() + 30 * 60_000));
    expect(await monthUsd(AT)).toBeCloseTo(6.09);
    // The all-time reserve's single column says only the last run's cost.
    vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, '');
    expect(await browserUseRegistrationSpendUsd(db.database)).toBeCloseTo(0.09);
    vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, 'true');
    // A second ending of the settled run cannot reach the earlier, open one.
    await settle(offer, '0.000000', new Date(AT.getTime() + 40 * 60_000));
    expect(await ledger()).toEqual([
      { offerId: offer.offerId, costUsd: '6.000000', sessionId: null, settled: false },
      { offerId: offer.offerId, costUsd: '0.090000', sessionId: null, settled: true },
    ]);
  });

  it("a family's erasure keeps what its runs spent", async () => {
    const offer = await anOffer();
    await reserve(offer, AT);
    await settle(offer, '0.500000', AT);
    await db.database.delete(schema.families).where(eq(schema.families.id, offer.familyId));
    expect(await ledger()).toEqual([
      { offerId: null, costUsd: '0.500000', sessionId: null, settled: true },
    ]);
    expect(await monthUsd(AT)).toBeCloseTo(0.5);
  });

  it('a probe is a row of its own and counts against the same cap', async () => {
    await probe('1.25', AT);
    await probe('93.75', AT);
    expect(await reserve(await anOffer(), AT)).toEqual({ ok: false, spentUsd: 95 });
    await expect(probe('-1', AT)).rejects.toThrow(/browser_use_spend_cost_chk/);
  });

  it('a cost written while the cap was off joins the month at the next reservation', async () => {
    vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, '');
    const before = await anOffer();
    expect(await reserve(before, AT)).toEqual({ ok: true, spentUsd: 0 });
    expect(await ledger()).toEqual([]);
    vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, 'true');
    await probe('89', AT);
    // 89 + the run held while the cap was off + this one would pass 100.
    expect(await reserve(await anOffer(), AT)).toEqual({ ok: false, spentUsd: 95 });
    // That run ends now, with its real cost.
    await settle(before, '0.300000', AT);
    expect(await monthUsd(AT)).toBeCloseTo(89.3);
  });

  it('pages #ops once at 80% and once at 100% a month, whatever cleans up claims between', async () => {
    const reserveAt = async (at: Date) => reserve(await anOffer(), at);
    for (let i = 0; i < 13; i += 1) await reserveAt(AT);
    expect(posted).toEqual([]);
    await reserveAt(AT);
    expect(posted).toEqual(['Hale: ops page. site registration_spend_month_80. count 84.']);
    // The failure-page cron clears claims older than its lookback, ten days on.
    const later = new Date(AT.getTime() + 10 * 24 * 60 * 60_000);
    await pageFailureAlerts(db.database, { now: later, post: async () => 'sent' });
    await reserveAt(later);
    await reserveAt(later);
    expect(await reserveAt(later)).toEqual({ ok: false, spentUsd: 96 });
    expect(await reserveAt(later)).toEqual({ ok: false, spentUsd: 96 });
    expect(posted).toEqual([
      'Hale: ops page. site registration_spend_month_80. count 84.',
      'Hale: ops page. site registration_spend_month_full. count 96.',
    ]);
    // January pages again.
    const january = new Date('2027-01-05T17:00:00.000Z');
    for (let i = 0; i < 14; i += 1) await reserveAt(january);
    expect(posted).toHaveLength(3);
    expect(posted[2]).toBe('Hale: ops page. site registration_spend_month_80. count 84.');
  });

  it('off, a reservation is the all-time reserve and never touches the ledger, as before its migration', async () => {
    vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, '');
    const first = await anOffer();
    const second = await anOffer();
    await db.exec('alter table browser_use_spend rename to browser_use_spend_absent');
    try {
      expect(await reserve(first, AT, 20.5)).toEqual({ ok: true, spentUsd: 0 });
      expect(await reserve(second, AT, 5)).toEqual({ ok: false, spentUsd: 20.5 });
      await settle(first, null, AT, 'bu-session-live');
      expect(await browserUseRegistrationSpendUsd(db.database)).toBeCloseTo(20.5);
      await settle(first, '0.300000', AT);
      expect(await browserUseRegistrationSpendUsd(db.database)).toBeCloseTo(0.3);
    } finally {
      await db.exec('alter table browser_use_spend_absent rename to browser_use_spend');
    }
    expect(posted).toEqual([]);
  });

  it('reads a missing session cost, and keeps the hold only after the reads fail', async () => {
    vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, '');
    const offer = await anOffer();
    await reserve(offer, AT, 5);
    const answers = [null, 'nope', '0.015000'];
    const readCost = vi.fn(async () => answers.shift() ?? null);
    await recordBrowserUseCost(db.database, {
      ...offer,
      sessionCostUsd: null,
      sessionId: 's-1',
      now: AT,
      readCost,
    });
    expect(readCost).toHaveBeenCalledTimes(3);
    expect(await browserUseRegistrationSpendUsd(db.database)).toBeCloseTo(0.015);

    const again = await anOffer();
    await reserve(again, AT, 5);
    const fail = vi.fn(async () => {
      throw new Error('upstream');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await recordBrowserUseCost(db.database, {
      ...again,
      sessionCostUsd: null,
      sessionId: 's-2',
      now: AT,
      readCost: fail,
    });
    expect(fail).toHaveBeenCalledTimes(BROWSER_USE_COST_READ_ATTEMPTS);
    expect(await browserUseRegistrationSpendUsd(db.database)).toBeCloseTo(5.015);
    expect(warn).toHaveBeenCalledWith(
      { offerId: again.offerId, attempts: BROWSER_USE_COST_READ_ATTEMPTS, kept: 'allowance' },
      'browser use spend: session cost unread, hold kept',
    );
  });

  it('settling the same offer twice replaces the cost and does not add it', async () => {
    vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, '');
    const offer = await anOffer();
    await reserve(offer, AT, 5);
    await settle(offer, '0.020000', AT);
    await settle(offer, '0.020000', AT);
    expect(await browserUseRegistrationSpendUsd(db.database)).toBeCloseTo(0.02);
    await settle(offer, '0.030000', AT);
    expect(await browserUseRegistrationSpendUsd(db.database)).toBeCloseTo(0.03);
  });

  it('settling a month row twice does not count the cost twice', async () => {
    const offer = await anOffer();
    await reserve(offer, AT, 5);
    const readCost = vi.fn(async () => '0.020000');
    await recordBrowserUseCost(db.database, {
      ...offer,
      sessionCostUsd: null,
      sessionId: 'bu-session-1',
      now: AT,
      readCost,
    });
    await recordBrowserUseCost(db.database, {
      ...offer,
      sessionCostUsd: '0.050000',
      sessionId: 'bu-session-1',
      now: AT,
      readCost,
    });
    expect(readCost).toHaveBeenCalledTimes(1);
    expect(await monthUsd(AT)).toBeCloseTo(0.02);
    expect(await ledger()).toEqual([
      { offerId: offer.offerId, costUsd: '0.020000', sessionId: null, settled: true },
    ]);
    const [stored] = await db.database
      .select({ costUsd: schema.authorizedSignupOffers.browserUseCostUsd })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, offer.offerId));
    expect(stored?.costUsd).toBe('0.020000');
  });

  it('a cost of zero releases a run that never started', async () => {
    const offer = await anOffer();
    await reserve(offer, AT, 5);
    await recordBrowserUseCost(db.database, {
      ...offer,
      sessionCostUsd: '0',
      sessionId: null,
      now: AT,
    });
    expect(await monthUsd(AT)).toBe(0);
    const rows = await ledger();
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]?.costUsd)).toBe(0);
    expect(rows[0]?.settled).toBe(true);
  });

  it('an older session settling late does not replace a newer hold', async () => {
    const offer = await anOffer();
    await reserve(offer, AT, 5);
    await settle(offer, null, AT, 'old-session');
    await reserve(offer, AT, 5);
    const final = new Date(AT.getTime() + BROWSER_USE_COST_FINAL_AFTER_MS);
    const { api } = costApi(() => cost('0.010000'));
    expect(await reconcileBrowserUseSpend(db.database, { api, now: final })).toEqual({
      skipped: null,
      settled: 1,
      unread: 0,
    });
    const [stored] = await db.database
      .select({ costUsd: schema.authorizedSignupOffers.browserUseCostUsd })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, offer.offerId));
    expect(stored?.costUsd).toBe('5.000000');
    expect(await monthUsd(AT)).toBeCloseTo(5.01);
  });

  it('asks Browser Use for the session cost only when a key is configured', async () => {
    vi.stubEnv('BROWSER_USE_API_KEY', '');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(browserUseSessionCostReader()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    vi.stubEnv('BROWSER_USE_API_KEY', 'test-key');
    expect(browserUseSessionCostReader(null)).toBeNull();
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      asked.push(String(url));
      return Response.json({ totalCostUsd: '0.020000' });
    });
    const read = browserUseSessionCostReader();
    expect(await read?.('bu-session-1')).toBe('0.020000');
    expect(asked).toEqual(['https://api.browser-use.com/api/v4/sessions/bu-session-1/cost']);
  });
});
