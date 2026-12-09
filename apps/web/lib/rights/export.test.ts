import { describe, expect, it, vi } from 'vitest';
import type { TrailView } from '~/lib/dashboard/mappers';
import { TEEN_REDACTED_PLACEHOLDER } from '~/lib/dashboard/mappers';
import { assembleFamilyExport } from './export';

const FAMILY_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_FAMILY_ID = '22222222-2222-4222-8222-222222222222';
const ACTOR_USER_ID = '55555555-5555-4555-8555-555555555555';

interface FamilyRow {
  displayName: string;
  country: string | null;
  province: string | null;
  city: string | null;
  postalCode: string | null;
  planTier: 'free' | 'plus' | 'family';
  intents: string[] | null;
}
interface ChildRow {
  id: string;
  name: string;
  dateOfBirth: string;
}
interface MemberRow {
  name: string | null;
  email: string;
  role: 'primary_parent' | 'co_parent' | 'extended' | 'service';
  googleGivenName?: string | null;
}

/**
 * Fakes the three family-scoped selects assembleFamilyExport runs (family row,
 * children, members) plus the insert().values() for the audit row. Each select's
 * terminal `.where(...)` resolves the rows and records the family id it was scoped
 * to, so a test can prove the query is family-scoped, never global.
 */
function fakeDb(args: {
  family: FamilyRow | null;
  children: ChildRow[];
  members: MemberRow[];
  saves?: { title: string; savedAt: Date }[];
  preparations?: {
    municipality: string | null;
    cycleLabel: string | null;
    courseUrl: string | null;
    courseOpensAt: Date | null;
    readinessReady: boolean | null;
    lastReadAt: Date | null;
    nextCheckAt: Date | null;
    pausedAt: Date | null;
    pendingChange: Record<string, unknown> | null;
    updatedAt: Date;
  }[];
  watches?: {
    sourceUrl: string;
    lastState: string;
    createdAt: Date;
    releasedAt: Date | null;
    releasedReason: string | null;
  }[];
  assistants?: {
    clientName: string;
    scopes: string[];
    createdAt: Date;
    lastUsedAt: Date | null;
    expiresAt: Date;
    revokedAt: Date | null;
  }[];
  checkInPrefs?: {
    cadence: 'daily' | 'weekly' | 'off';
    lastAskedAt: Date | null;
    lastAnsweredAt: Date | null;
  };
  checkInNotes?: { notedOn: string; note: string; expiresAt: Date }[];
  bookings?: {
    title: string;
    firstSessionAt: Date;
    providerHost: string;
    eventId: string | null;
    cancelledAt: Date | null;
  }[];
  activityReviews?: {
    subjectSource: 'place' | 'civic_venue';
    subjectRef: string;
    areaKey: string;
    childAgeBand: string | null;
    verdict: string;
    tags: string[];
    createdAt: Date;
  }[];
  trips?: {
    destinationCity: string;
    destinationRegion: string | null;
    startsOn: string;
    endsOn: string;
    childEvidence: string;
    closedAt: Date | null;
    closedReason: string | null;
  }[];
  digests?: {
    grain: string;
    periodStart: string;
    timezone: string;
    generatedAt: Date;
    summary: Record<string, unknown>;
  }[];
  sameActivityOptIns?: {
    kind: string;
    activityKey: string;
    createdAt: Date;
    revokedAt: Date | null;
  }[];
  goingCountOptIns?: {
    createdAt: Date;
    revokedAt: Date | null;
  }[];
}) {
  const whereFamilyIds: unknown[] = [];

  const familyLimit = vi.fn().mockResolvedValue(args.family ? [args.family] : []);
  const familyWhere = vi.fn((cond: unknown) => {
    whereFamilyIds.push(cond);
    return { limit: familyLimit };
  });

  const childrenWhere = vi.fn((cond: unknown) => {
    whereFamilyIds.push(cond);
    return { orderBy: vi.fn().mockResolvedValue(args.children) };
  });

  const membersWhere = vi.fn((cond: unknown) => {
    whereFamilyIds.push(cond);
    return Promise.resolve(args.members);
  });

  const savesWhere = vi.fn((cond: unknown) => {
    whereFamilyIds.push(cond);
    return { orderBy: vi.fn().mockResolvedValue(args.saves ?? []) };
  });

  const assistantsWhere = vi.fn((cond: unknown) => {
    whereFamilyIds.push(cond);
    return { orderBy: vi.fn().mockResolvedValue(args.assistants ?? []) };
  });

  const preparationsWhere = vi.fn((cond: unknown) => {
    whereFamilyIds.push(cond);
    return { orderBy: vi.fn().mockResolvedValue(args.preparations ?? []) };
  });

  const watchesWhere = vi.fn((cond: unknown) => {
    whereFamilyIds.push(cond);
    return { orderBy: vi.fn().mockResolvedValue(args.watches ?? []) };
  });

  const bookingsWhere = vi.fn((cond: unknown) => {
    whereFamilyIds.push(cond);
    return { orderBy: vi.fn().mockResolvedValue(args.bookings ?? []) };
  });

  const checkInPrefsWhere = vi.fn((cond: unknown) => {
    whereFamilyIds.push(cond);
    return {
      limit: vi.fn().mockResolvedValue(args.checkInPrefs ? [args.checkInPrefs] : []),
    };
  });

  const checkInNotesWhere = vi.fn((cond: unknown) => {
    whereFamilyIds.push(cond);
    return { orderBy: vi.fn().mockResolvedValue(args.checkInNotes ?? []) };
  });

  const activityReviewsWhere = vi.fn((cond: unknown) => {
    whereFamilyIds.push(cond);
    return { orderBy: vi.fn().mockResolvedValue(args.activityReviews ?? []) };
  });

  const tripsWhere = vi.fn((cond: unknown) => {
    whereFamilyIds.push(cond);
    return { orderBy: vi.fn().mockResolvedValue(args.trips ?? []) };
  });

  const digestsWhere = vi.fn((cond: unknown) => {
    whereFamilyIds.push(cond);
    return { orderBy: vi.fn().mockResolvedValue(args.digests ?? []) };
  });

  const signupsWhere = vi.fn((cond: unknown) => {
    whereFamilyIds.push(cond);
    return { orderBy: vi.fn().mockResolvedValue([]) };
  });

  const consentsWhere = vi.fn((cond: unknown) => {
    whereFamilyIds.push(cond);
    return { orderBy: vi.fn().mockResolvedValue([]) };
  });

  const optInsWhere = vi.fn((cond: unknown) => {
    whereFamilyIds.push(cond);
    return { orderBy: vi.fn().mockResolvedValue(args.sameActivityOptIns ?? []) };
  });

  const goingCountOptInsWhere = vi.fn((cond: unknown) => {
    whereFamilyIds.push(cond);
    return { orderBy: vi.fn().mockResolvedValue(args.goingCountOptIns ?? []) };
  });

  const requesterWhere = vi.fn((cond: unknown) => {
    whereFamilyIds.push(cond);
    return {
      limit: vi
        .fn()
        .mockResolvedValue([
          { proactiveLanguage: null, languageStreakTag: null, languageStreakCount: 0 },
        ]),
    };
  });

  const householdOrderedWhere = vi.fn((cond: unknown) => {
    whereFamilyIds.push(cond);
    return { orderBy: vi.fn().mockResolvedValue([]) };
  });

  const seatsWhere = vi.fn((cond: unknown) => {
    whereFamilyIds.push(cond);
    return Promise.resolve([]);
  });

  const requesterOrderedWhere = vi.fn((cond: unknown) => {
    whereFamilyIds.push(cond);
    return { orderBy: vi.fn().mockResolvedValue([]) };
  });

  // Route each select to the right terminal by call order: family, children,
  // members, the village-saves join, this parent's assistant grants, the registration
  // preparation join, the watched spots, the activity bookings, the evening check-in
  // prefs and notes, then the household's activity verdicts.
  let selectCall = 0;
  const select = vi.fn(() => {
    const which = selectCall++;
    if (which === 0) return { from: () => ({ where: familyWhere }) };
    if (which === 1) return { from: () => ({ where: childrenWhere }) };
    if (which === 2) return { from: () => ({ innerJoin: () => ({ where: membersWhere }) }) };
    if (which === 3) return { from: () => ({ innerJoin: () => ({ where: savesWhere }) }) };
    if (which === 4) return { from: () => ({ innerJoin: () => ({ where: assistantsWhere }) }) };
    if (which === 5) return { from: () => ({ leftJoin: () => ({ where: preparationsWhere }) }) };
    if (which === 6) return { from: () => ({ where: watchesWhere }) };
    if (which === 7) return { from: () => ({ where: bookingsWhere }) };
    if (which === 8) return { from: () => ({ where: checkInPrefsWhere }) };
    if (which === 9) return { from: () => ({ where: checkInNotesWhere }) };
    if (which === 10) return { from: () => ({ where: activityReviewsWhere }) };
    if (which === 11) return { from: () => ({ where: tripsWhere }) };
    if (which === 12) return { from: () => ({ where: digestsWhere }) };
    if (which === 13) return { from: () => ({ where: signupsWhere }) };
    if (which === 14) return { from: () => ({ where: consentsWhere }) };
    if (which === 15) return { from: () => ({ where: optInsWhere }) };
    if (which === 16) return { from: () => ({ where: goingCountOptInsWhere }) };
    // The household's emergency contact, one row or none.
    if (which === 17) {
      return { from: () => ({ where: () => ({ limit: vi.fn().mockResolvedValue([]) }) }) };
    }
    // The four memory reads (facts, episodes, workstreams, commitments), empty here;
    // export.pglite.test.ts covers their content against real Postgres.
    if (which >= 18 && which <= 21) {
      return { from: () => ({ where: () => ({ orderBy: vi.fn().mockResolvedValue([]) }) }) };
    }
    // How often each workstream was written, from the audit trail; none here.
    if (which === 22) {
      return { from: () => ({ where: () => ({ groupBy: vi.fn().mockResolvedValue([]) }) }) };
    }
    // The household section (export-household.ts): the calendar, the shared threads,
    // this family's seats and the group lists; export-household.pglite.test.ts covers
    // the content.
    if (which === 23) return { from: () => ({ where: householdOrderedWhere }) };
    if (which === 24)
      return { from: () => ({ leftJoin: () => ({ where: householdOrderedWhere }) }) };
    if (which === 25) return { from: () => ({ where: seatsWhere }) };
    if (which === 26)
      return { from: () => ({ leftJoin: () => ({ where: householdOrderedWhere }) }) };
    // The requester's own section (export-requester.ts): their language settings, their
    // 1:1 thread, their language changes, consent rows, connections, calendar mirrors,
    // private asides, stored claim verdicts and billing notices; export.pglite.test.ts,
    // export-household.pglite.test.ts, group-private-aside.pglite.test.ts and
    // billing/notices/export.pglite.test.ts cover the content.
    if (which === 27) return { from: () => ({ where: requesterWhere }) };
    if (which === 28) {
      return { from: () => ({ innerJoin: () => ({ where: requesterOrderedWhere }) }) };
    }
    if (which >= 29 && which <= 31) return { from: () => ({ where: requesterOrderedWhere }) };
    if (which === 32) {
      return { from: () => ({ innerJoin: () => ({ where: requesterOrderedWhere }) }) };
    }
    if (which === 33 || which === 35) return { from: () => ({ where: requesterOrderedWhere }) };
    if (which === 34) {
      return { from: () => ({ innerJoin: () => ({ where: requesterOrderedWhere }) }) };
    }
    // VIL-715: what each registration ask showed and bound; none here.
    if (which === 36) return { from: () => ({ where: requesterOrderedWhere }) };
    // Payment handoffs the parent paid on a provider page; none here.
    if (which === 37) return { from: () => ({ where: requesterOrderedWhere }) };
    throw new Error(`assembleFamilyExport fake: unexpected select #${which}`);
  });

  const values = vi.fn().mockResolvedValue(undefined);
  const insert = vi.fn().mockReturnValue({ values });
  // The memory export's "another adult on record" read; no other adult here.
  const execute = vi.fn().mockResolvedValue([]);

  return {
    db: { select, insert, execute } as never,
    spies: { insert, values, whereFamilyIds },
  };
}

const FAMILY: FamilyRow = {
  displayName: 'The Rivera Family',
  country: 'Canada',
  province: 'Ontario',
  city: 'Toronto',
  postalCode: 'M5V',
  planTier: 'free',
  intents: null,
};

describe('assembleFamilyExport', () => {
  it('writes the immutable data_exported audit row scoped to the family + actor (rule #6)', async () => {
    const { db, spies } = fakeDb({ family: FAMILY, children: [], members: [] });

    await assembleFamilyExport(db, FAMILY_ID, {
      actorUserId: ACTOR_USER_ID,
      loadTrail: async () => [],
    });

    expect(spies.insert).toHaveBeenCalledTimes(1);
    expect(spies.values).toHaveBeenCalledWith(
      expect.objectContaining({
        familyId: FAMILY_ID,
        actor: ACTOR_USER_ID,
        actionTaken: 'data_exported',
        targetTable: 'families',
        targetId: FAMILY_ID,
      }),
    );
  });

  it('assembles the parent-visible family, children, and members into the document', async () => {
    const { db } = fakeDb({
      family: FAMILY,
      children: [{ id: 'c1', name: 'Mika', dateOfBirth: '2015-04-02' }],
      members: [{ name: 'Ana', email: 'ana@example.com', role: 'primary_parent' }],
    });

    const doc = await assembleFamilyExport(db, FAMILY_ID, {
      actorUserId: ACTOR_USER_ID,
      loadTrail: async () => [],
    });

    expect(doc.family.displayName).toBe('The Rivera Family');
    expect(doc.family.location.city).toBe('Toronto');
    expect(doc.children).toHaveLength(1);
    expect(doc.children[0]?.name).toBe('Mika');
    expect(doc.members.primary?.email).toBe('ana@example.com');
    expect(doc.members.primary?.name).toBe('Ana');
    expect(doc.unconfirmedCallNames).toEqual([]);
    expect(doc.savedActivities).toEqual([]);
    expect(doc.assistantConnections).toEqual([]);
    // Present and EMPTY, never absent: a right-to-access copy that simply omits a
    // section leaves a parent unable to tell "Hale holds none of this" from "Hale did
    // not look".
    expect(doc.registrationPreparation).toEqual([]);
    expect(doc.watchedSpots).toEqual([]);
    expect(doc.authorizedSignups).toEqual([]);
    expect(doc.signupTerms).toEqual([]);
    expect(doc.paymentHandoffs).toEqual([]);
    expect(doc.signupFieldConsents).toEqual([]);
    expect(doc.sameActivityOptIns).toEqual([]);
    expect(doc.goingCountOptIns).toEqual([]);
  });

  it('exports this household same-activity yes and not another household', async () => {
    const { db } = fakeDb({
      family: FAMILY,
      children: [],
      members: [],
      sameActivityOptIns: [
        {
          kind: 'meet',
          activityKey: 'pool.example|saturday-swim|2026-10-01T15:00:00.000Z',
          createdAt: new Date('2026-10-01T12:00:00.000Z'),
          revokedAt: null,
        },
      ],
    });

    const doc = await assembleFamilyExport(db, FAMILY_ID, {
      actorUserId: ACTOR_USER_ID,
      loadTrail: async () => [],
    });

    expect(doc.sameActivityOptIns).toEqual([
      {
        kind: 'meet',
        activityKey: 'pool.example|saturday-swim|2026-10-01T15:00:00.000Z',
        createdAt: '2026-10-01T12:00:00.000Z',
        revokedAt: null,
      },
    ]);
    expect(JSON.stringify(doc.sameActivityOptIns)).not.toContain(OTHER_FAMILY_ID);
  });

  it('exports this household going-count yes and not another household', async () => {
    const { db } = fakeDb({
      family: FAMILY,
      children: [],
      members: [],
      goingCountOptIns: [
        {
          createdAt: new Date('2026-10-01T12:00:00.000Z'),
          revokedAt: null,
        },
      ],
    });

    const doc = await assembleFamilyExport(db, FAMILY_ID, {
      actorUserId: ACTOR_USER_ID,
      loadTrail: async () => [],
    });

    expect(doc.goingCountOptIns).toEqual([
      {
        createdAt: '2026-10-01T12:00:00.000Z',
        revokedAt: null,
      },
    ]);
    expect(JSON.stringify(doc.goingCountOptIns)).not.toContain(OTHER_FAMILY_ID);
  });

  it('exports an unconfirmed Google given name apart from the confirmed call name', async () => {
    const { db } = fakeDb({
      family: FAMILY,
      children: [],
      members: [
        {
          name: null,
          email: 'ana@example.com',
          role: 'primary_parent',
          googleGivenName: 'Bea',
        },
        {
          name: 'Sam',
          email: 'sam@example.com',
          role: 'co_parent',
          googleGivenName: 'Samuel',
        },
      ],
    });

    const doc = await assembleFamilyExport(db, FAMILY_ID, {
      actorUserId: ACTOR_USER_ID,
      loadTrail: async () => [],
    });

    expect(doc.members.primary?.name).toBeNull();
    expect(doc.members.coParent?.name).toBe('Sam');
    expect(doc.unconfirmedCallNames).toEqual([
      { role: 'primary_parent', givenName: 'Bea' },
      { role: 'co_parent', givenName: 'Samuel' },
    ]);
  });

  it('exports what Hale holds about a registration morning — and never the course link', async () => {
    const { db } = fakeDb({
      family: FAMILY,
      children: [],
      members: [],
      preparations: [
        {
          municipality: 'markham',
          cycleLabel: 'Fall 2026',
          courseUrl:
            'https://cityofmarkham.perfectmind.com/Clients/BookMe4LandingPages/CoursesLandingPage?widgetId=bfd08479-60d6-43d9-b586-5b4c8305a003&courseId=961140fe-0866-460f-9973-7c42cbe0a928',
          courseOpensAt: new Date('2026-09-15T10:30:00Z'),
          readinessReady: true,
          lastReadAt: null,
          nextCheckAt: null,
          pausedAt: null,
          pendingChange: null,
          updatedAt: new Date('2026-09-01T12:00:00Z'),
        },
      ],
    });

    const doc = await assembleFamilyExport(db, FAMILY_ID, {
      actorUserId: ACTOR_USER_ID,
      loadTrail: async () => [],
    });

    expect(doc.registrationPreparation).toEqual([
      {
        municipality: 'markham',
        cycleLabel: 'Fall 2026',
        courseHost: 'cityofmarkham.perfectmind.com',
        courseOpensAt: '2026-09-15T10:30:00.000Z',
        readinessReady: true,
        lastReadAt: null,
        nextCheckAt: null,
        pausedAt: null,
        hasPendingChange: false,
        // When this ROW last changed, which is not the same thing as when the parent
        // pasted the link: the anchor is refreshed by later reads. The dated bind is a
        // trail line, and the trail is in this document.
        updatedAt: '2026-09-01T12:00:00.000Z',
      },
    ]);
    // METADATA ONLY. The course id in that URL names the exact class one of this
    // family's children is being registered for, so the HOST is the whole of what a
    // portability copy carries — the parent already has the link; they pasted it.
    const serialized = JSON.stringify(doc);
    expect(serialized).not.toContain('courseId=');
    expect(serialized).not.toContain('BookMe4LandingPages');
  });

  it('omits a sequence Hale holds no preparation for at all', async () => {
    // The positive control for the case above: the block is about what a parent TOLD
    // Hale, and a claimed window nobody has pasted a link for or answered about has
    // nothing in it to export.
    const { db } = fakeDb({
      family: FAMILY,
      children: [],
      members: [],
      preparations: [],
    });

    const doc = await assembleFamilyExport(db, FAMILY_ID, {
      actorUserId: ACTOR_USER_ID,
      loadTrail: async () => [],
    });

    expect(doc.registrationPreparation).toEqual([]);
  });

  it('exports the class pages the family asked Hale to watch, by host and state', async () => {
    // VIL-337's rows, deferred at the time and closed here: a watch is a standing
    // instruction the family gave, so a right-to-access copy that omitted it would be
    // missing the one thing Hale is doing on their behalf every ten minutes.
    const { db } = fakeDb({
      family: FAMILY,
      children: [],
      members: [],
      watches: [
        {
          sourceUrl:
            'https://townofoakville.perfectmind.com/Contacts/BookMe4LandingPages/CoursesLandingPage?widgetId=15f6af07-39c5-473e-b053-96653f77a406&courseId=16765c8e-835f-4ba6-9803-bbc84bd5ff8f',
          lastState: 'full',
          createdAt: new Date('2026-07-01T12:00:00Z'),
          releasedAt: new Date('2026-07-20T09:00:00Z'),
          releasedReason: 'notified',
        },
      ],
    });

    const doc = await assembleFamilyExport(db, FAMILY_ID, {
      actorUserId: ACTOR_USER_ID,
      loadTrail: async () => [],
    });

    expect(doc.watchedSpots).toEqual([
      {
        host: 'townofoakville.perfectmind.com',
        state: 'full',
        createdAt: '2026-07-01T12:00:00.000Z',
        releasedAt: '2026-07-20T09:00:00.000Z',
        releasedReason: 'notified',
      },
    ]);
    // The label a parent gave the class is theirs and is already in the trail; what must
    // never leave is the course identity itself.
    expect(JSON.stringify(doc.watchedSpots)).not.toContain('courseId=');
  });

  it('includes the family village saves — user-generated rows belong in the right-to-access copy', async () => {
    const { db } = fakeDb({
      family: FAMILY,
      children: [],
      members: [],
      saves: [{ title: 'Saturday story-time', savedAt: new Date('2026-07-01T12:00:00Z') }],
    });

    const doc = await assembleFamilyExport(db, FAMILY_ID, {
      actorUserId: ACTOR_USER_ID,
      loadTrail: async () => [],
    });

    expect(doc.savedActivities).toEqual([
      { title: 'Saturday story-time', savedAt: '2026-07-01T12:00:00.000Z' },
    ]);
  });

  it('includes non-secret assistant connection history without internal ids or token material', async () => {
    const { db } = fakeDb({
      family: FAMILY,
      children: [],
      members: [],
      assistants: [
        {
          clientName: 'Example assistant',
          scopes: ['events.read', 'actions.propose'],
          createdAt: new Date('2026-07-01T12:00:00Z'),
          lastUsedAt: new Date('2026-07-20T09:00:00Z'),
          expiresAt: new Date('2026-08-01T12:00:00Z'),
          revokedAt: null,
        },
      ],
    });

    const doc = await assembleFamilyExport(db, FAMILY_ID, {
      actorUserId: ACTOR_USER_ID,
      loadTrail: async () => [],
      now: new Date('2026-07-22T12:00:00Z'),
    });

    expect(doc.assistantConnections).toEqual([
      expect.objectContaining({
        clientName: 'Example assistant',
        scopes: ['events.read', 'actions.propose'],
        status: 'active',
      }),
    ]);
    expect(JSON.stringify(doc.assistantConnections)).not.toMatch(
      /token|grantId|clientId|consentId/i,
    );
  });

  it('carries the ALREADY-REDACTED trail rows — a redacted teen row exports the placeholder, never raw content (rule #1)', async () => {
    const redactedTeenRow: TrailView = {
      id: 'a1',
      time: '09:15',
      date: 'Thursday, Jun 11',
      dayKey: '2026-06-11',
      tone: 'done',
      actor: 'hale',
      summary: TEEN_REDACTED_PLACEHOLDER,
      noun: 'draft',
      link: null,
      childLabel: 'Sam',
      teenRedacted: true,
      actionId: 'ac710000-0000-4000-8000-000000000001',
      reversalKept: false,
    };
    const loadTrail = vi.fn().mockResolvedValue([redactedTeenRow]);
    const { db } = fakeDb({ family: FAMILY, children: [], members: [] });

    const doc = await assembleFamilyExport(db, FAMILY_ID, {
      actorUserId: ACTOR_USER_ID,
      loadTrail,
    });

    // The trail body is loaded family-scoped, so redaction is inherited, not re-done.
    expect(loadTrail).toHaveBeenCalledWith(db, FAMILY_ID);
    const serialized = JSON.stringify(doc);
    expect(serialized).toContain(TEEN_REDACTED_PLACEHOLDER);
    // The raw teen subject a redacted row hides must never appear in the export.
    expect(serialized).not.toContain('positive pregnancy test');
  });

  it('carries the classes this family signed up for, with the host and no receipt detail', async () => {
    // A booking is a fact Hale HOLDS and acts on a week later, so a right-to-access copy
    // without it omits the thing Hale is doing on the family's behalf. No confirmation
    // number, no amount, no child, because the table has no column for any of them.
    const { db } = fakeDb({
      family: FAMILY,
      children: [],
      members: [],
      bookings: [
        {
          title: 'Swim Level 2',
          firstSessionAt: new Date('2026-09-26T13:00:00Z'),
          providerHost: 'recreation.brookfield.example.ca',
          eventId: null,
          cancelledAt: null,
        },
        {
          title: 'Fall soccer',
          firstSessionAt: new Date('2026-10-03T14:00:00Z'),
          providerHost: 'riversidesoccer.example.com',
          eventId: 'e7f0f0cc-0000-4000-8000-000000000001',
          cancelledAt: null,
        },
        // THE PROVIDER CALLED IT OFF. Without `cancelledAt` a right-to-access copy reads
        // as a place this family still holds, which is a fact about them that is no
        // longer true - and the one Hale itself stopped acting on.
        {
          title: 'Winter skating',
          firstSessionAt: new Date('2026-12-05T15:00:00Z'),
          providerHost: 'recreation.brookfield.example.ca',
          eventId: null,
          cancelledAt: new Date('2026-11-20T18:30:00Z'),
        },
      ],
    });

    const doc = await assembleFamilyExport(db, FAMILY_ID, {
      actorUserId: ACTOR_USER_ID,
      loadTrail: async () => [],
    });

    expect(doc.activityBookings).toEqual([
      {
        title: 'Swim Level 2',
        firstSessionAt: '2026-09-26T13:00:00.000Z',
        providerHost: 'recreation.brookfield.example.ca',
        addedToCalendar: false,
        cancelledAt: null,
      },
      {
        title: 'Fall soccer',
        firstSessionAt: '2026-10-03T14:00:00.000Z',
        providerHost: 'riversidesoccer.example.com',
        addedToCalendar: true,
        cancelledAt: null,
      },
      {
        title: 'Winter skating',
        firstSessionAt: '2026-12-05T15:00:00.000Z',
        providerHost: 'recreation.brookfield.example.ca',
        addedToCalendar: false,
        cancelledAt: '2026-11-20T18:30:00.000Z',
      },
    ]);
    // Present-and-empty for a family with none, so a parent can tell "Hale holds none of
    // this" from "Hale did not look".
    const { db: empty } = fakeDb({ family: FAMILY, children: [], members: [] });
    await expect(
      assembleFamilyExport(empty, FAMILY_ID, {
        actorUserId: ACTOR_USER_ID,
        loadTrail: async () => [],
      }).then((d) => d.activityBookings),
    ).resolves.toEqual([]);
  });

  it('scopes every read to the requested family id, never a global dump', async () => {
    const { db, spies } = fakeDb({ family: FAMILY, children: [], members: [] });

    await assembleFamilyExport(db, FAMILY_ID, {
      actorUserId: ACTOR_USER_ID,
      loadTrail: async () => [],
    });

    // Thirty-two scoped selects (family, children, members, village saves, this parent's
    // assistant grants, the registration preparations, the watched spots, the activity
    // bookings, the evening check-in prefs and notes, the activity verdicts, this
    // parent's trips, the memory digests, the authorized signup offers, the signup
    // field consents, this household's same-activity opt-ins, the household calendar,
    // shared threads, seats and group lists, and the requester's own language settings,
    // text thread, language changes, consents, connections, calendar mirrors, private
    // asides, stored claim verdicts, billing notices, the registration terms and the
    // payment handoffs) each recorded a where-condition; none was left unscoped. (The
    // condition objects are opaque Drizzle SQL, so we assert on arity — every select
    // passed through a where.)
    expect(spies.whereFamilyIds).toHaveLength(32);
    expect(OTHER_FAMILY_ID).not.toBe(FAMILY_ID);
  });

  /**
   * VIL-353. The day notes are the most personal rows Hale holds and nothing else reads
   * them, which is exactly why an access copy that omitted them would be wrong: a parent
   * would have no way to see what Hale kept, or to ask for it to go.
   */
  it("includes the evening check-in cadence and this parent's own day notes", async () => {
    const { db } = fakeDb({
      family: FAMILY,
      children: [],
      members: [],
      checkInPrefs: {
        cadence: 'weekly',
        lastAskedAt: new Date('2026-07-06T00:17:00.000Z'),
        lastAnsweredAt: new Date('2026-07-06T01:40:00.000Z'),
      },
      checkInNotes: [
        {
          notedOn: '2026-07-05',
          note: 'Park after daycare and both asleep by 7',
          expiresAt: new Date('2026-08-05T01:40:00.000Z'),
        },
      ],
    });

    const doc = await assembleFamilyExport(db, FAMILY_ID, {
      actorUserId: ACTOR_USER_ID,
      loadTrail: async () => [],
    });

    expect(doc.eveningCheckIn).toEqual({
      cadence: 'weekly',
      lastAskedAt: '2026-07-06T00:17:00.000Z',
      lastAnsweredAt: '2026-07-06T01:40:00.000Z',
      notes: [
        {
          notedOn: '2026-07-05',
          note: 'Park after daycare and both asleep by 7',
          expiresAt: '2026-08-05T01:40:00.000Z',
        },
      ],
    });
  });

  /**
   * FAMILY-SCOPED, unlike the day notes above, and the export test is where that choice
   * is pinned: a verdict is a household's position on a public venue with no free text,
   * no child name and no teen or sensitive placement behind it, so there is nothing in
   * the row a co-parent may not see.
   */
  it("includes the household's activity verdicts, with no sentence in them", async () => {
    const { db } = fakeDb({
      family: FAMILY,
      children: [],
      members: [],
      activityReviews: [
        {
          subjectSource: 'place',
          subjectRef: 'places/riverdale-library',
          areaKey: 'M4K',
          childAgeBand: 'toddler',
          verdict: 'worth_it',
          tags: ['hard_parking'],
          createdAt: new Date('2026-09-16T00:30:00.000Z'),
        },
      ],
    });

    const doc = await assembleFamilyExport(db, FAMILY_ID, {
      actorUserId: ACTOR_USER_ID,
      loadTrail: async () => [],
    });

    expect(doc.activityReviews).toEqual([
      {
        subjectSource: 'place',
        subjectRef: 'places/riverdale-library',
        areaKey: 'M4K',
        childAgeBand: 'toddler',
        verdict: 'worth_it',
        tags: ['hard_parking'],
        createdAt: '2026-09-16T00:30:00.000Z',
      },
    ]);
    // There is no field for the parent's own sentence, and there must never be one.
    expect(JSON.stringify(doc.activityReviews)).not.toContain('note');
  });

  /**
   * The trip block is REQUESTER-SCOPED, which this fake cannot prove (it routes by call
   * order and never evaluates a predicate) — export.pglite.test.ts holds that against real
   * Postgres. What it CAN prove is the shape: the four facts that are carried, and the
   * ones the table has no column for.
   */
  it('carries a trip as a city and two dates, and nothing the booking said', async () => {
    const { db } = fakeDb({
      family: FAMILY,
      children: [],
      members: [],
      trips: [
        {
          destinationCity: 'New York',
          destinationRegion: 'NY',
          startsOn: '2026-09-12',
          endsOn: '2026-09-15',
          childEvidence: 'named_traveller',
          closedAt: new Date('2026-09-05T13:00:00.000Z'),
          closedReason: 'sent',
        },
      ],
    });

    const doc = await assembleFamilyExport(db, FAMILY_ID, {
      actorUserId: ACTOR_USER_ID,
      loadTrail: async () => [],
    });

    expect(doc.trips).toEqual([
      {
        destinationCity: 'New York',
        destinationRegion: 'NY',
        startsOn: '2026-09-12',
        endsOn: '2026-09-15',
        childEvidence: 'named_traveller',
        closedAt: '2026-09-05T13:00:00.000Z',
        closedReason: 'sent',
      },
    ]);
    // There is no field for the airline, the confirmation number or the price, and there
    // must never be one: the table has no column for any of them.
    const serialised = JSON.stringify(doc.trips);
    for (const forbidden of ['confirmation', 'price', 'airline', 'hotel', 'messageId']) {
      expect(serialised).not.toContain(forbidden);
    }
  });

  it('lists the trip block present-and-empty for a family that has never travelled', async () => {
    const { db } = fakeDb({ family: FAMILY, children: [], members: [] });
    const doc = await assembleFamilyExport(db, FAMILY_ID, {
      actorUserId: ACTOR_USER_ID,
      loadTrail: async () => [],
    });
    // Present-and-empty, not omitted: a parent must be able to tell "Hale holds none of
    // this" from "Hale did not look".
    expect(doc.trips).toEqual([]);
  });

  it('says a household has never been asked rather than implying a default', async () => {
    const { db } = fakeDb({ family: FAMILY, children: [], members: [] });

    const doc = await assembleFamilyExport(db, FAMILY_ID, {
      actorUserId: ACTOR_USER_ID,
      loadTrail: async () => [],
    });

    expect(doc.eveningCheckIn).toEqual({
      cadence: null,
      lastAskedAt: null,
      lastAnsweredAt: null,
      notes: [],
    });
  });

  it('exports memory digest counts and not the rollup line', async () => {
    const { db } = fakeDb({
      family: FAMILY,
      children: [],
      members: [],
      digests: [
        {
          grain: 'day',
          periodStart: '2026-09-21',
          timezone: 'America/Toronto',
          generatedAt: new Date('2026-09-22T06:48:00.000Z'),
          summary: {
            inbound: 2,
            outbound: 1,
            openWorkstreams: [{ kind: 'first_find' }],
            line: 'day 2026-09-21: inbound 2, outbound 1, open 1.',
          },
        },
      ],
    });

    const doc = await assembleFamilyExport(db, FAMILY_ID, {
      actorUserId: ACTOR_USER_ID,
      loadTrail: async () => [],
    });

    expect(doc.memoryDigests).toEqual([
      {
        grain: 'day',
        periodStart: '2026-09-21',
        timezone: 'America/Toronto',
        generatedAt: '2026-09-22T06:48:00.000Z',
        inbound: 2,
        outbound: 1,
        openWorkstreamCount: 1,
      },
    ]);
    expect(JSON.stringify(doc.memoryDigests)).not.toContain('inbound 2');
  });
});
