import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { schema } from '@hale/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { claimDuePlan } from '../plan/store';
import { approveSignupPlan } from '../plan/store';
import type { PlanReplyFacts, PlanReplyWriter } from '../plan/writer';
import { recordSignupOffer } from '../store';
import { SIGNUP_PENDING_APPROVAL_ENABLED_ENV } from './flag';
import { advancePendingApprovals, parkPendingApproval } from './pending-approval';

const dir = dirname(fileURLToPath(import.meta.url));
const SOURCE = readFileSync(join(dir, 'pending-approval.ts'), 'utf8');
const NOW = new Date('2026-12-09T15:00:00.000Z');
const OPENS = new Date('2026-12-09T16:00:00.000Z');
const DUE = new Date('2026-12-09T16:01:00.000Z');
const URL = 'https://register.example-rec.test/Clients/BookMe4LandingPages/CoursesLandingPage';
const WAITING = 'The city still has to approve it.\n\nI will finish once they do.';
const CLOSED = 'The approval did not come through.\n\nI am stopping this sign-up.';
const SESSIONS = [
  {
    id: 'sat-0900',
    label: 'Preschool Swim Sat 9:00',
    startsAt: '2027-01-09T14:00:00.000Z',
    endsAt: '2027-01-09T14:45:00.000Z',
    full: false,
    priceCents: 9800,
  },
];

let db: TestDb;
let seq = 0;

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv(SIGNUP_PENDING_APPROVAL_ENABLED_ENV, 'true');
});

function writerFor(text: string) {
  const moments: string[] = [];
  const writer: PlanReplyWriter = {
    write: async (facts: PlanReplyFacts) => {
      moments.push(facts.moment);
      return facts.moment === 'pending_approval_closed' ? CLOSED : text;
    },
  };
  return { writer, moments };
}

function transportFor() {
  const sent: string[] = [];
  const transport = {
    send: vi.fn(async (input: { body: string }) => {
      sent.push(input.body);
      return { providerMessageId: `prov-${sent.length}` };
    }),
  } as unknown as ChannelTransport;
  return { transport, sent };
}

async function family(planOpensAt: Date | null) {
  const seeded = await seedFamily(db.database);
  seq += 1;
  const phone = `+1416555${String(200 + seq).padStart(4, '0')}`;
  await db.database.insert(schema.parentChannels).values({
    userId: seeded.parentUserId,
    familyId: seeded.familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: new Date(NOW.getTime() - 30 * 24 * 60 * 60_000),
  });
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 40, undefined, NOW);
  const offer = await recordSignupOffer(db.database, {
    familyId: seeded.familyId,
    childId,
    parentUserId: seeded.parentUserId,
    activityKey: 'swim-preschool',
    activityLabel: 'Preschool Swim',
    registrationUrl: URL,
    sessions: SESSIONS,
    approvedPriceCents: null,
    ...(planOpensAt ? { planOpensAt } : { planAlreadyOpen: true }),
    now: new Date(NOW.getTime() - 60 * 60_000),
  });
  if (!offer.ok) throw new Error(offer.reason);
  if (planOpensAt) {
    const approved = await approveSignupPlan(db.database, {
      offerId: offer.id,
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      messageId: `msg-pending-${seq}`,
      choiceIds: ['sat-0900'],
      maxPriceCents: 10000,
      opensAt: planOpensAt,
      waiverAccepted: true,
      now: new Date(NOW.getTime() - 30 * 60_000),
    });
    expect(approved).toEqual({ ok: true });
  }
  return { ...seeded, offerId: offer.id, childId };
}

async function stored(offerId: string) {
  const [row] = await db.database
    .select({
      status: schema.authorizedSignupOffers.status,
      autoRegistration: schema.authorizedSignupOffers.autoRegistration,
    })
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.id, offerId));
  const auto = row?.autoRegistration as { phase?: string; signInResume?: boolean } | null;
  return { status: row?.status, phase: auto?.phase, signInResume: auto?.signInResume === true };
}

describe('a staff-approval wait', () => {
  it('parks the offer, sends the model text, and is not claimed as a plan', async () => {
    const f = await family(OPENS);
    const { writer, moments } = writerFor(WAITING);
    const { transport, sent } = transportFor();
    const delivery = await parkPendingApproval(
      db.database,
      {
        offerId: f.offerId,
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        childFirstName: 'Ada',
        activityLabel: 'Preschool Swim',
        registrationUrl: URL,
        now: NOW,
      },
      { writer, transport },
    );
    expect(delivery).toBe('sent');
    expect(moments).toEqual(['pending_approval']);
    expect(sent).toEqual(WAITING.split('\n\n'));
    expect(SOURCE).not.toContain(WAITING);
    const row = await stored(f.offerId);
    expect(row).toMatchObject({
      status: 'planned',
      phase: 'pending_approval',
      signInResume: false,
    });
    expect(await claimDuePlan(db.database, { now: DUE, leadMs: 0, leaseMs: 60_000 })).toBeNull();
    await db.database.execute(
      sql`update authorized_signup_offers set auto_registration = jsonb_set(auto_registration, '{phase}', '"ready"') where id = ${f.offerId}`,
    );
    expect(await claimDuePlan(db.database, { now: DUE, leadMs: 0, leaseMs: 60_000 })).toMatchObject(
      {
        offerId: f.offerId,
      },
    );
  });

  it('resumes from sign-in when a later mail is judged approved', async () => {
    const f = await family(OPENS);
    const { writer } = writerFor(WAITING);
    const { transport } = transportFor();
    await parkPendingApproval(
      db.database,
      {
        offerId: f.offerId,
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        childFirstName: 'Ada',
        activityLabel: 'Preschool Swim',
        registrationUrl: URL,
        now: NOW,
      },
      { writer, transport },
    );
    const judged: string[] = [];
    const result = await advancePendingApprovals(
      db.database,
      { now: new Date(NOW.getTime() + 60_000) },
      {
        writer,
        transport,
        readNotes: async () => [
          {
            id: 'mail-approved',
            subject: 'Your account',
            body: 'You can sign in.',
            internalDateMs: NOW.getTime() + 30_000,
            hasActivationLink: false,
          },
        ],
        judge: async (note) => {
          judged.push(note.body);
          return 'approved';
        },
        planRunEnabled: true,
      },
    );
    expect(result.resumed).toEqual([f.offerId]);
    expect(judged).toEqual(['You can sign in.']);
    expect(await stored(f.offerId)).toMatchObject({
      status: 'planned',
      phase: 'registering',
      signInResume: true,
    });
    const claimed = await claimDuePlan(db.database, {
      now: DUE,
      leadMs: 0,
      leaseMs: 60_000,
    });
    expect(claimed).toMatchObject({ offerId: f.offerId });
  });

  it('does not close an approved one-shot when the wait window has ended', async () => {
    const f = await family(null);
    const { writer, moments } = writerFor(WAITING);
    const { transport } = transportFor();
    await parkPendingApproval(
      db.database,
      {
        offerId: f.offerId,
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        childFirstName: 'Ada',
        activityLabel: 'Preschool Swim',
        registrationUrl: URL,
        now: NOW,
      },
      { writer, transport },
    );
    const resumed: string[] = [];
    const first = await advancePendingApprovals(
      db.database,
      { now: new Date(NOW.getTime() + 60_000) },
      {
        writer,
        transport,
        readNotes: async () => [
          {
            id: 'mail-approved-oneshot',
            subject: 'Your account',
            body: 'You can sign in.',
            internalDateMs: NOW.getTime() + 30_000,
            hasActivationLink: false,
          },
        ],
        judge: async () => 'approved',
        resumeOneShot: async (input) => {
          resumed.push(input.offerId);
        },
        browserSignupEnabled: true,
      },
    );
    expect(first.resumed).toEqual([f.offerId]);
    expect(resumed).toEqual([f.offerId]);
    const later = await advancePendingApprovals(
      db.database,
      { now: new Date('2026-12-16T15:00:00.000Z') },
      {
        writer,
        transport,
        readNotes: async () => {
          throw new Error('mailbox');
        },
        judge: async () => 'approved',
        resumeOneShot: async (input) => {
          resumed.push(input.offerId);
        },
        browserSignupEnabled: true,
      },
    );
    expect(later.closed).toEqual([]);
    expect(moments).toEqual(['pending_approval']);
    expect(await stored(f.offerId)).toMatchObject({
      status: 'planned',
      phase: 'registering',
      signInResume: true,
    });
  });

  it('sends one follow-up and hands the offer back when the window ends', async () => {
    const f = await family(new Date('2026-12-20T15:00:00.000Z'));
    const started = new Date('2026-12-01T15:00:00.000Z');
    const { writer, moments } = writerFor(WAITING);
    const { transport, sent } = transportFor();
    await parkPendingApproval(
      db.database,
      {
        offerId: f.offerId,
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        childFirstName: 'Ada',
        activityLabel: 'Preschool Swim',
        registrationUrl: URL,
        now: started,
      },
      { writer, transport },
    );
    const due = new Date('2026-12-08T15:00:00.000Z');
    const first = await advancePendingApprovals(
      db.database,
      { now: due },
      {
        writer,
        transport,
        readNotes: async () => [],
        judge: async () => 'other',
        planRunEnabled: true,
      },
    );
    expect(first.closed).toEqual([f.offerId]);
    expect(moments).toEqual(['pending_approval', 'pending_approval_closed']);
    expect(sent.join('\n')).toContain('The approval did not come through.');
    expect(SOURCE).not.toContain('The approval did not come through.');
    expect(await stored(f.offerId)).toMatchObject({ status: 'handed_back' });
    moments.length = 0;
    const second = await advancePendingApprovals(
      db.database,
      { now: new Date(due.getTime() + 60_000) },
      {
        writer,
        transport,
        readNotes: async () => {
          throw new Error('read');
        },
        judge: async () => 'approved',
        planRunEnabled: true,
      },
    );
    expect(second).toEqual({ resumed: [], closed: [] });
    expect(moments).toEqual([]);
  });

  it('reads nothing while the flag is off', async () => {
    vi.stubEnv(SIGNUP_PENDING_APPROVAL_ENABLED_ENV, '');
    const readNotes = vi.fn(async () => []);
    const result = await advancePendingApprovals(
      db.database,
      { now: NOW },
      {
        transport: null,
        readNotes,
        judge: async () => 'approved',
      },
    );
    expect(result).toEqual({ resumed: [], closed: [] });
    expect(readNotes).not.toHaveBeenCalled();
  });

  it('pages when the runner is off, then resumes without reading the mailbox again', async () => {
    const f = await family(OPENS);
    const { writer } = writerFor(WAITING);
    const { transport } = transportFor();
    const noteAt = new Date('2026-12-09T14:50:00.000Z');
    await parkPendingApproval(
      db.database,
      {
        offerId: f.offerId,
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        childFirstName: 'Ada',
        activityLabel: 'Preschool Swim',
        registrationUrl: URL,
        now: NOW,
        pendingSince: noteAt,
      },
      { writer, transport },
    );
    const [parked] = await db.database
      .select({ autoRegistration: schema.authorizedSignupOffers.autoRegistration })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    expect((parked?.autoRegistration as { pendingSince?: string }).pendingSince).toBe(
      noteAt.toISOString(),
    );
    const pages: string[] = [];
    let accountEmail: string | null = null;
    const first = await advancePendingApprovals(
      db.database,
      { now: new Date(NOW.getTime() + 60_000) },
      {
        writer,
        transport,
        readNotes: async (input) => {
          accountEmail = input.accountEmail ?? null;
          return [
            {
              id: 'mail-held',
              subject: 'Your account',
              body: 'You can sign in.',
              internalDateMs: NOW.getTime() + 30_000,
              hasActivationLink: false,
            },
          ];
        },
        judge: async () => 'approved',
        planRunEnabled: false,
        page: async (_database, page) => {
          pages.push(page.site);
          return 'paged';
        },
      },
    );
    expect(first).toEqual({ resumed: [], closed: [] });
    expect(pages).toEqual(['registration_approval_held']);
    expect(accountEmail).toBe(`${f.familyId}@example.test`);
    const second = await advancePendingApprovals(
      db.database,
      { now: new Date(NOW.getTime() + 120_000) },
      {
        writer,
        transport,
        readNotes: async () => {
          throw new Error('mailbox');
        },
        judge: async () => 'approved',
        planRunEnabled: true,
        page: async () => 'paged',
      },
    );
    expect(second.resumed).toEqual([f.offerId]);
    expect(await stored(f.offerId)).toMatchObject({
      status: 'planned',
      phase: 'registering',
      signInResume: true,
    });
  });

  it('hands a wait back once when two sweeps close it together', async () => {
    const f = await family(new Date('2026-12-20T15:00:00.000Z'));
    const { writer, moments } = writerFor(WAITING);
    const { transport, sent } = transportFor();
    await parkPendingApproval(
      db.database,
      {
        offerId: f.offerId,
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        childFirstName: 'Ada',
        activityLabel: 'Preschool Swim',
        registrationUrl: URL,
        now: new Date('2026-12-01T15:00:00.000Z'),
      },
      { writer, transport },
    );
    let entered = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const due = new Date('2026-12-08T15:00:00.000Z');
    const sweep = () =>
      advancePendingApprovals(
        db.database,
        { now: due },
        {
          writer,
          transport,
          readNotes: async () => {
            entered += 1;
            if (entered >= 2) release();
            await Promise.race([gate, new Promise((resolve) => setTimeout(resolve, 2_000))]);
            return [];
          },
          judge: async () => 'other',
          planRunEnabled: true,
        },
      );
    const [left, right] = await Promise.all([sweep(), sweep()]);
    expect(left.closed.length + right.closed.length).toBe(1);
    expect(moments.filter((moment) => moment === 'pending_approval_closed')).toEqual([
      'pending_approval_closed',
    ]);
    expect(sent.filter((body) => body.includes('stopping'))).toHaveLength(1);
    const audits = await db.database
      .select({ after: schema.auditLog.after })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.targetId, f.offerId));
    expect(
      audits.filter(
        (row) => (row.after as { step?: string } | null)?.step === 'pending_approval_closed',
      ),
    ).toHaveLength(1);
    expect(await stored(f.offerId)).toMatchObject({ status: 'handed_back' });
  });

  it('pages a signing-in one-shot while the browser runner is off, then resumes', async () => {
    const f = await family(null);
    const { writer } = writerFor(WAITING);
    const { transport } = transportFor();
    await parkPendingApproval(
      db.database,
      {
        offerId: f.offerId,
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        childFirstName: 'Ada',
        activityLabel: 'Preschool Swim',
        registrationUrl: URL,
        now: NOW,
      },
      { writer, transport },
    );
    await advancePendingApprovals(
      db.database,
      { now: new Date(NOW.getTime() + 60_000) },
      {
        writer,
        transport,
        readNotes: async () => [
          {
            id: 'mail-signing-in',
            subject: 'Your account',
            body: 'You can sign in.',
            internalDateMs: NOW.getTime() + 30_000,
            hasActivationLink: false,
          },
        ],
        judge: async () => 'approved',
        resumeOneShot: async () => undefined,
        browserSignupEnabled: true,
      },
    );
    const pages: string[] = [];
    const page = async (_database: unknown, input: { site: string; ref?: string }) => {
      pages.push(`${input.site}:${input.ref ?? ''}`);
      return 'paged' as const;
    };
    const leased = new Date(NOW.getTime() + 120_000);
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({ status: 'submitting', planLeaseUntil: new Date(leased.getTime() + 60_000) })
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    const duringLease = await advancePendingApprovals(
      db.database,
      { now: leased },
      {
        writer,
        transport,
        readNotes: async () => {
          throw new Error('mailbox');
        },
        judge: async () => 'approved',
        resumeOneShot: async () => {
          throw new Error('resumed');
        },
        browserSignupEnabled: false,
        page,
      },
    );
    expect(duringLease).toEqual({ resumed: [], closed: [] });
    expect(pages.some((item) => item.endsWith(f.offerId))).toBe(false);
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({ status: 'planned', planLeaseUntil: null })
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    const held = await advancePendingApprovals(
      db.database,
      { now: new Date(leased.getTime() + 60_000) },
      {
        writer,
        transport,
        readNotes: async () => {
          throw new Error('mailbox');
        },
        judge: async () => 'approved',
        resumeOneShot: async () => {
          throw new Error('resumed');
        },
        browserSignupEnabled: false,
        page,
      },
    );
    expect(held).toEqual({ resumed: [], closed: [] });
    expect(pages).toContain(`registration_approval_held:${f.offerId}`);
    const resumed: string[] = [];
    const back = await advancePendingApprovals(
      db.database,
      { now: new Date(leased.getTime() + 120_000) },
      {
        writer,
        transport,
        readNotes: async () => {
          throw new Error('mailbox');
        },
        judge: async () => 'approved',
        resumeOneShot: async (input) => {
          resumed.push(input.offerId);
        },
        browserSignupEnabled: true,
        page,
      },
    );
    expect(back.resumed).toContain(f.offerId);
    expect(resumed).toContain(f.offerId);
    expect(pages.filter((item) => item.endsWith(f.offerId))).toEqual([
      `registration_approval_held:${f.offerId}`,
    ]);
  });

  it('resumes a one-shot whose submitting lease has ended', async () => {
    const f = await family(null);
    const { writer } = writerFor(WAITING);
    const { transport } = transportFor();
    await parkPendingApproval(
      db.database,
      {
        offerId: f.offerId,
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        childFirstName: 'Ada',
        activityLabel: 'Preschool Swim',
        registrationUrl: URL,
        now: NOW,
      },
      { writer, transport },
    );
    await advancePendingApprovals(
      db.database,
      { now: new Date(NOW.getTime() + 60_000) },
      {
        writer,
        transport,
        readNotes: async () => [
          {
            id: 'mail-lease',
            subject: 'Your account',
            body: 'You can sign in.',
            internalDateMs: NOW.getTime() + 30_000,
            hasActivationLink: false,
          },
        ],
        judge: async () => 'approved',
        resumeOneShot: async () => undefined,
        browserSignupEnabled: true,
      },
    );
    const expired = new Date(NOW.getTime() + 60_000);
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({ status: 'submitting', planLeaseUntil: new Date(expired.getTime() - 60_000) })
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    const resumed: string[] = [];
    const again = await advancePendingApprovals(
      db.database,
      { now: new Date(NOW.getTime() + 120_000) },
      {
        writer,
        transport,
        readNotes: async () => {
          throw new Error('mailbox');
        },
        judge: async () => 'approved',
        resumeOneShot: async (input) => {
          resumed.push(input.offerId);
        },
        browserSignupEnabled: true,
      },
    );
    expect(again.resumed).toContain(f.offerId);
    expect(resumed).toContain(f.offerId);
  });
});
